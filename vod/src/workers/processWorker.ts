import type { Job } from 'bullmq';
import { makeWorker, type JobMeta, setJobState, jobProgress, filaDaVps } from '../queue/queues.ts';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { videoById, setVideoMeta, setVideoStatus } from '../db/repos.ts';
import { prepareForUpload, probeFile } from '../services/ffmpeg.ts';
import { readdir, unlink, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { enqueue, trackJob } from '../queue/queues.ts';
import { jobEhDaqui, marcarHost } from '../services/afinidade.ts';

/**
 * PROCESS: pega o mp4 baixado em data/tmp/<slug>.mp4, sonda metadados,
 * e gera os "part files" (remux faststart + split por bytes) em
 * config.storagePartsDir/<slug>/ (storage compartilhado com o container do bot-api).
 * Para vídeos <= maxPartBytes produz apenas 1 parte. Apaga o fast.mp4 intermediário.
 */
export async function processJob(job: Job<JobMeta>): Promise<{ parts: string[]; totalBytes: number; partFiles: string[] }> {
  const videoId = job.data.videoId;
  if (!videoId) throw new Error('process sem videoId');

  // Afinidade de VPS: o arquivo baixado está em data/tmp DESTA máquina. Se o job
  // vem carimbado para outra VPS, devolve à fila até a dona pegá-lo. Com as filas
  // por VPS isso só acontece em job legado/mal-carimbado; o `false` significa
  // "entreguei na fila da dona", então este worker não faz nada.
  if (!(await jobEhDaqui(job))) {
    return { parts: [], totalBytes: 0, partFiles: [] };
  }

  const video = await videoById(videoId);
  if (!video) throw new Error(`vídeo ${videoId} não existe`);
  // Mesma guarda do download: job residual não pode reverter FAILED para cima.
  if (video.status === 'FAILED') {
    logger.warn({ videoId, slug: video.slug ?? null }, 'job ignorado: vídeo FAILED (quarentena ou falha terminal)');
    return { parts: [], totalBytes: 0, partFiles: [] };
  }

  await setVideoStatus(videoId, 'PROCESSING');
  await setJobState('PROCESS', videoId, 'RUNNING', { worker_id: job.data.worker });
  const dono = typeof job.data.worker === 'string' && job.data.worker ? job.data.worker : config.workerHost;
  await marcarHost(videoId, dono);

  const input = `${config.downloadDir}/${video.slug}.mp4`;
  const outDir = join(config.storagePartsDir, video.slug);

  logger.info({ videoId, input, outDir }, 'iniciando processamento');

  // Idempotência: o PROCESS apaga o .mp4 de origem depois do split (linha 56).
  // Se o worker morre entre o split e o enqueue do UPLOAD, o status fica
  // PROCESSING e o recovery re-enfileira o PROCESS — mas a origem já não
  // existe, e o job falha com ENOENT para sempre. Se as partes já estão
  // completas no disco, o trabalho foi feito: só falta subir.
  const partesExistentes = (await readdir(outDir).catch(() => [])).filter((f) => /^part_\d+\.mp4$/.test(f)).sort();
  const origemViva = await stat(input).then(() => true).catch(() => false);
  const tamanhos = await Promise.all(
    partesExistentes.map((f) => stat(join(outDir, f)).then((s) => s.size).catch(() => 0)),
  );
  // Partes de 0 bytes NÃO valem como trabalho feito: são resto de um split
  // interrompido. Sem esta checagem o vídeo era marcado PROCESSED e ia para o
  // upload, que só получаva "file must be non-empty" em toda tentativa.
  const partesValidas = partesExistentes.filter((_, i) => tamanhos[i] > 0);
  if (!origemViva && partesValidas.length > 0) {
    const totalBytes = tamanhos.reduce((a, b) => a + b, 0);
    await setVideoStatus(videoId, 'PROCESSED');
    await enqueue('UPLOAD', { videoId, worker: job.data.worker ?? config.workerHost });
    await trackJob('UPLOAD', videoId);
    logger.info({ videoId, parts: partesValidas.length, totalBytes }, 'processamento já concluído antes; seguindo para upload');
    return { parts: partesValidas.map((f) => join(outDir, f)), totalBytes, partFiles: partesValidas };
  }
  if (!origemViva) {
    // Só sobraram partes vazias (ou nada): descarta e volta para PENDING.
    if (partesExistentes.length > 0) {
      await Promise.all(partesExistentes.map((f) => rm(join(outDir, f), { force: true }).catch(() => undefined)));
      logger.warn({ videoId, vazias: partesExistentes.length }, 'partes vazias descartadas; voltando para PENDING');
    }
    logger.warn({ videoId, input, outDir }, 'origem e partes ausentes; voltando a PENDING e re-enfileirando download');
    await setVideoStatus(videoId, 'PENDING');
    await enqueue('DOWNLOAD', { videoId });
    await trackJob('DOWNLOAD', videoId);
    return { parts: [], totalBytes: 0, partFiles: [] };
  }

  const res = await prepareForUpload(input, outDir, config.maxPartBytes);

  // sonda a parte 0 (única que carrega o moov) para extrair metadados
  let probe = null;
  try {
    probe = await probeFile(res.parts[0]);
  } catch (e) {
    logger.warn({ err: (e as Error).message, videoId }, 'falha ao sondar parte 0; segue sem probe');
  }

  await setVideoMeta(videoId, {
    sizeBytes: res.totalBytes,
    durationS: probe?.durationS ?? undefined,
    container: res.container,
    codec: probe?.codec ?? undefined,
  });

  await jobProgress('PROCESS', videoId, 50);

  const fsMod = await import('node:fs/promises');
  const partFiles = (await readdir(outDir)).filter((f) => /^part_\d+\.mp4$/.test(f)).sort();
  if (!partFiles.length) throw new Error(`nenhuma parte gerada em ${outDir}`);

  // remove o input baixado (já consumido pelo remux/split)
  try {
    await unlink(input);
  } catch (e) {
    logger.warn({ err: (e as Error).message, videoId }, 'não pude remover input após split');
  }

  await setVideoStatus(videoId, 'PROCESSED');
  await enqueue('UPLOAD', { videoId, worker: job.data.worker ?? config.workerHost });
  await trackJob('UPLOAD', videoId);
  logger.info({ videoId, totalBytes: res.totalBytes, parts: partFiles.length }, 'processamento concluído');
  return { parts: res.parts, totalBytes: res.totalBytes, partFiles };
}

export function startProcessWorker(name: string): ReturnType<typeof makeWorker> {
  // Cada VPS consome SÓ a própria fila de PROCESS: o arquivo de entrada está no
  // disco local dela. A fila compartilhada não é consumida (só migração legada).
  return makeWorker(
    'PROCESS',
    (job) => processJob(job).then(() => undefined),
    config.workersProcess,
    name,
    filaDaVps('process', config.workerHost).name,
  );
}