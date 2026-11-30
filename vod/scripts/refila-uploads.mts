/**
 * Reenfileira o UPLOAD dos vídeos em PROCESSED que ficaram sem job (estacionados
 * pelo backoff). As partes estão no disco da cooperativa, então o job é carimbado
 * com `worker: 'cooperativa'` para subir na VPS certa.
 */
import { queues, enqueue, trackJob } from '../src/queue/queues.ts';
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  // remove os jobs failed antigos de UPLOAD (não servem mais)
  let limpos = 0;
  for (const j of await queues.UPLOAD.getJobs(['failed'])) {
    await j.remove().catch(() => undefined);
    limpos++;
  }
  console.log(`jobs UPLOAD failed removidos: ${limpos}`);

  const r = await q<{ id: string; slug: string }>(
    `SELECT id::text, slug FROM videos WHERE status = 'PROCESSED' ORDER BY updated_at`,
  );
  let n = 0;
  for (const v of r.rows) {
    await enqueue('UPLOAD', { videoId: Number(v.id), worker: 'cooperativa' }, 1);
    await trackJob('UPLOAD', Number(v.id));
    console.log(`  UPLOAD enfileirado #${v.id} ${v.slug}`);
    n++;
  }
  console.log(`total enfileirado: ${n}`);
  await queues.UPLOAD.close();
  await pool.end();
  process.exit(0);
}

void main();
