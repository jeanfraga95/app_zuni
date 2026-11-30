import { q, pool } from '../src/db/client.ts';
async function main() {
  const a = await q<any>(`SELECT count(*)::int v FROM videos WHERE title LIKE '%tvg-logo=%'`);
  const b = await q<any>(`SELECT count(*)::int i FROM m3u_items WHERE raw_name LIKE '%tvg-logo=%'`);
  console.log('restam videos/itens sujos:', a.rows[0].v, b.rows[0].i);
  for (const sid of [8254, 8255, 8256, 8257, 8258]) {
    const s = await q<any>('SELECT title, title_normalized FROM series WHERE id=$1', [sid]);
    const eps = await q<any>(`
      SELECT se.number sn, e.number en, v.title, v.status
        FROM seasons se JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
       WHERE se.series_id=$1 ORDER BY se.number, e.number LIMIT 4`, [sid]);
    const n = await q<any>(`SELECT count(*)::int n FROM seasons se JOIN episodes e ON e.season_id=se.id WHERE se.series_id=$1`, [sid]);
    console.log(`#${sid} "${s.rows[0].title.slice(0,60)}" norm="${s.rows[0].title_normalized.slice(0,50)}" eps=${n.rows[0].n}`);
    for (const e of eps.rows) console.log('   S'+e.sn+'E'+e.en, e.status, '|', String(e.title).slice(0,80));
  }
  await pool.end(); process.exit(0);
}
void main();
