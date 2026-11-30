import { q } from './src/db/client.ts';
const r = await q(`
  SELECT c.slug, c.kind, count(*)::int AS n
  FROM categories c
  JOIN video_categories vc ON vc.category_id = c.id
  JOIN videos v ON v.id = vc.video_id
  WHERE c.slug ILIKE '%prime%' OR c.slug ILIKE '%amazon%'
  GROUP BY c.slug, c.kind
  ORDER BY c.slug, c.kind
`);
console.log(JSON.stringify(r.rows, null, 2));
