import { q, pool } from '../src/db/client.ts';

async function main() {
  const base = await q<any>(
    `SELECT id, title, title_normalized FROM series ORDER BY id LIMIT 8`,
  );
  console.log('amostra series:', JSON.stringify(base.rows, null, 1));

  const dup = await q<any>(`
    SELECT regexp_replace(title_normalized, '\\s*s[0-9]{1,2}e[0-9]{1,3}.*$', '') base,
           count(*)::int n,
           array_agg(id ORDER BY id) ids,
           array_agg(title ORDER BY id) titles
      FROM series
     GROUP BY 1 HAVING count(*) > 1
     ORDER BY n DESC LIMIT 15`);
  console.log('\nSERIES DUPLICADAS por titulo-base:', JSON.stringify(dup.rows, null, 1));

  const gaps = await q<any>(`
    WITH x AS (
      SELECT se.series_id, s.title, se.number sn,
             (regexp_match(v.title, 'S([0-9]{1,2})E([0-9]{1,3})'))[2]::int en,
             v.status
        FROM episodes e
        JOIN seasons se ON se.id = e.season_id
        JOIN series s ON s.id = se.series_id
        JOIN videos v ON v.id = e.video_id
       WHERE v.title ~ 'S[0-9]{1,2}E[0-9]{1,3}'
    ), g AS (
      SELECT series_id, title, sn,
             array_agg(DISTINCT en ORDER BY en) nums,
             count(DISTINCT en)::int n, min(en) mn, max(en) mx,
             (max(en)-min(en)+1-count(DISTINCT en))::int faltam,
             count(*) FILTER (WHERE status <> 'COMPLETED')::int nao_comp
        FROM x GROUP BY 1,2,3
    )
    SELECT * FROM g WHERE faltam > 0
     ORDER BY nao_comp ASC, faltam DESC LIMIT 30`);
  console.log('\nBURACOS por temporada (titulo SxxEyy):');
  for (const r of gaps.rows) {
    console.log(`  serie=${r.series_id} "${r.title}" S${r.sn} n=${r.n} ${r.mn}..${r.mx} faltam=${r.faltam} nao_comp=${r.nao_comp} nums=${JSON.stringify(r.nums).slice(0, 180)}`);
  }

  const furos = await q<any>(`
    WITH x AS (
      SELECT se.series_id, s.title, se.number sn,
             (regexp_match(v.title, 'S([0-9]{1,2})E([0-9]{1,3})'))[2]::int en
        FROM episodes e JOIN seasons se ON se.id=e.season_id JOIN series s ON s.id=se.series_id
        JOIN videos v ON v.id=e.video_id
       WHERE v.title ~ 'S[0-9]{1,2}E[0-9]{1,3}'
    )
    SELECT series_id, title, sn, array_agg(DISTINCT en ORDER BY en) nums
      FROM x GROUP BY 1,2,3
     HAVING max(en) <= 40 AND count(DISTINCT en) < max(en)-min(en)+1
     ORDER BY series_id LIMIT 25`);
  console.log('\nFUROS PEQUENOS (E<=40):');
  for (const r of furos.rows) console.log(`  serie=${r.series_id} "${r.title}" S${r.sn} nums=${JSON.stringify(r.nums)}`);

  await pool.end();
  process.exit(0);
}
void main();
