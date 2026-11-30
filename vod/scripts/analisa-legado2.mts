import { q, pool } from '../src/db/client.ts';

async function main() {
  for (const sid of [10579, 12843]) {
    const s = await q<any>('SELECT id, title, title_normalized FROM series WHERE id=$1', [sid]);
    console.log('=== serie limpa', JSON.stringify(s.rows[0]), '===');
    const e = await q<any>(`
      SELECT se.number sn, e.number en, v.id vid, v.status, v.size_bytes
        FROM seasons se JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
       WHERE se.series_id=$1 ORDER BY se.number, e.number`, [sid]);
    console.log(e.rows.map((x:any)=>`S${x.sn}E${x.en}:${x.status}${x.size_bytes?':'+Math.round(x.size_bytes/1048576)+'MB':''}`).join(' '));
  }
  const st = await q<any>(`
    SELECT v.status, count(*)::int n
      FROM videos v JOIN episodes e ON e.video_id=v.id JOIN seasons se ON se.id=e.season_id
     WHERE se.series_id IN (SELECT id FROM series WHERE title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}')
     GROUP BY 1 ORDER BY n DESC`);
  console.log('status dos 59 legados:', JSON.stringify(st.rows));
  const dup = await q<any>(`
    SELECT count(*)::int n FROM episodes e JOIN seasons se ON se.id=e.season_id
     WHERE se.series_id IN (SELECT id FROM series WHERE title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}')`);
  console.log('episodios legados:', JSON.stringify(dup.rows[0]));
  await pool.end();
  process.exit(0);
}
void main();
