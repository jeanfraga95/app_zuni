import { q } from './src/db/client.ts';
const r = await q(`
  SELECT v.is_series, count(*)::int AS n
  FROM video_categories vc
  JOIN videos v ON v.id = vc.video_id
  JOIN categories c ON c.id = vc.category_id
  WHERE c.slug = 'amazon_prime_video' AND c.kind = 'm'
  GROUP BY v.is_series
`);
console.log(JSON.stringify(r.rows));
