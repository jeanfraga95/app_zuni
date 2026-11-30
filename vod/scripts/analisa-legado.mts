import { q, pool } from '../src/db/client.ts';
import { normalizeTitle } from '../src/services/normalizer.ts';

function limpaBase(t: string): string {
  let x = t.replace(/\s*S\d{1,2}\s*E\d{1,3}.*$/i, '').trim();
  x = x.replace(/\s*[\[(](L|D|LEG|DUB|Legendado|Dublado)[\])]\s*$/i, '').trim();
  x = x.replace(/\s{2,}/g, ' ').replace(/["'\-–—:;,.]+$/g, '').trim();
  return x;
}

async function main() {
  const legacy = await q<any>(`
    SELECT s.id sid, s.title stitle,
           (SELECT v.title FROM seasons se JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
             WHERE se.series_id=s.id ORDER BY se.number, e.number LIMIT 1) primeiro_video
      FROM series s
     WHERE s.title_normalized ~ 's[0-9]{1,2}e[0-9]{1,3}'
     ORDER BY s.id`);
  console.log('legado:', legacy.rows.length);

  const grupos = new Map<string, any[]>();
  for (const r of legacy.rows) {
    const base = limpaBase(r.primeiro_video || r.stitle);
    const key = normalizeTitle(base);
    if (!grupos.has(key)) grupos.set(key, []);
    grupos.get(key)!.push({ ...r, base });
  }
  console.log('grupos por base limpa:', grupos.size);
  for (const [key, arr] of [...grupos.entries()].sort((a,b)=>b[1].length-a[1].length)) {
    const limpa = await q<any>('SELECT id, title FROM series WHERE title_normalized = $1', [key]);
    const eps = await q<any>(`
      SELECT count(*)::int n FROM seasons se JOIN episodes e ON e.season_id=se.id
       WHERE se.series_id = ANY($1::int[])`, [arr.map((x)=>x.sid)]);
    console.log(`key="${key}" base="${arr[0].base}" series=${arr.length} eps=${eps.rows[0].n} limpa_existente=${JSON.stringify(limpa.rows)} ids=${JSON.stringify(arr.map((x)=>x.sid))}`);
  }
  await pool.end();
  process.exit(0);
}
void main();
