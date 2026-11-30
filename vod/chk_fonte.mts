import { q } from './src/db/client.ts';
const r = await q("SELECT id, name, url FROM m3u_sources WHERE id=15");
console.log(JSON.stringify(r.rows));
