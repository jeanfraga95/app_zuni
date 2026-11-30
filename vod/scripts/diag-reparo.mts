/** Diagnóstico: por que um job de reparo não está na fila. Uso: npx tsx scripts/diag-reparo.mts 340000 340147 ... */
import { q, pool } from '../src/db/client.ts';
import { queues } from '../src/queue/queues.ts';

const ids = process.argv.slice(2).map(Number).filter(Number.isFinite);

for (const id of ids) {
  const jobId = `DOWNLOAD--${id}`;
  const prev = await queues.DOWNLOAD.getJob(jobId);
  let estado = 'INEXISTENTE';
  if (prev) {
    estado = await prev.getState();
    console.log(`#${id}: job existe em "${estado}" prio=${prev.opts.priority} worker=${prev.data.worker} attemptsMade=${prev.attemptsMade}`);
  } else {
    console.log(`#${id}: SEM JOB na fila`);
  }
  const v = await q<{ status: string }>(`SELECT status FROM videos WHERE id = $1`, [id]);
  console.log(`      video status=${v.rows[0]?.status} estado=${estado}`);
}

await pool.end();
