import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { q } from '../db/client.ts';
import { enqueue, type JobType } from '../queue/queues.ts';

/**
 * Afinidade de VPS (qual máquina é "dona" do vídeo).
 *
 * POR QUE EXISTE
 * Roda o pipeline em duas VPS com UMA fila BullMQ compartilhada. Mas os arquivos
 * de trabalho são LOCAIS de cada máquina: `data/tmp/<slug>.mp4` (download) e
 * `parts/<slug>/part_N.mp4` (processamento). Como o job não dizia de qual VPS
 * era, o PROCESS/UPLOAD de um vídeo caía na VPS que NÃO tinha o arquivo:
 *   - PROCESS sem origem → "origem e partes ausentes" → volta a PENDING e
 *     re-baixa o MESMO filme (visto: `thor` 2,77 GB baixado nas duas VPS);
 *   - UPLOAD sem partes → "partes ausentes/vazias" → PENDING, e as partes já
 *     fatiadas ficavam órfãs no disco da VPS dona (visto: 3 vídeos presos em
 *     PROCESSED por 1h30, 5,8 GB parados).
 *
 * COMO FUNCIONA
 * O DOWNLOAD marca `worker: <host>` no job de PROCESS, que propaga no de UPLOAD.
 * Quando um worker pega um job carimbado para OUTRA VPS, devolve-o à fila com um
 * atraso curto (moveToDelayed + DelayedError, o mesmo padrão já usado na fila de
 * download) — sem queimar tentativa nem segurar a vaga. A VPS dona pega em
 * seguida. Se a dona não aparecer (máquina fora do ar) depois de N devoluções, o
 * job é assumido localmente para não travar para sempre.
 */

const MAX_ESPERAS = 15;
/**
 * Backoff do job devolvido à dona quando a espera normal estourou SEM assumir.
 *
 * O `MAX_ESPERAS` acima tem um furo grave, medido em 21/10: depois de 15 devoluções
 * ele ASSUME o job localmente ("dona não assumiu, processando aqui") mesmo sem ter
 * os arquivos — e na VPS errada o UPLOAD "concluía" sem enviar nada (o vídeo ficava
 * PROCESSED para sempre, com as partes na outra máquina). Agora, quando a espera
 * estoura, a decisão passa a ser dos FATOS: se o artefato não está aqui, o job
 * NÃO é assumido — volta com um atraso longo e a VPS dona recolhe quando conseguir.
 * Só assume se realmente tiver o que processar, ou se o dono declarado não existir.
 */
const ESPERA_HOST_LONGA_MS = 60_000;
/**
 * Espera antes de o job de outra VPS voltar à fila.
 *
 * Era 4 s — e o efeito colateral foi medido em produção: a COOPERATIVA fisgava
 * dezenas de jobs da PRINCIPAL, esperava 80 s em round-trips, assumia localmente
 * (sem as partes, que ficam na dona) e só era barrada depois pelo portão de
 * ordem — 559 ocorrências em 15 min, com os uploads da própria coop parados.
 * Com 20 s o job devolvido volta ATRÁS dos locais na corrida, então cada VPS
 * esvazia primeiro o que ela mesma tem no disco; a dona ainda recolhe o dela em
 * ~5 min (MAX_ESPERAS × este intervalo) se continuar ocupada.
 */
const ESPERA_HOST_MS = 20_000;

/**
 * `true` se o job pode rodar aqui (sem carimbo, carimbo local, ou a VPS dona
 * está fora do ar). Se for de outra VPS, devolve à fila e LANÇA DelayedError.
 *
 * `tenhoArtefato` é o antídoto do "assumir na VPS errada": quando informado,
 * depois de esgotar as devoluções o job SÓ é assumido aqui se este processo
 * realmente tiver o arquivo/partes no disco. Sem isso, uma VPS sem os dados
 * "concluía" o job vazio e o vídeo ficava preso em PROCESSED (21/10).
 */
export async function jobEhDaqui(
  job: Job<any>,
  tenhoArtefato?: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const dono = typeof job.data?.worker === 'string' ? (job.data.worker as string) : '';
  if (!dono || dono === config.workerHost) return true;

  const esperas = Number(job.data?.__esperasHost ?? 0);
  const esgotou = esperas >= MAX_ESPERAS;

  if (esgotou) {
    // A VPS dona não recolheu o job na janela normal. Antes de assumir aqui,
    // confirma que dá para trabalhar: com os arquivos, assumo; sem eles, o job
    // volta para a fila com espera longa (a dona recolhe quando puder) — assumir
    // sem os arquivos é o que marcava o upload como concluído sem enviar nada.
    if (!tenhoArtefato || (await tenhoArtefato())) {
      logger.warn(
        { job: job.id, dono, aqui: config.workerHost, esperas },
        'VPS dona não assumiu o job; processando localmente',
      );
      return true;
    }
    // Job está na fila DEDICADA desta VPS mas carimbado para outra: é um
    // mal-carimbo (job legado/recuperação com dono antigo). Não adianta ficar
    // devolvendo na fila errada: entrega na fila dedicada da dona e encerra.
    // Sem isto ele ficaria em espera longa para sempre, pois só esta VPS consome
    // esta fila.
    if (job.queueName.endsWith(`-${config.workerHost}`)) {
      const tipo: JobType = job.queueName.includes('upload')
        ? 'UPLOAD'
        : job.queueName.includes('process')
          ? 'PROCESS'
          : 'DOWNLOAD';
      await enqueue(tipo, { ...job.data, worker: dono, __esperasHost: 0 }, 1);
      logger.warn(
        { job: job.id, dono, aqui: config.workerHost, esperas, tipo },
        'job mal-carimbado nesta fila; entregue na fila dedicada da VPS dona',
      );
      return false;
    }
    const registro = esperas % 10 === 0 ? logger.warn : logger.debug;
    registro.call(
      logger,
      { job: job.id, dono, aqui: config.workerHost, esperas },
      'VPS dona não assumiu e os arquivos não estão aqui; devolvendo com espera longa',
    );
    await job.updateData({ ...job.data, __esperasHost: esperas + 1 });
    await job.moveToDelayed(Date.now() + ESPERA_HOST_LONGA_MS, job.token!);
    throw new DelayedError('arquivos na VPS dona; aguardando ela recolher');
  }

  await job.updateData({ ...job.data, __esperasHost: esperas + 1 });
  logger.info(
    { job: job.id, dono, aqui: config.workerHost, esperas: esperas + 1 },
    'job de outra VPS; devolvendo para a dona',
  );
  await job.moveToDelayed(Date.now() + ESPERA_HOST_MS, job.token!);
  throw new DelayedError('aguardando a VPS dona do vídeo');
}

/** Grava no banco qual VPS é a dona do vídeo (usado pela recuperação). */
export async function marcarHost(videoId: number, host: string): Promise<void> {
  await q(`UPDATE videos SET worker_host = $2 WHERE id = $1`, [videoId, host]).catch((e: Error) => {
    logger.warn({ videoId, err: e.message }, 'não gravei o worker_host');
  });
}
