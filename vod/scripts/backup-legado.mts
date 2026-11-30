import { q, pool } from '../src/db/client.ts';
const ids = [
  ...Array.from({ length: 30 }, (_, i) => 17007 + i),
  ...Array.from({ length: 17 }, (_, i) => 14151 + i),
  ...Array.from({ length: 7 }, (_, i) => 15349 + i),
  ...Array.from({ length: 5 }, (_, i) => 15367 + i),
];
async function main() {
  await q(`DROP TABLE IF EXISTS _bak_series_legado_20261026`);
  await q(`DROP TABLE IF EXISTS _bak_seasons_legado_20261026`);
  await q(`DROP TABLE IF EXISTS _bak_episodes_legado_20261026`);
  await q(`DROP TABLE IF EXISTS _bak_videos_legado_20261026`);
  await q(`CREATE TABLE _bak_series_legado_20261026 AS SELECT * FROM series WHERE id = ANY($1::int[])`, [ids]);
  await q(`CREATE TABLE _bak_seasons_legado_20261026 AS SELECT * FROM seasons WHERE series_id = ANY($1::int[])`, [ids]);
  await q(`CREATE TABLE _bak_episodes_legado_20261026 AS SELECT e.* FROM episodes e JOIN seasons se ON se.id=e.season_id WHERE se.series_id = ANY($1::int[])`, [ids]);
  await q(`CREATE TABLE _bak_videos_legado_20261026 AS SELECT v.* FROM videos v JOIN episodes e ON e.video_id=v.id JOIN seasons se ON se.id=e.season_id WHERE se.series_id = ANY($1::int[])`, [ids]);
  for (const t of ['_bak_series_legado_20261026','_bak_seasons_legado_20261026','_bak_episodes_legado_20261026','_bak_videos_legado_20261026']) {
    const r = await q<any>(`SELECT count(*)::int n FROM ${t}`);
    console.log(t, r.rows[0].n);
  }
  await pool.end(); process.exit(0);
}
void main();
