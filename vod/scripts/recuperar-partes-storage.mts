/**
 * Recupera o catálogo de PARTES a partir das mensagens do canal de storage.
 *
 * MOTIVO: alguns vídeos ficaram COMPLETED com só uma parte das mensagens
 * registradas em `telegram_files` (ex.: só a cauda de um vídeo >2 GB). O
 * `downloadWorker.jaEstaNoTelegram` considerava "inteiro" qualquer conjunto de
 * linhas todas UPLOADED, então o vídeo nunca era re-baixado e o player pedia a
 * parte 0 — que não existia — e travava. As URLs de origem já morreram, mas os
 * BYTES continuam no canal de storage, como documentos `"<slug>_part_<n>.mp4"`.
 *
 * Modos (rodar na VPS PRINCIPAL, que tem a sessão MTProto):
 *   dump    — varre o canal e grava nome/mensagem/tamanho de cada documento.
 *   plano   — casa os vídeos quebrados com as mensagens e mostra o que falta.
 *   testar  — confere se a Bot API consegue forwardMessage de uma parte (para
 *             obter file_id) — valida o caminho rápido.
 *   aplicar — insere as partes que faltam e RECALCULA offset/is_last.
 *
 * Uso:
 *   npx tsx scripts/recuperar-partes-storage.mts dump
 *   npx tsx scripts/recuperar-partes-storage.mts plano
 *   npx tsx scripts/recuperar-partes-storage.mts testar
 *   npx tsx scripts/recuperar-partes-storage.mts aplicar
 */
import { Api } from 'telegram';
import { writeFileSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { criarCliente } from '../src/mtproto/client.ts';
import { comSessao, iterarComTimeout } from '../src/services/mtprotoSaude.ts';
import { config } from '../src/config/config.ts';
import { logger } from '../src/logger.ts';
import { q, pool } from '../src/db/client.ts';

const MODO = (process.argv[2] ?? 'plano').toLowerCase();
const DUMP = process.env.DUMP ?? '/root/vod/data/partes-storage.jsonl';
const APLICAR = MODO === 'aplicar';

interface DocInfo {
  msgId: number;
  size: number;
}

interface VideoQuebrado {
  id: number;
  slug: string;
  sizeBytes: number;
  bot: string | null;
}

/** Reproduz o nome de arquivo que `uploadPart` gerou para (slug, partNo). */
function nomeParte(slug: string, partNo: number): string {
  const sufixo = `_part_${partNo}.mp4`;
  const base = slug.length + sufixo.length > 60 ? slug.slice(0, 60 - sufixo.length) : slug;
  return `${base}${sufixo}`;
}

function nomeDoDoc(msg: Api.Message): string | null {
  const doc = msg.document ?? null;
  if (!doc) return null;
  for (const a of doc.attributes ?? []) {
    if (a instanceof Api.DocumentAttributeFilename && a.fileName) return String(a.fileName);
  }
  return null;
}

async function varrerCanal(): Promise<Map<string, DocInfo>> {
  const cliente = await criarCliente();
  const ent = await comSessao('abrir o canal de storage', () => cliente.getEntity(config.storageChat), 60_000);
  const mapa = new Map<string, DocInfo>();
  let lidos = 0;
  let docs = 0;
  for await (const msg of iterarComTimeout(
    cliente.iterMessages(ent, { limit: 3_000_000 }) as unknown as AsyncIterable<Api.Message>,
    120_000,
    'lendo o canal de storage',
  )) {
    lidos++;
    const nome = nomeDoDoc(msg);
    if (nome) {
      docs++;
      const size = Number(msg.document?.size ?? 0);
      const msgId = Number((msg as { id: number }).id);
      const ant = mapa.get(nome);
      // reenvio da mesma parte: fica a mensagem mais recente
      if (!ant || msgId > ant.msgId) mapa.set(nome, { msgId, size });
      if (docs % 20_000 === 0) logger.info({ lidos, docs }, 'progresso da varredura');
    }
  }
  logger.info({ lidos, docs, unicos: mapa.size }, 'varredura concluída');
  return mapa;
}

async function carregaDump(): Promise<Map<string, DocInfo>> {
  const mapa = new Map<string, DocInfo>();
  const linhas = readFileSync(DUMP, 'utf8').split('\n');
  for (const l of linhas) {
    if (!l.trim()) continue;
    const [nome, size, msgId] = l.split('\t');
    if (!nome) continue;
    mapa.set(nome, { msgId: Number(msgId), size: Number(size) });
  }
  return mapa;
}

/** Contíguo 0..N OU sem is_last OU com buraco. */
async function videosQuebrados(): Promise<VideoQuebrado[]> {
  const r = await q<{ id: number; slug: string; size_bytes: string; bot: string | null }>(
    `WITH agg AS (
        SELECT video_id, count(*) n, min(part_no) mn, max(part_no) mx, bool_or(is_last) tl
          FROM telegram_files GROUP BY video_id
     )
     SELECT v.id, v.slug, v.size_bytes::text AS size_bytes,
            (SELECT bot FROM telegram_files t WHERE t.video_id=v.id AND t.bot IS NOT NULL ORDER BY t.part_no LIMIT 1) AS bot
       FROM videos v LEFT JOIN agg a ON a.video_id=v.id
      WHERE v.status='COMPLETED'
        AND (a.video_id IS NULL OR a.mn IS DISTINCT FROM 0 OR a.n IS DISTINCT FROM a.mx-a.mn+1 OR NOT a.tl)
      ORDER BY v.id`,
  );
  return r.rows.map((x) => ({ id: Number(x.id), slug: x.slug, sizeBytes: Number(x.size_bytes), bot: x.bot }));
}

interface PlanoVideo extends VideoQuebrado {
  partes: { partNo: number; msgId: number; size: number }[];
  soma: number;
}

async function montarPlano(mapa: Map<string, DocInfo>): Promise<PlanoVideo[]> {
  const quebrados = await videosQuebrados();
  const plano: PlanoVideo[] = [];
  for (const v of quebrados) {
    const partes: PlanoVideo['partes'] = [];
    let n = 0;
    for (;;) {
      const info = mapa.get(nomeParte(v.slug, n));
      if (!info) break;
      partes.push({ partNo: n, msgId: info.msgId, size: info.size });
      n++;
      if (n > 2000) break;
    }
    const soma = partes.reduce((s, p) => s + p.size, 0);
    plano.push({ ...v, partes, soma });
  }
  return plano;
}

async function modoJanela(ini: number, fim: number): Promise<void> {
  const cliente = await criarCliente();
  const ent = await comSessao('abrir o canal de storage', () => cliente.getEntity(config.storageChat), 60_000);
  const ids: number[] = [];
  for (let i = ini; i <= fim; i++) ids.push(i);
  const msgs = await cliente.getMessages(ent, { ids });
  const arr = Array.isArray(msgs) ? msgs : [msgs];
  for (const m of arr) {
    const nome = nomeDoDoc(m as Api.Message);
    if (nome) console.log(`${(m as Api.Message).id}\t${(m as Api.Message).document?.size}\t${nome}`);
  }
}

async function modoDump(): Promise<void> {
  const mapa = await varrerCanal();
  writeFileSync(DUMP, '');
  const buf: string[] = [];
  for (const [nome, info] of mapa) buf.push(`${nome}\t${info.size}\t${info.msgId}`);
  appendFileSync(DUMP, buf.join('\n') + '\n');
  logger.info({ arquivo: DUMP, unicos: mapa.size }, 'dump gravado');
}

async function modoPlano(): Promise<void> {
  if (!existsSync(DUMP)) throw new Error(`run 'dump' antes; ${DUMP} não existe`);
  const mapa = await carregaDump();
  const plano = await montarPlano(mapa);
  const ok = plano.filter((p) => p.partes.length > 0 && p.soma === p.sizeBytes);
  const parcial = plano.filter((p) => p.partes.length > 0 && p.soma !== p.sizeBytes);
  const vazio = plano.filter((p) => p.partes.length === 0);
  logger.info(
    {
      quebrados: plano.length,
      recuperaveis_ok: ok.length,
      recuperaveis_soma_difere: parcial.length,
      sem_mensagens: vazio.length,
    },
    'plano',
  );
  console.log('\n--- amostra dos recuperáveis (soma == size) ===');
  for (const p of ok.slice(0, 20)) console.log(`${p.id} ${p.slug} partes=${p.partes.length} soma=${p.soma} size=${p.sizeBytes}`);
  console.log('\n--- soma diverge (size_bytes provavelmente estale) ===');
  for (const p of parcial.slice(0, 15)) console.log(`${p.id} ${p.slug} partes=${p.partes.length} soma=${p.soma} size_bytes=${p.sizeBytes}`);
  console.log('\n--- sem nenhuma mensagem no canal ===');
  for (const p of vazio.slice(0, 30)) console.log(`${p.id} ${p.slug} size=${p.sizeBytes}`);
  logger.info({ ok: ok.length, parcial: parcial.length, vazio: vazio.length }, 'resumo do plano');
}

async function modoTestar(): Promise<void> {
  // pega uma linha real de cada bot e tenta forwardMessage para obter o file_id
  const r = await q<{ video_id: number; part_no: number; chat_id: string; message_id: string; file_id: string; bot: string }>(
    `SELECT video_id, part_no, chat_id::text, message_id::text, file_id, bot
       FROM telegram_files
      WHERE message_id IS NOT NULL AND file_id <> '' AND bot IN ('principal','secundario')
      ORDER BY random() LIMIT 4`,
  );
  const alvo = Number(config.adminTgId);
  for (const row of r.rows) {
    const token = row.bot === 'secundario' ? config.botToken2 : config.botToken;
    const url = `${config.botApiUrl}/bot${token}/forwardMessage`;
    const body = new URLSearchParams({
      chat_id: String(alvo),
      from_chat_id: row.chat_id,
      message_id: row.message_id,
    });
    try {
      const res = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(40_000) });
      const j = (await res.json()) as { ok?: boolean; result?: { message_id?: number; document?: { file_id?: string } }; description?: string };
      const igual = j.result?.document?.file_id === row.file_id;
      logger.info({ bot: row.bot, msgId: row.message_id, ok: !!r, erro: json?.description, fileIdIgual: igual }, 'teste forward');
      if (json.ok && bid) {
        await fetch(`${config.botApiUrl}/bot${token}/deleteMessage`, {
          method: 'POST',
          body: new URLSearchParams({ chat_id: String(alvo), message_id: String(bid) }),
        });
      }
    } catch (e) {
      logger.warn({ bot: row.bot, err: (e as Error).message }, 'forward falhou');
    }
  }
}

async function modoAplicar(): Promise<void> {
  if (!existsSync(DUMP)) throw new Error(`run 'dump' antes; ${DUMP} não existe`);
  const mapa = await carregaDump();
  const plano = await montarPlano(mapa);
  const recuperaveis = plano.filter((p) => p.partes.length > 0);
  logger.info({ total: plano.length, recuperaveis: recuperaveis.length }, 'aplicando recuperação');

  let partesNovas = 0;
  let videosOk = 0;
  const naoRecuperaveis: string[] = [];

  for (const v of recuperaveis) {
    const bot = v.bot ?? 'principal';
    // ordem crescente de part_no: offsets = soma acumulada
    let offset = 0;
    const maxPart = v.partes[v.partes.length - 1].partNo;
    for (const p of v.partes) {
      const isLast = p.partNo === maxPart;
      // parte já existente: preserva file_id/local_path/cdn_path e só corrige offset/is_last
      const r = await q(
        `UPDATE telegram_files
            SET offset_in_video = $4, is_last = $5, size_bytes = $3
          WHERE video_id = $1 AND part_no = $2`,
        [v.id, p.partNo, p.size, offset, isLast],
      );
      if (r.rowCount === 0) {
        await q(
          `INSERT INTO telegram_files
             (video_id, part_no, chat_id, message_id, file_id, file_unique_id,
              size_bytes, offset_in_video, is_last, bot, status, uploaded_at)
           VALUES ($1,$2,$3,$4,'','',$5,$6,$7,$8,'UPLOADED', now())`,
          [v.id, p.partNo, config.storageChat, p.msgId, p.size, offset, isLast, 'mtproto'],
        );
        partesNovas++;
      }
      offset += p.size;
    }
    // alinha o tamanho do vídeo com a soma real das partes recuperadas
    if (offset !== v.sizeBytes) {
      await q(`UPDATE videos SET size_bytes = $2, updated_at = now() WHERE id = $1`, [v.id, offset]);
    }
    videosOk++;
    if (videosOk % 50 === 0) logger.info({ videosOk, partesNovas }, 'progresso');
  }

  for (const v of plano) {
    if (v.partes.length === 0) naoRecuperaveis.push(`${v.id}\t${v.slug}\t${v.sizeBytes}`);
  }
  if (naoRecuperaveis.length) {
    writeFileSync('/root/vod/data/nao-recuperaveis.txt', naoRecuperaveis.join('\n') + '\n');
  }
  logger.info({ videosOk, partesNovas, naoRecuperaveis: naoRecuperaveis.length }, 'recuperação concluída');
}

async function main(): Promise<void> {
  if (MODO === 'dump') return modoDump();
  if (MODO === 'janela') return modoJanela(Number(process.argv[3]), Number(process.argv[4]));
  if (MODO === 'plano') return modoPlano();
  if (MODO === 'testar') return modoTestar();
  if (MODO === 'aplicar') {
    if (!APLICAR) logger.warn('aplicar');
    return modoAplicar();
  }
  throw new Error(`modo inválido: ${MODO}`);
}

await main().then(() => pool.end()).catch((e) => {
  logger.error({ err: (e as Error).message, stack: (e as Error).stack }, 'falhou');
  pool.end().finally(() => process.exit(1));
});
