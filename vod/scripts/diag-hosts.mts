/** Distribuição de PENDING/FAILED por host de origem e totais. */
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const h = await q<{ host: string; status: string; n: string }>(
    `SELECT regexp_replace(source_url, 'https?://([^/:]+).*', '\\1') AS host, status, count(*)::text AS n
       FROM videos
      WHERE status IN ('PENDING','FAILED')
      GROUP BY 1,2 ORDER BY 3::int DESC LIMIT 16`,
  );
  console.log('PENDING/FAILED por host:');
  for (const x of h.rows) console.log(`   ${x.status} ${x.host} = ${x.n}`);

  const t = await q<{ status: string; n: string }>(
    `SELECT status, count(*)::text AS n FROM videos WHERE status IN ('PENDING','FAILED') GROUP BY 1`,
  );
  console.log('totais: ' + JSON.stringify(t.rows));
  await pool.end();
  process.exit(0);
}

void main();
