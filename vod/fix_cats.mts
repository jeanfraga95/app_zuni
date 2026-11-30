import { q } from './src/db/client.ts';
// For each slug present in both kinds, move mismatched videos
const r = await q(`
  SELECT m.id AS mid, s.id AS sid, m.slug
  FROM categories m
  JOIN categories s ON s.slug = m.slug AND s.kind = 's' AND m.kind = 'm'
`);
console.log('slugs with both kinds:', r.rows.length);
for (const row of r.rows) {
  const mid = row.mid, sid = row.sid;
  // move series videos from filmes cat to series cat
  await q(`
    INSERT INTO video_categories (video_id, category_id)
    SELECT vc.video_id, $2 FROM video_categories vc
    JOIN videos v ON v.id = vc.video_id
    WHERE vc.category_id = $1 AND v.is_series = true
    ON CONFLICT DO NOTHING
  `, [mid, sid]);
  await q(`
    DELETE FROM video_categories
    WHERE category_id = $1 AND video_id IN (
      SELECT video_id FROM video_categories WHERE category_id = $1
    ) AND video_id IN (SELECT id FROM videos WHERE is_series = true)
  `, [mid]);
  // move non-series videos from series cat to filmes cat
  await q(`
    INSERT INTO video_categories (video_id, category_id)
    SELECT vc.video_id, $1 FROM video_categories vc
    JOIN videos v ON v.id = vc.video_id
    WHERE vc.category_id = $2 AND v.is_series = false
    ON CONFLICT DO NOTHING
  `, [mid, sid]);
  await q(`
    DELETE FROM video_categories
    WHERE category_id = $2 AND video_id IN (SELECT id FROM videos WHERE is_series = false)
  `, [mid, sid]);
}
console.log('done');
