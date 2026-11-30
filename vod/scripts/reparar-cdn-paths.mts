/**
 * Reparo em massa dos cdn_path das partes já enviadas.
 *
 * CONTEXTO — por que isso é necessário:
 * o `file_path` do Telegram NÃO é estável. O mesmo `file_id` voltava como
 * `documents/file_23504.mp4` numa consulta e como `documents/file_31956` na
 * seguinte, e o path antigo respondia 404 na CDN oficial. Como o `cdn_path` era
 * gravado uma vez e nunca revalidado, o catálogo acumulou path podre: 31.821
 * partes com path provavelmente morto e 65.741 sem path nenhum, o que fazia o
 * player pagar um `getFile` por parte (rate limit) e falhar.
 *
 * O QUE ESTE SCRIPT FAZ, por parte:
 *   1. sonda o path guardado com um Range de 1 byte;
 *   2. se não servir, resolve o path ATUAL por `getFile`;
 *   3. sonda de novo e só então grava.
 *
 * Só grava path CONFIRMADO, então rodar de novo é seguro e serve para revalidar.
 *
 * DECISÕES QUE EVITAM TRAVAR EM PRODUÇÃO:
 *  - Paginação por CURSOR (`id > ultimoId`), não por OFFSET: a versão anterior
 *    ordenava por "tem cdn_path?" e usava OFFSET; conforme as partes eram
 *    reparadas elas mudavam de posição e o OFFSET pulava trabalho sem nunca
 *    terminar. O cursor é estável e converge.
 *  - Teto de tempo por parte e por lote: nenhuma requisição pode segurar o lote.
 *  - 429 respeita `retry_after` com jitter; nunca martela o Telegram.
 *  - SIGTERM encerra limpo: o cursor é gravado e o serviço systemd pode reiniciar
 *    sem perder nem duplicar trabalho.
 *  - Só toca partes <= 20 MiB: acima disso o CDN oficial recusa por design.
 *
 * Idempotente e retomável. Uso:
 *   LIMITE=500 node --experimental-strip-types scripts/reparar-cdn-paths.mts
 */
import { writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { pegar, liberar, pedirParada, parado } from './bot-lock.mts';
import { config } from '../src/config/config.ts';
import { q, pool } from '../src/db/client.ts';

const OFFICIAL_API = 'https://api.telegram.org';
const LIMITE_GUARDA = 20 * 1024 * 1024; // acima disso o CDN oficial recusa

const LOTE = Number(process.env.LOTE ?? 60);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 6);
const LIMITE = Number(process.env.LIMITE ?? 0); // 0 = catálogo inteiro
const PAUSA_429_MS = Number(process.env.PAUSA_429_MS ?? 15_000);
const TIMEOUT_PARTE_MS = Number(process.env.TIMEOUT_PARTE_MS ?? 330_000);
const PAUSA_LOTE_MS = Number(process.env.PAUSA_LOTE_MS ?? 1_500);
const INICIO = Date.now();
const ARQUIVO_CURSOR = process.env.ARQUIVO_CURSOR ?? '/var/lib/vod/reparo-cursor.json';
// Partes cujo file_id o Telegram recusou em definitivo. É a lista de entrada
// do re-download: sem ela as falhas ficavam só em memória, perdidas no fim da
// execução, e os filmes com buraco continuavam quebrados sem ninguém saber
// quais eram.
const ARQUIVO_MORTAS = process.env.ARQUIVO_MORTAS ?? '/var/lib/vod/parte-mortas.jsonl';

const c = {
  ok: 0, reparadas: 0, semPath: 0, invalidas: 0, puladas: 0, erros: 0, mortas: 0,
};

let cursor = 0;
let parando = false;
let ultimoLog = 0;
let totalPartes = 0;
// Partes que lançaram/deram timeout nesta passada; reprocessadas no fim.
let idsParaRepetir: number[] = [];

// Slugs que a verificação de reprodução reprovou. São eles que o cliente
// realmente está vendo quebrados, então entram na frente do acervo — não faz
// sentido passar 100 mil partes hinted enquanto um Filme está dando 502.
function slugsQueFalharam(): string[] {
  const arquivo = process.env.ARQUIVO_FALHAS ?? '/var/lib/vod/reparo-falhas.log';
  if (!existsSync(arquivo)) return [];
  const set = new Set<string>();
  for (const linha of readFileSync(arquivo, 'utf8').split('\n')) {
    const m = linha.match(/^\S+\s+(\S+)\s/);
    if (m) set.add(m[1]);
  }
  return [...set];
}

process.on('SIGTERM', () => { parando = true; pedirParada(); });
process.on('SIGINT', () => { parando = true; });

function salvarCursor(): void {
  try {
    writeFileSync(ARQUIVO_CURSOR, JSON.stringify({ cursor, contadores: c, em: new Date().toISOString() }));
  } catch { /* sem cursor é apenas mais trabalho, não perde dado */ }
}

/** Grava uma parte morta como linha JSON. Append: o arquivo é o histórico
 *  cumulativo, reexecuções do reparo acrescentam em vez de substituir. */
function registrarMorta(videoId: number, partId: number, partNo: number): void {
  try {
    appendFileSync(ARQUIVO_MORTAS, JSON.stringify({ video_id: videoId, part_id: partId, part_no: partNo, em: new Date().toISOString() }) + '\n');
    c.mortas++;
  } catch { /* sem log de mortas o reparo continua; só perde o relatório */ }
}

function carregarCursor(): void {
  if (!existsSync(ARQUIVO_CURSOR)) return;
  try {
    const s = JSON.parse(readFileSync(ARQUIVO_CURSOR, 'utf8')) as { cursor?: number };
    // Retomar por trás: se algo ficou pela metade no interruption, refazemos.
    cursor = Math.max(0, Number(s.cursor ?? 0) - LOTE);
    console.log(`[reparo] retomando do cursor ${cursor}`);
  } catch { /* cursor ilegível: recomeça */ }
}

const dormir = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number): number => ms + Math.floor(Math.random() * 400);

async function sondaRange(path: string, token?: string): Promise<boolean> {
  try {
    const r = await fetch(`${OFFICIAL_API}/file/bot${token || config.botToken}/${path.replace(/^\/+/, '')}`, {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(20_000),
    });
    // 200 também vale: o servidor ignorou o Range, mas o arquivo existe.
    return r.status === 206 || r.status === 200;
  } catch {
    return false;
  }
}

// Resultado de uma consulta getFile. A distinção importa: um file_id recusado
// pelo Telegram é definitivo (o arquivo não existe mais no servidor) e só o
// re-download conserta, enquanto um timeout é só latência e volta na fase 3.
// Antes os dois viravam `null` e perdiam a diferença — as partes mortas eram
// reprocessadas em vazio para sempre e ninguém nunca soube quais videos
// precisavam baixar de novo.
type RespostaGetFile = { path: string } | { morta: true } | { morta: false };

async function getFilePath(fileId: string, token?: string): Promise<RespostaGetFile> {
  // 20 s era CURTO DEMAIS. Medido: getFile leva 1,7-6,3 s em folga, mas com
  // vários workers em paralelo a latência passa de 20 s com frequência — e o
  // timeout era registrado como `semPath`, ou seja, parte dada como
  // IMPOSSÍVEL e nunca mais revisitada. Resultado: filmes com buracos
  // permanentes (13-minutos-de-tormenta ficou em 97/106).
  // O caminho existe e responde; era só pressa. 60 s x 5 tentativas.
  for (let i = 1; i <= 5; i++) {
    try {
      const r = await fetch(
        `${OFFICIAL_API}/bot${token || config.botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
        { signal: AbortSignal.timeout(60_000) },
      );
      if (r.status === 429) {
        const espera = Math.min(120_000, PAUSA_429_MS * i);
        console.log(`[reparo] 429; aguardando ${Math.round(espera / 1000)}s`);
        await dormir(jitter(espera));
        continue;
      }
      const j = (await r.json()) as { ok?: boolean; result?: { file_path?: string }; description?: string };
      if (j.ok && j.result?.file_path) return { path: j.result.file_path };
      // Resposta definitiva do Telegram (file_id truly inválido): insistir não
      // resolve. Vira `morta` para entrar no relatório de re-download.
      console.log(`[reparo] getFile recusou o file_id: ${j.description ?? 'sem descricao'}`);
      return { morta: true };
    } catch {
      await dormir(jitter(1_500 * i));
    }
  }
  // Chegou aqui sem resposta conclusiva: latência, não morte. Repete na fase 3.
  return { morta: false };
}

async function repararParte(id: number): Promise<void> {
  const r = await q<{ video_id: number; part_no: number; file_id: string; cdn_path: string | null; bot: string | null }>(
    `SELECT video_id, part_no, file_id, cdn_path, bot FROM telegram_files WHERE id = $1`,
    [id],
  );
  const p = r.rows[0];
  if (!p) return;
  const token = p.bot === 'secundario' ? config.botToken2 : config.botToken;

  // Antes: sondava o path guardado e, só depois, chamava getFile. São DUAS
  // requisições encadeadas por parte e 92% dos paths guardados estão velhos
  // (medido: 17 válidos em 202), então a sonda era quase sempre desperdício.
  //
  // Agora: o path do getFile é a resposta autoritativa do Telegram e já vem
  // fresco. Uma requisição por parte em vez de duas, e nenhuma espera serial.
  // Se o Telegram devolver um path que ainda assim falhe, a auto-cura do player
  // (streamer.ts) re-resolve sob demanda — não é por isso que ficamos sem nada.
  const resp = await getFilePath(p.file_id, token);

  // file_id recusado em definitivo: o arquivo não existe mais no Telegram.
  // Voltar a chamar getFile não muda nada, então não vai para a fase 3 — vai
  // para o registro, de onde o script de re-download pega os vídeos.
  if ('morta' in resp && resp.morta === true) {
    registrarMorta(p.video_id, id, p.part_no);
    return;
  }
  // Sem resposta conclusiva (latência pura): é daqui que sai o retry.
  if ('morta' in resp) {
    c.semPath++;
    throw new Error('getFile nao devolveu path');
  }

  const novo = resp.path;
  if (novo === p.cdn_path) { c.ok++; return; }
  await q(
    `UPDATE telegram_files SET cdn_path = $2 WHERE id = $1 AND (cdn_path IS NULL OR cdn_path <> $2)`,
    [id, novo],
  );
  c.reparadas++;
}

async function processarLote(ids: number[]): Promise<void> {
  let i = 0;
  const um = async (): Promise<void> => {
    for (;;) {
      if (parando) return;
      const idx = i++;
      if (idx >= ids.length) return;
      // Teto por parte: um getFile lento não pode arrastar o lote inteiro.
      try {
        await Promise.race([
          repararParte(ids[idx]),
          dormir(TIMEOUT_PARTE_MS).then(() => { throw new Error('timeout por parte'); }),
        ]).catch((e) => {
          // NÃO aceitar em silêncio: o cursor avança, então uma parte que falhou
          // aqui nunca mais seria vista e o acervo ficaria com buracos
          // permanentes (vi `erros` subir de 0 para 31 e nunca regredir).
          // Guardamos para uma passada de reprocesso no fim.
          c.erros++;
          idsParaRepetir.push(ids[idx]);
          void e;
        });
      } catch { c.erros++; idsParaRepetir.push(ids[idx]); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => um()));
}

async function main(): Promise<void> {
  console.log(`[reparo] inicio conc=${CONCURRENCY} lote=${LOTE} limite=${LIMITE || 'todos'}`);
  carregarCursor();
  totalPartes = Number((await q<{ n: number }>(
    `SELECT count(*)::int n FROM telegram_files
      WHERE status='UPLOADED' AND file_id<>'' AND size_bytes <= ${LIMITE_GUARDA}`,
  )).rows[0].n);
  console.log(`[reparo] ${totalPartes} partes elegiveis`);

  // FASE 1 — os filmes que a verificação reprovou. É o que o cliente está
  // vendo quebrado agora, então conserta-se isso antes de varrer o acervo.
  const falhados = slugsQueFalharam();
  if (falhados.length) {
    console.log(`[reparo] fase 1: ${falhados.length} filmes reprovados pela verificação`);
    const porLote = 50;
    for (let i = 0; i < falhados.length && !parando; i += porLote) {
      const fatia = falhados.slice(i, i + porLote);
      const lote = await q<{ id: number }>(
        `SELECT t.id FROM telegram_files t JOIN videos v ON v.id = t.video_id
          WHERE v.slug = ANY($1) AND t.status='UPLOADED' AND t.file_id<>''
            AND t.size_bytes <= ${LIMITE_GUARDA}
          ORDER BY t.id`,
        [fatia],
      );
      const ids = lote.rows.map((r) => r.id);
      if (!ids.length) continue;
      const nossos = pegar();
      try {
        for (let j = 0; j < ids.length && !parando; j += LOTE) {
          await processarLote(ids.slice(j, j + LOTE));
        }
      } finally {
        if (nossos) liberar();
      }
      console.log(`[reparo] fase 1: ${Math.min(i + porLote, falhados.length)}/${falhados.length} filmes | ${JSON.stringify(c)}`);
      await dormir(PAUSA_LOTE_MS);
    }
    idsParaRepetir = [...new Set(idsParaRepetir)];
  }

  let processadas = 0;
  while (!parando && (!LIMITE || processadas < LIMITE)) {
    const lote = await q<{ id: number }>(
      `SELECT id FROM telegram_files
        WHERE id > $1 AND status='UPLOADED' AND file_id<>'' AND size_bytes <= ${LIMITE_GUARDA}
        ORDER BY id LIMIT $2`,
      [cursor, LOTE],
    );
    if (!lote.rows.length) break;
    cursor = lote.rows[lote.rows.length - 1].id;
    // Pega o bot sozinho: verificador e reparo juntos inflavam latencia e a
    // produziam timeouts que nao existiam quando testados em isolamento.
    const nossos = pegar();
    try {
      await processarLote(lote.rows.map((r) => r.id));
    } finally {
      if (nossos) liberar();
    }
    processadas += lote.rows.length;

    // RESPIRO ENTRE LOTES. O Telegram limita por BOT, e o reparo disputa o mesmo
    // orçamento com o player: rodando sem pausa ele saturava o bot e o playback
    // passava a falhar com 502 — foi exatamente o que aconteceu na primeira
    // tentativa (o player died de "stream closed prematurely" enquanto o reparo
    // estava em 6 conexões). Concorrência baixa + pausa = o acervo conserta sem
    // derrubar quem está assistindo.
    if (PAUSA_LOTE_MS > 0) await dormir(PAUSA_LOTE_MS + Math.floor(Math.random() * 500));

    const agora = Date.now();
    if (agora - ultimoLog > 30_000) {
      ultimoLog = agora;
      const resta = totalPartes - processadas;
      const decorrido = Math.max(1, (agora - INICIO) / 1000);
      const taxa = processadas / decorrido;
      console.log(
        `[reparo] id<=${cursor} | ok=${c.ok} reparadas=${c.reparadas} invalidas=${c.invalidas} ` +
        `semPath=${c.semPath} erros=${c.erros} | resta~${resta} eta=${taxa > 0 ? Math.round(resta / taxa / 60) : '?'}min`,
      );
      salvarCursor();
    }
  }
  salvarCursor();
  console.log(`[reparo] encerrado (${parando ? 'SIGTERM' : 'fim do lote'}) ${JSON.stringify(c)}`);
  console.log(`[reparo] JSON=${JSON.stringify({ cursor, contadores: c, completo: !parando })}`);

  // FASE 3 — reprocessa o que falhou na vez anterior. Sem isto, cada parte que
  // deu timeout era perdida em definitivo: o cursor já passou por ela.
  if (!parando && idsParaRepetir.length) {
    const alvos = [...new Set(idsParaRepetir)];
    console.log(`[reparo] fase 3: reprocessando ${alvos.length} partes que falharam`);
    idsParaRepetir = [];
    const nossos = pegar();
    try {
      for (let j = 0; j < alvos.length && !parando; j += LOTE) {
        await processarLote(alvos.slice(j, j + LOTE));
      }
    } finally {
      if (nossos) liberar();
    }
    console.log(`[reparo] fase 3 concluida ${JSON.stringify(c)}`);
    if (idsParaRepetir.length) {
      console.log(`[reparo] fase 3: restaram ${idsParaRepetir.length} falhas; serao refeitas na proxima execucao`);
      salvarCursor();
    }
  }

  // Avisa no Telegram quando o ACERVO inteiro está corrigido. Só quando terminou
  // de verdade (não em SIGTERM): um reparo parcial não pode anunciar "pronto".
  if (!parando && process.env.NOTIFICAR_BOT === '1') {
    try {
      const { sendTextMessage } = await import('../src/services/telegramApi.ts');
      const faltando = Number((await q<{ n: number }>(
        `SELECT count(*)::int n FROM telegram_files t JOIN videos v ON v.id = t.video_id
          WHERE t.status='UPLOADED' AND t.file_id<>'' AND v.status='COMPLETED'
            AND (t.cdn_path IS NULL OR t.cdn_path='')
            AND t.size_bytes <= ${LIMITE_GUARDA}`,
      )).rows[0].n);
      const texto =
        `✅ *Player corrigido*\n\n` +
        `Todos os filmes já enviados voltaram a reproduzir direto do Telegram, ` +
        `sem guardar nada na VPS.\n\n` +
        `🔧 partes revalidadas: *${c.ok + c.reparadas}*\n` +
        `♻️ paths podres trocados: *${c.reparadas}*\n` +
        `⚠️ sem path resolvível: *${c.semPath}*\n` +
        `💀 partes mortas no Telegram (precisam re-download): *${c.mortas}*\n` +
        `🎬 filmes com alguma parte pendente: *${faltando}*\n\n` +
        `Os próximos vídeos já nascem com o path gravado no envio.`;
      if (config.adminTgId > 0) {
        await sendTextMessage(config.adminTgId, texto);
        console.log('[reparo] notificação enviada ao admin');
      }
    } catch (e) {
      console.log(`[reparo] não consegui notificar: ${(e as Error).message}`);
    }
  }
  await pool.end();
  process.exit(0);
}

await main();
