import { q, pool } from '../src/db/client.ts';
async function main() {
  const gaps = await q<any>(`
    WITH eps AS (
      SELECT se.series_id, s.title, se.number sn, e.number en
        FROM episodes e JOIN seasons se ON se.id=e.season_id
        JOIN series s ON s.id=se.series_id
        JOIN videos v ON v.id=e.video_id
        JOIN video_categories vc ON vc.video_id=v.id
       WHERE vc.category_id=121
       GROUP BY 1,2,3,4)
    SELECT series_id, title, sn, count(*)::int n, min(en) mn, max(en) mx,
           (max(en)-min(en)+1-count(*))::int faltando
      FROM eps GROUP BY 1,2,3
    HAVING (max(en)-min(en)+1) > count(*)
     ORDER BY faltando DESC LIMIT 15`);
  console.log('BURACOS por serie/temporada (netflix):');
  for (const g of gaps.rows) console.log(`  serie=${g.series_id} "${g.title}" S${g.sn} eps=${g.n} num=${g.mn}..${g.mx} faltam=${g.faltando}`);

  const det = await q<any>(`
    SELECT se.number sn, e.number en, v.id, v.status, v.title, left(coalesce(v.source_url,''),70) url
      FROM episodes e JOIN seasons se ON se.id=e.season_id
      JOIN videos v ON v.id=e.video_id
      JOIN video_categories vc ON vc.video_id=v.id
     WHERE vc.category_id=121 AND se.series_id=3604
     ORDER BY se.number, e.number`);
  console.log('\nserie 3604 Desejo Fatal:');
  for (const r of det.rows) console.log(`  S${r.sn}E${r.en} v=${r.id} ${r.status} "${r.title}" ${r.url}`);

  const done = await q<any>(`
    SELECT se.series_id, s.title, count(*)::int eps,
           count(*) FILTER (WHERE v.status='COMPLETED')::int comp,
           count(*) FILTER (WHERE v.status='PENDING')::int pend,
           count(*) FILTER (WHERE v.status='FAILED')::int fal
      FROM episodes e JOIN seasons se ON se.id=e.season_id JOIN series s ON s.id=se.series_id
      JOIN videos v ON v.id=e.video_id JOIN video_categories vc ON vc.video_id=v.id
     WHERE vc.category_id=121
     GROUP BY 1,2
    HAVING count(*) FILTER (WHERE v.status='COMPLETED') > 0
       AND count(*) FILTER (WHERE v.status<>'COMPLETED') > 0
     ORDER BY pend DESC LIMIT 15`);
  console.log('\nSERIES COM EPISODIOS COMPLETED E OUTROS NAO (netflix):');
  for (const r of done.rows) console.log(`  serie=${r.series_id} "${r.title}" eps=${r.eps} COMP=${r.comp} PEND=${r.pend} FAIL=${r.fal}`);
  await pool.end(); process.exit(0);
}
void main();
