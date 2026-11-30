import { q, pool } from '../src/db/client.ts';
import { detectSeries, normalizeTitle } from '../src/services/normalizer.ts';

const DRY = process.env.DRY !== '0';

async function main() {
  console.log(DRY ? '*** DRY ***' : '*** APLICANDO ***');
  const v = await q<any>(`SELECT id, title FROM videos WHERE title LIKE '%tvg-logo=%'`);
  const m = await q<any>(`SELECT id, raw_name FROM m3u_items WHERE raw_name LIKE '%tvg-logo=%'`);
  console.log('videos:', v.rows.length, 'itens:', m.rows.length);
  console.log('amostra:', JSON.stringify(v.rows.slice(0, 3), null, 1));
  if (DRY) { await pool.end(); process.exit(0); }

  await q('BEGIN');
  try {
    await q(`CREATE TABLE IF NOT EXISTS _bak_titulos_videos_20261026 AS
             SELECT id, title FROM videos WHERE title LIKE '%tvg-logo=%'`);
    await q(`CREATE TABLE IF NOT EXISTS _bak_titulos_itens_20261026 AS
             SELECT id, raw_name FROM m3u_items WHERE raw_name LIKE '%tvg-logo=%'`);
    const rv = await q(`UPDATE videos SET title = regexp_replace(title, '^.*?group-title="[^"]*",', '')
                         WHERE title LIKE '%tvg-logo=%'`);
    const rm = await q(`UPDATE m3u_items SET raw_name = regexp_replace(raw_name, '^.*?group-title="[^"]*",', '')
                         WHERE raw_name LIKE '%tvg-logo=%'`);
    console.log('atualizados videos:', rv.rowCount, 'itens:', rm.rowCount);

    // Séries ainda com lixo: usa o título limpo do 1º episódio como base.
    const sujas = await q<any>(`SELECT id, title FROM series WHERE title LIKE '%tvg-logo=%'`);
    for (const s of sujas.rows) {
      const ep = await q<any>(`
        SELECT v.title FROM seasons se JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
         WHERE se.series_id=$1 ORDER BY se.number, e.number LIMIT 1`, [s.id]);
      const d = ep.rows[0] ? detectSeries(ep.rows[0].title) : null;
      if (!d) { console.log('  sem base para serie', s.id); continue; }
      const norm = normalizeTitle(d.baseTitleRaw);
      const ja = await q<any>('SELECT id FROM series WHERE title_normalized=$1 AND id<>$2', [norm, s.id]);
      if (ja.rows[0]) {
        console.log(`  serie ${s.id} colide com ${ja.rows[0].id} (${norm}); NÃO renomeada`);
        continue;
      }
      await q('UPDATE series SET title=$1, title_normalized=$2 WHERE id=$3', [d.baseTitleRaw, norm, s.id]);
      console.log(`  serie ${s.id}: "${s.title.slice(0,40)}..." -> "${d.baseTitleRaw}"`);
    }
    await q('COMMIT');
    console.log('COMMIT ok');
  } catch (e) {
    await q('ROLLBACK');
    console.error('ERRO, rollback:', (e as Error).message);
    process.exitCode = 1;
  }
  await pool.end(); process.exit(process.exitCode ?? 0);
}
void main();
