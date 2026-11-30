/**
 * O que está REALMENTE na fila: série x filme, por estágio.
 * Serve para achar o filme que "fura" a prioridade de séries.
 */
import Redis from 'ioredis';
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const redis = new Redis(process.env.REDIS_URL!);
  const dados = new Map<number, { serie: boolean; slug: string }>();
  const ids = new Set<number>();

  const porFila: Record<string, number[]> = {};
  for (const tipo of ['download', 'process', 'upload']) {
    for (const estado of ['waiting', 'active', 'delayed', 'prioritized']) {
      let jobs: string[] = [];
      try {
        jobs =
          estado === 'waiting' || estado === 'active'
            ? await redis.lrange(`bull:vod-${tipo}:${estado}`, 0, -1)
            : await redis.zrange(`bull:vod-${tipo}:${estado}`, 0, -1);
      } catch {
        continue;
      }
      const chave = `${tipo}/${estado}`;
      porFila[chave] = [];
      for (const j of jobs) {
        const d = await redis.hget(`bull:vod-${tipo}:${j}`, 'data');
        if (!d) continue;
        const vid = Number(JSON.parse(d).videoId);
        if (Number.isFinite(vid)) {
          porFila[chave].push(vid);
          ids.add(vid);
        }
      }
    }
  }

  if (ids.size > 0) {
    const rows = await q<{ id: string; slug: string; is_series: boolean; status: string }>(
      `SELECT id::text, slug, is_series, status FROM videos WHERE id = ANY($1::int[])`,
      [[...ids]],
    );
    for (const r of rows.rows) dados.set(Number(r.id), { serie: r.is_series, slug: r.slug });
  }

  for (const [chave, lista] of Object.entries(porFila)) {
    let s = 0;
    let f = 0;
    for (const vid of lista) {
      const d = dados.get(vid);
      if (d?.serie) s++;
      else f++;
    }
    console.log(`${chave.padEnd(22)} total=${String(lista.length).padStart(5)}  series=${String(s).padStart(5)}  filmes=${String(f).padStart(5)}`);
  }
  await redis.quit();
  await pool.end();
  process.exit(0);
}

void main();
