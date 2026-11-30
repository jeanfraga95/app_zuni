import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import { makeWorker, type JobMeta, setJobState, enqueue, trackJob, getRedis } from '../queue/queues.ts';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { q } from '../db/client.ts';
import { videoById, setVideoStatus, upsertVideo } from '../db/repos.ts';
import { downloadToTemp, probeFile, USER_AGENTS } from '../services/ffmpeg.ts';
import { join, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { getFile } from '../services/telegramApi.ts';
import { baixarDoCanal, encaminharDoCanal } from '../services/canalTelegram.ts';
import { erroDeSessao } from '../services/mtprotoSaude.ts';
import { mtprotoReadable } from '../services/mtprotoStream.ts';
import { insertTelegramFile, clearParts } from '../db/tgfiles.ts';
import { sourceHashFor, normalizeTitleForIdentity } from '../services/dedup.ts';
import { registrarFalhaDeVideo, registrarSucessoDeVideo, registrarPlaceholderDeVideo } from '../services/fonteSaude.ts';
import { folgaWaiting, liberarDownloads } from '../services/reparoIA.ts';
import { marcarHost } from '../services/afinidade.ts';

let shuttingDown = false;
process.on('SIGTERM', () => { shuttingDown = true; });
process.on('SIGINT', () => { shuttingDown = true; });

/** Espaço livre em GB no filesystem do downloadDir. */
async function freeGb(): Promise<number> {
  const { statfs } = await import('node:fs');
  const st = await new Promise<number>((resolve, reject) =>
    statfs(config.downloadDir, (err: NodeJS.ErrnoException | null, s: { bavail: number; bsize: number }) =>
      err ? reject(err) : resolve(s.bavail * s.bsize),
    ),
  );
  return st / 1024 ** 3;
}

/** Erro que devolve o vídeo para PENDING em vez de marcar FAILED. */
export class SemEspacoError extends Error {
  // Campos declarados à parte, NÃO parameter properties: o runtime é o Node 24
  // em strip-only mode, que rejeita `constructor(readonly x: T)` com
  // ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX. O `tsc --noEmit` passaria e o worker
  // quebraria no arranque.
  readonly precisaGb: number;
  readonly livreGb: number;

  constructor(precisaGb: number, livreGb: number) {
    super(`espaço insuficiente: precisa ${precisaGb.toFixed(1)}GB, livre ${livreGb.toFixed(1)}GB`);
    this.name = 'SemEspacoError';
    this.precisaGb = precisaGb;
    this.livreGb = livreGb;
  }
}

/**
 * Admissão de disco ANTES de reservar o vídeo.
 *
 * Dois defeitos corrigidos aqui:
 *
 * 1. A espera por espaço vinha DEPOIS de `setVideoStatus(DOWNLOADING)`. O vídeo
 *    ficava marcado como baixando e segurando uma vaga do pipeline sem baixar
 *    nada — foi exatamente o que travou 27 vídeos em DOWNLOADING por 7 horas.
 *
 * 2. Ao esgotar as tentativas ela apenas logava "continua aguardando" e
 *    SEGUIA para o download, escrevendo em disco cheio. Agora a espera é finita
 *    e o caller devolve o vídeo para PENDING, para ser retomado depois.
 *
 * O orçamento considera o dobro do tamanho: cada vídeo ocupa ~1x em
 * data/tmp e ~1x nas partes depois do fatiamento.
 */
/**
 * Bytes JÁ comprometidos por vídeos que estão no pipeline (arquivo baixado e/ou
 * partes em disco). O `freeGb()` sozinho não basta: o download é admitido vendo
 * o disco livre do momento, e N downloads grandes admitidos juntos escrevem muito
 * mais do que o previsto — foi assim que 3 downloads de ~4 GB encheram os 45 GB e
 * o corte por ENOSPC deixou partes parciais (a origem dos vídeos que não
 * reproduziam). Aqui descontamos o que já está em trânsito ANTES de admitir mais.
 */
async function dirGb(dir: string): Promise<number> {
  const entradas = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const e of entradas) {
    if (!e.isFile()) continue;
    total += await stat(join(e.parentPath, e.name)).then((s) => s.size).catch(() => 0);
  }
  return total / 1024 ** 3;
}

let espacoCache: { em: number; gb: number } = { em: 0, gb: 0 };

/**
 * Bytes que os vídeos em trânsito AINDA VÃO escrever — é o que o orçamento
 * desconta do disco livre antes de admitir mais um download.
 *
 * Duas armadilhas que já separaram a fila inteira, e as duas estão aqui:
 *
 *  1. CONTAR O MESMO BYTE DUAS VEZES. `livre` vem do `df`, que já desconta o
 *     que está escrito. Reservar o tamanho INTEIRO do vídeo por cima disso
 *     faz o disponível encolher duas vezes a cada byte baixado — com 13 GB em
 *     disco e 14 GB livres virava "1 GB disponível" e nenhum download passava
 *     no orçamento, mesmo estando tudo saudável. Aqui a reserva é só o que
 *     FALTA escrever.
 *
 *  2. RESERVAR ARQUIVO QUE NÃO EXISTE. Status no banco é palpite: um download
 *     morto deixa `DOWNLOADING` para trás sem arquivo nenhum, e a reserva
 *     virava dívida. O corte de 30 minutos NÃO resolveu isso: o worker reinicia,
 *     reexecuta o mesmo job e `setVideoStatus('DOWNLOADING')` renova o
 *     `updated_at`, então o fantasma se mantém "recente" para sempre. Medido:
 *     29 vídeos presos em DOWNLOADING somavam 59 GB de reserva numa máquina com
 *     21 GB LIVRES — a reserva (65 GB) passou o disco (45 GB) e NENHUM download
 *     passou mais, enquanto o `tmp` estava vazio (4 KB). Deadlock total.
 *
 *     A prova real de que um download vai ocupar espaço é o ARQUIVO em `tmp`
 *     (o ffmpeg escreve nele continuamente). `DOWNLOADING` sem arquivo não
 *     reserva nada; `DOWNLOADED`/`PROCESSING` têm o arquivo inteiro em `tmp`;
 *     `PROCESSED`/`UPLOADING` têm as partes em `parts`. Tudo isso já está no
 *     `df` — o que se reserva é o que falta escrever.
 */
async function espacoReservadoGb(): Promise<number> {
  const agora = Date.now();
  if (agora - espacoCache.em < 15_000) return espacoCache.gb;

  // 1) vídeos em DOWNLOADING que REALMENTE têm arquivo em tmp (download vivo).
  //    `LOWER(slug)` porque o ffmpeg grava `<slug>.mp4` como o slug do banco,
  //    que já é minúsculo — comparar direto evita surpresa com caixa.
  const ativos = await q<{ slug: string; size_bytes: string }>(
    `SELECT slug, size_bytes FROM videos WHERE status = 'DOWNLOADING'`,
  );
  let vivosGb = 0;
  const slugsVivos = new Set<string>();
  for (const v of ativos.rows) {
    if (existsSync(join(config.downloadDir, `${v.slug}.mp4`))) {
      vivosGb += Number(v.size_bytes ?? 0) / 1024 ** 3;
      slugsVivos.add(v.slug);
    }
  }

  // 2) o resto do pipeline, que já tem arquivo/partes no disco.
  const r = await q<{ s: string }>(
    `SELECT COALESCE(sum(size_bytes),0)::bigint AS s
       FROM videos
      WHERE status IN ('DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
        AND updated_at > now() - interval '30 minutes'`,
  );
  const esperado = vivosGb + Number(r.rows[0]?.s ?? 0) / 1024 ** 3;

  const [tmp, partes] = await Promise.all([dirGb(config.downloadDir), dirGb(config.storagePartsDir)]);
  espacoCache = { em: agora, gb: Math.max(0, esperado - (tmp + partes)) };
  return espacoCache.gb;
}

async function waitForFreeSpace(necessarioGb: number): Promise<void> {
  const precisa = necessarioGb + config.minFreeGb;
  for (let attempt = 0; attempt < 30; attempt++) {
    const livre = await freeGb();
    // desconta o que os vídeos em trânsito ainda vão ocupar: superestimar aqui só
    // atrasa o download, subestimar enche o disco e corrompe o vídeo
    const reservado = await espacoReservadoGb();
    const disponivel = livre - reservado;
    if (disponivel >= precisa) return;
    if (shuttingDown) throw new Error('shutdown durante espera de espaço livre');
    if (attempt % 6 === 0) {
      logger.warn(
        { livreGb: livre.toFixed(1), reservadoGb: reservado.toFixed(1), precisaGb: precisa.toFixed(1), minGb: config.minFreeGb, video: necessarioGb.toFixed(1) },
        'sem espaço para este vídeo; aguardando o upload liberar o disco',
      );
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new SemEspacoError(necessarioGb, await freeGb());
}


/** Vídeos já fatiados aguardando upload: seus arquivos JÁ ocupam o disco. */
async function countWaitingUpload(): Promise<number> {
  const { q } = await import('../db/client.ts');
  const r = await q<{ n: number }>(
    `SELECT count(*)::int n FROM videos WHERE status IN ('PROCESSED','UPLOADING')`,
  );
  return r.rows[0]?.n ?? 0;
}

/** Tentativas seguidas travadas no portão antes de conceder folga automática. */
const TRAVA_FOLGA_TENTATIVAS = 45; // ~90 s (uma tentativa a cada 2 s)
let travadoPorFolga = 0;

/**
 * Limita quantos vídeos ficam em trânsito no pipeline ao mesmo tempo.
 *
 * Sem isso o download (rápido) enfileira dezenas de vídeos já fatiados enquanto o
 * upload (lento) ainda não enviou nenhum: o disco lota com PROCESSED à espera.
 * Cada vídeo em trânsito consome tmp (~1x) + partes (~1x) até ser apagado.
 */
async function waitForPipelineSlot(): Promise<void> {
  const { queues } = await import('../queue/queues.ts');
  // Um vídeo em trânsito ocupa tmp (~1x) + partes (~1x) até ser apagado, e a
  // média recente é 1,84 GB (p90 2,16; alguns de 5,5 GB). Com 45 GB de disco,
  // cache do bot-api (teto 8 GB) e ~4 GB de sistema sobra ~30 GB utilizáveis:
  // ~8 vídeos médios cabem, e é por isso que 12 já esbarrava na proteção de
  // espaço e o download ficava parado esperando. O portão é só a PRIMEIRA
  // barreira: `waitForFreeSpace` (medido no disco real, com reserva do que os
  // downloads em andamento ainda vão escrever) continua sendo quem protege de
  // verdade — então afrouxar aqui não estoura disco, só permite que o portão
  // não seja o gargalo.
  const max = config.maxInFlightVideos;
  for (let attempt = 0; attempt < 3600; attempt++) {
    // Conta trabalho REALMENTE em execução (jobs active), não linhas do banco.
    // Status no banco pode ficar preso (ex.: worker caiu no meio) e, se fosse
    // usado aqui, travaria o pipeline para sempre sem ninguém conseguir baixar.
    const [dl, pr, up] = await Promise.all([
      queues.DOWNLOAD.getActiveCount(),
      queues.PROCESS.getActiveCount(),
      queues.UPLOAD.getActiveCount(),
    ]);
    // Jobs ativos sozinhos NÃO bastam: vídeo que terminou o processamento não é
    // mais job ativo, mas os arquivos dele continuam no disco. Era por isso que o
    // disco enchia de novo mesmo com MAX_IN_FLIGHT_VIDEOS baixo.
    const waiting = up > 0 ? await countWaitingUpload() : 0;
    const n = dl + pr + up;
    // Folga concedida pelo reparo automático (reparoIA): no deadlock de série o
    // backlog de PROCESSED nunca cai sozinho (o portão de ordem depende de
    // episódios que só saem baixando), então o portão é afrouxado por alguns
    // minutos para o episódio que destrava a série poder baixar.
    const folga = folgaWaiting();
    if (n < max + folga && waiting <= config.maxWaitingUpload + folga) {
      travadoPorFolga = 0;
      return;
    }
    if (shuttingDown) throw new Error('shutdown durante espera de vaga no pipeline');
    if (attempt % 30 === 0) {
      logger.info({ dl, pr, up, max, waiting, limiteFila: config.maxWaitingUpload }, 'pipeline cheio; aguardando vaga antes de baixar');
    }
    // Autorliberação do portão: se o backlog de prontos não cai por ~2 min, quase
    // sempre é o portão de ORDEM das séries segurando os uploads (os episódios
    // prontos esperam um anterior que está PENDING — e ele só baixa quando este
    // portão abrir). Sem isto o sistema entrava em círculo fechado medido em
    // produção: 39 prontos parados > MAX_WAITING_UPLOAD travava o download, e os
    // anteriores que destravariam os uploads nunca saíam do PENDING. A folga é a
    // mesma que o reparoIA concede, só que automática e imediata; o disco continua
    // protegido pela checagem independente de espaço livre.
    if (waiting > config.maxWaitingUpload && ++travadoPorFolga >= TRAVA_FOLGA_TENTATIVAS) {
      const excesso = waiting - config.maxWaitingUpload;
      liberarDownloads(15, Math.min(excesso + 10, 60));
      travadoPorFolga = 0;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`pipeline não liberou vaga após espera (max=${max})`);
}

/**
 * DOWNLOAD: baixa a URL do m3u_item (ou source_url do vídeo) para
 * data/tmp/<slug>.mp4 e agenda o PROCESS.
 *
 * O video é criado na etapa IMPORT (m3u import). Este worker só baixa.
 */
/**
 * O vídeo já tem TODAS as partes no Telegram?
 *
 * Critério: existe pelo menos uma parte e todas as linhas da tabela de partes
 * estão UPLOADED com conteúdo servível. Parte de canal (encaminhada ao storage)
 * tem `file_id` vazio mas `bot = 'mtproto'` — é servível do mesmo jeito, senão o
 * forward seria refeito a cada tentativa.
 */
export async function jaEstaNoTelegram(videoId: number): Promise<boolean> {
  try {
    const { q } = await import('../db/client.ts');
    const { rows } = await q<{ total: number; mn: number | null; mx: number | null; ok: number; tem_last: boolean }>(
      `SELECT count(*)::int AS total,
              min(part_no)::int AS mn,
              max(part_no)::int AS mx,
              count(*) FILTER (WHERE status = 'UPLOADED' AND (file_id <> '' OR bot = 'mtproto'))::int AS ok,
              COALESCE(bool_or(is_last), false) AS tem_last
         FROM telegram_files WHERE video_id = $1`,
      [videoId],
    );
    const r = rows[0];
    if (!r || r.total === 0 || r.mn === null || r.mx === null) return false;
    // "Inteiro" exige a SEQUÊNCIA COMPLETA 0..N, a marcação is_last na última e
    // todas as partes servíveis. A checagem antiga só olhava as linhas EXISTENTES:
    // um vídeo >2 GB cuja cauda subiu e cujo resto falhou ficava "COMPLETED" só
    // com a última parte — o player pedia a parte 0, não achava e travava.
    return r.mn === 0 && r.total === r.mx - r.mn + 1 && r.total === r.ok && r.tem_last === true;
  } catch {
    return false;
  }
}

/**
 * Confere que a mensagem no storage REALMENTE transmite pelo MTProto.
 *
 * Sem esta checagem, um encaminhamento que "deu certo" mas cuja mensagem não é
 * legível (documento protegido, mensagem some, DC errado) ficaria marcado
 * COMPLETED e o player receberia 404/stream vazio — foi o que aconteceu com um
 * vídeo. Aqui só liberamos o COMPLETED quando os primeiros bytes saem.
 */
/**
 * O erro é de SESSÃO MTProto (a conta precisa entrar de novo), não do vídeo?
 *
 * Aconteceu na prática: a mesma sessão usada em duas VPS fez o Telegram derrubar
 * as duas (AUTH_KEY_DUPLICATED). Marcar centenas de vídeos como FAILED por causa
 * disso seria pior que esperar — então o job volta para a fila com atraso.
 * A detecção vive em `services/mtprotoSaude.ts` (junto com o teto de tempo das
 * operações), para valer também para o streaming e o download paralelo.
 */

/**
 * Devolve o job para a fila e tira o vídeo de DOWNLOADING.
 *
 * O vídeo ficava marcado como DOWNLOADING enquanto o job esperava em `delayed`
 * (10 min por tentativa): o banco mostrava 68 vídeos "baixando" que não estavam
 * baixando nada. PENDING reflete a verdade e o alimentador reenfileira sem
 * duplicar (o jobId é determinístico).
 */
async function devolverPorSessao(job: Job<JobMeta>, videoId: number, motivo: string, esperaMs = 10 * 60_000): Promise<never> {
  await setVideoStatus(videoId, 'PENDING').catch(() => undefined);
  await job.moveToDelayed(Date.now() + esperaMs, job.token!);
  throw new DelayedError(motivo);
}

async function verificarParteTransmite(chatId: number, messageId: number, size: number): Promise<void> {
  const quer = Math.min(16, size);
  let lidos = 0;
  for await (const ch of mtprotoReadable(chatId, messageId, size, 0, quer - 1)) {
    lidos += (ch as Buffer).length;
  }
  if (lidos < quer) throw new Error(`parte encaminhada não transmite (leu ${lidos}/${quer} bytes)`);
}

export async function downloadJob(job: Job<JobMeta>): Promise<string> {
  const { videoId, m3uItemId } = job.data;

  if (!videoId) throw new Error('download sem videoId');

  const video = await videoById(videoId);
  if (!video) throw new Error(`vídeo ${videoId} não existe`);

  // Guarda de quarentena/falha terminal: um job que sobreviveu à remoção da
  // fila não pode reverter o FAILED (duplicatas já prontas rodavam até o
  // COMPLETED por cima da quarentena). Antes de jaEstaNoTelegram, que marcaria
  // COMPLETED por cima.
  if (video.status === 'FAILED') {
    logger.warn({ videoId, slug: video.slug ?? null }, 'job ignorado: vídeo FAILED (quarentena ou falha terminal)');
    return 'vídeo FAILED';
  }

  // Qual URL usar: a do job (escolhida pelo alimentador, já respeitando a
  // playlist priorizada) ou a do banco (fallback de uma tentativa anterior).
  // Nenhuma das duas pode ser cegamente preferida: um job ANTIGO pode carregar
  // aranha.vip enquanto o banco já tem a cópia zjo.lat, e vice-versa. Se uma
  // está num host suspenso e a outra não, fica com a saudável.
  const urlDoJob = typeof job.data.url === 'string' && job.data.url ? job.data.url : null;
  const urlDoBanco = video.source_url;
  let url = urlDoJob ?? urlDoBanco;
  if (urlDoJob && urlDoBanco && urlDoJob !== urlDoBanco) {
    try {
      const downKeys = await getRedis().keys('fonte:down:*');
      const hostsCaidos = downKeys.map((k) => k.slice('fonte:down:'.length));
      const caido = (u: string): boolean => hostsCaidos.some((h) => h && u.includes(h));
      if (caido(urlDoJob) && !caido(urlDoBanco)) url = urlDoBanco;
    } catch {
      /* sem Redis agora: mantém a URL do job */
    }
  }
  if (!url) throw new Error(`vídeo ${videoId} sem source_url`);
  if (url !== urlDoJob) {
    // O job antigo apontava para host caído; atualiza o job para a cópia
    // saudável e o banco para refletir o que está sendo baixado agora.
    await job.updateData({ ...job.data, url }).catch(() => undefined);
  }
  if (video.source_url !== url) {
    await q(`UPDATE videos SET source_url = $1, updated_at = now() WHERE id = $2`, [url, videoId]).catch(
      () => undefined,
    );
  }

  // Afinidade: grava que ESTA VPS é a dona (tem/terá os arquivos locais), para a
  // recuperação reenfileirar PROCESS/UPLOAD carimbados para cá.
  await marcarHost(videoId, config.workerHost);

  // Guarda: se o vídeo já está INTEIRO no Telegram, não rebaixa 3 GB para nada.
  // Antes de reservar vaga e checar disco: não consome espaço, então sai cedo.
  if (await jaEstaNoTelegram(videoId)) {
    await setVideoStatus(videoId, 'COMPLETED');
    logger.info({ videoId, slug: video.slug ?? null }, 'vídeo já está inteiro no Telegram; pulando download');
    return 'já está no Telegram';
  }

  // ── Canal do Telegram: ENCAMINHA ao storage, NÃO baixa ─────────────────────
  // O arquivo já está nos servidores do Telegram. Baixar para a VPS e reenviar
  // move os mesmos bytes duas vezes e ocupa o disco. O forward é uma cópia
  // server-side instantânea: gravamos uma única "parte" apontando para a
  // mensagem nova (chat_id + message_id) e o streamer lê direto do DC via
  // MTProto — sem disco, sem PROCESS, sem UPLOAD. Por não usar disco nem vaga
  // de pipeline, sai ANTES dessas esperas.
  if (url.startsWith('tgchan:')) {
    const [, usuario, msgId] = url.split(':');
    if (config.semMtProto) {
      // Esta VPS não roda a conta MTProto (só a principal tem a sessão do
      // usuário). Encaminhar/baixar daqui usaria a MESMA chave de sessão da
      // principal e o Telegram derruba as duas (AUTH_KEY_DUPLICATED). Devolve o
      // job à fila com um atraso curto: a principal pega em seguida.
      await job.moveToDelayed(Date.now() + 15_000, job.token!);
      throw new DelayedError('sem MTProto nesta VPS: devolvendo para a VPS principal');
    }
    try {
      await setVideoStatus(videoId, 'DOWNLOADING');
      await setJobState('DOWNLOAD', videoId, 'RUNNING', { worker_id: job.data.worker });
      logger.info({ videoId, usuario, msgId }, 'encaminhando vídeo do canal para o storage');
      const enc = await encaminharDoCanal(usuario, Number(msgId));
      if (enc.size <= 0) throw new Error('mensagem encaminhada sem documento de vídeo (tamanho 0)');
      // GARANTIA DE REPRODUÇÃO: só marca COMPLETED se a parte realmente
      // transmitir via MTProto. Encaminhar sem isso já deixou vídeo "pronto"
      // que dava 404 no player (parte que não lê). Lê os 16 primeiros bytes.
      await verificarParteTransmite(config.storageChat, enc.messageId, enc.size);
      const ext = (enc.fileName.match(/\.([a-z0-9]{2,4})$/i)?.[1] ?? '').toLowerCase();
      await clearParts(videoId);
      await insertTelegramFile({
        videoId,
        partNo: 0,
        chatId: config.storageChat,
        messageId: enc.messageId,
        fileId: '',
        fileUniqueId: '',
        sizeBytes: enc.size,
        offsetInVideo: 0,
        isLast: true,
        bot: 'mtproto',
      });
      await q(
        `UPDATE videos SET size_bytes = $2, container = COALESCE($3, container),
                           status = 'COMPLETED', error = NULL, updated_at = now()
           WHERE id = $1`,
        [videoId, enc.size, ext || null],
      );
      logger.info(
        { videoId, messageId: enc.messageId, tamanho: enc.size, arquivo: enc.fileName },
        'vídeo do canal encaminhado ao storage (sem download)',
      );
      return 'encaminhado ao storage';
    } catch (e) {
      // Sessão MTProto caiu: NÃO é do vídeo e nem adianta tentar o download pela
      // mesma conta. Devolve o job para a fila e libera a vaga do pipeline.
      if (erroDeSessao(e)) {
        logger.warn({ videoId, usuario, msgId, err: (e as Error).message }, 'sessão MTProto fora do ar; devolvendo o job');
        await devolverPorSessao(job, videoId, 'sessão MTProto indisponível');
      }
      // Sem permissão de forward (canal com conteúdo protegido), flood longo ou
      // mensagem apagada: cai no download normal logo abaixo em vez de falhar.
      logger.warn(
        { videoId, usuario, msgId, err: (e as Error).message },
        'forward do canal falhou; usando download como reserva',
      );
    }
  }

  // ESPAÇO PRIMEIRO. Size do catálogo é desconhecido para parte dos vídeos; nesse
  // caso usa uma reserva que cabe o pior caso comum (filme ~1,5 GB).
  const precisaGb = Number(video.size_bytes ?? 0) > 0 ? Number(video.size_bytes) / 1024 ** 3 : 2;
  await waitForFreeSpace(precisaGb);

  // Só agora reserva a vaga do pipeline e marca como baixando. Antes disso o
  // vídeo ficava preso em DOWNLOADING segurando um slot sem baixar nada.
  await waitForPipelineSlot();
  await setVideoStatus(videoId, 'DOWNLOADING');
  await setJobState('DOWNLOAD', videoId, 'RUNNING', { worker_id: job.data.worker });

  logger.info({ videoId, url, m3uItemId, precisaGb: precisaGb.toFixed(1) }, 'iniciando download');

  // Fonte Telegram: o usuário encaminha o MP4 para o bot, e o arquivo chega
  // com file_id. Não é URL HTTP, então vai pelo getFile e o arquivo já está no
  // disco do Local Bot API Server — é só copiar para o tmp em vez de baixar.
  if (url.startsWith('tgfile:')) {
    const fileId = url.slice('tgfile:'.length);
    const destino = join(config.downloadDir, `${video.slug}.mp4`);
    const f = await getFile(fileId);
    if (!existsSync(f.path)) throw new Error(`arquivo do Telegram não está mais no disco: ${f.path}`);
    await mkdir(dirname(destino), { recursive: true });
    await copyFile(f.path, destino);
    logger.info({ videoId, tamanho: f.size }, 'vídeo copiado do Telegram');
    await setVideoStatus(videoId, 'DOWNLOADED');
    await enqueue('PROCESS', { videoId, worker: config.workerHost });
    await trackJob('PROCESS', videoId);
    return destino;
  }

  // Fonte canal do Telegram (`tgchan:<usuario>:<mensagemId>`, link fixo). A
  // Bot API não lê canal, então resolve a mensagem pela conta MTProto na hora —
  // um arquivo por vez, para não lotear o disco (o canal pode somar dezenas de GB).
  if (url.startsWith('tgchan:')) {
    const [, usuario, msgId] = url.split(':');
    const destino = join(config.downloadDir, `${video.slug}.mp4`);
    await mkdir(dirname(destino), { recursive: true });
    let tamanho: number;
    try {
      tamanho = await baixarDoCanal(usuario, Number(msgId), destino);
    } catch (e) {
      if (erroDeSessao(e)) {
        await devolverPorSessao(job, videoId, 'sessão MTProto indisponível: nova tentativa em 10 min');
      }
      throw e;
    }
    logger.info({ videoId, usuario, msgId, tamanho }, 'vídeo baixado do canal via MTProto');
    await setVideoStatus(videoId, 'DOWNLOADED');
    await enqueue('PROCESS', { videoId, worker: config.workerHost });
    await trackJob('PROCESS', videoId);
    return destino;
  }

  const file = await downloadToTemp(
    url,
    config.downloadDir,
    video.slug,
    USER_AGENTS[job.attemptsMade % USER_AGENTS.length],
    // Heartbeat: o vigia de jobs travados lê este progresso e NÃO mata um
    // download que está crescendo (filme de 2-3 GB leva >10 min de verdade).
    (bytes) => {
      void job.updateProgress({ bytes, at: Date.now() }).catch(() => undefined);
    },
  )
    .catch(async (e) => {
      // falha (ex.: disco cheio / provedor): remove o parcial DESTE job para não
      // ocupar espaço nem deixar lixo no tmp.
      //
      // Era `if (f.includes(slug)) unlink(...)`: isso apagava QUALQUER arquivo do
      // vídeo, inclusive o que um job PARALELO do mesmo slug acabou de baixar
      // inteiro. O job irmão então morria no `stat` com ENOENT e o download de
      // 2 GB ia para o lixo (visto de 10 a 18 vezes por hora). O parcial deste
      // job é sempre `${slug}.mp4` (o destino é determinístico no ffmpeg).
      const { unlink } = await import('node:fs/promises');
      await unlink(join(config.downloadDir, `${video.slug}.mp4`)).catch(() => undefined);
      throw e;
    });

  // Valida que o arquivo baixado é um vídeo real (provedores Xtream retornam
  // placeholders curtos como "método não autorizado" para acesso negado).
  let badReason: string | null = null;
  try {
    const probe = await probeFile(file);
    if (!probe.codec) badReason = 'sem stream de vídeo (provável erro do provedor)';
    else if (probe.durationS > 0 && probe.durationS < config.minVideoDuration) {
      badReason = `duração ${probe.durationS}s abaixo do mínimo (${config.minVideoDuration}s)`;
    }
  } catch (e) {
    badReason = `arquivo inválido para ffprobe: ${(e as Error).message}`;
  }
  // O arquivo pode desaparecer entre o fim do ffmpeg e este stat (sweeper de
  // tmp, ou o próprio job irmão). Sem o catch, o job MORRIA com
  // "ENOENT ... stat" e o download inteiro se perdia — com 429/retry isso
  // acontecia de 10 a 18 vezes por hora. Sem tamanho não há como dividir em
  // partes, então a ausência vira uma falha LIMPA e re-tentável.
  const size = await (await import('node:fs/promises')).stat(file)
    .then((s) => s.size)
    .catch(() => 0);
  if (size === 0 && !badReason) {
    logger.warn({ videoId, url, file }, 'arquivo sumiu antes da validação; re-tentando');
    await setVideoStatus(videoId, 'PENDING');
    await setJobState('DOWNLOAD', videoId, 'RETRY', { error: 'arquivo ausente apos download' });
    throw new Error('arquivo ausente apos download');
  }

  if (badReason) {
    await registrarPlaceholderDeVideo(videoId, url, badReason);
    await q(`UPDATE m3u_items SET status = 'FAILED' WHERE id = $1`, [m3uItemId]).catch(() => undefined);
    await setVideoStatus(videoId, 'FAILED');
    await setJobState('DOWNLOAD', videoId, 'FAILED', { error: badReason });
    await (await import('node:fs/promises')).unlink(file).catch(() => undefined);
    logger.warn({ videoId, url, reason: badReason, size }, 'download rejeitado (placeholder/erro)');
    return file;
  }

  // marca o item M3U como processado
  if (m3uItemId) {
    await q(`UPDATE m3u_items SET status = 'DONE' WHERE id = $1`, [m3uItemId]).catch(() => undefined);
  }

  await setVideoStatus(videoId, 'DOWNLOADED');
  // Zera o contador de tentativas finais: se este arquivo for rebaixado depois
  // (disco cheio, reparo), ele recomeça com o crédito cheio.
  await q(`UPDATE videos SET attempts = 0 WHERE id = $1 AND attempts <> 0`, [videoId]).catch(() => undefined);
  await enqueue('PROCESS', { videoId, worker: config.workerHost });
  await trackJob('PROCESS', videoId);
  logger.info({ videoId, size: await size }, 'download concluído');

  // limpa o hash para permitir re-download caso o process falhe
  return file;
}


async function tentarUrlAlternativa(videoId: number, urlAtual?: string): Promise<string | null> {
  // Busca em OUTRAS listas M3U uma URL para o mesmo filme (raw_name parecido),
  // preferindo hosts saudáveis e pulando URLs já tentadas (evita ping-pong
  // entre duas fontes que falham a mesma cópia). Guarda o histórico em Redis
  // para o vídeo não alternar para sempre entre dois endpoints ruins.
  try {
    const video = await videoById(videoId);
    if (!video?.title) return null;
    const redis = getRedis();
    const ch = `fallback:tried:${videoId}`;
    if (urlAtual) await redis.sadd(ch, urlAtual);
    const tried = await redis.smembers(ch);
    if (tried.length > 8) return null;
    const downKeys = await redis.keys('fonte:down:*');
    const downHosts = new Set(downKeys.map((k) => k.slice('fonte:down:'.length)));
    const base = video.title
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\([^\)]*\)/g, '')
      .replace(/\b(S\d{1,2}E\d{1,2}|EP?\d+)\b/gi, ' ')
      .replace(/[-_:.,'’"`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (base.length < 3) return null;
    const alvo = `%${base.slice(0, 25)}%`;
    const r = await q<{ url: string }>(
      `SELECT mi.url
         FROM m3u_items mi
         JOIN m3u_sources s ON s.id = mi.source_id AND s.active = true
        WHERE translate(lower(mi.raw_name), '-_.,', '    ') LIKE $1
          AND mi.url <> ALL($2::text[])
          AND mi.status IN ('QUEUED','DUP','DONE')
        ORDER BY CASE WHEN lower(mi.url) LIKE '%cdnbrasil%' THEN 0 ELSE 1 END, mi.id
        LIMIT 10`,
      [alvo, tried.length ? tried : ['\0']],
    );
    for (const row of r.rows) {
      const m = /^https?:\/\/([^\/]+)/i.exec(row.url);
      const host = m?.[1]?.split(':')[0] ?? '';
      if (!host || downHosts.has(host)) continue;
      await redis.sadd(ch, row.url);
      return row.url;
    }
    return null;
  } catch {
    return null;
  }
}

export function startDownloadWorker(name: string): ReturnType<typeof makeWorker> {
  return makeWorker('DOWNLOAD', async (job) => {
    const videoId = Number(job.data.videoId);
    try {
      await downloadJob(job);
      // Fonte respondeu: zera o contador e, se estava decretada caída,
      // encerra a suspensão da fila e avisa que voltou.
      await registrarSucessoDeVideo(videoId, job.data.url);
    } catch (e) {
      // Disco cheio não é falha do vídeo: volta para PENDING e reagenda.
      // Marcar FAILED aqui punia o vídeo por um problema de capacidade da VPS.
      if (e instanceof SemEspacoError) {
        await setVideoStatus(videoId, 'PENDING').catch(() => undefined);
        logger.warn({ videoId, erro: e.message }, 'download adiado por falta de espaço; voltando para PENDING');
        // Padrão BullMQ v5: moveToDelayed + DelayedError. Devolver aqui sem
        // mover marcaria o job como concluído no makeWorker, e o vídeo sumiria
        // da fila sem nunca ter sido baixado.
        await job.moveToDelayed(Date.now() + 5 * 60_000, job.token!);
        throw new DelayedError(e.message);
      }
      // Falha do download (404 da origem, conexão morta etc.): antes de contar
      // como falha da fonte, tenta outra lista M3U com o mesmo filme. Sem
      // alternativas, conta para decretar a fonte caída e tirar o lote da fila
      // — um host morto não pode encher a fila inteira falhando em loop
      // enquanto as fontes saudáveis esperam.
      const urlAtual =
        job.data.url ??
        (await q<{ source_url: string | null }>(`SELECT source_url FROM videos WHERE id = $1`, [videoId])
          .then((r) => r.rows[0]?.source_url ?? null)
          .catch(() => null));
      const alt = await tentarUrlAlternativa(videoId, urlAtual ?? undefined);
      if (alt) {
        await q(`UPDATE videos SET source_url = $1, updated_at = now() WHERE id = $2`, [alt, videoId]).catch(() => undefined);
        // Atualiza o JOB também: a próxima tentativa tem de usar a alternativa.
        await job.updateData({ ...job.data, url: alt }).catch(() => undefined);
        await setVideoStatus(videoId, 'PENDING').catch(() => undefined);
        logger.warn({ videoId, old: job.data.url, novo: alt }, 'fallback de URL alternativa aplicado; voltando para PENDING');
        await job.moveToDelayed(Date.now() + 10_000, job.token!);
        throw new DelayedError('tentando URL alternativa');
      }
      // 404/403/410 é DETERMINÍSTICO: o arquivo não existe na origem. Antes o
      // job gastava 4 tentativas do BullMQ × 3 rodadas (12 downloads) e, pior,
      // ficava no fim da fila `prioritized` (jobId lexicograficamente maior)
      // atrás dos 590 novos, segurando o vídeo em DOWNLOADING por horas.
      // Conta a tentativa no banco JÁ e, no teto, marca FAILED + discard (sem
      // retry). URLs mortas deixam de entupir a fila.
      const textoErro = `${(e as { stderr?: string }).stderr ?? ''} ${e instanceof Error ? e.message : String(e)}`;
      const morto = /\b(404|403|410)\b|not found|forbidden|gone/i.test(textoErro);
      if (morto) {
        const up = await q<{ attempts: number }>(
          `UPDATE videos SET attempts = attempts + 1, updated_at = now()
            WHERE id = $1 RETURNING attempts`,
          [videoId],
        ).catch(() => null);
        const feitas = up?.rows[0]?.attempts ?? 0;
        if (feitas >= config.downloadMaxTentativas) {
          const resumo = textoErro.trim().replace(/\s+/g, ' ').slice(0, 300);
          await q(
            `UPDATE videos SET status = 'FAILED', error = $2, updated_at = now()
              WHERE id = $1 AND status = 'DOWNLOADING'`,
            [videoId, `origem morta (${feitas}x): ${resumo}`],
          ).catch(() => undefined);
          await setJobState('DOWNLOAD', videoId, 'FAILED', { error: resumo }).catch(() => undefined);
          await registrarFalhaDeVideo(videoId, job.data.url, e);
          await job.discard();
          logger.error(
            { videoId, tentativasFinais: feitas, max: config.downloadMaxTentativas, err: resumo },
            'origem 404/403: vídeo marcado FAILED sem retry',
          );
        } else {
          logger.warn(
            { videoId, tentativa: feitas, err: textoErro.slice(0, 160) },
            'origem 404/403; tentando novamente',
          );
        }
        throw e;
      }
      // Conta para a saúde da fonte só na ÚLTIMA tentativa. Contar a cada
      // attempt multiplicava por 4 (attempts=4) e um punhado de vídeos mortos
      // (404 determinístico no CDN) derrubava a fonte inteira em minutos.
      const tentativas = job.opts.attempts ?? 1;
      if (job.attemptsMade + 1 >= tentativas) {
        await registrarFalhaDeVideo(videoId, job.data.url, e);
        // Conta a tentativa FINAL no banco. Ao atingir o teto o vídeo vira
        // FAILED e o alimentador passa para o próximo — antes ele voltava a
        // PENDING e era reenfileirado a cada 2 min para sempre, travando a
        // categoria/série inteira num punhado de URLs mortas (23/10).
        const up = await q<{ attempts: number }>(
          `UPDATE videos SET attempts = attempts + 1, updated_at = now()
            WHERE id = $1 RETURNING attempts`,
          [videoId],
        ).catch(() => null);
        const feitas = up?.rows[0]?.attempts ?? 0;
        if (feitas >= config.downloadMaxTentativas) {
          const resumo = (e instanceof Error ? e.message : String(e)).slice(0, 400);
          await q(
            `UPDATE videos SET status = 'FAILED', error = $2, updated_at = now()
              WHERE id = $1 AND status = 'DOWNLOADING'`,
            [videoId, `origem falhou ${feitas}x: ${resumo}`],
          ).catch(() => undefined);
          await setJobState('DOWNLOAD', videoId, 'FAILED', { error: resumo }).catch(() => undefined);
          logger.error(
            { videoId, tentativasFinais: feitas, max: config.downloadMaxTentativas, err: resumo },
            'vídeo marcado FAILED: origem esgotou as tentativas',
          );
        }
      }
      throw e;
    }
  }, config.workersDownload, name);
}

// re-export usado pelo import para construir um vídeo a partir do m3u
export { upsertVideo, sourceHashFor, normalizeTitleForIdentity };