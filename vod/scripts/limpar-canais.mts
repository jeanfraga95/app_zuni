/**
 * Remove CANAIS AO VIVO do catálogo — só filmes e séries devem ficar.
 *
 * POR QUE EXISTE
 * As fontes Xtream misturam VOD e canais ao vivo no mesmo M3U. Um canal não tem
 * duração real (o provedor devolve um trecho curto), então virou um "vídeo" de
 * segundos e ficou subindo partes pequenas. Sinais de canal em services/live.ts.
 *
 * O QUE FAZ
 *  1. faz backup de `videos` e `m3u_items` afetados;
 *  2. tira os jobs do BullMQ (senão o worker seguiria tentando um vídeo que não
 *     existe mais — o FK em cascata limpa a tabela queue_jobs, mas NÃO o Redis);
 *  3. apaga `m3u_items` e `videos` (a cascata limpa movies/episodes/
 *     video_categories/telegram_files/queue_jobs).
 *
 * Idempotente. Uso:
 *   DRY=1 node --experimental-strip-types scripts/limpar-canais.mts   (só mede)
 *         node --experimental-strip-types scripts/limpar-canais.mts   (aplica)
 */
import { q, pool } from '../src/db/client.ts';
import { queues } from '../src/queue/queues.ts';

const DRY = process.env.DRY === '1';
const SUF = process.env.SUF ?? new Date().toISOString().slice(0, 10).replace(/-/g, '');

// Canal ao vivo: URL de stream (m3u8/ts) SEM marcação de VOD, ou item de grupo
// de canais. Espelha `ehCanalAoVivo` (services/live.ts) em SQL.
const PRED = `(
  v.source_url !~* '/(movie|series)/'
  AND v.source_url !~* '\\.(mp4|mkv|avi|mov|wmv|flv)(#|$|\\?)'
  AND v.source_url ~* '(\\.m3u8|/m3u8|\\.ts)(#|$|\\?)'
) OR EXISTS (SELECT 1 FROM m3u_items mi WHERE mi.video_id = v.id AND mi.raw_group ~* 'canais')`;

async function main(): Promise<void> {
  const ids = (await q<{ id: string }>(`SELECT v.id FROM videos v WHERE ${PRED}`)).rows.map((r) => Number(r.id));
  console.log(`[canais] ${ids.length} vídeos de canal ao vivo`);

  if (DRY || !ids.length) {
    console.log('[canais] DRY (nada foi alterado)');
    await pool.end();
    process.exit(0);
  }

  await q(`CREATE TABLE IF NOT EXISTS bak_canal_videos_${SUF} AS SELECT v.* FROM videos v WHERE ${PRED}`);
  await q(
    `CREATE TABLE IF NOT EXISTS bak_canal_m3u_items_${SUF} AS
       SELECT mi.* FROM m3u_items mi
        WHERE mi.video_id = ANY($1::bigint[]) OR mi.raw_group ~* 'canais'`,
    [ids],
  );
  console.log(`[canais] backup: bak_canal_videos_${SUF}, bak_canal_m3u_items_${SUF}`);

  let removidos = 0;
  for (const tipo of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const id of ids) {
      const job = await queues[tipo].getJob(`${tipo}--${id}`);
      if (job) {
        await job.remove().catch(() => undefined);
        removidos++;
      }
    }
  }
  console.log(`[canais] jobs removidos do Redis: ${removidos}`);

  const itens = await q(`DELETE FROM m3u_items WHERE video_id = ANY($1::bigint[]) OR raw_group ~* 'canais'`, [ids]);
  const vids = await q(`DELETE FROM videos WHERE id = ANY($1::bigint[])`, [ids]);
  console.log(`[canais] apagados: ${itens.rowCount} itens, ${vids.rowCount} vídeos`);

  await pool.end();
  process.exit(0);
}

await main();
