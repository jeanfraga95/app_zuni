/**
 * AUTOCORREÇÃO DO PIPELINE — camadas de fallback que consertam sozinhas os
 * estados que já travaram a produção, sem depender de ninguém lembrar.
 *
 * POR QUE EXISTE (casos reais, 18–21/10)
 *  - Três vídeos ficaram PROCESSED para sempre porque o job de UPLOAD foi
 *    carimbado para a VPS que NÃO tinha as partes: a outra VPS "assumia" o job
 *    depois de esgotar as devoluções, não encontrava arquivo nenhum e o job
 *    "concluía" — sem enviar. O banco ficava com o vídeo em PROCESSED e o Redis
 *    com o job em `completed`, e ninguém olhava para isso de novo.
 *  - Vídeos em DOWNLOADED/PROCESSING/PROCESSED sem arquivo em tmp nem partes no
 *    disco (sweeper sob pressão de disco apagou os dois) ficavam presos: o upload
 *    falhava com "nenhuma parte" em loop.
 *  - Jobs `completed` de um estágio cujo vídeo NÃO avançou de status ocupavam a
 *    fila sem efeito (ffmpeg/telegram já tinham liberado, mas o vídeo não andou).
 *
 * COMO FUNCIONA
 * `corrigirPipeline()` é idempotente e barata: lê o banco (fonte de verdade) e as
 * três filas, e para cada incoerência aplica a correção MÍNIMA — devolve o vídeo
 * a PENDING, reenfileira o estágio que falta com o carimbo de dono CERTO, ou
 * limpa o job fantasma. Roda nas DUAS VPS (só toca no Redis compartilhado e no
 * banco; não apaga arquivo local de ninguém).
 */
import { q } from '../db/client.ts';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Estágio do pipeline → fila que o reenfileira. */
const FILA_DO_STATUS: Record<string, 'DOWNLOAD' | 'PROCESS' | 'UPLOAD'> = {
  DOWNLOADING: 'DOWNLOAD',
  DOWNLOADED: 'PROCESS',
  PROCESSING: 'PROCESS',
  PROCESSED: 'UPLOAD',
  UPLOADING: 'UPLOAD',
};

/** Artefato que cada estágio precisa ter NO DISCO desta VPS para poder rodar aqui. */
async function tenhoArtefato(status: string, slug: string): Promise<boolean> {
  if (status === 'DOWNLOADING' || status === 'DOWNLOADED' || status === 'PROCESSING') {
    return existsSync(join(config.downloadDir, `${slug}.mp4`));
  }
  // PROCESSED/UPLOADING vivem das partes; se já houver qualquer uma no banco,
  // esta VPS também serve (é a dona do envio).
  const dir = join(config.storagePartsDir, slug);
  const files = await readdir(dir).catch(() => [] as string[]);
  return files.some((f) => /^part_\d+\.mp4$/.test(f));
}

/**
 * Conserta o pipeline. Devolve um resumo do que fez (para log/observabilidade).
 */
export async function corrigirPipeline(): Promise<{
  reenfileirados: number;
  devolvidosPending: number;
  jobsFantasma: number;
  carimbosCorrigidos: number;
  promovidos: number;
}> {
  const { queues, enqueue, filasDoTipo } = await import('../queue/queues.ts');
  const resumo = {
    reenfileirados: 0,
    devolvidosPending: 0,
    jobsFantasma: 0,
    carimbosCorrigidos: 0,
    promovidos: 0,
  };

  // ---- 0) Mapa de quem tem job VIVO (qualquer estágio), para não mexer em
  //         vídeo que já está sendo processado.
  const todosVivos = new Set<string>();
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['waiting', 'active', 'delayed', 'prioritized'])) {
      const vid = Number(j.data.videoId);
      if (Number.isFinite(vid)) todosVivos.add(String(vid));
    }
  }

  // ---- 0b) Jobs `completed` cujo vídeo NÃO está no estágio esperado: fantasmas
  //          (o job "concluiu" sem fazer o serviço, ou o vídeo já seguiu adiante).
  const esperadoPorFila: Record<string, string[]> = {
    DOWNLOAD: ['DOWNLOADING', 'DOWNLOADED'],
    PROCESS: ['PROCESSING', 'PROCESSED'],
    UPLOAD: ['UPLOADING', 'PROCESSED'],
  };
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['completed'])) {
      const vid = Number(j.data.videoId);
      if (!Number.isFinite(vid)) continue;
      const r = await q<{ status: string }>(`SELECT status FROM videos WHERE id = $1`, [vid]);
      const st = r.rows[0]?.status;
      if (st === undefined || !esperadoPorFila[type].includes(st)) {
        await j.remove().catch(() => undefined);
        resumo.jobsFantasma++;
      }
    }
  }

  // ---- 1) Vídeos presos no pipeline SEM job vivo: reenfileira o estágio certo
  //         (ou devolve a PENDING quando não têm mais artefato algum).
  const presos = await q<{ id: string; slug: string; status: string; worker_host: string | null }>(
    `SELECT id::text, slug, status, worker_host
       FROM videos
      WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
        AND updated_at < now() - interval '4 minutes'
      ORDER BY updated_at ASC
      LIMIT 300`,
  );

  for (const v of presos.rows) {
    if (todosVivos.has(v.id)) continue;
    const fila = FILA_DO_STATUS[v.status];
    if (!fila) continue;

    const artefato = await tenhoArtefato(v.status, v.slug);
    // O estágio tem arquivo/partes aqui? Se não, e há partes enviadas no banco,
    // ainda dá para concluir o UPLOAD (retomada) — checa o banco no caso de UPLOAD.
    let podeAqui = artefato;
    if (!podeAqui && (v.status === 'PROCESSED' || v.status === 'UPLOADING')) {
      const tf = await q<{ n: string }>(`SELECT count(*)::text AS n FROM telegram_files WHERE video_id = $1`, [v.id]);
      podeAqui = Number(tf.rows[0]?.n ?? 0) > 0;
    }

    // Dono do vídeo: o que ESTA VPS deve carimbar no job. Se o vídeo declara outro
    // dono e o artefato não está aqui, o job é carimbado para o dono — assim só a
    // VPS com os arquivos o pega (a cura do "completou sem enviar").
    const donoBanco = v.worker_host;
    let carimbo: string | undefined;
    if (artefato) carimbo = config.workerHost;
    else if (donoBanco && donoBanco !== config.workerHost) carimbo = donoBanco;

    if (!podeAqui && !artefato) {
      // Sem arquivo em tmp, sem partes no disco e sem nada enviado: o vídeo
      // perdeu os artefatos (sweeper sob pressão). Volta a PENDING para refazer.
      const tf = await q<{ n: string }>(`SELECT count(*)::text AS n FROM telegram_files WHERE video_id = $1`, [v.id]);
      if (Number(tf.rows[0]?.n ?? 0) === 0) {
        await q(`UPDATE videos SET status = 'PENDING', updated_at = now() WHERE id = $1 AND status = $2`, [v.id, v.status]);
        resumo.devolvidosPending++;
        logger.warn({ videoId: v.id, slug: v.slug, status: v.status }, 'autocorreção: sem arquivos em nenhuma etapa; devolvido a PENDING');
        continue;
      }
      // Tem partes enviadas: o UPLOAD consegue fechar mesmo sem disco. Carimba aqui.
      carimbo = config.workerHost;
      podeAqui = true;
    }

    if (!podeAqui) continue;

    await enqueue(fila, { videoId: Number(v.id), ...(carimbo ? { worker: carimbo } : {}) }, 1);
    resumo.reenfileirados++;
    logger.warn(
      { videoId: v.id, slug: v.slug, status: v.status, fila, carimbo: carimbo ?? null },
      'autocorreção: vídeo sem job vivo; estágio reenfileirado',
    );
  }

  // ---- 2) Carimbo divergente: job esperando numa fila cujo `worker` difere do
  //         `worker_host` do banco. Reaproxima os dois (o banco manda) — é o que
  //         evita o job ficar preso voltando para a VPS que não tem os arquivos.
  const idsEsperando = new Set<string>();
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['waiting', 'delayed', 'prioritized'])) {
      const vid = Number(j.data.videoId);
      if (Number.isFinite(vid)) idsEsperando.add(String(vid));
    }
  }
  if (idsEsperando.size) {
    const rows = await q<{ id: string; worker_host: string | null }>(
      `SELECT id::text, worker_host FROM videos WHERE id = ANY($1::bigint[])`,
      [[...idsEsperando]],
    );
    const donoDe = new Map(rows.rows.map((r) => [r.id, r.worker_host]));
    for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
      for (const j of await queues[type].getJobs(['waiting', 'delayed', 'prioritized'])) {
        const vid = Number(j.data.videoId);
        const dono = donoDe.get(String(vid));
        const carimbo = typeof j.data.worker === 'string' ? j.data.worker : '';
        if (dono && carimbo && dono !== carimbo) {
          await j.updateData({ ...j.data, worker: dono, __esperasHost: 0 }).catch(() => undefined);
          resumo.carimbosCorrigidos++;
        }
      }
    }
  }

  // ---- 3) Jobs `delayed` cujo horário JÁ PASSOU mas continuam parados: o
  //         BullMQ deveria promovê-los sozinho, mas em produção eles ficaram
  //         presos (um upload de 2 GB reagendado aos 20 s nunca voltava, e o
  //         vídeo ficava em PROCESSED para sempre).
  //
  // ATENÇÃO (bug corrigido em 23/10): `job.timestamp` e `job.delay` NÃO mudam
  // quando o job é reagendado com `moveToDelayed()`. Comparar
  // `timestamp + delay` promovia TODO job reagendado antes da hora, a cada 3
  // min — era o churn que rebatia o UPLOAD de uma VPS para a outra em loop.
  // O horário real está no SCORE do zset `...:delayed`, codificado pelo BullMQ
  // v5 como `timestamp_ms * 4096 + prioridade`. Só promovemos o que já venceu.
  const agoraDelayed = Date.now();
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const fila of filasDoTipo(type)) {
      try {
        const cli = await fila.client;
        const prefixo = (fila.opts?.prefix as string | undefined) ?? 'bull';
        const chave = `${prefixo}:${fila.name}:delayed`;
        const pares = await cli.zrange(chave, 0, 49, { WITHSCORES: true });
        for (let i = 0; i + 1 < pares.length; i += 2) {
          const id = pares[i];
          const score = Number(pares[i + 1]);
          if (!Number.isFinite(score)) continue;
          // versões novas: score = ms * 4096 + prioridade; antigas: score = ms
          const venceEm = score > 1e14 ? Math.floor(score / 4096) : score;
          // 10 s de folga: o que ainda não venceu é espera legítima (backoff de
          // fonte, ordem de série, espera da VPS dona) e fica quieto.
          if (!Number.isFinite(venceEm) || venceEm > agoraDelayed - 10_000) continue;
          const j = await fila.getJob(id);
          if (!j) continue;
          try {
            await j.promote();
            resumo.promovidos++;
          } catch {
            // pode já ter sido promovido/removido — ignora
          }
        }
      } catch {
        continue;
      }
    }
  }

  if (
    resumo.reenfileirados ||
    resumo.devolvidosPending ||
    resumo.jobsFantasma ||
    resumo.carimbosCorrigidos ||
    resumo.promovidos
  ) {
    logger.warn(resumo, 'autocorreção do pipeline aplicou correções');
  }
  return resumo;
}
