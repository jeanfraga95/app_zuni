/**
 * Rebaixa AGORA todos os jobs de reparo da fila DOWNLOAD para PRIORIDADE_REPARO,
 * para eles não furarem a categoria priorizada. Idempotente.
 *
 * Existe porque `enqueue` deduplica: os 61 reparos já enfileirados ficaram com a
 * prioridade antiga (1) e só mudariam de lugar com `changePriority`.
 */
import { queues, PRIORIDADE_REPARO } from '../src/queue/queues.ts';
import { pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const jobs = await queues.DOWNLOAD.getJobs(['prioritized', 'waiting', 'delayed']);
  let rebaixados = 0;
  let jaBaixos = 0;
  for (const j of jobs) {
    if ((j.data as { origem?: string }).origem !== 'reparo') continue;
    const atual = j.opts.priority ?? PRIORIDADE_REPARO;
    if (atual >= PRIORIDADE_REPARO) {
      jaBaixos++;
      continue;
    }
    await j.changePriority({ priority: PRIORIDADE_REPARO }).catch(() => undefined);
    rebaixados++;
  }
  console.log(`jobs de reparo: rebaixados=${rebaixados} ja_baixos=${jaBaixos}`);
  await queues.DOWNLOAD.close();
  await pool.end();
  process.exit(0);
}

void main();
