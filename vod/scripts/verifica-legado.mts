import { q, pool } from '../src/db/client.ts';
async function main() {
  const a = await q<any>(`SELECT count(*)::int n FROM series WHERE title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}'`);
  console.log('series com SxxEyy restantes:', a.rows[0].n);
  for (const sid of [10579, 12843, 15349, 15367]) {
    const s = await q<any>(`SELECT s.id,s.title,s.title_normalized,count(e.id)::int eps,
        (SELECT string_agg('S'||se.number||'E'||e2.number, ' ' ORDER BY se.number,e2.number)
           FROM seasons se JOIN episodes e2 ON e2.season_id=se.id WHERE se.series_id=s.id) nums,
        (SELECT string_agg(DISTINCT v.status, ',') FROM seasons se JOIN episodes e2 ON e2.season_id=se.id JOIN videos v ON v.id=e2.video_id WHERE se.series_id=s.id) st
      FROM series s LEFT JOIN seasons se ON se.series_id=s.id LEFT JOIN episodes e ON e.season_id=se.id
      WHERE s.id=$1 GROUP BY s.id`, [sid]);
    console.log(JSON.stringify(s.rows[0]));
  }
  const b = await q<any>(`SELECT count(*)::int n FROM videos v WHERE v.is_series AND v.status='PENDING' AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.video_id=v.id)`);
  console.log('PENDING serie orfaos:', b.rows[0].n);
  const c = await q<any>(`SELECT v.id,v.title FROM videos v JOIN episodes e ON e.video_id=v.id JOIN seasons se ON se.id=e.season_id WHERE se.series_id IN (15349,15367) ORDER BY se.series_id,e.number LIMIT 14`);
  console.log('titulos limpos:', JSON.stringify(c.rows,null,0));
  await pool.end(); process.exit(0);
}
void main();
