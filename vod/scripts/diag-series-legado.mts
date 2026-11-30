import { q, pool } from '../src/db/client.ts';

async function main() {
  const a = await q<any>(`SELECT count(*)::int n FROM series WHERE title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}'`);
  console.log('series com SxxEyy no titulo normalizado:', a.rows[0].n);

  const b = await q<any>(`
    SELECT regexp_replace(title_normalized, '\\s*s[0-9]{1,2}e[0-9]{1,3}.*$', '') base,
           count(*)::int n, array_agg(id ORDER BY id) ids,
           min(created_at)::date criado, max(created_at)::date ultimo,
           sum((SELECT count(*) FROM seasons se JOIN episodes e ON e.season_id=se.id WHERE se.series_id=s.id))::int eps
      FROM series s
     WHERE title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}'
     GROUP BY 1 ORDER BY n DESC`);
  console.log('grupos legados:', b.rows.length);
  for (const r of b.rows) {
    console.log(` n=${r.n} eps=${r.eps} ${r.criado}..${r.ultimo} ids=${JSON.stringify(r.ids)} | ${String(r.base).slice(0,110)}`);
  }

  const c = await q<any>(`
    SELECT count(*)::int n FROM series s
     WHERE s.title_normalized !~ 's[0-9]{1,2}e[0-9]{1,3}'
       AND (SELECT count(*) FROM seasons se JOIN episodes e ON e.season_id=se.id WHERE se.series_id=s.id) = 1`);
  console.log('series limpas com 1 episodio:', c.rows[0].n);
  await pool.end();
  process.exit(0);
}
void main();
