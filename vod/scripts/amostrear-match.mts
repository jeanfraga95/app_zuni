/**
 * Amostra do match por TÍTULO (prefixo de 25 chars, a mesma lógica de
 * `tentarUrlAlternativa` e de `reapontar-fontes.mts`), mostrando o título do
 * vídeo ao lado dos nomes casados — inspeção do risco de pegar outro filme.
 *
 * Uso: npx tsx scripts/amostrear-match.mts [host-origem] [limite]
 */
import { q, pool } from '../src/db/client.ts';

const origem = process.argv[2] ?? '%';
const limite = Number(process.argv[3] ?? 6);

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

const { rows } = await q<{ id: string; title: string; kind: string | null }>(
  `WITH agg AS (
      SELECT video_id, count(*)::int n, min(part_no)::int mn, max(part_no)::int mx, COALESCE(bool_or(is_last), false) tl
        FROM telegram_files GROUP BY video_id
   )
   SELECT v.id, COALESCE(v.title, v.slug) AS title,
          (SELECT c.kind FROM video_categories vc JOIN categories c ON c.id = vc.category_id WHERE vc.video_id = v.id LIMIT 1) AS kind
     FROM videos v
     LEFT JOIN agg a ON a.video_id = v.id
    WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
      AND v.source_url LIKE $1
      AND (COALESCE(a.n,0) = 0 AND v.status = 'COMPLETED'
           OR COALESCE(a.n,0) > 0 AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE))
    ORDER BY v.id
    LIMIT ${limite * 3}`,
  [origem],
);

let n = 0;
for (const v of rows) {
  if (n >= limite) break;
  const b = norm(v.title);
  if (b.length < 3) continue;
  const alvo = `%${b.slice(0, 25)}%`;
  const filtroTipo = v.kind === 'm' ? "AND mi.raw_group NOT ILIKE 'SÉRIES%'" : v.kind === 's' ? "AND mi.raw_group ILIKE 'SÉRIES%'" : '';
  const r = await q<{ raw_name: string }>(
    `SELECT mi.raw_name FROM m3u_items mi
      WHERE translate(lower(mi.raw_name), '-_.,', '    ') LIKE $1 ${filtroTipo}
        AND mi.url LIKE '%prof33%'
      ORDER BY mi.id LIMIT 4`,
    [alvo],
  );
  if (!r.rows.length) continue;
  n++;
  console.log(`[${v.kind ?? '-'}] ${v.title}`);
  for (const x of r.rows) console.log(`      -> ${x.raw_name}`);
}
await pool.end();
process.exit(0);
