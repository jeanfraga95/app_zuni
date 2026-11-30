/**
 * Por que a fila ainda tem filme se a prioridade é uma categoria de SÉRIES?
 * Mostra a que categorias pertencem os vídeos que estão enfileirados para
 * download, e o que a reconciliação considera "não pertencente".
 */
import Redis from 'ioredis';
import { q, pool } from '../src/db/client.ts';
import { prioridadeAtiva } from '../src/services/playlists.ts';

async function main(): Promise<void> {
  const man = await prioridadeAtiva();
  console.log('prioridade manual: ' + JSON.stringify(man));

  const redis = new Redis(process.env.REDIS_URL!);
  const ids: number[] = [];
  for (const estado of ['prioritized', 'waiting', 'delayed'] as const) {
    let jobs: string[] = [];
    try {
      jobs =
        estado === 'waiting'
          ? await redis.lrange(`bull:vod-download:${estado}`, 0, -1)
          : await redis.zrange(`bull:vod-download:${estado}`, 0, -1);
    } catch {
      continue;
    }
    for (const j of jobs) {
      const d = await redis.hget(`bull:vod-download:${j}`, 'data');
      if (!d) continue;
      const v = JSON.parse(d);
      if (Number.isFinite(Number(v.videoId)) && v.origem !== 'reparo') ids.push(Number(v.videoId));
    }
  }
  console.log('jobs na fila (sem reparo): ' + ids.length);

  if (ids.length) {
    const r = await q<{ id: string; is_series: boolean; cats: string }>(
      `SELECT v.id::text, v.is_series,
              COALESCE(string_agg(DISTINCT (c.slug || '(' || c.id || ',' || c.kind || ')'), ' ') , '-') AS cats
         FROM videos v
         LEFT JOIN video_categories vc ON vc.video_id = v.id
         LEFT JOIN categories c ON c.id = vc.category_id
        WHERE v.id = ANY($1::bigint[])
        GROUP BY v.id, v.is_series
        LIMIT 25`,
      [ids],
    );
    for (const x of r.rows) console.log(`  ${x.id} serie=${x.is_series} cats=${x.cats}`);
  }
  await redis.quit();
  await pool.end();
  process.exit(0);
}

void main();
