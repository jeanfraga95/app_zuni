/**
 * Verifica, alvo a alvo, se o candidato de URL alternativa (mesma lógica de
 * `tentarUrlAlternativa`) existe e responde de verdade. Diagnóstico de por que
 * a cobertura dizia "497 com candidato prof33" mas o teste prático dava 0/30.
 *
 * Uso: npx tsx scripts/testar-candidatos.mts [host-origem] [limite]
 */
import { q, pool } from '../src/db/client.ts';

const hostFiltro = process.argv[2];
const limite = Number(process.argv[3] ?? 8);

function norm(t: string): string {
  return t
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(S\d{1,2}E\d{1,2}|EP?\d+)\b/gi, ' ')
    .replace(/[-_:.,'"`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function teste(u: string): Promise<number | string> {
  try {
    const r = await fetch(u, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' } });
    const s = r.status;
    await r.body?.cancel();
    return s;
  } catch (e) {
    return 'ERR ' + (e as Error).message.slice(0, 40);
  }
}

const { rows } = await q<{ id: string; slug: string; title: string; host: string }>(
  `WITH agg AS (
      SELECT video_id, count(*)::int n, min(part_no)::int mn, max(part_no)::int mx,
             COALESCE(bool_or(is_last), false) tl
        FROM telegram_files GROUP BY video_id
   )
   SELECT v.id, v.slug, COALESCE(v.title, v.slug) AS title,
          split_part(regexp_replace(v.source_url, '^https?://', ''), '/', 1) AS host
     FROM videos v
     LEFT JOIN agg a ON a.video_id = v.id
    WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
      AND v.source_url LIKE 'http%'
      ${hostFiltro ? "AND v.source_url LIKE '%" + hostFiltro + "%'" : ''}
      AND (COALESCE(a.n,0) = 0 AND v.status = 'COMPLETED'
           OR COALESCE(a.n,0) > 0 AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE))
    ORDER BY v.id
    LIMIT ${limite}`,
);

let vivos = 0;
for (const v of rows) {
  const b = norm(v.title);
  const alvo = `%${b.slice(0, 25)}%`;
  const r = await q<{ url: string }>(
    `SELECT mi.url FROM m3u_items mi
      WHERE translate(lower(mi.raw_name), '-_.,', '    ') LIKE $1
      LIMIT 20`,
    [alvo],
  );
  const c = r.rows.find((x) => x.url.includes('prof33')) ?? r.rows[0];
  const st = c ? await teste(c.url) : '-';
  if (typeof st === 'number' && (st === 200 || st === 206)) vivos++;
  console.log(
    `${String(v.id).padStart(7)} ${v.host.split(':')[0].padEnd(18)} cands=${String(r.rows.length).padStart(3)} -> ${String(st).padEnd(6)} ${c ? c.url.slice(0, 92) : 'NENHUM'}`,
  );
}
console.log(`[teste] ${vivos}/${rows.length} candidatos vivos`);

await pool.end();
process.exit(0);
