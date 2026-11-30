import { q, pool } from '../src/db/client.ts';
async function main() {
  const a = await q<any>(`SELECT count(*)::int n FROM series WHERE title LIKE '%tvg-logo=%'`);
  console.log('series sujas:', a.rows[0].n);
  const b = await q<any>(`SELECT id,title FROM series WHERE title LIKE '%tvg-logo=%' LIMIT 6`);
  console.log(JSON.stringify(b.rows, null, 1));
  const c = await q<any>(`SELECT count(*)::int n FROM videos WHERE title LIKE '%tvg-logo=%' AND title ~ 'group-title="[^"]*",'`);
  console.log('videos com group-title no titulo:', c.rows[0].n);
  const d = await q<any>(`SELECT count(*)::int n FROM m3u_items WHERE raw_name LIKE '%tvg-logo=%' AND raw_name ~ 'group-title="[^"]*",'`);
  console.log('itens com group-title no nome:', d.rows[0].n);
  const e = await q<any>(`SELECT id,title FROM videos WHERE title LIKE '%tvg-logo=%' AND title !~ 'group-title="[^"]*",' LIMIT 6`);
  console.log('videos sem group-title:', JSON.stringify(e.rows, null, 1));
  await pool.end(); process.exit(0);
}
void main();
