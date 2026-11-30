/** Categorias dos vídeos que estão na fila como `reparo`, para ver se algum
 *  pertence à categoria priorizada (deve ser promovido, não rebaixado). */
import Redis from 'ioredis';
import { q, pool } from '../src/db/client.ts';
import { prioridadeAtiva } from '../src/services/playlists.ts';

async function main(): Promise<void> {
  const man = await prioridadeAtiva();
  console.log('prioridade: ' + JSON.stringify(man));
  const r = new Redis(process.env.REDIS_URL!);
  const jobs = await r.zrange('bull:vod-download:prioritized', 0, -1);
  const ids: number[] = [];
  for (const j of jobs) {
    const d = JSON.parse((await r.hget(`bull:vod-download:${j}`, 'data')) ?? '{}');
    if (d.videoId) ids.push(Number(d.videoId));
  }
  if (ids.length && man) {
    const res = await q<{ id: string; is_series: boolean; na_cat: boolean }>(
      `SELECT v.id::text, v.is_series,
              bool_or(vc.category_id = $2) AS na_cat
         FROM videos v LEFT JOIN video_categories vc ON vc.video_id = v.id
        WHERE v.id = ANY($1::bigint[])
        GROUP BY v.id, v.is_series`,
      [ids, man.category_id],
    );
    const dentro = res.rows.filter((x) => x.na_cat);
    console.log(`dos ${ids.length} na fila: pertencem a ${man.slug} = ${dentro.length}`);
    for (const x of dentro.slice(0, 12)) console.log(`   ${x.id} serie=${x.is_series} (sera promovido)`);
  }
  await r.quit();
  await pool.end();
  process.exit(0);
}

void main();
