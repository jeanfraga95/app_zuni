import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import { makeWorker, type JobMeta, setJobState, jobProgress, enqueue, filaDaVps, donoConhecido, getRedis } from '../queue/queues.ts';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { videoById, setVideoStatus } from '../db/repos.ts';
import { q } from '../db/client.ts';
import { insertTelegramFile, partsForVideo, setLocalPath } from '../db/tgfiles.ts';
import { readdir, rm, stat } from 'node:fs/promises';
import { uploadPart, retryAfterOf, sendTextMessage, botDoVideo, getFile } from '../services/telegramApi.ts';
import { warmVideoOrigins } from '../services/tgStream.ts';
import { hostDe, fonteDown } from '../services/fonteSaude.ts';
import { serieLiberada } from '../services/reparoIA.ts';
import { jobEhDaqui, marcarHost } from '../services/afinidade.ts';
import { join } from 'node:path';

/**
 * O storage das partes é o diretório compartilhado com o container do bot-api:
 * host: config.storagePartsDir/<slug>/   →   container: /data/parts/<slug>/
 * (upload por caminho local via file://, sem cópia adicional).
 */

/** Path que o container do bot-api enxerga para uma parte local. */
export function containerPathFor(slug: string, fileName: string): string {
  return `/data/parts/${slug}/${fileName}`;
}

export function hostPartsDir(slug: string): string {
  return join(config.storagePartsDir, slug);
}

/**
 * `true` se ESTA VPS tem as partes do vídeo no disco (ou já enviou todas, no
 * banco). É o teste de "dá para eu fazer esse upload aqui?" usado pela afinidade
 * para não assumir um job da outra VPS sem ter o que enviar — o que marcava o
 * upload como concluído sem enviar nada e deixava o vídeo em PROCESSED.
 */
async function temPartesLocais(videoId: number): Promise<boolean> {
  const video = await videoById(videoId).catch(() => null);
  const slug = video?.slug;
  if (!slug) return false;
  const files = await readdir(hostPartsDir(slug)).catch(() => [] as string[]);
  if (files.some((f) => /^part_\d+\.mp4$/.test(f))) return true;
  // Sem arquivos no disco, ainda pode haver partes já enviadas (retomada): nesse
  // caso esta VPS é a dona legítima e o upload só precisa fechar o conjunto.
  const enviadas = await partsForVideo(videoId).catch(() => []);
  return enviadas.length > 0;
}

/**
 * Controle de limpeza do VPS. `true` enquanto o vídeo está sendo apagado depois
 * do upload; volta a `false` assim que o disco é liberado. Serve tanto para
 * filmes quanto para séries (o diretório é derivado do slug). Evita corrida:
 * dois jobs do mesmo vídeo não apagam simultaneamente.
 */
const apagando = new Set<number>();

export function estaApagando(videoId: number): boolean {
  return apagando.has(videoId);
}

/**
 * Apaga da VPS o vídeo cujo upload terminou: remove o diretório de partes
 * (storage compartilhado com o bot-api) e o arquivo baixado em tmp.
 * A flag `apagando` fica true durante a operação e false ao final.
 */
export async function apagarVideoDaVps(
  videoId: number,
  slug: string,
): Promise<{ apagado: boolean; motivo?: string }> {
  if (apagando.has(videoId)) {
    logger.info({ videoId, slug }, 'limpeza já em andamento; ignorando');
    return { apagado: false, motivo: 'ja_apagando' };
  }

  apagando.add(videoId);
  try {
    const srcDir = hostPartsDir(slug);
    await rm(srcDir, { recursive: true, force: true });
    await rm(join(config.downloadDir, `${slug}.mp4`), { force: true }).catch(() => undefined);
    logger.info({ videoId, slug, srcDir }, 'vídeo apagado da VPS após envio ao Telegram');
    return { apagado: true };
  } catch (e) {
    logger.warn({ err: (e as Error).message, videoId, slug }, 'não pude apagar o vídeo da VPS');
    return { apagado: false, motivo: (e as Error).message };
  } finally {
    // flag volta para false: disco liberado, vídeo pode seguir o fluxo normal
    apagando.delete(videoId);
  }
}

/** Vídeos com upload em andamento neste processo (evita 2 workers no mesmo vídeo). */
const emAndamento = new Set<number>();

/**
 * TRAVA POR VÍDEO NO REDIS (entre processos e entre VPS).
 *
 * As filas dedicadas já garantem que só a dona pega o job, mas duas situações
 * ainda poderiam duplicar um envio: (a) job legado ativo durante a migração,
 * (b) restart no meio de um upload com o job reentregue. O SET NX com TTL curto
 * + heartbeat fecha essa janela: se outro worker já está enviando este vídeo,
 * este devolve o job para 30 s em vez de reenviar as mesmas partes.
 */
const LOCK_UPLOAD_TTL_S = 180;

async function adquirirLockUpload(
  videoId: number,
): Promise<{ token: string; timer: ReturnType<typeof setInterval> } | null> {
  const r = getRedis();
  const chave = `vod:upload:lock:${videoId}`;
  const token = `${config.workerHost}:${process.pid}:${Date.now()}`;
  const ok = await r.set(chave, token, 'EX', LOCK_UPLOAD_TTL_S, 'NX');
  if (ok !== 'OK') return null;
  const timer = setInterval(() => {
    void r.expire(chave, LOCK_UPLOAD_TTL_S).catch(() => undefined);
  }, 60_000);
  timer.unref?.();
  return { token, timer };
}

async function liberarLockUpload(videoId: number, lock: { token: string; timer: ReturnType<typeof setInterval> }): Promise<void> {
  clearInterval(lock.timer);
  const r = getRedis();
  // Só apaga se ainda for o MEU token (o TTL pode ter expirado e outro pegou).
  await r
    .eval(
      `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`,
      1,
      `vod:upload:lock:${videoId}`,
      lock.token,
    )
    .catch(() => undefined);
}

/**
 * Semáforo GLOBAL de streams de upload (por processo) com limite ADAPTATIVO.
 *
 * Medição em produção: o teto do token é ~6-7 MB/s e NÃO depende do número de
 * streams. Mais streams que isso só multiplica os 429 (10% das partes abandonadas
 * com 4-5 streams, contra 4,8% com 3) e queima requisições — sem ganhar banda.
 * Como o limite do token muda ao longo do dia, um valor fixo erra para os dois
 * lados. AIMD: cai um stream quando o servidor manda esperar, sobe quando o
 * token fica limpo.
 */
class SemaforoAdaptativo {
  private fila: Array<() => void> = [];
  private emUso = 0;
  private limite: number;
  private maximo: number;
  private penalidade = 0;
  private limpa = 0;
  /**
   * Piso de concorrência. Medido em produção: 1 stream = 3,1 MB/s; 3 = 6,6;
   * 4 = 6,8-7,0. Sem piso, três flood controls seguidos derrubavam para 1 e o
   * upload ficava na metade da velocidade — e subir de volta exigia 12
   * sucessos por degrau. O piso mantém o upload perto do ótimo.
   */
  private readonly piso: number;
  /** Só conta como flood control quando o Telegram diz retry_after. */
  constructor(maximo: number) {
    this.maximo = maximo;
    this.piso = Math.min(4, maximo); // manter piso mais conservador para evitar flood control
    this.limite = maximo;
  }
  get limiteAtual(): number { return this.limite; }
  async pegar(): Promise<() => void> {
    if (this.emUso < this.limite) this.emUso++;
    else await new Promise<void>((r) => this.fila.push(r));
    return () => this.soltar();
  }
  private soltar(): void {
    const prox = this.fila.shift();
    if (prox) prox(); // a vaga passa direto para quem esperava (emUso mantido)
    else this.emUso--;
  }
  /** Enviou sem depender de espera do servidor. */
  registrarLimpo(): void {
    this.penalidade = 0;
    if (++this.limpa >= 6 && this.limite < this.maximo) {
      this.limite++;
      this.limpa = 0;
      logger.info({ limite: this.limite }, 'subindo streams: token responde bem');
    }
  }
  /** O Telegram pediu retry_after: está no limite dele agora. */
  registrarFloodControl(): void {
    this.limpa = 0;
    if (++this.penalidade >= 4 && this.limite > this.piso) {
      this.limite--;
      this.penalidade = 0;
      logger.warn({ limite: this.limite }, 'descendo streams: token-limitando');
    } else if (this.limite <= this.piso) {
      this.penalidade = 0; // já no piso: para de acumular penalidade
    }
  }
}
const streams = new SemaforoAdaptativo(config.uploadStreams);

/** Contagem de retries de upload por vídeo (teto de tentativas). */
const retriesUpload = new Map<number, number>();

/**
 * Quanto esperar antes de reavaliar a vez de um episódio no portão de ordem.
 *
 * Era 30 s. Medido em produção: com 40+ episódios prontos travados atrás de um
 * anterior que faltava, cada ciclo de destravamento custava 30 s por tentativa e
 * o backlog de PROCESSED parava o portão de download (`waiting > MAX_WAITING_UPLOAD`)
 * enquanto isso. A reavaliação é só 2 queries baratas — 8 s dá a mesma
 * segurança com 4× mais resiliência.
 */
const ESPERA_VEZ_SERIE_MS = 8_000;

/**
 * Portão de ORDEM das séries (commit serializado na ordem temporada→episódio).
 *
 * O download e o processamento continuam PARALELOS, mas o ENVIO (upload) de um
 * episódio só começa quando TODOS os episódios anteriores da MESMA série, na
 * ordem (temporada, episódio), já estão COMPLETED. Sem este portão as três
 * filas são independentes e com concorrência própria: os episódios subiam na
 * ordem em que cada download/processamento terminava — a série ia S01E08 antes
 * de S01E01..E06. Aqui a ordem correta é garantida sem perder o paralelismo do
 * pré-carregamento.
 *
 * Episódio anterior numa fonte SUSPENSA não bloqueia (senão a série travaria
 * esperando uma fonte morta): ele volta sozinho quando a fonte responder.
 */
async function podeSubirSerie(videoId: number): Promise<{ seguir: boolean; motivo?: string }> {
  const info = await q<{ series_id: number; temporada: number; episodio: number }>(
    `SELECT se.series_id, se.number AS temporada, e.number AS episodio
       FROM episodes e
       JOIN seasons se ON se.id = e.season_id
      WHERE e.video_id = $1
      LIMIT 1`,
    [videoId],
  );
  const eu = info.rows[0];
  if (!eu) return { seguir: true }; // não é episódio de série: sem ordem definida

  // Reparo automático (reparoIA): a série foi destravada temporariamente porque
  // o episódio anterior não tem como concluir. Subir os prontos libera disco e
  // evita o deadlock (PROCESSED enchendo o disco esperando um anterior impossível).
  if (await serieLiberada(Number(eu.series_id))) {
    logger.warn(
      { videoId, seriesId: Number(eu.series_id) },
      'ordem da série destravada pelo reparo; subindo episódio fora de ordem',
    );
    return { seguir: true };
  }

  const { rows: pendentes } = await q<{ id: number; status: string; source_url: string | null }>(
    `SELECT v.id, v.status, v.source_url
       FROM episodes e
       JOIN seasons se ON se.id = e.season_id
       JOIN videos v ON v.id = e.video_id
      WHERE se.series_id = $1
        AND (se.number, e.number) < ($2, $3)
        AND v.status <> 'COMPLETED'`,
    [eu.series_id, eu.temporada, eu.episodio],
  );

  const limite = Math.max(1, config.seriesUploadParallel);
  if (pendentes.length < limite) return { seguir: true };

  const anterior = pendentes.sort((a, b) => b.id - a.id)[0];

  const host = hostDe(anterior.source_url);
  if (host && (await fonteDown(host))) {
    logger.warn(
      { videoId, anterior: Number(anterior.id), host },
      'episódio anterior está em fonte suspensa; seguindo sem esperar por ele',
    );
    return { seguir: true };
  }
  const anteriorId = Number(anterior.id);

  // O bloqueador está PENDING e NÃO TEM job de download: ninguém mais vai baixá-lo.
  // Sem isto a série trava PARA SEMPRE num episódio que caiu para PENDING com as
  // tentativas esgotadas (o job vai para 'failed' e o alimentador só reenfileira
  // quando passa de novo pela série) — medido com 41 episódios prontos parados
  // atrás do 362663, que não estava em nenhuma fila. Aqui o portão de ordem
  // reimpulsiona o próprio bloqueador (o enqueue deduplica por vídeo, então rodar
  // a cada reavaliação não duplica job).
  if (anterior.status === 'PENDING') {
    const { queues } = await import('../queue/queues.ts');
    const job = await queues.DOWNLOAD.getJob(`DOWNLOAD--${anteriorId}`).catch(() => null);
    if (!job) {
      const { enqueue } = await import('../queue/queues.ts');
      await enqueue('DOWNLOAD', { videoId: anteriorId }, 1, 0);
      logger.warn(
        { videoId, anterior: anteriorId },
        'episódio anterior bloqueava o portão sem job; reenfileirado com prioridade',
      );
    }
  }

  return {
    seguir: false,
    motivo: `aguardando episódio anterior ${anteriorId} (${anterior.status})`,
  };
}

/** Envia todas as partes de um vídeo já processado. */
export async function uploadJob(job: Job<JobMeta>): Promise<{ uploadedCount: number; totalBytes: number }> {
  // Normaliza: o Postgres/BullMQ pode devolver BIGINT como string. O guard
  // emAndamento usa o videoId como chave — "23022" e 23022 são chaves DIFERENTES,
  // então dois jobs do mesmo vídeo (um legado string, um deduplicado number)
  // entravam em paralelo: um apagava a parte após enviar e o outro recebia
  // "can't find real file path" em loop, travando a fila UPLOAD.
  const videoId = Number(job.data.videoId);
  if (!Number.isFinite(videoId) || videoId <= 0) throw new Error('upload sem videoId válido');

  // DONO DO VÍDEO — antes de qualquer envio.
  //
  // Regra de ouro: cada VPS envia SÓ os vídeos que baixou/processou. A dona é o
  // `worker_host` gravado no banco. Antes esta checagem só acontecia quando não
  // havia NENHUMA parte local; um resto de arquivo na VPS errada bastava para ela
  // reenviar partes que a dona já tinha enviado. Agora o banco decide primeiro e
  // a VPS errada apenas reencaminha o job para a fila dedicada da dona.
  const info = await q<{ worker_host: string | null; status: string }>(
    `SELECT worker_host, status FROM videos WHERE id = $1`,
    [videoId],
  )
    .then((r) => r.rows[0] ?? null)
    .catch(() => null);
  if (!info) throw new Error(`vídeo ${videoId} não existe`);
  if (info.status === 'COMPLETED') {
    // Já foi enviado por alguém: nunca reenviar. O guard do makeWorker aceita
    // uploadedCount 0 quando o vídeo está COMPLETED.
    logger.info({ videoId }, 'vídeo já COMPLETED; nada a reenviar');
    return { uploadedCount: 0, totalBytes: 0 };
  }
  if (info.worker_host && info.worker_host !== config.workerHost) {
    const dono = donoConhecido(info.worker_host);
    logger.warn(
      { videoId, dono, aqui: config.workerHost, job: job.id },
      'vídeo é de outra VPS; job entregue na fila dedicada da dona (não envio daqui)',
    );
    await enqueue('UPLOAD', { ...job.data, worker: dono, __esperasHost: 0 }, 1);
    return { uploadedCount: -1, totalBytes: 0 };
  }
  const donoJob = typeof job.data.worker === 'string' && job.data.worker ? job.data.worker : null;
  const partesAqui = await temPartesLocais(videoId);
  if (info.worker_host) {
    // Dono no banco é ESTA VPS (o caso de outra VPS já retornou acima). Alinha
    // o carimbo do job, que pode estar velho (job legado/reagendado).
    if (job.data.worker !== config.workerHost) {
      await job.updateData({ ...job.data, worker: config.workerHost, __esperasHost: 0 }).catch(() => undefined);
    }
  } else if (partesAqui) {
    // Vídeo antigo sem carimbo e com as partes AQUI: esta VPS assume a posse.
    await marcarHost(videoId, config.workerHost);
    await job.updateData({ ...job.data, worker: config.workerHost, __esperasHost: 0 }).catch(() => undefined);
  } else if (donoJob && donoJob !== config.workerHost) {
    // Sem dono no banco, sem partes aqui, mas o job sabe de qual VPS são as
    // partes: entrega para ela em vez de mandar o vídeo para PENDING (o que
    // apagaria as partes boas da outra máquina).
    const dono = donoConhecido(donoJob);
    logger.warn(
      { videoId, dono, aqui: config.workerHost, job: job.id },
      'vídeo sem worker_host; job entregue à VPS carimbada',
    );
    await enqueue('UPLOAD', { ...job.data, worker: dono, __esperasHost: 0 }, 1);
    return { uploadedCount: -1, totalBytes: 0 };
  }

  // Afinidade de VPS (job legado/mal-carimbado): as partes estão no disco DESTA
  // máquina. `false` = o job foi entregue na fila da dona; este worker encerra.
  if (!(await jobEhDaqui(job, () => temPartesLocais(videoId)))) {
    return { uploadedCount: -1, totalBytes: 0 };
  }

  // Ordem das séries: fora de ordem, devolve o job à fila com atraso (moveToDelayed
  // + DelayedError é o padrão do BullMQ, já usado no downloadWorker) para não
  // segurar a vaga do worker nem queimar o job como falha.
  const vez = await podeSubirSerie(videoId);
  if (!vez.seguir) {
    logger.info({ videoId, motivo: vez.motivo }, 'upload fora de ordem; aguardando a vez na série');
    await job.moveToDelayed(Date.now() + ESPERA_VEZ_SERIE_MS, job.token!);
    throw new DelayedError('aguardando a vez na série');
  }

  if (emAndamento.has(videoId)) {
    // Mesmo vídeo já está sendo enviado por outro worker DESTE processo. Não é
    // falha: espera 10 s e tenta de novo (não queima tentativa nem duplica).
    await job.moveToDelayed(Date.now() + 10_000, job.token!);
    throw new DelayedError(`upload do vídeo ${videoId} já está em andamento neste processo`);
  }
  // Trava entre processos/VPS: se outra máquina já está enviando este vídeo,
  // espera 30 s em vez de duplicar partes no Telegram.
  const lock = await adquirirLockUpload(videoId);
  if (!lock) {
    const holder = await getRedis().get(`vod:upload:lock:${videoId}`).catch(() => null);
    logger.info({ videoId, holder }, 'upload já em andamento em outro worker/VPS; aguardando');
    await job.moveToDelayed(Date.now() + 30_000, job.token!);
    throw new DelayedError('upload em andamento em outro worker');
  }
  emAndamento.add(videoId);
  try {
    return await enviarPartes(videoId, job);
  } finally {
    emAndamento.delete(videoId);
    await liberarLockUpload(videoId, lock);
  }
}

async function enviarPartes(videoId: number, job: Job<JobMeta>): Promise<{ uploadedCount: number; totalBytes: number }> {
  const video = await videoById(videoId);
  if (!video) throw new Error(`vídeo ${videoId} não existe`);
  // Mesma guarda do download: job residual não pode reverter FAILED para cima.
  if (video.status === 'FAILED') {
    logger.warn({ videoId, slug: video.slug ?? null }, 'job ignorado: vídeo FAILED (quarentena ou falha terminal)');
    return { uploadedCount: 0, totalBytes: 0 };
  }

  const srcDir = hostPartsDir(video.slug);
  const files = await readdir(srcDir).catch(() => [] as string[]);
  const partFiles = files.filter((f) => /^part_\d+\.mp4$/.test(f)).sort();

  const prevParts = await partsForVideo(videoId);

  // Quantas partes o CORTE DE AGORA tem: o PROCESS grava em `size_bytes` o total
  // exato do arquivo atual, e o corte é sempre ceil(total / maxPartBytes).
  // Qualquer linha acima disso é resto de um encode anterior (vídeo refeito com
  // uma fonte menor). Mantê-la tinha dois modos de dar errado: se ela estiver
  // UPLOADED, o conjunto parecia "completo" e o vídeo fechava com uma parte
  // FANTASMA no fim (bytes velhos no meio da reprodução); se não estiver, o
  // conjunto nunca ficaria íntegro e o vídeo travava em PROCESSED.
  const esperadas =
    Number(video.size_bytes ?? 0) > 0 ? Math.max(1, Math.ceil(Number(video.size_bytes) / config.maxPartBytes)) : 0;
  const velhas = esperadas > 0 ? prevParts.filter((p) => p.part_no >= esperadas) : [];
  if (velhas.length) {
    await q('DELETE FROM telegram_files WHERE video_id = $1 AND part_no = ANY($2::int[])', [
      videoId,
      velhas.map((p) => p.part_no),
    ]);
    logger.warn(
      { videoId, esperadas, descartadas: velhas.map((p) => p.part_no), status: velhas.map((p) => p.status) },
      'partes de um encode anterior, acima do corte atual; descartadas',
    );
  }
  const vigentes = velhas.length ? prevParts.filter((p) => p.part_no < esperadas) : prevParts;
  const jaEnviadas = new Map(vigentes.filter((p) => p.status === 'UPLOADED').map((p) => [p.part_no, p]));
  // Sem partes no disco E sem nada enviado = nada a fazer AQUI.
  //
  // Duas situações, e o tratamento é DIFERENTE (a versão antiga jogava um erro
  // único "nenhuma parte em ..." para as duas, e o job ficava re-tentando na VPS
  // errada para sempre):
  //   a) o vídeo é de OUTRA VPS (o `worker_host` no banco diz quem tem os
  //      arquivos) → devolve o job para a dona, corrigindo o carimbo do job. É a
  //      autocorreção do caso medido em 21/10 (job carimbado para a principal com
  //      as partes na cooperativa: "completava" sem enviar e o vídeo ficava preso
  //      em PROCESSED);
  //   b) a dona é ESTA VPS e não há arquivo nenhum → perderam-se as partes (sweeper
  //      sob pressão, disco cheio). Não há o que enviar: volta a PENDING para
  //      re-baixar/re-processar, em vez de tentar para sempre.
  if (!partFiles.length && !jaEnviadas.size) {
    const r = await q<{ worker_host: string | null }>(
      `SELECT worker_host FROM videos WHERE id = $1`,
      [videoId],
    );
    const dono = r.rows[0]?.worker_host ?? null;
    if (dono && dono !== config.workerHost) {
      logger.warn(
        { videoId, slug: video.slug, donoAtual: dono, marcadoNoJob: job.data.worker ?? null, aqui: config.workerHost },
        'partes não estão aqui; job entregue na fila dedicada da VPS dona',
      );
      await enqueue('UPLOAD', { ...job.data, worker: dono, __esperasHost: 0 }, 1);
      // -1 = encerrado por handoff, NÃO é "concluiu sem enviar" (o guard do
      // makeWorker só bloqueia uploadedCount === 0).
      return { uploadedCount: -1, totalBytes: 0 };
    }
    logger.warn({ videoId, slug: video.slug }, 'sem partes no disco e sem nada enviado; devolvendo para PENDING');
    await apagarVideoDaVps(videoId, video.slug);
    await setVideoStatus(videoId, 'PENDING');
    return { uploadedCount: 0, totalBytes: 0 };
  }

  await setVideoStatus(videoId, 'UPLOADING');
  await setJobState('UPLOAD', videoId, 'RUNNING');

  const chatId = video.is_series ? config.storageChatSerie : config.storageChat;

  // Tamanho de TODAS as partes: as já enviadas (banco; o disco já foi liberado)
  // + as que ainda estão no disco. Os offsets saem daqui — numa retomada, as
  // partes antigas não estão mais no disco, e contar só o que sobrou gravava
  // offset_in_video e is_last errados.
  const tamanhos = new Map<number, number>();
  for (const p of jaEnviadas.values()) tamanhos.set(p.part_no, Number(p.size_bytes));
  const noDisco: Array<{ partNo: number; fn: string }> = [];
  for (const fn of partFiles) {
    const partNo = Number.parseInt(fn.match(/^part_(\d+)\.mp4$/)![1], 10);
    const sz = (await stat(join(srcDir, fn))).size;
    const antiga = jaEnviadas.get(partNo);
    if (antiga) {
      // Retomada: reaproveita a parte já enviada SÓ se o arquivo novo tiver o
      // mesmo tamanho. Se a nova origem (outra lista M3U) trouxe um encode
      // diferente, a parte antiga não casa com o novo corte e o vídeo sairia
      // com bytes trocados no meio. Nesse caso descarta a linha e reenvia.
      if (Number(antiga.size_bytes) === sz) {
        noDisco.push({ partNo, fn });
        continue;
      }
      jaEnviadas.delete(partNo);
      logger.warn(
        { videoId, partNo, antigo: Number(antiga.size_bytes), novo: sz },
        'parte já enviada divergiu de tamanho; será reenviada',
      );
    }
    tamanhos.set(partNo, sz);
    noDisco.push({ partNo, fn });
  }
  const ordem = [...tamanhos.keys()].sort((a, b) => a - b);
  const offsets = new Map<number, number>();
  let totalBytes = 0;
  for (const n of ordem) { offsets.set(n, totalBytes); totalBytes += tamanhos.get(n)!; }
  const ultimaParte = ordem[ordem.length - 1];

  // sobra de execução anterior (enviou, gravou no banco, caiu antes do rm): libera já
  const pendentes: Array<{ partNo: number; fn: string }> = [];
  for (const it of noDisco) {
    if (jaEnviadas.has(it.partNo)) await rm(join(srcDir, it.fn), { force: true }).catch(() => undefined);
    else pendentes.push(it);
  }

  let feitas = jaEnviadas.size;
  let uploadedCount = 0;
  const failedParts: Array<{ partNo: number; error: string }> = [];
  /** Falhas PERMANENTES: arquivo vazio/ausente. Reagendar upload não resolve. */
  const invalidas: Array<{ partNo: number; error: string }> = [];

  const enviarUma = async ({ partNo, fn }: { partNo: number; fn: string }): Promise<void> => {
    const size = tamanhos.get(partNo)!;
    const localContainer = containerPathFor(video.slug, fn);
    logger.info({ videoId, partNo, localContainer, size }, 'upload de parte');

    // Guarda ANTES de qualquer tentativa, e separa o que é PERMANENTE do que é
    // transitório. Sem isto: arquivo de 0 bytes (ffmpeg interrompido) ou ausente
    // (já baixado/apagado) fazia o job retryar para sempre — 1.912 rodadas do
    // mesmo vídeo, 160 mil eventos, sem nenhuma chance de sucesso.
    try {
      // Caminho do HOST (srcDir), não o do container: este processo Node roda
      // fora do container, e stat('/data/parts/...') dava ENOENT em tudo.
      const st = await stat(join(srcDir, fn));
      if (st.size === 0) throw new Error('PARTE_VAZIA');
    } catch (e) {
      const msg = (e as Error).message;
      const invalida = msg === 'PARTE_VAZIA'
        ? 'PARTE_VAZIA'
        : msg.includes('ENOENT')
          ? 'PARTE_AUSENTE'
          : `ERRO_LEITURA: ${msg.slice(0, 90)}`;
      invalidas.push({ partNo, error: invalida });
      logger.error({ videoId, partNo, err: invalida }, 'parte inválida no disco; seguindo para a próxima');
      return;
    }

    // Cada vídeo pertence a UM bot: os bots sobem vídeos diferentes ao mesmo
    // tempo e nenhum reenvia o que o outro já enviou. O bot é fixado pelo que
    // já foi enviado para ESTE vídeo — se ele nasceu com 2 bots e um 3º entrar,
    // as partes restantes não migram para o novo.
    const botJaUsado = vigentes.find((p) => p.bot)?.bot ?? null;
    const dono = botDoVideo(videoId, botJaUsado);

    // Retry por parte; se falhar de vez, registra e segue — o vídeo é retomado depois.
    let sent: { messageId: number; fileId: string; fileUniqueId: string } | null = null;
    let partErr: string | null = null;
    // O orçamento de tentativas precisa ser folgado: quando o token reporta
    // retry_after curto (~8s) mas só libera depois de mais tempo, 5 tentativas
    // esgotam em ~30s e a parte é abandonada, deixando buraco no vídeo.
    const maxAttempts = Math.max(1, config.uploadAttempts);
    for (let attempt = 0; attempt < maxAttempts && !sent; attempt++) {
      const soltar = await streams.pegar();
      try {
        sent = await uploadPart(chatId, localContainer, partNo, video.slug, dono.token);
      } catch (e) {
        partErr = (e as Error).message;
        // O Telegram diz exatamente quanto esperar (parameters.retry_after).
        const servidorPede = retryAfterOf(e);
        // Só é flood control se o servidor mandou esperar; erro de disco/arquivo
        // não deve fazer o semáforo recuar.
        if (servidorPede > 0) streams.registrarFloodControl();
        const espera = servidorPede > 0 ? servidorPede * 1000 : 2000 * (attempt + 1);
        logger.warn({ videoId, partNo, attempt, esperaMs: espera, servidorPede, erro: (e as Error)?.message ?? String(e) }, 'falha ao enviar parte; tentando de novo');
        // Espera SEM segurar a vaga de stream (outras partes seguem enquanto isso).
        // Devolver o JOB à fila com delay já foi testado e não rendeu (flood control
        // é do token, não do vídeo) — aqui só a vaga do semáforo é liberada.
        soltar();
        if (attempt < maxAttempts - 1) await new Promise((r) => setTimeout(r, espera));
        continue;
      }
      soltar();
      streams.registrarLimpo();
    }

    if (!sent) {
      failedParts.push({ partNo, error: partErr ?? 'desconhecido' });
      logger.error({ videoId, partNo, err: partErr }, 'parte falhou após retries; seguindo para a próxima');
    } else {
      await insertTelegramFile({
        videoId,
        partNo,
        chatId,
        messageId: sent.messageId,
        fileId: sent.fileId,
        fileUniqueId: sent.fileUniqueId,
        sizeBytes: size,
        offsetInVideo: offsets.get(partNo)!,
        isLast: partNo === ultimaParte,
        bot: dono.nome,
      });
      // Opção E: cdn_path não é mais resolvido via getFile (falhava frequentemente).
      // O streaming usa MTProto (já otimizado) ou CDN (partes <20MB) sob demanda.
      // Libera o disco imediatamente: a parte já está no Telegram.
      await rm(join(srcDir, fn), { force: true }).catch(() => undefined);
      uploadedCount++;
    }
    feitas++;
    await jobProgress('UPLOAD', videoId, Math.round((feitas / Math.max(ordem.length, 1)) * 100));
  };

  // Pool por vídeo: partes em ordem, até UPLOAD_STREAMS ao mesmo tempo
  // (o semáforo global garante que o total do processo não passa disso).
  let proximo = 0;
  const trabalhador = async (): Promise<void> => {
    for (;;) {
      const i = proximo++;
      if (i >= pendentes.length) return;
      await enviarUma(pendentes[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.uploadStreams, pendentes.length) }, trabalhador));

  // Parte faltando/vazia no disco: reagendar o UPLOAD é infinitamente inútil — ele
  // só caminha pelas partes e falha em todas. O vídeo precisa ser re-baixado.
  if (invalidas.length) {
    logger.warn({ videoId, slug: video.slug, invalidas }, 'partes ausentes/vazias; devolvendo para PENDING');
    await apagarVideoDaVps(videoId, video.slug);
    await setVideoStatus(videoId, 'PENDING');
    return { uploadedCount, totalBytes };
  }

  // Se alguma parte falhou, o vídeo volta para PROCESSED e o upload é reagendado
  // (só as partes que faltam — as enviadas já estão no banco e saíram do disco).
  if (failedParts.length) {
    // Teto de tentativas: sem ele, um vídeo problemático gera loop infinito de
    // re-enfileiramento (o job "conclui" com falhas e volta para a fila).
    const tent = retriesUpload.get(videoId) ?? 0;
    if (tent >= config.maxUploadRetries) {
      retriesUpload.delete(videoId);
      logger.error({ videoId, slug: video.slug, tentativas: tent, failedParts }, 'limite de tentativas de upload atingido; devolvendo para PENDING');
      await apagarVideoDaVps(videoId, video.slug);
      await setVideoStatus(videoId, 'PENDING');
      return { uploadedCount, totalBytes };
    }
    retriesUpload.set(videoId, tent + 1);
    logger.warn({ videoId, slug: video.slug, tentativa: tent + 1, failedParts }, 'upload concluído com falhas; agendando retry');
    await setVideoStatus(videoId, 'PROCESSED');
    await enqueue('UPLOAD', { videoId, worker: config.workerHost }, 1);
    return { uploadedCount, totalBytes };
  }
  retriesUpload.delete(videoId);

  // Guarda de integridade OBRIGATÓRIA: nunca marcar COMPLETED com o conjunto de
  // partes incompleto (sem a parte 0, com buraco ou sem a última marcada). A
  // verdade vem do banco, não do que este processo acha que enviou. Um
  // curto-circuito antigo (jaEstaNoTelegram) mais diretórios parciais deixaram
  // centenas de vídeos "prontos" que o player não abria.
  {
    const est = await q<{ total: number; mn: number | null; mx: number | null; ok: number; tem_last: boolean }>(
      `SELECT count(*)::int AS total,
              min(part_no)::int AS mn,
              max(part_no)::int AS mx,
              count(*) FILTER (WHERE status='UPLOADED' AND (file_id <> '' OR bot='mtproto'))::int AS ok,
              bool_or(is_last) AS tem_last
         FROM telegram_files WHERE video_id = $1`,
      [videoId],
    );
    const e = est.rows[0];
    const completo = !!e && e.total > 0 && e.mn === 0 && e.total === (e.mx ?? -1) - e.mn + 1 && e.total === e.ok && e.tem_last === true;
    if (!completo) {
      const tent = retriesUpload.get(videoId) ?? 0;
      logger.error({ videoId, slug: video.slug, partes: e, ordem: ordem.length }, 'conjunto de partes incompleto; NÃO marcando COMPLETED');
      if (tent >= config.maxUploadRetries) {
        retriesUpload.delete(videoId);
        await apagarVideoDaVps(videoId, video.slug);
        await setVideoStatus(videoId, 'PENDING');
        return { uploadedCount, totalBytes };
      }
      retriesUpload.set(videoId, tent + 1);
      await setVideoStatus(videoId, 'PROCESSED');
      await enqueue('UPLOAD', { videoId, worker: config.workerHost }, 1);
      return { uploadedCount, totalBytes };
    }
  }

await setVideoStatus(videoId, 'COMPLETED');
    logger.info({ videoId, uploaded: uploadedCount, total: ordem.length, totalBytes }, 'upload concluído');

    // Resolve e GRAVA o cdn_path de cada parte agora, antes de apagar da VPS.
    // Sem isso o primeiro player paga um getFile por parte (rate limit do
    // Telegram, ~3,5 s até o primeiro byte) e, pior, videos antigos ficavam sem
    // path para sempre. `warmVideoOrigins` existia mas NUNCA foi chamado daqui:
    // era código morto, e a causa de 67% das partes ficarem sem cdn_path.
    // Não pode derrubar o upload: se falhar OU demorar, o auto-cura do player
    // resolve. NUNCA com await aqui: um getFile lento no Telegram segura o slot
    // do worker e congela a pipeline de upload (foi o que aconteceu: 2 vídeos
    // prenderam os 6 slots e a fila parou por horas). Warm tem prazo interno de
    // 90s, mas mesmo assim o job de upload não deve esperar por ele.
    void warmVideoOrigins(video.slug)
      .then((w) => logger.info({ videoId, slug: video.slug, ...w }, 'origens do vídeo aquecidas'))
      .catch((e) => logger.warn({ videoId, slug: video.slug, err: (e as Error).message }, 'não consegui aquecer as origens; o player vai resolver sob demanda'));

  // Todas as partes estão no Telegram: apaga o vídeo da VPS ANTES de qualquer
  // outra coisa (o aviso ao admin pode falhar/demorar, o disco não pode esperar).
  const r = await apagarVideoDaVps(videoId, video.slug);
  logger.info({ videoId, slug: video.slug, apagado: r.apagado }, 'limpeza pós-upload concluída');

  // Publica o link do filme. Vai para o canal de catálogo (vods-premium) quando
  // configurado, porque é lá que quem assiste procura; o admin sempre é avisado.
  // O link usa a extensão .mp4 para o player abrir direto como arquivo de vídeo.
  try {
    const link = `${config.vodDomain}/v/${video.slug}.mp4`;
    const tam = totalBytes >= 1_073_741_824
      ? `${(totalBytes / 1_073_741_824).toFixed(2)} GB`
      : `${Math.round(totalBytes / 1_048_576)} MB`;
    const texto =
      `🎬 *${video.title}*\n` +
      `📦 ${ordem.length} partes · ${tam}\n` +
      `▶️ Assistir: ${link}`;

    if (config.catalogChatId > 0) {
      await sendTextMessage(config.catalogChatId, texto);
      logger.info({ videoId, slug: video.slug, chat: config.catalogChatId }, 'link publicado no catálogo');
    }
    // Notificação vai para o MESMO PV das anteriores (o bot principal escreve lá,
    // porque o segundo não tem acesso) e identifica qual bot fez o envio. O
    // segundo bot publica a sua cópia no VOD Storage.
    // 5 bots publicam no VOD Storage, mas o mesmo aviso sai 5x. Só o link do
    // catálogo e o aviso ao admin saem UMA vez, pelo principal.
    const dono = botDoVideo(videoId);
    const marca = dono.nome === 'principal' ? '' : ` · enviado pelo bot ${dono.nome}`;
    await sendTextMessage(config.adminTgId, `✅ *Vídeo no acervo*${marca}\n\n${texto}`);
  } catch (e) {
    logger.warn({ err: (e as Error).message, videoId }, 'não pude publicar o link do filme');
  }

  return { uploadedCount, totalBytes };
}

export function startUploadWorker(name: string): ReturnType<typeof makeWorker> {
  // Cada VPS consome SÓ a própria fila de UPLOAD: as partes estão no disco dela.
  // A fila compartilhada antiga não é consumida (só migração legada), então a
  // principal nunca mais "rouba" o upload da cooperativa nem vice-versa.
  return makeWorker(
    'UPLOAD',
    (job) => uploadJob(job),
    config.workersUpload,
    name,
    filaDaVps('upload', config.workerHost).name,
  );
}