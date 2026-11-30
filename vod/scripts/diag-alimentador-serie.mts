/**
 * Reproduz a decisão do alimentador para uma categoria de SÉRIE:
 *  1. situacaoCategoria (pendentes/emVoo/falhados)
 *  2. escolherSerieDaCategoria (qual série seria escolhida e por quê)
 * Mostra também quantas séries têm PENDING>0 e por que a "atual" pode parecer
 * terminada.
 */
import { q, pool } from '../src/db/client.ts';
import { situacaoCategoria, proximaCategoria, type CategoriaFila } from '../src/services/categoriaFila.ts';

async function main(): Promise<void> {
  const slug = process.argv[2] ?? 'netflix';
  const r = await q<{ category_id: number; slug: string; name: string; kind: string }>(
    `SELECT id AS category_id, slug, name, kind FROM categories WHERE slug = $1`,
    [slug],
  );
  const cat = r.rows[0] as CategoriaFila | undefined;
  if (!cat) {
    console.log(`categoria ${slug} não encontrada`);
    process.exit(0);
  }
  console.log(`categoria: #${cat.category_id} ${cat.slug} kind=${cat.kind}`);
  const s = await situacaoCategoria(cat, []);
  console.log('situacaoCategoria: ' + JSON.stringify(s));

  const alvo = await q<{ series_id: number; title: string; emvoo: boolean }>(
    `SELECT se.series_id, s.title, bool_or(v.status <> 'PENDING') AS emvoo
       FROM episodes e
       JOIN seasons se ON se.id = e.season_id
       JOIN videos v ON v.id = e.video_id
       JOIN series s ON s.id = se.series_id
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $1 AND v.is_series
        AND v.status IN ('PENDING','DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
      GROUP BY se.series_id, s.title
      ORDER BY bool_or(v.status <> 'PENDING') DESC, se.series_id
      LIMIT 8`,
    [cat.category_id],
  );
  console.log('escolherSerieDaCategoria escolheria (top 8):');
  for (const x of alvo.rows) console.log(`   serie=${x.series_id} "${x.title}" emvoo=${x.emvoo}`);

  const prox = await proximaCategoria([]);
  console.log('proximaCategoria geral: ' + JSON.stringify(prox));
  await pool.end();
  process.exit(0);
}

void main();
