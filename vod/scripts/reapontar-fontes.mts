/**
 * Reaponta `source_url` dos vídeos de fonte morta para uma cópia VIVA do mesmo
 * filme já conhecida pelo sistema.
 *
 * POR QUE EXISTE
 * Metade dos vídeos quebrados veio de hosts que morreram de vez (protectioon
 * sem DNS, cdnbrasil/aranha com 404 em tudo). O downloadWorker já tem um
 * fallback por título quando o download falha, mas ele não alcança todo mundo:
 *  - os vídeos de host decretado CAÍDO são expurgados da fila pelo
 *    `purgarJobsDeFontesBaixas` antes de rodar, então nunca chegam no fallback;
 *  - o fallback prefere cdnbrasil (também morto) e gasta as 4 tentativas dele
 *    em URL que não existe.
 *
 * DOIS CANDIDATOS, NESTA ORDEM
 *  1. m3u_items com `video_id = o vídeo`: a importação já deduplicou, é a MESMA
 *     cópia em outro host — sem risco de ser outro filme;
 *  2. título parecido (a MESMA normalização do worker), filtrando por tipo
 *     (filme não pode cair em episódio, via raw_group) — risco pequeno, usado
 *     só quando não há vínculo direto.
 *
 * NENHUM candidato é aplicado sem responder 200/206 num Range de verdade.
 *
 * Uso:
 *   npx tsx scripts/reapontar-fontes.mts                 # dry-run
 *   npx tsx scripts/reapontar-fontes.mts --aplicar       # grava e reenfileira
 */
import { q, pool } from '../src/db/client.ts';
import { enqueue, trackJob } from '../src/queue/queues.ts';

const APLICAR = process.argv.includes('--aplicar');
const UA = 'VLC/3.0.20 LibVLC/3.0.20';

/** Devolve o status se a URL transmitir; null se estiver morta. */
async function viva(url: string): Promise<number | null> {
  try {
    const r = await fetch(url, {
      headers: { Range: 'bytes=0-1023', 'User-Agent': UA },
      signal: AbortSignal.timeout(12_000),
    });
    const s = r.status;
    await r.body?.cancel();
    return s === 200 || s === 206 ? s : null;
  } catch {
    return null;
  }
}

function normalizar(titulo: string): string {
  return titulo
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(S\d{1,2}E\d{1,2}|EP?\d+)\b/gi, ' ')
    .replace(/[-_:.,'"`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function hostDe(url: string): string {
  return url.replace(/^https?:\/\//i, '').split('/')[0];
}

/** 3 URLs sorteadas por host, para descobrir quem está vivo agora. */
async function sondarHosts(): Promise<Set<string>> {
  const { rows } = await q<{ url: string }>(
    `SELECT url FROM (
        SELECT url, split_part(regexp_replace(url, '^https?://', ''), '/', 1) AS host,
               row_number() OVER (PARTITION BY split_part(regexp_replace(url, '^https?://', ''), '/', 1) ORDER BY random()) AS rn
          FROM m3u_items
         WHERE url LIKE 'http%'
     ) t WHERE t.rn <= 3`,
  );
  const vivos = new Set<string>();
  const tentativas = new Map<string, number>();
  for (const r of rows) {
    const h = hostDe(r.url);
    tentativas.set(h, (tentativas.get(h) ?? 0) + 1);
    if (await viva(r.url)) vivos.add(h);
  }
  for (const [h, n] of tentativas) console.log(`[reapontar] host ${h.padEnd(20)} ${vivos.has(h) ? 'VIVO' : 'MORTO'} (${n} sondas)`);
  return vivos;
}

type Alvo = { id: string; slug: string; title: string; status: string; origem: string; kind: string | null };

async function candidatos(a: Alvo, vivos: Set<string>): Promise<string | null> {
  const base = normalizar(a.title ?? a.slug);

  // 1) vínculo direto: a MESMA cópia em outro host.
  const direto = await q<{ url: string }>(
    `SELECT url FROM m3u_items
      WHERE video_id = $1 AND url <> $2 AND url LIKE 'http%'
      ORDER BY CASE WHEN split_part(regexp_replace(url, '^https?://', ''), '/', 1) = ANY($3::text[]) THEN 0 ELSE 1 END, id
      LIMIT 5`,
    [a.id, '', [...vivos]],
  );
  for (const r of direto.rows) if (await viva(r.url)) return r.url;

  // 2) título parecido. Primeiro o título INTEIRO (muito mais apertado); se não
  //    achar, o prefixo de 25 caracteres que o próprio worker usa.
  if (base.length < 3) return null;
  const filtroTipo = a.kind === 'm' ? "AND raw_group NOT ILIKE 'SÉRIES%'" : a.kind === 's' ? "AND raw_group ILIKE 'SÉRIES%'" : '';
  for (const padrao of [`%${base}%`, `%${base.slice(0, 25)}%`]) {
    const fuzzy = await q<{ url: string; raw_name: string }>(
      `SELECT url, raw_name FROM m3u_items
        WHERE translate(lower(raw_name), '-_.,', '    ') LIKE $1
          ${filtroTipo}
          AND url <> $2 AND url LIKE 'http%'
        ORDER BY CASE WHEN split_part(regexp_replace(url, '^https?://', ''), '/', 1) = ANY($3::text[]) THEN 0 ELSE 1 END, id
        LIMIT 8`,
      [padrao, '', [...vivos]],
    );
    // Entre os casados, o mais próximo vence. Sem isto um "Jogos Vorazes A
    // Esperança - O Final" podia cair em "Parte 1" (mesmo prefixo, id menor) e
    // o vídeo subiria com outro filme dentro.
    const ordenados = [...fuzzy.rows].sort(
      (x, y) => Math.abs(normalizar(x.raw_name).length - base.length) - Math.abs(normalizar(y.raw_name).length - base.length),
    );
    let testados = 0;
    for (const r of ordenados) {
      if (testados++ >= 3) break;
      if (await viva(r.url)) return r.url;
    }
    // O título inteiro já achou algo (mesmo que morto): o prefixo de 25 só
    // solta o filtro e aumenta o risco de pegar outro filme — não desce.
    if (fuzzy.rows.length) return null;
  }
  return null;
}

async function main() {
  const vivos = await sondarHosts();
  if (!vivos.size) {
    console.log('[reapontar] nenhum host vivo no momento; nada a fazer');
    await pool.end();
    process.exit(0);
  }

  const { rows } = await q<Alvo>(
    `WITH agg AS (
        SELECT video_id, count(*)::int n, min(part_no)::int mn, max(part_no)::int mx,
               COALESCE(bool_or(is_last), false) tl
          FROM telegram_files GROUP BY video_id
     )
     SELECT v.id, v.slug, COALESCE(v.title, v.slug) AS title, v.status,
            split_part(regexp_replace(v.source_url, '^https?://', ''), '/', 1) AS origem,
            (SELECT c.kind FROM video_categories vc JOIN categories c ON c.id = vc.category_id
              WHERE vc.video_id = v.id LIMIT 1) AS kind
       FROM videos v
       LEFT JOIN agg a ON a.video_id = v.id
      WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
        AND v.source_url LIKE 'http%'
        AND (COALESCE(a.n,0) = 0 AND v.status = 'COMPLETED'
             OR COALESCE(a.n,0) > 0 AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE))
      ORDER BY v.id`,
  );

  const alvos = rows.filter((a) => !vivos.has(hostDe(a.origem)));
  const jaVivos = rows.length - alvos.length;
  console.log(`[reapontar] ${rows.length} alvos; ${jaVivos} já estão em host vivo (intocados); ${alvos.length} precisam de reapontamento`);

  let aplicados = 0;
  let semAlternativa = 0;
  const porHost = new Map<string, { total: number; ok: number; sem: number }>();
  for (const a of alvos) {
    const e = porHost.get(a.origem) ?? { total: 0, ok: 0, sem: 0 };
    e.total++;
    const nova = await candidatos(a, vivos);
    if (!nova) {
      semAlternativa++;
      e.sem++;
      porHost.set(a.origem, e);
      continue;
    }
    e.ok++;
    porHost.set(a.origem, e);
    if (APLICAR) {
      // "COMPLETED sem nenhuma parte" é o único caso em que trocar a origem não
      // basta: sem rebaixar, ninguém chama o download de novo.
      if (a.status === 'COMPLETED') {
        await q(
          `UPDATE videos SET status = 'PENDING', attempts = 0, error = NULL, worker_host = NULL, updated_at = now() WHERE id = $1`,
          [a.id],
        );
      }
      await q(`UPDATE videos SET source_url = $1, updated_at = now() WHERE id = $2`, [nova, a.id]);
      await enqueue('DOWNLOAD', { videoId: Number(a.id), origem: 'reparo' }, 1);
      await trackJob('DOWNLOAD', Number(a.id));
    }
    aplicados++;
    if (aplicados <= 8) console.log(`  ${APLICAR ? 'apontado' : 'candidato'} #${a.id} ${a.slug} -> ${nova.slice(0, 78)}`);
  }

  console.log('[reapontar] por host de origem (total / com alternativa viva / sem):');
  for (const [h, e] of [...porHost.entries()].sort((x, y) => y[1].total - x[1].total)) {
    console.log(`  ${h.padEnd(22)} ${String(e.total).padStart(4)}  ${String(e.ok).padStart(4)}  ${String(e.sem).padStart(4)}`);
  }
  console.log(
    APLICAR
      ? `[reapontar] ${aplicados} reapontados e reenfileirados; ${semAlternativa} continuam sem origem viva`
      : `[reapontar] dry-run: ${aplicados} teriam nova URL; ${semAlternativa} continuam sem origem viva`,
  );
  await pool.end();
  process.exit(0);
}

await main();
