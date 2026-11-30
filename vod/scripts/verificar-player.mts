/**
 * Verificação de reprodução de TODO o acervo, pelo mesmo caminho que o VLC usa.
 *
 * Reproduz o que o player faz de verdade: abre o início, dá um seek no meio e
 * outro no fim. Só pedir o byte 0 não prova nada — foi exatamente assim que
 * movies truncados passavam: o começo funcionava e o seek dava 416.
 *
 * Roda em background porque o acervo tem mais de mil filmes e o Telegram limita
 * por bot. Grava os que falham em /var/lib/vod/reparo-falhas.log para reteste.
 *
 * Uso: node --experimental-strip-types scripts/verificar-player.mts
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { pegar, liberar } from './bot-lock.mts';
import { config } from '/root/vod/src/config/config.ts';
import { q, pool } from '/root/vod/src/db/client.ts';

const BASE = `${config.vodDomain.replace(/^https?:\/\//, 'https://')}/v/`;
const ARQ_CURSOR = '/var/lib/vod/verificar-cursor.json';
const ARQ_FALHAS = '/var/lib/vod/reparo-falhas.log';
const TIMEOUT = Number(process.env.TIMEOUT ?? 120_000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 2);
const TAM = Number(process.env.TAM ?? 262_144); // 256 KiB por ponto: suficiente e barato

let parando = false;
process.on('SIGTERM', () => { parando = true; });
process.on('SIGINT', () => { parando = true; });

const resumo = { ok: 0, falha: 0 };

function carregar(): number {
  if (!existsSync(ARQ_CURSOR)) return 0;
  try { return Number(JSON.parse(readFileSync(ARQ_CURSOR, 'utf8')).cursor ?? 0); }
  catch { return 0; }
}

async function pedir(slug: string, ini: number): Promise<{ status: number; bytes: number }> {
  try {
    const r = await fetch(BASE + slug, {
      headers: { Range: `bytes=${ini}-${ini + TAM - 1}` },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const b = await r.arrayBuffer();
    return { status: r.status, bytes: b.byteLength };
  } catch (e) {
    throw new Error((e as Error).message);
  }
}

async function verificar(slug: string, total: number): Promise<string | null> {
  const pontos: [string, number][] = [
    ['inicio', 0],
    ['meio', Math.floor(total / 2)],
    ['fim', Math.max(0, total - TAM)],
  ];
  for (const [nome, ini] of pontos) {
    try {
      const { status, bytes } = await pedir(slug, ini);
      if (status !== 206 && status !== 200) return `${nome}: HTTP ${status}`;
      if (bytes === 0) return `${nome}: 0 bytes`;
    } catch (e) {
      return `${nome}: ${(e as Error).message.slice(0, 60)}`;
    }
  }
  return null;
}

async function main(): Promise<void> {
  const videos = (await q<{ id: number; slug: string; total: number }>(
    `SELECT v.id, v.slug, COALESCE(sum(t.size_bytes),0)::bigint AS total
       FROM videos v JOIN telegram_files t ON t.video_id = v.id
      WHERE v.status = 'COMPLETED' AND t.status='UPLOADED' AND t.file_id<>''
      GROUP BY v.id, v.slug
      ORDER BY v.id`,
  )).rows;

  let cursor = carregar();
  if (cursor) console.log(`[verificar] retomando do indice ${cursor}`);
  console.log(`[verificar] ${videos.length} filmes no acervo`);

  let i = cursor;
  let ultimoLog = Date.now();

  while (i < videos.length && !parando) {
    const fatia = videos.slice(i, i + CONCURRENCY);

    // Nao testa enquanto o reparo esta usando o bot. Sem esta guarda, a mesma
    // fila que resolve reposicao de path tornava o teste LENTO o suficiente para
    // estourar o proprio timeout — e saia 'FALHOU' num filme que passava
    // com folga no instante seguinte. Espera em vez de mentir.
    while (!pegar() && !parando) {
      console.log('[verificar] bot ocupado pelo reparo; aguardando');
      // 1s: a janela livre do reparo e curtissima (só a pausa entre lotes),
      // e com polling de 15s o verificador quase nunca a pegava.
      await new Promise((r) => setTimeout(r, 1_000));
    }
    if (parando) break;

    try {
      await Promise.all(fatia.map(async (v) => {
        const erro = await verificar(v.slug, Number(v.total));
        if (erro) {
          resumo.falha++;
          appendFileSync(ARQ_FALHAS, `${new Date().toISOString()} ${v.slug} ${erro}\n`);
          console.log(`[verificar] FALHOU ${v.slug} ${erro}`);
        } else {
          resumo.ok++;
        }
        i++;
      }));
    } finally {
      liberar();
    }

    if (Date.now() - ultimoLog > 60_000) {
      ultimoLog = Date.now();
      writeFileSync(ARQ_CURSOR, JSON.stringify({ cursor: i }));
      const pct = ((i / videos.length) * 100).toFixed(1);
      console.log(`[verificar] ${i}/${videos.length} (${pct}%) ok=${resumo.ok} falhas=${resumo.falha}`);
    }
  }

  writeFileSync(ARQ_CURSOR, JSON.stringify({ cursor: i }));
  console.log(`[verificar] encerrado ${parando ? '(SIGTERM)' : '(completo)'} ${JSON.stringify(resumo)}`);
  await pool.end();
  process.exit(0);
}

await main();