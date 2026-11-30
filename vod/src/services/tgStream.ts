import { createReadStream, existsSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { join } from 'node:path';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { botDoVideo } from './telegramApi.ts';
import { mtprotoReadable, warmMtproto, preaquecerParte, mtprotoDegradado } from './mtprotoStream.ts';
import { q } from '../db/client.ts';
import { sessaoMorta } from './mtprotoSaude.ts';

/**
 * Streaming dos vídeos cujas partes já foram enviadas ao Telegram e apagadas da VPS.
 *
 * Estratégia (igual ao jaetv): o player lê bytes direto do CDN do Telegram.
 * Para cada byte-range pedido:
 *   1. resolvemos o file_path da parte (getFile) — só o caminho, sem baixar nada;
 *   2. pedimos ao CDN apenas os bytes necessários (HTTP Range);
 *   3. encadeamos as respostas em um stream contíguo.
 *
 * Importante: a API OFICIAL só devolve file_path no getFile para arquivos de até
 * 20 MB — por isso partes acima disso NÃO podem depender só do cdn_path. Elas são
 * servidas por: (1) a cópia local (`local_path`) gravada enquanto o vídeo está na
 * VPS, e (2) MTProto direto do DC pelo `message_id` da parte, que não tem limite
 * de tamanho. O getFile oficial é apenas o último recurso. Ver streamRemoteRange.
 */

const CACHE_FILE = join(config.downloadDir, '..', 'cache', 'tg-file-path-cache.json');
const OFFICIAL_API = 'https://api.telegram.org';
const CDN_LIMIT = 20 * 1024 * 1024;

/**
 * Caminho em DISCO da parte no servidor Bot API local.
 *
 * O servidor Bot API local (TELEGRAM_LOCAL=1) aceita arquivos grandes e o
 * getFile dele devolve o caminho real ("/data/<bot>/documents/file_N"), que o
 * host monta em BOT_API_DATA_HOST. Ler direto do disco é o melhor fallback
 * quando o MTProto não consegue servir (sessão morta, erro do DC): não usa
 * rede, não passa pelo CDN e não tem o limite de 20 MB do getFile oficial.
 *
 * Só devolve algo se o arquivo JÁ estiver em disco — nunca força o servidor a
 * baixar do Telegram (era o que enchia o disco de 3,5 GB de partes).
 */
async function caminhoDiscoLocal(fileId: string, token?: string): Promise<string | null> {
  // Sem servidor local configurado (BOT_API_URL aponta para a API pública) não
  // há cópia em disco — nada a fazer.
  if (config.botApiUrl === OFFICIAL_API) return null;
  try {
    const r = await fetch(
      `${config.botApiUrl}/bot${token || config.botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    const j = (await r.json()) as { ok?: boolean; result?: { file_path?: string } };
    const fp = j.result?.file_path;
    if (!j.ok || !fp) return null;
    // "/data/<bot>/documents/file_N" -> "<host>/<bot>/documents/file_N"
    const rel = fp.replace(/^\/data\/?/, '');
    const hostPath = join(config.botApiDataHost, rel);
    return existsSync(hostPath) ? hostPath : null;
  } catch {
    return null;
  }
}

/** file_id -> origem do arquivo no Telegram. */
type Origin = { cdnPath?: string; localPath?: string; token?: string };
const cache = new Map<string, Origin>();
let loaded = false;
let dirty = false;
let saving: Promise<void> | null = null;

async function loadCache(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(await readFile(CACHE_FILE, 'utf8')) as Record<string, Origin | string>;
    for (const [k, v] of Object.entries(raw)) {
      // formato antigo: só o caminho local
      cache.set(k, typeof v === 'string' ? { localPath: v } : v);
    }
    logger.info({ entradas: cache.size }, 'cache de origem das partes carregado');
  } catch {
    /* sem cache ainda */
  }
}

async function persist(): Promise<void> {
  if (saving) return saving;
  saving = (async () => {
    dirty = false;
    try {
      await writeFile(`${CACHE_FILE}.tmp`, JSON.stringify(Object.fromEntries(cache)));
      await rename(`${CACHE_FILE}.tmp`, CACHE_FILE);
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'falha ao salvar cache de origem');
    }
  })();
  await saving;
  saving = null;
}

function remember(fileId: string, o: Origin): void {
  cache.set(fileId, o);
  dirty = true;
  void persist();
}

export interface PartMeta {
  part_no: number;
  file_id: string;
  size: number;
  offsetInVideo: number;
  /** Caminho em disco gravado no upload. Evita o getFile (176 s sob carga). */
  local_path?: string | null;
  /** Token do bot dono do arquivo: o outro devolve 404 no getFile/CDN. */
  token?: string;
  /** Caminho no CDN oficial, resolvido uma vez e guardado no banco. */
  cdn_path?: string | null;
  video_id?: number;
  /** Parte servida pela API MTProto (conta de usuario), sem bot/CDN/20 MB. */
  mtproto?: { chatId: number; messageId: number } | null;
}

export interface RemoteVideo {
  size: number;
  parts: PartMeta[];
}

/** Metadados das partes enviadas, sem baixar nada. */
export async function remoteVideoParts(slug: string): Promise<RemoteVideo | null> {
  const rows = (
    await q<{ part_no: number; file_id: string; size_bytes: number; offset_in_video: number; local_path: string | null; cdn_path: string | null; bot: string | null; video_id: number; chat_id: number; message_id: number | null }>(
      `SELECT t.part_no, t.file_id, t.size_bytes, t.offset_in_video, t.local_path, t.cdn_path, t.bot, t.chat_id, t.message_id, v.id AS video_id
         FROM telegram_files t JOIN videos v ON v.id = t.video_id
        WHERE v.slug = $1 AND t.status = 'UPLOADED'
          AND (t.file_id <> '' OR t.bot = 'mtproto')
        ORDER BY t.part_no`,
      [slug],
    )
  ).rows;
  if (!rows.length) return null;
  const parts: PartMeta[] = rows.map((r) => {
    const mt = r.message_id != null ? { chatId: Number(r.chat_id), messageId: Number(r.message_id) } : null;
    // Se a sessão MTProto já está inválida, nunca forçar o caminho MTProto na
    // reprodução — cai direto para CDN/local (ou falha de forma limpa).
    if (mt && sessaoMorta()) {
      return {
        part_no: r.part_no,
        file_id: r.file_id,
        size: Number(r.size_bytes ?? 0),
        offsetInVideo: Number(r.offset_in_video ?? 0),
        local_path: r.local_path ?? null,
        token: config.bots.find((b) => b.nome === r.bot)?.token ?? config.botToken,
        cdn_path: r.cdn_path ?? null,
        video_id: r.video_id,
        mtproto: null,
      };
    }
    return {
      part_no: r.part_no,
      file_id: r.file_id,
      size: Number(r.size_bytes ?? 0),
      offsetInVideo: Number(r.offset_in_video ?? 0),
      local_path: r.local_path ?? null,
      token: config.bots.find((b) => b.nome === r.bot)?.token ?? config.botToken,
      cdn_path: r.cdn_path ?? null,
      video_id: r.video_id,
      mtproto: mt,
    };
  });
  return { size: parts.reduce((s, p) => s + p.size, 0), parts };
}

/** Quantas partes MTProto aquecer no início (resto resolve sob demanda). */
const MTPROTO_WARM_MAX = 2;

/**
 * Janela do "facilitador": cada vídeo é aquecido no máximo 1x a cada 2 min.
 *
 * O player abre 3-4 conexões em paralelo e cada uma chamava `warmVideoOrigins`.
 * Eram 4-5 varreduras completas em 2 s: dezenas de `getMessages`/`getFile` na
 * conta, parte do FLOOD_WAIT que travava a reprodução. O aquecimento é
 * best-effort; os bytes que faltarem resolvem sob demanda no próprio stream.
 */
const WARM_TTL_MS = 2 * 60_000;
const warmRecente = new Map<string, number>();

/** Teto de tempo por bocado do MTProto: acima disto o CDN/local assume. */
const MTPROTO_PRAZO_BLOCO_MS = Math.max(
  300,
  Number(process.env.MTPROTO_PRAZO_BLOCO_MS ?? 2_500) || 2_500,
);

/** Sentinela do `Promise.race` de prazo. */
const PRAZO = Symbol('prazo');

function comPrazo<T>(p: Promise<T>, ms: number): Promise<T | typeof PRAZO> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(PRAZO), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Fila/limite de getFile simultâneos do aquecimento de caminhos. */
const MAX_ORIGEM_EM_PARALELO = 4;
let origensEmUso = 0;
const esperaOrigem: Array<() => void> = [];

function soltarOrigem(): void {
  const prox = esperaOrigem.shift();
  if (prox) prox();
  else origensEmUso--;
}

/** Roda a tarefa respeitando o teto global de getFile do aquecimento. */
async function comVagaOrigem<T>(tarefa: () => Promise<T>): Promise<T> {
  if (origensEmUso >= MAX_ORIGEM_EM_PARALELO) {
    await new Promise<void>((res) => esperaOrigem.push(res));
  }
  origensEmUso++;
  try {
    return await tarefa();
  } finally {
    soltarOrigem();
  }
}

/** Confirma que o path CDN responde (Range de 1 byte) — sem baixar nada. */
async function pathCDNServe(fp: string, token?: string): Promise<boolean> {
  try {
    const res = await fetch(cdnUrl(fp, token), {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(20_000),
    });
    return res.status === 206 || res.status === 200;
  } catch {
    return false;
  }
}

/** Grava o caminho resolvido na memória E no banco (uma vez por parte). */
async function gravarCaminho(p: PartMeta, fp: string): Promise<void> {
  remember(p.file_id, { cdnPath: fp, token: p.token });
  if (p.video_id) {
    await q(
      `UPDATE telegram_files SET cdn_path = $3
        WHERE video_id = $1 AND part_no = $2
          AND (cdn_path IS NULL OR cdn_path <> $3)`,
      [p.video_id, p.part_no, fp],
    ).catch(() => undefined);
  }
}

/**
 * "Proxy de caminho": aquece o cache ORIGEM das partes (só o file_path/cdn_path,
 * NENHUM byte do vídeo vai para o disco).
 *
 * É chamado quando o upload termina, quando um espectador COMEÇA a ver o vídeo
 * e em massa pelo reparo do acervo. Objetivo: tirar o getFile — que custa
 * 2,5-4 s por parte — do caminho do player. Com o path já resolvido, o primeiro
 * byte sai em ~0,24 s.
 */
export async function warmVideoOrigins(slug: string): Promise<{ aquecidas: number; total: number; invalidas: number }> {
  // Throttle por slug: o burst de conexões do player não repete o aquecimento.
  const agora = Date.now();
  const ultimo = warmRecente.get(slug) ?? 0;
  if (agora - ultimo < WARM_TTL_MS) {
    return { aquecidas: 0, total: 0, invalidas: 0 };
  }
  warmRecente.set(slug, agora);
  if (warmRecente.size > 5_000) {
    for (const [k, v] of warmRecente) {
      if (agora - v > WARM_TTL_MS) warmRecente.delete(k);
    }
  }

  const meta = await remoteVideoParts(slug);
  if (!meta) return { aquecidas: 0, total: 0, invalidas: 0 };
  await loadCache();
  let aquecidas = 0;
  let invalidas = 0;

  // Orçamento de tempo TOTAL (90s). O upload chama isto no fim do job; se um
  // vídeo tiver dezenas de partes "sem path" e o getFile oficial estiver lento
  // ou caindo (fetch failed), o Promise.all baixo pode segurar todos os slots do
  // worker de upload por muito tempo e a pipeline inteira congela (uploads
  // param → PROCESSED sobe → downloads esperam → disco enche). Com o prazo, o
  // chamador desbloqueia e o resto resolve sob demanda no player (self-heal).
  const PRAZO_MS = 90_000;

  await Promise.race([
    Promise.all(
      meta.parts.map(async (p, i) => {
      if (p.mtproto) {
        // Só as primeiras partes: resolver o documento das demais em background
        // encheria o cliente MTProto e atrasaria o GetFile do 1º byte. As
        // restantes resolvem sob demanda (e ficam em cache por 3 h).
        if (i < MTPROTO_WARM_MAX) {
          await warmMtproto(p.mtproto.chatId, p.mtproto.messageId, p.size).catch(() => undefined);
        }
        // Facilitador: já deixa os primeiros MB da parte 0 no cache de blocos.
        // O player começa lendo exatamente esses bytes — o primeiro frame sai
        // sem esperar o RTT do DC. Reaproveita o mesmo pedido (dedupe).
        if (i === 0) {
          preaquecerParte(p.mtproto.chatId, p.mtproto.messageId, p.size);
        }
        return;
      }
      if (cache.has(p.file_id)) return;

      // Tudo sob o teto de 4 (comVagaOrigem). Path gravado no banco não vale
      // mais nada SOZINHO: o file_path do Telegram ROTACIONA e ~97% do acervo
      // estava com path morto — confiar cegamente só adiava o 404 para o meio
      // da reprodução (o "travanco" do VLC). Confere com 1 byte; se valer, memória.
      await comVagaOrigem(async () => {
        if (p.cdn_path && (await pathCDNServe(p.cdn_path, p.token))) {
          remember(p.file_id, { cdnPath: p.cdn_path, token: p.token });
          aquecidas++;
          return;
        }

        // Sem path ou com path morto: resolve pelo getFile oficial (não baixa o arquivo).
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const r = await fetch(
              `${OFFICIAL_API}/bot${p.token || config.botToken}/getFile?file_id=${encodeURIComponent(p.file_id)}`,
              { signal: AbortSignal.timeout(20_000) },
            );
            if (r.status === 429) {
              // Rate limit por bot: espera o Telegram mandar de volta.
              // O `continue` roda o attempt++ do for (no máximo 3 rodadas).
              const retry = Number(r.headers.get('retry-after') ?? '5');
              await new Promise((res) => setTimeout(res, Math.min(60_000, retry * 1000)));
              continue;
            }
            const j = (await r.json()) as { ok?: boolean; result?: { file_path?: string } };
            const fp = j.result?.file_path;
            // Só grava path CONFIRMADO: um path podre só trocaria 404 por 404.
            if (j.ok && fp && (await pathCDNServe(fp, p.token))) {
              await gravarCaminho(p, fp);
              aquecidas++;
              return;
            }
          } catch {
            await new Promise((res) => setTimeout(res, 1000 * attempt));
          }
        }
        invalidas++;
      });
      }),
    ),
    new Promise<void>((resolve) => setTimeout(resolve, PRAZO_MS)),
  ]);

  logger.info({ slug, aquecidas, invalidas, total: meta.parts.length }, 'cache de origem aquecido e gravado');
  return { aquecidas, invalidas, total: meta.parts.length };
}

function cdnUrl(cdnPath: string, token?: string): string {
  return `${OFFICIAL_API}/file/bot${token || config.botToken}/${cdnPath.replace(/^\/+/, '')}`;
}

/**
 * Abre o CDN.
 *
 * O Telegram limita a VELOCIDADE POR CONEXÃO, não o total: medido 0,51 MB/s com
 * 1 conexão, 1,90 MB/s com 4 e 3,53 MB/s com 8. Um 1080p precisa de 2-4 MB/s,
 * então uma conexão só fazia o player congelar (o tempo anda, a imagem para).
 * Por isso o trecho é fatiado e buscado em paralelo — é o que elimina o
 * travamento, sem gravar nada em disco.
 */
const CDN_CHUNK = 1024 * 1024;
const CDN_PARALELO = 6;
// Teto por trecho de CDN. O Telegram segura conexões paralelas sem responder e
// sem fechar: sem teto, uma delas travava o stream inteiro.
const CDN_TIMEOUT_MS = 30_000;

async function fetchRange(cdnPath: string, from: number, to: number, token?: string): Promise<Buffer> {
    // Com varias conexoes abertas o Telegram reseta parte delas ("fetch failed").
    // A ultima tentativa e isolada e espacada, quando ja nao ha concorrencia.
    //
    // 6 tentativas com recuo (era 4): o reparo de cdn_path do acervo disputa o
    // mesmo orçamento por bot, e uma taxa de 429 momentânea derrubava o stream
    // no meio — o player recebia 502 em vez de uma espera.
    for (let attempt = 1; attempt <= 6; attempt++) {
      // Sem espera na 1ª tentativa: são 6 conexões paralelas e 200 ms a mais em
      // cada abertura atrasava o primeiro byte do player.
      const espera = attempt === 1 ? 0 : attempt === 6 ? 400 : Math.min(2_000, 200 * attempt);
      await new Promise((r) => setTimeout(r, espera));
      try {
        const res = await fetch(cdnUrl(cdnPath, token), {
          headers: { range: `bytes=${from}-${to}` },
          // SEM ISTO o player travava para sempre: uma das 6 conexões paralelas
          // pendurava, `arrayBuffer()` nunca resolvia e o gerador ficava esperando
          // — o VLC via "operation was aborted" ao chegar no fim do arquivo.
          // O timeout vira erro, cai no retry e, no fim, falha só esta parte.
          signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
        });
        if (!res.body) throw new Error('CDN sem corpo');
        if (res.status !== 206) throw new Error(`CDN respondeu ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const esperado = to - from + 1;
        if (buf.length < esperado) {
          // Corpo curto: o Telegram cortou a resposta. Tratar como falha e
          // repetir é o que impede o "stream closed prematurely" virar 502.
          throw new Error(`CDN devolveu ${buf.length} de ${esperado} bytes`);
        }
        return buf;
      } catch (e) {
        // 404 (path podre OU intermitência do CDN): UMA repetição rápida e estoura
        // para o auto-cura. As 6 rodadas com backoff (~3,4 s) travavam o player a
        // cada parte do filme — a recuperação real vem de RE-ABRIR a origem
        // (getFile + conexões novas), que é o que o streamRemoteRange faz logo
        // depois. Erros de rede/429/corpo curto mantêm as 6 tentativas.
        if (attempt >= 2 && (e as Error).message.includes('respondeu 404')) throw e;
        if (attempt === 6) throw e;
        logger.warn({ from, to, attempt, err: (e as Error).message }, 'trecho do CDN falhou; repetindo');
      }
    }
    throw new Error('sem resposta');
  }

async function* gerarCdn(cdnPath: string, from: number, to: number, token?: string): AsyncGenerator<Buffer> {
  const total = to - from + 1;
  const nChunks = Math.max(1, Math.ceil(total / CDN_CHUNK));
  const janela = new Map<number, Promise<Buffer>>();
  let prox = 0;

while (prox < nChunks || janela.size > 0) {
      while (janela.size < CDN_PARALELO && prox < nChunks) {
        const i = prox++;
        const ini = from + i * CDN_CHUNK;
        const fim = Math.min(to, ini + CDN_CHUNK - 1);
        const pr = fetchRange(cdnPath, ini, fim, token);
        // SEM ISTO a API MORRE. São 6 leituras em paralelo: quando uma falha e o
        // gerador lança, as outras 5 ficam guardadas sem NUNCA serem aguardadas e a
        // rejeição delas vira "unhandledRejection", que no Node derruba o processo
        // inteiro (NRestarts chegou a 6). O erro real continua chegando por
        // `yield await p`; este catch existe só para marcar as irmãs como tratadas.
        pr.catch(() => undefined);
        janela.set(i, pr);
      }
    if (janela.size === 0) break;
    // Emite em ordem: o player não pode receber o trecho depois do anterior.
    const primeiro = [...janela.keys()].sort((a, b) => a - b)[0];
    const p = janela.get(primeiro)!;
    janela.delete(primeiro);
    yield await p;
  }
}

async function abrirCdn(cdnPath: string, from: number, to: number, token?: string): Promise<Readable> {
  return Readable.from(gerarCdn(cdnPath, from, to, token));
}

/**
 * Descobre de onde servir a parte.
 *
 * Ordem dos caminhos:
 *
 *  - MTProto (quando disponível): sem bot, sem CDN, sem limite — é o mais rápido.
 *  - cópia em disco do servidor Bot API local (`caminhoDiscoLocal`): o fallback
 *    quando o MTProto falha/está fora. Sem rede, sem limite de 20 MB.
 *  - local_path gravado no upload: cópia escrita pelo próprio servidor.
 *  - CDN oficial: streamed por Range (só até 20 MB), passa pela memória sem
 *    gravar nada. É o caminho dos vídeos antigos, e o Telegram limita por bot.
 */
async function resolveOrigin(
  fileId: string,
  size: number,
  jaConhecido?: string | null,
token?: string,
    p?: { cdn_path?: string | null; video_id?: number; part_no?: number },
    forcarResolucao?: boolean,
  ): Promise<Origin | null> {
    // Caminho gravado no upload: resposta imediata, sem getFile e sem fila.
    if (jaConhecido && existsSync(jaConhecido)) return { localPath: jaConhecido, token };

    // Parte sem file_id (vídeo de canal encaminhado ao storage): só existe por
    // MTProto. Sem este guard, o fallback chamaria getFile('') e gastaria 3
    // tentativas com 400 a cada byte-range que o MTProto não atendesse.
    if (!fileId) return null;

    // FALLBACK 1 — CÓPIA EM DISCO DO SERVIDOR BOT API LOCAL. É o caminho mais
    // rápido quando o MTProto não está disponível (sessão morta/erro): o
    // getFile do servidor local devolve o caminho real do arquivo, que o host
    // monta em BOT_API_DATA_HOST. Sem rede e sem o limite de 20 MB do getFile
    // oficial. Só vale se o arquivo JÁ existe em disco (não força download).
    const disco = await caminhoDiscoLocal(fileId, token);
    if (disco) {
      remember(fileId, { localPath: disco, token });
      return { localPath: disco, token };
    }

    // Caminho do CDN ja resolvido antes: nao ha getFile no caminho do player.
    // Era aqui que o video reiniciava: um getFile que falhava por rate limit
    // devolvia null, o stream morria no meio e o player voltava do zero.
    //
    // `forcarResolucao` pula isto de propósito: é o caminho do auto-cura. O
    // file_path do Telegram muda com o tempo, então um cdn_path guardado pode
    // estar podre; repetir a tentativa com ele só reproduz o 404.
    if (p?.cdn_path && !forcarResolucao) {
      const o: Origin = { cdnPath: p.cdn_path, token };
      remember(fileId, o);
      return o;
    }

    // Só recarrega do banco quando não está forçando: `loadCache()` reintroduzia
    // justamente o path podre que a tentativa anterior veio descartar.
    if (!forcarResolucao) {
      await loadCache();
      const hit = cache.get(fileId);
      if (hit?.localPath && existsSync(hit.localPath)) return hit;
      if (hit?.cdnPath) return hit;
    } else {
      cache.delete(fileId);
    }

  if (size >= CDN_LIMIT) {
    logger.warn({ fileId, size }, 'parte acima de 20MB sem cópia em disco: o Telegram oficial recusa, então não há como tocar');
    return null;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`${OFFICIAL_API}/bot${token || config.botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
      const j = (await r.json()) as { ok: boolean; result?: { file_path?: string }; description?: string };
      if (j.ok && j.result?.file_path) {
        const o: Origin = { cdnPath: j.result.file_path, token };
        remember(fileId, o);
        // `!= null`: part_no 0 é falsy e a parte 0 de TODO vídeo — a que mais
        // apodrece primeiro — nunca era persistida (o UPDATE era pulado).
        if (p?.video_id != null && p?.part_no != null) {
          // Guarda no banco: esta parte nunca mais precisa de getFile.
          // SEM a cláusula "AND cdn_path IS NULL": o file_path do Telegram NÃO é
          // estável (o mesmo file_id voltava como documents/file_23504.mp4 e
          // depois como documents/file_31956), e o path antigo respondia 404.
          // Com a cláusula, um path PODRE nunca era reparado — ficava 404 para
          // sempre e o filme não reproduzia.
          await q(
            `UPDATE telegram_files SET cdn_path = $3
              WHERE video_id = $1 AND part_no = $2
                AND (cdn_path IS NULL OR cdn_path <> $3)`,
            [p.video_id, p.part_no, j.result.file_path],
          ).catch(() => undefined);
        }
        return o;
      }
      // Telegram respondeu ok:false (rate limit ou erro transitório). Antes isto
      // dava `break`, a parte morria na hora, o stream fechava e o player via
      // 502 — mesmo a parte estando inteira no banco. Reintentar custa
      // milissegundos; não reintentar custa o vídeo. "wrong file_id" também cai
      // aqui, mas aí são 3 tentativas rápidas e a parte vai para o reparo.
      logger.warn({ fileId, attempt, description: j.description }, 'getFile devolveu erro; tentando de novo');
      if (attempt < 3) await new Promise((r) => setTimeout(r, 300 * attempt));
    } catch (e) {
      logger.warn({ fileId, attempt, err: (e as Error).message }, 'getFile oficial falhou');
      if (attempt < 3) await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  return null;
}

/** Limita o stream a N bytes (o CDN pode ignorar o Range e mandar tudo). */
function limitBytes(n: number): Transform {
  let remaining = n;
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (remaining <= 0) return cb();
      if (chunk.length >= remaining) {
        const corte = remaining;
        remaining = 0;
        this.push(chunk.subarray(0, corte));
        return cb();
      }
      remaining -= chunk.length;
      cb(null, chunk);
    },
  });
}

/** Pede [from, to] de uma parte e devolve um Readable. */
async function readPartRange(o: Origin, from: number, to: number): Promise<Readable> {
  const want = to - from + 1;

  if (o.cdnPath) {
    return abrirCdn(o.cdnPath, from, to, o.token);
  }

  if (o.localPath && existsSync(o.localPath)) {
    return createReadStream(o.localPath, { start: from, end: to });
  }
  throw new Error('parte indisponível no cache local');
}

/**
 * Abre a origem e CONSOME O PRIMEIRO CHUNK antes de devolver.
 *
 * Sem isto o `try/catch` do chamador nunca disparava: `readPartRange` só
 * devolvia o Readable, e o 404 do CDN aparecia depois, quando o player já
 * estava lendo. Aí o erro subia pelo gerador, o `Readable.from` emitia
 * 'error' sem nenhum handler e o PROCESSO INTEIRO morria — um só filme ruim
 * derrubava o player de todos os outros (502 em tudo).
 *
 * Pegar o primeiro chunk traz o erro para dentro do nosso try/catch, onde dá
 * para invalidar o path podre e resolver de novo.
 */
async function abrirValidando(abrir: () => Promise<Readable>): Promise<Readable> {
  const rs = await abrir();
  const it = rs[Symbol.asyncIterator]();
  const primeiro = await it.next();
  async function* repete(): AsyncGenerator<Buffer> {
    if (!primeiro.done) yield primeiro.value as Buffer;
    for (;;) {
      const r = await it.next();
      if (r.done) return;
      yield r.value as Buffer;
    }
  }
  return Readable.from(repete());
}

/**
 * Resolve o caminho da próxima parte ENQUANTO a atual ainda está tocando.
 *
 * O file_path do Telegram ROTACIONA (o mesmo file_id volta com outro número e o
 * antigo passa a responder 404): ~97% do acervo estava com cdn_path morto e
 * cada parte pagava 404 + re-resolve no meio da reprodução — era o "travanco"
 * do VLC. Aqui o path é conferido com 1 byte e, se estiver morto, trocado pelo
 * getFile novo (gravado em memória E banco) — tudo em segundo plano. Quando o
 * player chega na parte, já há um path que vale e a fronteira é silenciosa.
 *
 * Mutação em `p.cdn_path` é essencial: `video.parts` veio do SELECT no início
 * do pedido e o `resolveOrigin` (sem forçar) usa exatamente esse campo — sem
 * atualizar, o path novo seria sobrescrito pelo podre na hora de abrir.
 *
 * Melhor esforço: se falhar, o ciclo de reabertura do stream resolve (com atraso).
 */
async function préResolver(p: PartMeta): Promise<void> {
  try {
    if (p.local_path && existsSync(p.local_path)) return;
    if (p.cdn_path && (await pathCDNServe(p.cdn_path, p.token))) {
      remember(p.file_id, { cdnPath: p.cdn_path, token: p.token });
      return;
    }
    const o = await comVagaOrigem(() =>
      resolveOrigin(p.file_id, p.size, p.local_path ?? null, p.token,
        { video_id: p.video_id, part_no: p.part_no }, true),
    );
    if (o?.cdnPath) p.cdn_path = o.cdnPath;
  } catch { /* o stream paga depois se falhar */ }
}

/** Stream dos bytes [start, end] do vídeo lógico, atravessando as partes. */
export function streamRemoteRange(video: RemoteVideo, start: number, end: number): Readable {
  async function* gen(): AsyncGenerator<Buffer> {
    let proxima: Promise<void> | null = null;
    for (let i = 0; i < video.parts.length; i++) {
      const p = video.parts[i];
      const partStart = p.offsetInVideo;
      const partEnd = partStart + p.size - 1;
      if (partEnd < start) continue;
      if (partStart > end) break;

      const from = Math.max(start, partStart) - partStart;
      const to = Math.min(end, partEnd) - partStart;

      // Fronteira de parte: espera (teto de 3 s) a pré-resolução agendada pela
      // parte anterior e agenda a próxima ANTES de tocar esta — assim o path da
      // próxima fica pronto enquanto esta ainda está sendo enviada.
      if (proxima) await Promise.race([proxima, new Promise((r) => setTimeout(r, 3_000))]);
      proxima = video.parts[i + 1] ? préResolver(video.parts[i + 1]) : null;

      // Quantos bytes desta parte já saíram. O CDN/local, se precisar assumir,
      // continua EXATAMENTE daqui (nunca reenvia o que o MTProto já entregou).
      let de = from;

      // Parte servida por MTProto (conta de usuario): sem bot, sem CDN, sem
      // limite de 20 MB. Le direto do DC por byte-range — o 1º byte sai em
      // ~1 s, contra 2-25 s do CDN frio. Se falhar/ficar lento, o CDN/local
      // completa a partir do byte já enviado.
      if (p.mtproto && !sessaoMorta() && !(mtprotoDegradado() && p.file_id)) {
        // Prepara o caminho alternativo em segundo plano para o fallback ser
        // instantâneo se o DC engasgar.
        if (p.file_id) void préResolver(p);
        let it: AsyncIterator<Buffer> | null = null;
        try {
          it = mtprotoReadable(p.mtproto.chatId, p.mtproto.messageId, p.size, from, to, {
            ignorarDegradacao: !p.file_id,
          })[Symbol.asyncIterator]();
          for (;;) {
            // Prazo por bocado: o gramJS dorme 6-10 s em FLOOD_WAIT SEM lançar
            // erro. Sem este teto o player ficava sem receber nada e fechava.
            const r = await (p.file_id
              ? comPrazo(it.next(), MTPROTO_PRAZO_BLOCO_MS)
              : it.next());
            if (r === PRAZO) {
              throw new Error(`MTProto sem bloco em ${MTPROTO_PRAZO_BLOCO_MS} ms`);
            }
            if (r.done) break;
            const buf = r.value as Buffer;
            de += buf.length;
            yield buf;
          }
        } catch (e) {
          logger.warn(
            {
              videoId: p.video_id,
              part: p.part_no,
              enviado: de - from,
              err: (e as Error).message,
            },
            'MTProto interrompeu; CDN/local completa a partir do byte enviado',
          );
          (p as PartMeta).mtproto = null;
          try {
            await it?.return?.(undefined);
          } catch { /* gerador já encerrado */ }
        }
      }

      // A parte INTEIRA já saiu pelo MTProto: passa para a próxima. Sem este
      // `continue`, o fluxo caía no bloco CDN abaixo e enviava a MESMA parte
      // outra vez — o MP4 chegava corrompido (bytes 0..19 MB repetidos em
      // 19..38 MB) e o player parava com erro após alguns segundos.
      // Parte sem file_id (só existe por MTProto) também não tem como reabrir.
      if (de > to || (de > from && !p.file_id)) continue;

      const ler = (usarSalvo: boolean): Promise<Readable> =>
        resolveOrigin(
          p.file_id, p.size,
          usarSalvo ? p.local_path : null,
          p.token,
          usarSalvo
            ? { cdn_path: p.cdn_path, video_id: p.video_id, part_no: p.part_no }
            : { video_id: p.video_id, part_no: p.part_no },
          !usarSalvo,
        ).then((o) => {
          if (!o) throw new Error(`não foi possível resolver a parte ${p.part_no}`);
          return readPartRange(o, de, to);
        });

      // Reabre a origem em ciclos até deitar bytes: o 1º usa o path guardado; os
      // demais forçam o getFile (path atualizado) e, principalmente, abrem
      // CONEXÕES NOVAS — o 404 do CDN é intermitente e é a reconexão (não o
      // backoff no URL morto) que recupera. Antes havia só 1 ciclo: se o
      // re-forçado falhava, o stream morria e o VLC perdia o filme.
      let rs: Readable | undefined;
      let ultimoErro: unknown;
      for (let ciclo = 1; ciclo <= 3 && !rs; ciclo++) {
        try {
          rs = await abrirValidando(() => ler(ciclo === 1));
        } catch (e) {
          ultimoErro = e;
          cache.delete(p.file_id);
          logger.warn(
            { videoId: p.video_id, part: p.part_no, ciclo, err: (e as Error).message },
            ciclo < 3 ? 'origem da parte falhou; re-resolvendo pelo getFile' : 'parte esgotou as tentativas de origem',
          );
          if (ciclo < 3) await new Promise((r) => setTimeout(r, ciclo === 1 ? 500 : 1500));
        }
      }
      if (!rs) throw ultimoErro;

      rs = rs.pipe(limitBytes(to - de + 1));
      for await (const chunk of rs) yield chunk as Buffer;
    }
  }
  const out = Readable.from(gen());
  // Rede de segurança: qualquer erro residual vira erro DESTE stream, nunca
  // um 'error' não tratado no processo.
  out.on('error', (e) => logger.error({ err: e.message }, 'stream da parte terminou com erro'));
  return out;
}