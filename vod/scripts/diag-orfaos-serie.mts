import { q, pool } from '../src/db/client.ts';
import { detectSeries, normalizeTitle } from '../src/services/normalizer.ts';

async function main() {
  const { rows } = await q<any>(`
    SELECT v.id, v.title, v.status, vc.category_id, c.slug AS cat_slug,
           left(coalesce(v.source_url,''), 90) AS url
      FROM videos v
      JOIN video_categories vc ON vc.video_id = v.id
      JOIN categories c ON c.id = vc.category_id
     WHERE v.is_series = true
       AND v.status IN ('PENDING','FAILED')
       AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.video_id = v.id)
     ORDER BY vc.category_id, v.title`);
  console.log('orfaos com categoria:', rows.length);

  const seriesCache = new Map<number, Map<string, number>>();
  async function seriesMap(catId: number): Promise<Map<string, number>> {
    let m = seriesCache.get(catId);
    if (m) return m;
    m = new Map();
    const r = await q<any>(
      `SELECT DISTINCT s.id, s.title_normalized
         FROM series s
         JOIN seasons se ON se.series_id = s.id
         JOIN episodes e ON e.season_id = se.id
         JOIN videos v ON v.id = e.video_id
         JOIN video_categories vc ON vc.video_id = v.id
        WHERE vc.category_id = $1`, [catId]);
    for (const x of r.rows) m.set(x.title_normalized, Number(x.id));
    seriesCache.set(catId, m);
    return m;
  }

  const tipos = { vinculavel: 0, duplicata: 0, sem_serie: 0, sem_ep: 0 };
  const exemplos: Record<string, any[]> = { vinculavel: [], duplicata: [], sem_serie: [], sem_ep: [] };
  for (const v of rows) {
    const d = detectSeries(v.title);
    if (!d) { tipos.sem_serie++; if (exemplos.sem_serie.length < 8) exemplos.sem_serie.push(v); continue; }
    const base = normalizeTitle(d.baseTitleRaw);
    const m = await seriesMap(vc_category(v));
    let sid = m.get(base);
    if (!sid) {
      // tenta casar por prefixo (nomes legados com sujeira)
      for (const [k, id] of m) {
        if (k.length > 8 && (base.startsWith(k) || k.startsWith(base))) { sid = id; break; }
      }
    }
    if (!sid) { tipos.sem_serie++; if (exemplos.sem_serie.length < 8) exemplos.sem_serie.push({ ...v, base }); continue; }
    const ep = await q<any>(
      `SELECT 1 FROM episodes e JOIN seasons se ON se.id = e.season_id
        WHERE se.series_id = $1 AND se.number = $2 AND e.number = $3`,
      [sid, d.season, d.episode]);
    if (ep.rows.length) {
      tipos.duplicata++;
      if (exemplos.duplicata.length < 8) exemplos.duplicata.push({ ...v, base, sid, s: d.season, e: d.episode });
    } else {
      tipos.vinculavel++;
      if (exemplos.vinculavel.length < 12) exemplos.vinculavel.push({ ...v, base, sid, s: d.season, e: d.episode });
    }
  }
  function vc_category(v: any) { return Number(v.category_id); }
  console.log('tipos:', JSON.stringify(tipos));
  for (const k of ['vinculavel','duplicata','sem_serie'] as const) {
    console.log(`\n${k}:`);
    for (const e of exemplos[k]) console.log('  ', e.id, 'cat='+e.cat_slug, 'S'+e.s+'E'+e.e, '|', (e.title||'').slice(0,80), '| sid='+e.sid);
  }
  await pool.end();
  process.exit(0);
}
void main();
