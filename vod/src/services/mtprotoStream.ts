import { q } from '../db/client.ts';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { comTimeout, erroDeSessao, marcarSessaoMorta, sessaoMorta, TOKEN_SESSAO } from './mtprotoSaude.ts';

/**
 * Streaming de arquivos do Telegram pela API MTProto (conta de usuario).
 *
 * Diferente do caminho de bot/CDN, aqui NAO ha limite de 20 MB nem getFile:
 * pedimos blocos de 1 MB direto do DC (`upload.GetFile` com offset), na hora,
 * sem gravar nada na VPS. Mesmo principio do sistema antigo (Pyrogram),
 * integrado ao app novo.
 *
 * O offset do GetFile precisa ser multiplo de 4096; alinhamos por bloco de 1 MB.
 * Cada bloco e lido em paralelo com uma janela de PREFETCH para dar vazao.
 */

const BLOCK = 1024 * 1024;

/**
 * Janela de blocos em voo POR STREAM.
 *
 * Era 6 e, com o player abrindo 3-4 conexões em paralelo (VLC/ffmpeg sonda o
 * arquivo antes de tocar), viravam 18-24 `upload.GetFile` simultâneos na MESMA
 * conta — o Telegram respondia FLOOD_WAIT de 6-10 s no meio da reprodução e o
 * player fechava a conexão ("stream closed prematurely"). 4 blocos já sustentam
 * 4-8 MB/s com o RTT do DC, com metade do pico.
 */
const PREFETCH = Math.max(1, Math.min(8, Number(process.env.MTPROTO_STREAM_PREFETCH ?? 4) || 4));

/**
 * Teto GLOBAL de GetFile em voo neste processo (somando TODOS os streams).
 *
 * O FLOOD_WAIT é por CONTA, não por conexão: sem um teto global, cada nova
 * conexão do player abria mais 6 pedidos e a conta inteira entrava em espera.
 */
const MAX_EM_VOO = Math.max(1, Math.min(16, Number(process.env.MTPROTO_STREAM_PARALELO ?? 8) || 8));

/** Bloco que demora mais que isto marca o MTProto como degradado por 60 s. */
const BLOCO_LENTO_MS = Math.max(1_000, Number(process.env.MTPROTO_BLOCO_LENTO_MS ?? 30_000) || 30_000);
const COOLDOWN_DEGRADADO_MS = 60_000;

/** Cache de blocos já baixados: reconexões/re-seeks do player reaproveitam. */
const CACHE_MAX_BYTES =
  Math.max(0, Number(process.env.MTPROTO_STREAM_CACHE_MB ?? 64) || 0) * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60_000;

let clientPromise: Promise<TelegramClient> | null = null;

/** Conecta (uma vez) o cliente MTProto da conta de usuario. */
export function connectMtproto(): Promise<TelegramClient> {
  // VPS sem MTProto (SEM_MT_PROTO=1): nunca conectar. A mesma sessão em duas
  // máquinas faz o Telegram devolver AUTH_KEY_DUPLICATED e invalidar a chave —
  // foi o que derrubou a reprodução em 19/10. A reprodução cai no fallback
  // (disco do Bot API local / CDN) sem consultar o MTProto.
  if (config.semMtProto) {
    return Promise.reject(new Error(`${TOKEN_SESSAO}: MTProto desativado nesta VPS (SEM_MT_PROTO)`));
  }
  // Sessão marcada como inválida: falha na hora para a reprodução cair no
  // caminho local/CDN em vez de pendurar o pedido do player.
  const morta = sessaoMorta();
  if (morta) return Promise.reject(new Error(`${TOKEN_SESSAO}: fora do ar (${morta})`));
  if (!clientPromise) {
    clientPromise = (async () => {
      const sessao = (await readFile(config.sessionPath, 'utf8').catch(() => '')).trim();
      if (!sessao) throw new Error(`sessao MTProto ausente em ${config.sessionPath}`);
      const client = new TelegramClient(
        new StringSession(sessao),
        Number(config.telegramApiId),
        config.telegramApiHash ?? '',
        { connectionRetries: 5 },
      );
      // Tetos de tempo: sem eles o gramJS fica em loop de reconexão e o
      // connect (e todo GetFile) pendura para sempre.
      await comTimeout(client.connect(), 40_000, 'conectar o streaming MTProto');
      logger.info('cliente MTProto de streaming conectado');
      return client;
    })().catch((e) => {
      clientPromise = null;
      throw e;
    });
  }
  return clientPromise;
}

interface DocLoc {
  location: Api.InputDocumentFileLocation;
  size: number;
  fetchedAt: number;
}

const locCache = new Map<string, DocLoc>();
// O file_reference do Telegram expira (algumas horas). Re-resolvemos a mensagem
// quando o GetFile devolve FILE_REFERENCE_EXPIRED.
const LOC_TTL_MS = 3 * 60 * 60 * 1000;

function chave(chatId: number, messageId: number): string {
  return `${chatId}:${messageId}`;
}

function chaveBloco(chatId: number, messageId: number, offset: number): string {
  return `${chatId}:${messageId}:${offset}`;
}

// ---------------------------------------------------------------------------
// Controle de concorrência + cache de blocos + degradação do MTProto
// ---------------------------------------------------------------------------

/**
 * Semáforo global do processo. O FLOOD_WAIT é por conta: o teto precisa valer
 * para todos os streams somados, não por conexão do player.
 */
let emVoo = 0;
const esperaVaga: Array<() => void> = [];

async function comVaga<T>(tarefa: () => Promise<T>): Promise<T> {
  while (emVoo >= MAX_EM_VOO) {
    await new Promise<void>((resolve) => esperaVaga.push(resolve));
  }
  emVoo++;
  try {
    return await tarefa();
  } finally {
    emVoo--;
    const prox = esperaVaga.shift();
    if (prox) prox();
  }
}

/** Cache LRU de blocos (1 MB) já baixados. */
const cacheBlocos = new Map<string, { buf: Buffer; em: number }>();
const blocosEmVoo = new Map<string, Promise<Buffer>>();
let bytesCache = 0;

function pegarDoCache(k: string): Buffer | null {
  const e = cacheBlocos.get(k);
  if (!e) return null;
  if (Date.now() - e.em > CACHE_TTL_MS) {
    cacheBlocos.delete(k);
    bytesCache -= e.buf.length;
    return null;
  }
  // Reinsere no fim: o Map passa a ser LRU de verdade.
  cacheBlocos.delete(k);
  cacheBlocos.set(k, e);
  return e.buf;
}

function guardarNoCache(k: string, buf: Buffer): void {
  if (CACHE_MAX_BYTES <= 0) return;
  const antigo = cacheBlocos.get(k);
  if (antigo) bytesCache -= antigo.buf.length;
  cacheBlocos.set(k, { buf, em: Date.now() });
  bytesCache += buf.length;
  const expirado = Date.now() - CACHE_TTL_MS;
  for (const [kk, vv] of cacheBlocos) {
    if (bytesCache <= CACHE_MAX_BYTES && vv.em >= expirado) break;
    cacheBlocos.delete(kk);
    bytesCache -= vv.buf.length;
  }
}

let degradadoAte = 0;

/** true enquanto o MTProto estiver levando FLOOD_WAIT/lentidão: use o CDN. */
export function mtprotoDegradado(): boolean {
  return Date.now() < degradadoAte;
}

function degradar(ms: number, motivo: string): void {
  const agora = Date.now();
  if (agora < degradadoAte) return;
  degradadoAte = agora + ms;
  logger.warn({ motivo, cooldownMs: ms }, 'MTProto degradado; CDN/local assume até recuperar');
}

/**
 * Um bloco, compartilhado entre TODOS os streams que pedirem o mesmo trecho.
 *
 * Sem isto, cada conexão do player baixava o mesmo bloco de novo — 4 conexões
 * = 4x o mesmo GetFile. Além do desperdício, era o que estourava o FLOOD_WAIT.
 */
function bloco(chatId: number, messageId: number, offset: number): Promise<Buffer> {
  const k = chaveBloco(chatId, messageId, offset);
  const noCache = pegarDoCache(k);
  if (noCache) return Promise.resolve(noCache);

  const voando = blocosEmVoo.get(k);
  if (voando) return voando;

  const p = comVaga(() => lerBloco(chatId, messageId, offset))
    .then((buf) => {
      guardarNoCache(k, buf);
      return buf;
    })
    .finally(() => {
      blocosEmVoo.delete(k);
    });
  // Se o stream for abandonado, a rejeição não pode virar unhandledRejection.
  p.catch(() => undefined);
  blocosEmVoo.set(k, p);
  return p;
}

/** Pré-baixa os primeiros blocos da parte para o primeiro byte sair na hora. */
export function preaquecerParte(
  chatId: number,
  messageId: number,
  size: number,
  bytes = 3 * BLOCK,
): void {
  if (mtprotoDegradado() || sessaoMorta()) return;
  const n = Math.min(Math.ceil(bytes / BLOCK), Math.ceil(size / BLOCK));
  for (let b = 0; b < n; b++) {
    void bloco(chatId, messageId, b * BLOCK).catch(() => undefined);
  }
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
    return Number((v as { value: unknown }).value);
  }
  return Number(v);
}

async function resolverDoc(chatId: number, messageId: number): Promise<DocLoc> {
  const client = await connectMtproto();
  const ret = await comTimeout(
    client.getMessages(chatId as never, { ids: [messageId] }),
    40_000,
    `ler a mensagem ${chatId}/${messageId}`,
  );
  const msg = Array.isArray(ret) ? ret[0] : ret;
  const doc = ((msg?.media as { document?: Api.Document } | undefined)?.document) ?? null;
  if (!doc) throw new Error(`mensagem ${chatId}/${messageId} sem documento`);
  const fileRef = doc.fileReference ? Buffer.from(doc.fileReference).toString('base64') : null;
  const location = new Api.InputDocumentFileLocation({
    id: doc.id as never,
    accessHash: doc.accessHash as never,
    fileReference: doc.fileReference as never,
    thumbSize: '',
  });
  const loc: DocLoc = { location, size: num(doc.size), fetchedAt: Date.now() };
  locCache.set(chave(chatId, messageId), loc);

  // Persiste o documento no banco para que o player use o caminho direto
  // (upload.GetFile) sem precisar chamar getMessages na primeira reprodução.
  // A VPS é apenas a ponte: não guarda vídeo, só o caminho.
  try {
    await q(
      `UPDATE telegram_files SET mtproto_id = $3, mtproto_access_hash = $4, mtproto_file_ref = $5
        WHERE chat_id = $1 AND message_id = $2 AND mtproto_id IS NULL`,
      [chatId, messageId, Number(doc.id), String(doc.accessHash), fileRef],
    );
  } catch (e) {
    logger.warn({ chatId, messageId, err: (e as Error).message }, 'não consegui persistir o documento MTProto no banco');
  }

  return loc;
}

/**
 * Resolve múltiplos documentos de uma vez (batch).
 * Usa getMessages com array de ids - muito mais rápido que chamadas individuais.
 * Retorna o número de documentos resolvidos com sucesso.
 */
export async function resolverDocsBatch(chatId: number, messageIds: number[]): Promise<number> {
  if (messageIds.length === 0) return 0;
  if (sessaoMorta()) return 0;

  const client = await connectMtproto();
  let resolvidos = 0;

  try {
    const ret = await comTimeout(
      client.getMessages(chatId as never, { ids: messageIds }),
      60_000,
      `ler ${messageIds.length} mensagens de ${chatId}`,
    );
    const msgs = Array.isArray(ret) ? ret : [ret];

    for (const msg of msgs) {
      const messageId = (msg as { id?: number })?.id;
      if (!messageId) continue;
      const doc = ((msg?.media as { document?: Api.Document } | undefined)?.document) ?? null;
      if (!doc) continue;

      const fileRef = doc.fileReference ? Buffer.from(doc.fileReference).toString('base64') : null;
      const location = new Api.InputDocumentFileLocation({
        id: doc.id as never,
        accessHash: doc.accessHash as never,
        fileReference: doc.fileReference as never,
        thumbSize: '',
      });
      const loc: DocLoc = { location, size: num(doc.size), fetchedAt: Date.now() };
      locCache.set(chave(chatId, messageId), loc);

      // Persiste no banco
      try {
        await q(
          `UPDATE telegram_files SET mtproto_id = $3, mtproto_access_hash = $4, mtproto_file_ref = $5
            WHERE chat_id = $1 AND message_id = $2 AND mtproto_id IS NULL`,
          [chatId, messageId, Number(doc.id), String(doc.accessHash), fileRef],
        );
        resolvidos++;
      } catch (e) {
        logger.warn({ chatId, messageId, err: (e as Error).message }, 'não consegui persistir o documento MTProto no banco (batch)');
      }
    }
  } catch (e) {
    logger.warn({ chatId, count: messageIds.length, err: (e as Error).message }, 'falha ao resolver documentos em batch');
  }

  return resolvidos;
}

async function obterDoc(chatId: number, messageId: number, forcar = false): Promise<DocLoc> {
  const k = chave(chatId, messageId);
  const c = locCache.get(k);
  if (c && !forcar && Date.now() - c.fetchedAt < LOC_TTL_MS) return c;

  // Se não forçar, tenta recuperar do banco (evita getMessages na primeira reprodução)
  if (!forcar) {
    try {
      const { rows } = await q<{ mtproto_id: string | null; mtproto_access_hash: string | null; mtproto_file_ref: string | null; size_bytes: number }>(
        `SELECT mtproto_id, mtproto_access_hash, mtproto_file_ref, size_bytes
           FROM telegram_files
          WHERE chat_id = $1 AND message_id = $2 AND mtproto_id IS NOT NULL
          LIMIT 1`,
        [chatId, messageId],
      );
      if (rows.length > 0 && rows[0].mtproto_id && rows[0].mtproto_access_hash) {
        const row = rows[0];
        const fileRef = row.mtproto_file_ref ? Buffer.from(row.mtproto_file_ref, 'base64') : Buffer.alloc(0);
        const location = new Api.InputDocumentFileLocation({
          id: Number(row.mtproto_id) as never,
          accessHash: Number(row.mtproto_access_hash) as never,
          fileReference: fileRef as never,
          thumbSize: '',
        });
        const loc: DocLoc = { location, size: Number(row.size_bytes ?? 0), fetchedAt: Date.now() };
        locCache.set(k, loc);
        return loc;
      }
    } catch (e) {
      logger.warn({ chatId, messageId, err: (e as Error).message }, 'falha ao recuperar documento MTProto do banco');
    }
  }

  return resolverDoc(chatId, messageId);
}

function floodWaitSeg(err: unknown): number {
  const msg = (err as Error)?.message ?? String(err);
  const m = /FLOOD_WAIT_(\d+)/.exec(msg);
  if (m) return Number(m[1]);
  const s = (err as { seconds?: number })?.seconds;
  return typeof s === 'number' ? s : 0;
}

/** Busca um bloco (1 MB) com retry para FloodWait e file_reference expirado. */
async function lerBloco(chatId: number, messageId: number, offset: number): Promise<Buffer> {
  const t0 = Date.now();
  for (let attempt = 1; attempt <= 4; attempt++) {
    const morta = sessaoMorta();
    if (morta) throw new Error(`${TOKEN_SESSAO}: fora do ar (${morta})`);
    const loc = await obterDoc(chatId, messageId);
    try {
      const client = await connectMtproto();
      const res = await comTimeout(
        client.invoke(
          new Api.upload.GetFile({ location: loc.location, offset: BigInt(offset) as never, limit: BLOCK }),
        ),
        60_000,
        `buscar o bloco ${offset}`,
      );
      const bytes = (res as { bytes?: Buffer }).bytes;
      if (!bytes) throw new Error(`GetFile sem bytes em ${offset}`);
      const dt = Date.now() - t0;
      // O gramJS trata FLOOD_WAIT internamente (dorme 6-10 s) e NÃO lança erro:
      // a única forma de perceber é pela demora. Aí o CDN assume por 60 s em vez
      // de cada bloco travar a reprodução de novo.
      if (dt > BLOCO_LENTO_MS) degradar(COOLDOWN_DEGRADADO_MS, `bloco ${offset} levou ${dt} ms`);
      return Buffer.from(bytes);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (erroDeSessao(e)) {
        await marcarSessaoMorta(msg);
        throw new Error(`${TOKEN_SESSAO}: ${msg}`);
      }
      if (msg.includes('FILE_REFERENCE_EXPIRED')) {
        await obterDoc(chatId, messageId, true);
        continue;
      }
      const s = floodWaitSeg(e);
      if (s > 0) {
        degradar(COOLDOWN_DEGRADADO_MS, `FLOOD_WAIT_${s} no GetFile`);
        await new Promise((r) => setTimeout(r, Math.min(60, s + 1) * 1000));
        continue;
      }
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw new Error(`bloco ${offset} esgotou as tentativas`);
}

/** Aquece a localizacao do documento (primeira busca de mensagem). */
export async function warmMtproto(chatId: number, messageId: number, size?: number): Promise<void> {
  const loc = await obterDoc(chatId, messageId);
  if (size && loc.size !== size) {
    logger.warn({ chatId, messageId, banco: size, telegram: loc.size }, 'tamanho divergente no MTProto');
  }
}

/** Stream dos bytes [from, to] de uma parte unica vinda do Telegram. */
export function mtprotoReadable(
  chatId: number,
  messageId: number,
  size: number,
  from: number,
  to: number,
  opts: { ignorarDegradacao?: boolean } = {},
): Readable {
  const ini0 = Math.max(0, from);
  const fim0 = Math.min(to, size - 1);
  if (fim0 < ini0) return Readable.from([]);

  const primeiro = Math.floor(ini0 / BLOCK);
  const ultimo = Math.floor(fim0 / BLOCK);

  async function* gen(): AsyncGenerator<Buffer> {
    const fila = new Map<number, Promise<Buffer>>();
    // Se o MTProto já está degradado, NÃO abre novos blocos: cada um ficaria
    // 6-10 s na fila do FLOOD_WAIT e só atrasaria o fallback do chamador.
    // `ignorarDegradacao` é para partes que SÓ existem no MTProto (`file_id`
    // vazio): aí não há CDN/local para assumir, então tentar é a única saída.
    const iniciar = (b: number): void => {
      if (!opts.ignorarDegradacao && mtprotoDegradado()) return;
      fila.set(b, bloco(chatId, messageId, b * BLOCK));
    };
    for (let b = primeiro; b <= ultimo && b < primeiro + PREFETCH; b++) iniciar(b);
    for (let b = primeiro; b <= ultimo; b++) {
      const p = fila.get(b);
      fila.delete(b);
      const adiante = b + PREFETCH;
      if (adiante <= ultimo) iniciar(adiante);
      if (!p) {
        // Degradou no meio: o chamador (tgStream) assume pelo CDN/local.
        throw new Error(`MTProto degradado no bloco ${b * BLOCK}`);
      }
      const buf = await p;
      const off = b * BLOCK;
      const ini = b === primeiro ? ini0 - off : 0;
      const fim = b === ultimo ? Math.min(buf.length, fim0 - off + 1) : buf.length;
      if (fim > ini) yield buf.subarray(ini, fim);
    }
  }
  return Readable.from(gen());
}
