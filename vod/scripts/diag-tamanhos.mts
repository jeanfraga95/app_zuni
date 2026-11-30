/**
 * Tamanho típico dos vídeos do acervo — insumo para calibrar o portão do
 * pipeline (MAX_IN_FLIGHT_VIDEOS) sem estourar o disco de 45 GB.
 */
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const r = await q<{ med: string; p90: string; mx: string; n: string }>(
    `SELECT round(avg(size_bytes)/1024.0/1024/1024, 2)::text AS med,
            round((percentile_cont(0.9) WITHIN GROUP (ORDER BY size_bytes))::numeric/1024/1024/1024, 2)::text AS p90,
            round(max(size_bytes)/1024.0/1024/1024, 2)::text AS mx,
            count(*)::text AS n
       FROM videos WHERE size_bytes > 0 AND status = 'COMPLETED'`,
  );
  console.log(`COMPLETED: media=${r.rows[0].med}GB p90=${r.rows[0].p90}GB max=${r.rows[0].mx}GB n=${r.rows[0].n}`);
  const d = await q<{ med: string; n: string }>(
    `SELECT round(avg(size_bytes)/1024.0/1024/1024, 2)::text AS med, count(*)::text AS n
       FROM videos WHERE size_bytes > 0 AND updated_at > now() - interval '3 hours'`,
  );
  console.log(`recentes 3h: media=${d.rows[0]?.med}GB (n=${d.rows[0]?.n})`);
  await pool.end();
  process.exit(0);
}

void main();
