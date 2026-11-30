/**
 * Diagnóstico das CATEGORIAS de SÉRIE: mostra, para cada categoria, quantos
 * episódios PENDING/em-voo/COMPLETED existem, quantas séries, e qual a série
 * atual do alimentador. Serve para conferir a queixa de "a categoria terminou
 * mas ainda tinha série para subir".
 */
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const cats = await q<{
    id: number;
    slug: string;
    name: string;
    kind: string;
    series: string;
    eps: string;
    pend: string;
    voo: string;
    fal: string;
    comp: string;
  }>(
    `SELECT c.id, c.slug, c.name, c.kind,
            count(DISTINCT se.series_id)::text AS series,
            count(v.id)::text AS eps,
            count(*) FILTER (WHERE v.status = 'PENDING')::text AS pend,
            count(*) FILTER (WHERE v.status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING'))::text AS voo,
            count(*) FILTER (WHERE v.status = 'FAILED')::text AS fal,
            count(*) FILTER (WHERE v.status = 'COMPLETED')::text AS comp
       FROM categories c
       JOIN video_categories vc ON vc.category_id = c.id
       JOIN videos v ON v.id = vc.video_id
       LEFT JOIN episodes e ON e.video_id = v.id
       LEFT JOIN seasons se ON se.id = e.season_id
      WHERE c.kind = 's'
      GROUP BY c.id
      ORDER BY count(v.id) DESC
      LIMIT 20`,
  );
  console.log('categorias de SÉRIE (top 20 por episódios):');
  for (const c of cats.rows) {
    console.log(
      `  #${c.id} ${c.slug} | séries=${c.series} eps=${c.eps} PEND=${c.pend} voo=${c.voo} FAILED=${c.fal} COMPLETED=${c.comp}`,
    );
  }

  const tot = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM videos WHERE is_series = true`,
  );
  console.log('total de vídeos de série: ' + tot.rows[0].n);

  await pool.end();
  process.exit(0);
}

void main();
