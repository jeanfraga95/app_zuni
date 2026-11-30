import { Queue, Worker, DelayedError, type Job, type JobType as BullJobType, type JobsOptions, type QueueOptions } from 'bullmq';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { q } from '../db/client.ts';

export type JobType = 'DOWNLOAD' | 'PROCESS' | 'UPLOAD' | 'IMPORT';

/**
 * Prioridades do BullMQ para a fila DOWNLOAD. Menor número = mais na frente.
 *
 * `PRIORIDADE_CATEGORIA` é a do alimentador (categoria/série atual) e
 * `PRIORIDADE_REPARO` a dos jobs de reparo de vídeo quebrado. O reparo é
 * trabalho de manutenção: ele existe para consertar o acervo, mas NÃO pode
 * competir com o que o usuário mandou subir. Com as duas em 1 (histórico), os
 * 61 reparos de FILME ficavam intercalados com os episódios da categoria de
 * SÉRIE priorizada e o usuário via filme subindo quando pediu série (21/10).
 * Baixo assim, o reparo só usa a vaga que a categoria deixa livre.
 */
export const PRIORIDADE_CATEGORIA = 1;
export const PRIORIDADE_REPARO = 100;

export interface JobMeta {
  videoId?: number;
  sourceId?: number;
  m3uItemId?: number;
  url?: string;
  [k: string]: unknown;
}

const connection = { url: config.redisUrl };

/**
 * Filas de PROCESS e UPLOAD POR VPS.
 *
 * Antes havia UMA fila compartilhada. Como os arquivos de trabalho são LOCAIS,
 * o job de uma VPS caía na outra, que o devolvia com atraso. Isso criou um
 * livelock medido em 23/10: o UPLOAD--331363 (partes na cooperativa) ficou 2 h
 * sendo fisgado pela principal a cada promoção — a principal tinha workers
 * ociosos e ganhava sempre a corrida do BRPOPLPUSH — e a cooperativa, ocupada
 * enviando os próprios vídeos, nunca conseguia pegá-lo.
 *
 * Agora cada VPS consome SÓ a fila `vod-<etapa>-<host>`. O job é roteado pelo
 * `worker` gravado no dado (a VPS que baixou/processou). A fila antiga
 * (`vod-process` / `vod-upload`) fica só para os jobs legados, migrados no
 * start por `migrarFilasPorHost()`.
 */
export const HOSTS_VPS = ['principal', 'cooperativa'] as const;

/** Normaliza o dono: host desconhecido/ausente cai na VPS local. */
export function donoConhecido(host: unknown): string {
  return typeof host === 'string' && (HOSTS_VPS as readonly string[]).includes(host)
    ? host
    : config.workerHost;
}

const filasPorHost = new Map<string, Queue<JobMeta>>();
/** Fila dedicada de uma etapa (process/upload) para uma VPS. */
export function filaDaVps(etapa: 'process' | 'upload', host: string): Queue<JobMeta> {
  const h = donoConhecido(host);
  const nome = `vod-${etapa}-${h}`;
  let f = filasPorHost.get(nome);
  if (!f) {
    f = new Queue<JobMeta>(nome, { connection });
    filasPorHost.set(nome, f);
    logger.info({ fila: nome }, 'fila por VPS criada');
  }
  return f;
}

const legadoProcess = new Queue<JobMeta>('vod-process', { connection });
const legadoUpload = new Queue<JobMeta>('vod-upload', { connection });

/**
 * Fachada com a API de fila que o resto do código usa. Lê/soma TODAS as filas
 * da etapa (legado + uma por VPS) e encaminha `add` para a fila da VPS dona.
 */
class FilaCombinada {
  private readonly etapa: 'process' | 'upload';
  private readonly legado: Queue<JobMeta>;

  constructor(etapa: 'process' | 'upload', legado: Queue<JobMeta>) {
    this.etapa = etapa;
    this.legado = legado;
  }

  get name(): string {
    return this.legado.name;
  }
  get opts(): QueueOptions {
    return this.legado.opts;
  }
  get client() {
    return this.legado.client;
  }

  /** Legado + filas das VPS conhecidas (inclui a local, sempre). */
  get filas(): Queue<JobMeta>[] {
    const hosts = [...new Set<string>([config.workerHost, ...HOSTS_VPS])];
    return [this.legado, ...hosts.map((h) => filaDaVps(this.etapa, h))];
  }

  async add(name: string, data: JobMeta, opts?: JobsOptions): Promise<Job<JobMeta>> {
    return filaDaVps(this.etapa, donoConhecido(data.worker)).add(name, data, opts);
  }

  async getJob(id: string): Promise<Job<JobMeta> | undefined> {
    for (const f of this.filas) {
      const j = await f.getJob(id);
      if (j) return j;
    }
    return undefined;
  }

  async getJobs(types: BullJobType[]): Promise<Job<JobMeta>[]> {
    const listas = await Promise.all(this.filas.map((f) => f.getJobs(types)));
    return listas.flat();
  }

  async getActiveCount(): Promise<number> {
    return this.soma((f) => f.getActiveCount());
  }
  async getWaitingCount(): Promise<number> {
    return this.soma((f) => f.getWaitingCount());
  }
  async getDelayedCount(): Promise<number> {
    return this.soma((f) => f.getDelayedCount());
  }
  async getFailedCount(): Promise<number> {
    return this.soma((f) => f.getFailedCount());
  }
  async getCompletedCount(): Promise<number> {
    return this.soma((f) => f.getCompletedCount());
  }

  private async soma(fn: (f: Queue<JobMeta>) => Promise<number>): Promise<number> {
    const vals = await Promise.all(this.filas.map(fn));
    return vals.reduce((a, b) => a + b, 0);
  }

  async getJobCounts(...types: BullJobType[]): Promise<{ [index: string]: number }> {
    const counts = await Promise.all(this.filas.map((f) => f.getJobCounts(...types)));
    const out: { [index: string]: number } = {};
    for (const c of counts) {
      for (const [k, v] of Object.entries(c)) out[k] = (out[k] ?? 0) + Number(v);
    }
    return out;
  }
}

export const queues: Record<JobType, Queue<JobMeta>> = {
  IMPORT: new Queue<JobMeta>('vod-import', { connection }),
  DOWNLOAD: new Queue<JobMeta>('vod-download', { connection }),
  PROCESS: new FilaCombinada('process', legadoProcess) as unknown as Queue<JobMeta>,
  UPLOAD: new FilaCombinada('upload', legadoUpload) as unknown as Queue<JobMeta>,
};

/** Todas as filas reais de uma etapa (para varreduras de delayed/active). */
export function filasDoTipo(type: JobType): Queue<JobMeta>[] {
  if (type === 'PROCESS') return (queues.PROCESS as unknown as FilaCombinada).filas;
  if (type === 'UPLOAD') return (queues.UPLOAD as unknown as FilaCombinada).filas;
  return [queues[type]];
}

export async function enqueue(type: JobType, data: JobMeta, priority?: number, delayMs?: number): Promise<void> {
  // Normaliza videoId: o Postgres devolve BIGINT como string. Sem isto, o jobId
  // abaixo ficava undefined (o typeof não era 'number'), o dedup era ignorado e o
  // vídeo recebia DOIS jobs — um "UPLOAD--23022" e outro "514". Os dois workers
  // entãoprocessavam o mesmo vídeo: um apagava a parte depois de enviar, o outro
  // tentava a mesma parte e recebia "can't find real file path" em loop
  // infinito, com a fila UPLOAD ocupada só por vídeos velhos.
  if (data.videoId !== undefined && data.videoId !== null) {
    const n = Number(data.videoId);
    if (Number.isFinite(n)) data = { ...data, videoId: n };
  }
  const opts = {
    attempts: 4,
    backoff: { type: 'exponential' as const, delay: 10_000 },
    // Backoff por vídeo: a origem (M3U) responde 403/5XX quando martelada, e o
    // recovery reenfileirava na hora, renewalando o bloqueio em ciclo fechado.
    ...(delayMs ? { delay: delayMs } : {}),
    removeOnComplete: { age: 3600, count: 2000 },
  };
  // Dedup por (tipo, vídeo) e ROTEAMENTO POR VPS: se o job ainda existe
  // (waiting/active/delayed), não duplica. Se existe em 'failed', remove e recria.
  const jobId = typeof data.videoId === 'number' ? `${type}--${data.videoId}` : undefined;
  const porVps = type === 'PROCESS' || type === 'UPLOAD';
  const etapa = type === 'PROCESS' ? 'process' : 'upload';
  const alvo = porVps ? filaDaVps(etapa, donoConhecido(data.worker)) : queues[type];

  if (jobId) {
    const prev = await queues[type].getJob(jobId);
    if (prev) {
      const state = await prev.getState();
      // 'unknown' = job fantasma (hash existe mas não está em nenhuma lista —
      // típico de processo morto no meio do upload). Antes ele caía no `else` e
      // o `enqueue` retornava sem criar job novo: o vídeo ficava UPLOADING para
      // sempre (ex.: UPLOAD--331619). Remove e recria.
      if (state === 'failed' || state === 'unknown') {
        await prev.remove().catch(() => undefined);
      } else {
        // Job legado (fila compartilhada) ou carimbado para outra VPS: move para
        // a fila dedicada da dona. Só não mexe em job ATIVO (o lock é do worker)
        // nem em job já concluído (não há nada a reexecutar).
        const migravel = state === 'waiting' || state === 'delayed' || state === 'prioritized';
        if (porVps && prev.queueName !== alvo.name && migravel) {
          const dono = donoConhecido(data.worker || prev.data.worker);
          const destino = filaDaVps(etapa, dono);
          if (!(await destino.getJob(jobId))) {
            await destino.add(
              type.toLowerCase(),
              { ...prev.data, worker: dono, __esperasHost: 0 },
              { ...prev.opts, jobId, delay: state === 'delayed' ? 5_000 : 0 },
            );
          }
          await prev.remove().catch(() => undefined);
          return;
        }
        // Afinidade: se o job já existe mas ainda não foi carimbado com a VPS
        // dona, grava o carimbo agora. Sem isso um job antigo (de antes do
        // deploy, ou reagendado por ordem de série) ficava sem dono para sempre
        // e o UPLOAD podia cair na VPS que não tem as partes.
        if (typeof data.worker === 'string' && data.worker && data.worker !== prev.data.worker) {
          // Se o job estiver ATIVO, o update falha (sem lock) — tudo bem: o dono
          // já está rodando. Só interessa carimbar o que está esperando.
          await prev.updateData({ ...prev.data, worker: data.worker }).catch(() => undefined);
        }
        // TROCA DE URL (reimportação/priorização de playlist): um job que ainda
        // está esperando precisa passar a usar a URL saudável escolhida agora.
        // Sem isto o job antigo (ex.: aranha.vip) rodava a URL morta mesmo depois
        // de a mesma série ter ganhado uma cópia zjo.lat. Job ATIVO não é tocado
        // (o worker está lendo os dados); nesse caso o fallback do download resolve.
        if (
          typeof data.url === 'string' &&
          data.url &&
          data.url !== prev.data.url &&
          (state === 'waiting' || state === 'delayed' || state === 'prioritized')
        ) {
          const novo: JobMeta = { ...prev.data, url: data.url };
          if (typeof data.m3uItemId === 'number') novo.m3uItemId = data.m3uItemId;
          await prev.updateData(novo).catch(() => undefined);
        }
        return;
      }
    }
  }
  const finalOpts = { ...opts, ...(priority !== undefined ? { priority } : {}), ...(jobId ? { jobId } : {}) };
  await alvo.add(type.toLowerCase(), data, finalOpts);
}

/**
 * Migra os jobs legados das filas compartilhadas (`vod-process`/`vod-upload`)
 * para a fila dedicada da VPS dona. Roda no start e periodicamente (idempotente,
 * dedup por jobId). Job `active` só migra se o lock já expirou (processo morto no
 * meio do upload); se o worker ainda está vivo, o `remove` falha e fica para a
 * próxima passagem.
 */
export async function migrarFilasPorHost(): Promise<number> {
  let migrados = 0;
  for (const cfg of [
    { type: 'PROCESS' as const, etapa: 'process' as const, legado: legadoProcess },
    { type: 'UPLOAD' as const, etapa: 'upload' as const, legado: legadoUpload },
  ]) {
    for (const estado of ['waiting', 'delayed', 'prioritized', 'active'] as BullJobType[]) {
      let jobs: Job<JobMeta>[] = [];
      try {
        jobs = await cfg.legado.getJobs([estado]);
      } catch {
        continue;
      }
      for (const j of jobs) {
        if (!j.id) continue;
        const dono = donoConhecido(j.data?.worker);
        const destino = filaDaVps(cfg.etapa, dono);
        const dados = { ...j.data, worker: dono, __esperasHost: 0 };
        const opcoes = { ...j.opts, jobId: j.id, delay: estado === 'delayed' ? 5_000 : 0 };
        if (estado === 'active') {
          // Entrada ativa OBSOLETA de job já concluído (active + completed):
          // acontece quando o worker morre entre o complete e a limpeza. NÃO
          // re-adicionar — o vídeo já seguiu adiante e seria processado de novo.
          if (j.finishedOn) {
            await j.remove().catch(() => undefined);
            continue;
          }
          // Ativo só é órfão se o lock expirou. Se o worker está vivo, remove
          // falha e não tocamos (evita duplicar um envio em andamento).
          try {
            await j.remove();
          } catch {
            continue;
          }
          if (!(await destino.getJob(j.id))) {
            await destino.add(cfg.type.toLowerCase(), dados, opcoes).catch((e: Error) => {
              logger.warn({ job: j.id, type: cfg.type, err: e.message }, 'job ativo migrado mas não re-adicionado');
            });
          }
          migrados++;
          continue;
        }
        try {
          const existente = await destino.getJob(j.id);
          if (existente) {
            const st = await existente.getState();
            if (st === 'failed' || st === 'unknown') await existente.remove().catch(() => undefined);
          }
          if (!(await destino.getJob(j.id))) {
            await destino.add(cfg.type.toLowerCase(), dados, opcoes);
          }
          await j.remove();
          migrados++;
        } catch (e) {
          // job ativo (lock) ou já removido: o worker dele termina; fica para a
          // próxima passagem. Não é erro fatal.
          logger.warn({ job: j.id, type: cfg.type, err: (e as Error).message }, 'não migrei job legado');
        }
      }
    }
  }
  if (migrados) logger.warn({ migrados }, 'jobs legados migrados para as filas por VPS');
  return migrados;
}

/** Espelha o job na tabela queue_jobs para observabilidade/recuperação. */
export async function trackJob(type: JobType, videoId: number) {
  await q(
    `INSERT INTO queue_jobs (job_type, video_id, status)
     VALUES ($1, $2, 'PENDING')
     ON CONFLICT DO NOTHING`,
    [type, videoId],
  );
}

export async function setJobState(type: JobType, videoId: number, status: string, extra: Record<string, unknown> = {}) {
  const cols: string[] = ['status = $3', "started_at = COALESCE(started_at, now())"];
  const vals: unknown[] = [type, videoId, status];
  let i = 4;
  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra)) {
    keys[k] = `$${i}`;
    cols.push(`${k} = $${i}`);
    vals.push(v);
    i++;
  }
  if (status === 'COMPLETED') cols.push('completed_at = now()');
  await q(`UPDATE queue_jobs SET ${cols.join(', ')} WHERE job_type = $1 AND video_id = $2`, vals);
  void keys;
}

export function jobProgress(type: JobType, videoId: number, progress: number, speedBps?: number) {
  return setJobState(type, videoId, 'RUNNING', { progress, speed_bps: speedBps ?? null });
}

/**
 * Devolve o vídeo a um estado que NÃO conta no portão de pipeline.
 *
 * O portão (MAX_IN_FLIGHT_VIDEOS) conta DOWNLOADING/PROCESSING/PROCESSED/UPLOADING.
 * Um vídeo preso em DOWNLOADING com o job já morto ocupa uma vaga para sempre.
 * - DOWNLOAD: sem partes ainda → PENDING (recomeça do zero)
 * - PROCESS: as partes existem em disco → DOWNLOADED (só reprocessa)
 * - UPLOAD: partes já no Telegram → mantém UPLOADING; o recovery retoma
 */
async function devolveStatus(type: JobType, videoId: number): Promise<void> {
  const destino = type === 'DOWNLOAD' ? 'PENDING' : type === 'PROCESS' ? 'DOWNLOADED' : null;
  if (!destino) return;
  try {
    const { q } = await import('../db/client.ts');
    const { rows } = await q<{ status: string }>(
      `UPDATE videos SET status = $2, updated_at = now()
        WHERE id = $1 AND status IN ('DOWNLOADING','PROCESSING')
        RETURNING status`,
      [videoId, destino],
    );
    if (rows.length) {
      logger.warn({ type, videoId, de: rows[0].status, para: destino }, 'vídeo devolvido após esgotar tentativas');
    }
  } catch (e) {
    logger.warn({ type, videoId, err: (e as Error).message }, 'não devolveu status do vídeo');
  }
}

/** Worker factory padrão (log estruturado + heartbeat + resiliência). */
export function makeWorker(
  type: JobType,
  handler: (job: Job<JobMeta>) => Promise<void | { uploadedCount?: number }>,
  concurrency: number,
  name: string,
  queueName?: string,
): Worker<JobMeta> {
  const worker = new Worker<JobMeta>(
    queueName ?? `vod-${type.toLowerCase()}`,
    async (job) => {
      try {
        const vid = job.data.videoId ?? null;
        if (vid) await setJobState(type, vid, 'RUNNING', { worker_id: name });
        const resultado = await handler(job);
        const vidNum = typeof job.data.videoId === 'number' ? job.data.videoId : null;
        // GUARDA "COMPLETOU SEM FAZER O SERVIÇO": um UPLOAD que termina sem enviar
        // NENHUMA parte (uploadedCount === 0) e deixa o vídeo fora de COMPLETED não
        // pode ser marcado como concluído — senão o vídeo fica PROCESSED para sempre
        // e o Redis guarda um job `completed` fantasma (foi o que travou 3 vídeos em
        // 21/10, com as partes na outra VPS). Aqui ele vira ERRO para entrar no
        // retry/backoff normal em vez de "sumir".
        if (type === 'UPLOAD' && vidNum && resultado && typeof resultado.uploadedCount === 'number') {
          const jaFechou = await q<{ status: string }>(`SELECT status FROM videos WHERE id = $1`, [vidNum])
            .then((r) => r.rows[0]?.status === 'COMPLETED')
            .catch(() => false);
          if (resultado.uploadedCount === 0 && !jaFechou) {
            throw new Error('upload concluiu sem enviar nenhuma parte; devolvendo o vídeo para tentar de novo');
          }
        }
        if (vid) await setJobState(type, vid, 'COMPLETED');
      } catch (err) {
        // DelayedError é o sinal de "reagendado", não de falha: o job já foi
        // movido para delayed pelo processor. Tratá-lo como erro marcava o vídeo
        // como FAILED e queimava a tentativa, além de gerar log de erro falso.
        if (err instanceof DelayedError) throw err;
        logger.error({ err, jobId: job.id, type, videoId: job.data.videoId }, 'job falhou');
        if (typeof job.data.videoId === 'number') {
          await setJobState(type, job.data.videoId, 'FAILED', { error: String((err as Error).message) });
          // Na ÚLTIMA tentativa, devolve o status do vídeo.
          //
          // Sem isso o vídeo ficava preso em DOWNLOADING/PROCESSING para sempre.
          // Como o portão de pipeline conta os vídeos nesses estados, 155 zombies
          // fecharam a entrada e o upload ficou sem matéria-prima (0,3 MB/s).
          const tentativas = job.opts.attempts ?? 1;
          if (job.attemptsMade + 1 >= tentativas) await devolveStatus(type, job.data.videoId);
        }
        throw err;
      }
    },
    { connection, concurrency, removeOnComplete: { age: 3600, count: 1000 } },
  );
  worker.on('failed', (job, err) => {
    logger.error({ job: job?.id, err: err.message, type }, 'worker failed');
  });
  worker.on('completed', (job) => {
    logger.info({ job: job.id, type }, 'job concluído');
  });
  return worker;
}
import IORedis from 'ioredis';
let redisClient: IORedis | null = null;
export function getRedis(): IORedis {
  if (!redisClient) {
    redisClient = new IORedis(config.redisUrl);
  }
  return redisClient;
}
