import { q, pool } from '../src/db/client.ts';

async function main() {
  for (const [nome, ids] of [
    ['veronica', [14151,14152,14167]],
    ['liar', [15349,15355]],
    ['avareza', [15367,15371]],
    ['eudanco', [17007,17008,17009,17036]],
  ] as const) {
    console.log('===', nome, '===');
    const r = await q<any>(`
      SELECT s.id sid, s.title, se.number sn, e.number en, v.id vid, v.title vt, v.year,
             v.status, round(v.size_bytes/1048576.0)::int mb
        FROM series s
        JOIN seasons se ON se.series_id=s.id
        JOIN episodes e ON e.season_id=se.id
        JOIN videos v ON v.id=e.video_id
       WHERE s.id = ANY($1::int[])
       ORDER BY s.id, se.number, e.number`, [ids]);
    for (const x of r.rows) console.log(` sid=${x.sid} S${x.sn}E${x.en} vid=${x.vid} ${x.mb}MB ${x.year??''} ${x.status} | ${String(x.vt).slice(0,70)}`);
  }
  await pool.end();
  process.exit(0);
}
void main();
