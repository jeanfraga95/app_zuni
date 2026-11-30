/**
 * Remove da fila BullMQ (qualquer estado) os jobs de download/process/upload
 * destes vídeos. Uso: remover-jobs-por-ids.mts /caminho/dos/ids.txt
 * Criado para a quarentena de duplicatas (mesmo filme em duas linhas).
 */
import { readFileSync } from 'node:fs';
import { queues } from '../src/queue/queues.ts';

const arquivo = process.argv[2];
if (!arquivo) {
  console.error('uso: remover-jobs-por-ids.mts <arquivo-de-ids>');
  process.exit(1);
}
const idSet = new Set(
  readFileSync(arquivo, 'utf8')
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite),
);
console.log(`ids alvo: ${idSet.size}`);

const estados = ['prioritized', 'waiting', 'delayed', 'failed', 'active'] as const;
let removidos = 0;
let presos = 0;
for (const tipo of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
  const jobs = await queues[tipo].getJobs([...estados]);
  for (const job of jobs) {
    if (!idSet.has(Number(job.data?.videoId))) continue;
    try {
      await job.remove();
      removidos++;
    } catch (e) {
      presos++;
      console.log(`preso ${tipo}#${job.id} videoId=${job.data?.videoId}: ${(e as Error).message}`);
    }
  }
}
console.log(`removidos=${removidos} presos=${presos}`);
process.exit(0);
