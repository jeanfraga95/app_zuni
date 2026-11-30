import { q, pool } from '../src/db/client.ts';

const DRY = process.env.DRY !== '0';

const grupos = [
  { nome: 'Eu Danço', canonical: 10579, acao: 'descartar' as const,
    ids: Array.from({ length: 30 }, (_, i) => 17007 + i) },
  { nome: 'Verônica', canonical: 12843, acao: 'descartar' as const,
    ids: Array.from({ length: 17 }, (_, i) => 14151 + i) },
  { nome: 'Liar', canonical: 15349, acao: 'fundir' as const, titulo: 'Liar', norm: 'liar',
    ids: Array.from({ length: 7 }, (_, i) => 15349 + i) },
  { nome: 'Avareza', canonical: 15367, acao: 'fundir' as const,
    titulo: 'Avareza e o Culto de Gwen Shamblin', norm: 'avareza e o culto de gwen shamblin',
    ids: Array.from({ length: 5 }, (_, i) => 15367 + i) },
];

async function main() {
  console.log(DRY ? '*** DRY-RUN ***' : '*** APLICANDO ***');
  for (const g of grupos) {
    const s = await q<any>('SELECT id, title FROM series WHERE id = ANY($1::int[]) ORDER BY id', [g.ids]);
    const eps = await q<any>(`
      SELECT se.series_id, se.number sn, e.number en, e.id eid, v.id vid, v.title vt, v.status
        FROM seasons se JOIN episodes e ON e.season_id=se.id JOIN videos v ON v.id=e.video_id
       WHERE se.series_id = ANY($1::int[]) ORDER BY se.series_id, se.number, e.number`, [g.ids]);
    console.log(`\n${g.nome}: ${s.rows.length} series, ${eps.rows.length} eps, canonical=${g.canonical} acao=${g.acao}`);
    if (DRY) {
      console.log('  ids:', JSON.stringify(s.rows.map((x:any)=>x.id)));
      const conflitos = await q<any>(`
        SELECT count(*)::int n FROM (
          SELECT se.number sn, e.number en, count(*) c
            FROM seasons se JOIN episodes e ON e.season_id=se.id
           WHERE se.series_id = ANY($1::int[]) GROUP BY 1,2 HAVING count(*)>1) t`, [g.ids]);
      console.log('  conflitos serie/temporada/ep:', conflitos.rows[0].n);
      continue;
    }

    await q('BEGIN');
    try {
      if (g.acao === 'descartar') {
        // Remove só os vínculos de série; os vídeos ficam órfãos e o alimentador
        // (que agora ignora série sem episódio) não os processa.
        await q(`DELETE FROM episodes WHERE season_id IN (SELECT id FROM seasons WHERE series_id = ANY($1::int[]))`, [g.ids]);
        await q(`DELETE FROM seasons WHERE series_id = ANY($1::int[])`, [g.ids]);
        await q(`DELETE FROM series WHERE id = ANY($1::int[])`, [g.ids]);
        console.log(`  descartados ${g.ids.length} series legadas (vídeos ficaram órfãos)`);
      } else {
        for (const sid of g.ids) {
          if (sid === g.canonical) continue;
          const se = await q<any>('SELECT id, number FROM seasons WHERE series_id=$1', [sid]);
          for (const t of se.rows) {
            let dest = await q<any>('SELECT id FROM seasons WHERE series_id=$1 AND number=$2', [g.canonical, t.number]);
            let destId: number;
            if (dest.rows[0]) destId = Number(dest.rows[0].id);
            else {
              const ins = await q<any>('INSERT INTO seasons (series_id, number) VALUES ($1,$2) RETURNING id', [g.canonical, t.number]);
              destId = Number(ins.rows[0].id);
            }
            // Move episódio a episódio; se já existe o mesmo número no destino, o
            // episódio do destino vence e o duplicado é removido (fica órfão).
            const eps = await q<any>('SELECT id, number FROM episodes WHERE season_id=$1', [t.id]);
            for (const e of eps.rows) {
              const ja = await q<any>('SELECT id FROM episodes WHERE season_id=$1 AND number=$2', [destId, e.number]);
              if (ja.rows[0]) {
                await q('DELETE FROM episodes WHERE id=$1', [e.id]);
              } else {
                await q('UPDATE episodes SET season_id=$1 WHERE id=$2', [destId, e.id]);
              }
            }
            await q('DELETE FROM seasons WHERE id=$1', [t.id]);
          }
          await q('DELETE FROM series WHERE id=$1', [sid]);
        }
        await q('UPDATE series SET title=$1, title_normalized=$2 WHERE id=$3', [g.titulo, g.norm, g.canonical]);
        await q(`UPDATE videos SET title = regexp_replace(title, '" tvg-logo=.*$', '')
                  WHERE id IN (SELECT e.video_id FROM episodes e JOIN seasons se ON se.id=e.season_id WHERE se.series_id=$1)`, [g.canonical]);
        const n = await q<any>(`
          SELECT count(*)::int n FROM episodes e JOIN seasons se ON se.id=e.season_id WHERE se.series_id=$1`, [g.canonical]);
        console.log(`  fundido em #${g.canonical} "${g.titulo}": ${n.rows[0].n} episódios`);
      }
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK');
      console.error('  ERRO, rollback:', (e as Error).message);
    }
  }
  await pool.end();
  process.exit(0);
}
void main();
