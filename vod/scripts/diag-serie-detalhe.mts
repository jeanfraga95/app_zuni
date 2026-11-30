/**
 * Séries da categoria NETFLIX que o alimentador pode considerar "em andamento"
 * ou já "terminadas": quantos episódios por série, e quantos PENDING/COMPLETED/
 * em-voo. Revela séries com PENDING=0 e voo=0 (candidatas a "terminada") e
 * séries com buracos na numeração de episódios.
 */
import { q, pool } from '../src/db/client.ts';

const CAT = process.argv[2] ? Number(process.argv[2]) : 121; // netflix

async function main(): Promise<void> {
  const r = await q<{
    series_id: number;
    title: string;
    eps: string;
    pend: string;
    voo: string;
    comp: string;
    fal: string;
    mn: string;
    mx: string;
  }>(
    `SELECT se.series_id, s.title,
            count(v.id)::text AS eps,
            count(*) FILTER (WHERE v.status = 'PENDING')::text AS pend,
            count(*) FILTER (WHERE v.status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING'))::text AS voo,
            count(*) FILTER (WHERE v.status = 'COMPLETED')::text AS comp,
            count(*) FILTER (WHERE v.status = 'FAILED')::text AS fal,
            min(e.number)::text AS mn,
            max(e.number)::text AS mx
       FROM episodes e
       JOIN seasons se ON se.id = e.season_id
       JOIN series s ON s.id = se.series_id
       JOIN videos v ON v.id = e.video_id
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $1 AND v.is_series
      GROUP BY se.series_id, s.title
      ORDER BY se.series_id
      LIMIT 30`,
    [CAT],
  );
  console.log(`categoria ${CAT}: séries (primeiras 30 por id):`);
  for (const x of r.rows) {
    console.log(
      `  serie=${x.series_id} "${x.title}" eps=${x.eps} PEND=${x.pend} voo=${x.voo} COMP=${x.comp} FAILED=${x.fal} num=${x.mn}..${x.mx}`,
    );
  }

  // séries com PENDING=0 e voo=0 -> "terminadas" aos olhos do alimentador
  const term = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM (
        SELECT se.series_id
          FROM episodes e
          JOIN seasons se ON se.id = e.season_id
          JOIN videos v ON v.id = e.video_id
          JOIN video_categories vc ON vc.video_id = v.id
         WHERE vc.category_id = $1 AND v.is_series
         GROUP BY se.series_id
        HAVING count(*) FILTER (WHERE v.status = 'PENDING') = 0
           AND count(*) FILTER (WHERE v.status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')) = 0
     ) t`,
    [CAT],
  );
  console.log(`séries "terminadas" (PEND=0 e voo=0): ${term.rows[0].n}`);
  await pool.end();
  process.exit(0);
}

void main();
