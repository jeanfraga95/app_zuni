import { q, pool } from '../src/db/client.ts';
import { situacaoCategoria, proximaCategoria } from '../src/services/categoriaFila.ts';
import { padroesSuspensos } from '../src/services/fontes.ts';

async function main() {
  const padroes = await padroesSuspensos();
  console.log('hosts suspensos:', JSON.stringify(padroes));
  const { rows } = await q<any>(
    `SELECT c.id, c.slug, c.kind,
            count(*) FILTER (WHERE v.status='PENDING')::int pend
       FROM categories c JOIN video_categories vc ON vc.category_id=c.id
       JOIN videos v ON v.id=vc.video_id
      WHERE c.kind='s'
      GROUP BY 1,2,3 ORDER BY pend DESC LIMIT 12`);
  for (const c of rows) {
    const s = await situacaoCategoria({ category_id: Number(c.id), slug: c.slug, name: c.slug, kind: 's' } as any, padroes);
    console.log(`#${c.id} ${c.slug}: pend_bruto=${c.pend} elegiveis=${s.pendentes} emVoo=${s.emVoo} falhados=${s.falhados} totais=${s.pendentesTotais} bloqueados=${s.pendentesSuspensos}`);
  }
  const prox = await proximaCategoria(padroes);
  console.log('proximaCategoria:', JSON.stringify(prox));
  await pool.end();
  process.exit(0);
}
void main();
