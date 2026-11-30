/**
 * Por que a série 70 (categoria priorizada) não está subindo? Mostra os status
 * dos episódios e os hosts das fontes.
 */
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const c = await q<{ status: string; n: string }>(
    `SELECT v.status, count(*)::text AS n
       FROM videos v
       JOIN episodes e ON e.video_id = v.id
       JOIN seasons se ON se.id = e.season_id
      WHERE se.series_id = 70
      GROUP BY 1 ORDER BY 2 DESC`,
  );
  console.log('serie 70 por status: ' + JSON.stringify(c.rows));

  const h = await q<{ host: string; status: string; n: string }>(
    `SELECT regexp_replace(v.source_url, 'https?://([^/]+).*', '\\1') AS host, v.status, count(*)::text AS n
       FROM videos v
       JOIN episodes e ON e.video_id = v.id
       JOIN seasons se ON se.id = e.season_id
      WHERE se.series_id = 70
      GROUP BY 1,2 ORDER BY 3::int DESC LIMIT 15`,
  );
  console.log('por host/status:');
  for (const x of h.rows) console.log(`   ${x.status} host=${x.host} n=${x.n}`);

  const p = await q<{ id: string; status: string; fonte: string; erro: string | null }>(
    `SELECT v.id::text, v.status, v.source_url AS fonte, v.error AS erro
       FROM videos v
       JOIN episodes e ON e.video_id = v.id
       JOIN seasons se ON se.id = e.season_id
      WHERE se.series_id = 70 AND v.status IN ('PENDING','FAILED','DOWNLOADING','DOWNLOADED')
      ORDER BY v.id LIMIT 10`,
  );
  console.log('exemplos:');
  for (const x of p.rows) console.log(`   ${x.id} ${x.status} erro=${x.erro ?? '-'} url=${(x.fonte ?? '').slice(0, 70)}`);
  await pool.end();
  process.exit(0);
}

void main();
