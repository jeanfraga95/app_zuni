import { q, pool } from '../src/db/client.ts';

async function info(vid: number) {
  const r = await q<any>(`
    SELECT v.id, v.status, v.source_url,
           (SELECT count(*)::int FROM m3u_items mi WHERE mi.video_id=v.id) itens,
           (SELECT count(*)::int FROM m3u_items mi JOIN m3u_sources s ON s.id=mi.source_id WHERE mi.video_id=v.id AND s.active=true) ativos,
           (SELECT count(*)::int FROM telegram_files tf WHERE tf.video_id=v.id) partes
      FROM videos v WHERE v.id=$1`, [vid]);
  return r.rows[0];
}

async function main() {
  const pares = await q<any>(`
    WITH legado AS (
      SELECT s.id sid, s.title_normalized tn, se.number sn, e.number en, v.id vid
        FROM series s JOIN seasons se ON se.series_id=s.id JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
       WHERE s.title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}'
    )
    SELECT l.tn, l.sn, l.en, l.vid legacy_vid,
           (SELECT v2.id FROM series s2 JOIN seasons se2 ON se2.series_id=s2.id JOIN episodes e2 ON e2.season_id=se2.id JOIN videos v2 ON v2.id=e2.video_id
             WHERE s2.id IN (10579,12843) AND (s2.title_normalized = 'eu danco' AND l.tn LIKE '%eu danco%' OR s2.title_normalized='veronica' AND l.tn LIKE '%veronica%')
               AND se2.number=l.sn AND e2.number=l.en LIMIT 1) clean_vid
      FROM legado l ORDER BY l.tn, l.sn, l.en`);
  let iguais = 0, limpoAtivo = 0, legadoAtivo = 0, ambos = 0, nenhum = 0, semPar = 0;
  for (const p of pares.rows) {
    if (!p.clean_vid) { semPar++; continue; }
    const a = await info(Number(p.clean_vid));
    const b = await info(Number(p.legacy_vid));
    if (a.ativos > 0 && b.ativos > 0) ambos++;
    else if (a.ativos > 0) limpoAtivo++;
    else if (b.ativos > 0) legadoAtivo++;
    else { nenhum++; if (nenhum <= 5) console.log('NENHUM ATIVO:', p.tn, 'S'+p.sn+'E'+p.en, 'clean', JSON.stringify(a), 'legacy', JSON.stringify(b)); }
  }
  console.log({ pares: pares.rows.length, ambos, limpoAtivo, legadoAtivo, nenhum, semPar });
  await pool.end();
  process.exit(0);
}
void main();
