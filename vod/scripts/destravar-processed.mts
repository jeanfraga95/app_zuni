/**
 * Destrava vídeos em PROCESSED cujos jobs de UPLOAD "completaram" na VPS errada
 * (sem as partes). Remove o job velho (completed/failed/delayed) e enfileira de
 * novo carimbado para a VPS que realmente tem as partes.
 *
 * O carimbo vem do disco: procura o dir de partes nas duas VPS e diz quem tem.
 */
import { queues, enqueue, trackJob } from '../src/queue/queues.ts';
import { q, pool } from '../src/db/client.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config/config.ts';

async function main(): Promise<void> {
  const alvo = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
  const rows = await q<{ id: string; slug: string; status: string }>(
    alvo.length
      ? `SELECT id::text, slug, status FROM videos WHERE id = ANY($1::bigint[])`
      : `SELECT id::text, slug, status FROM videos WHERE status = 'PROCESSED'`,
    alvo.length ? [alvo] : [],
  );

  for (const v of rows.rows) {
    const temLocal = existsSync(join(config.storagePartsDir, v.slug));
    const dono = temLocal ? config.workerHost : 'principal';
    // remove qualquer job de UPLOAD residual desse vídeo
    const antigo = await queues.UPLOAD.getJob(`UPLOAD--${v.id}`);
    if (antigo) {
      const st = await antigo.getState();
      await antigo.remove().catch(() => undefined);
      console.log(`  #${v.id} removido job em ${st}`);
    }
    await enqueue('UPLOAD', { videoId: Number(v.id), worker: dono }, 1);
    await trackJob('UPLOAD', Number(v.id));
    console.log(`  #${v.id} ${v.slug} (${v.status}) -> UPLOAD carimbado para ${dono} (partes locais=${temLocal})`);
  }
  await queues.UPLOAD.close();
  await pool.end();
  process.exit(0);
}

void main();
