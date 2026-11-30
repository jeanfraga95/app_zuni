import { q } from './src/db/client.ts';
const cp = await q("SELECT cp.slug, cp.name, c.kind FROM category_priority cp LEFT JOIN categories c ON c.id = cp.category_id");
console.log('prioridade categoria:', JSON.stringify(cp.rows));
const sp = await q("SELECT source_id FROM source_priority");
console.log('prioridade fonte:', JSON.stringify(sp.rows));
