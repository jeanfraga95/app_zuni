/**
 * Re-enfileira para re-download os vídeos que têm partes com file_id MORTO no
 * Telegram (gravados pelo reparar-cdn-paths.mts em parte-mortas.jsonl).
 *
 * Por que um re-download e não só um novo getFile: a parte não existe mais no
 * servidor, então não há path a resolver — só os bytes de novo a partir do
 * source_url. Ao marcar a parte como não-UPLOADED dois guards acionam juntos:
 * `jaEstaNoTelegram` (downloadWorker.ts) deixa de pular o vídeo e `jaEnviadas`
 * (uploadWorker.ts) deixa de pular a parte, então só ela é reenviada.
 *
 * Uso:
 *   npx tsx scripts/re-enfileirar-mortas.mts            # dry-run (só relata)
 *   npx tsx scripts/re-enfileirar-mortas.mts --aplicar  # marca e enfileira
 */
import { readFileSync, existsSync } from 'node:fs';
import { q, pool } from '../src/db/client.ts';
import { enqueue, trackJob } from '../src/queue/queues.ts';

const ARQUIVO_MORTAS = process.env.ARQUIVO_MORTAS ?? '/var/lib/vod/parte-mortas.jsonl';
const APLICAR = process.argv.includes('--aplicar');

interface Morta {
  video_id: number;
  part_id: number;
  part_no: number;
  em: string;
}

function lerMortas(): { mortas: Morta[]; videos: number } {
  if (!existsSync(ARQUIVO_MORTAS)) return { mortas: [], videos: 0 };
  const mortas: Morta[] = [];
  for (const linha of readFileSync(ARQUIVO_MORTAS, 'utf8').split('\n')) {
    if (!linha.trim()) continue;
    try { mortas.push(JSON.parse(linha) as Morta); } catch { /* linha corrompida: ignora */ }
  }
  return { mortas, videos: new Set(mortas.map((m) => m.video_id)).size };
}

async function main(): Promise<void> {
  const { mortas, videos } = lerMortas();
  console.log(`[mortas] ${ARQUIVO_MORTAS}`);
  console.log(`[mortas] ${mortas.length} partes mortas em ${videos} vídeos`);

  if (!mortas.length) {
    console.log('[mortas] nada a reenfileirar');
    await pool.end();
    return;
  }

  const partIds = [...new Set(mortas.map((m) => m.part_id))];
  const videoIds = [...new Set(mortas.map((m) => m.video_id))];

  // Quais desses vídeos estão em estado que ainda faz sentido mexer?
  const situacao = await q<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM videos WHERE id = ANY($1) GROUP BY status`,
    [videoIds],
  );
  console.log('[mortas] situação atual:', JSON.stringify(situacao.rows));

  const alvos = (await q<{ id: number; slug: string; status: string; source_url: string | null }>(
    `SELECT id, slug, status, source_url FROM videos
      WHERE id = ANY($1) AND status = 'COMPLETED'
      ORDER BY id`,
    [videoIds],
  )).rows;

  const semFonte = alvos.filter((v) => !v.source_url);
  if (semFonte.length) {
    console.log(`[mortas] ⚠️ ${semFonte.length} sem source_url (não dá para rebaixar):`);
    for (const v of semFonte.slice(0, 20)) console.log(`  - ${v.slug} (#${v.id})`);
  }

  const enfileiraveis = alvos.filter((v) => v.source_url);
  console.log(`[mortas] ${enfileiraveis.length} vídeos COMPLETED com fonte prontos para re-download`);

  if (!APLICAR) {
    console.log('[mortas] dry-run — rode com --aplicar para marcar e enfileirar');
    for (const v of enfileiraveis.slice(0, 30)) {
      const n = mortas.filter((m) => m.video_id === v.id).length;
      console.log(`  - ${v.slug}  ${n} parte(s) morta(s)`);
    }
    if (enfileiraveis.length > 30) console.log(`  ... e mais ${enfileiraveis.length - 30}`);
    await pool.end();
    return;
  }

  // A ordem importa: primeiro a parte deixa de valer como "já enviada", só
  // depois o vídeo volta a PENDING. Se fosse ao contrário, o worker poderia
  // ser acionado num intervalo em que o vídeo ainda parece inteiro no Telegram
  // e pulava o download.
  let marcadas = 0;
  for (const fatia of cortar(partIds, 200)) {
    const r = await q(
      `UPDATE telegram_files SET status = 'PENDING', file_id = '', cdn_path = NULL
        WHERE id = ANY($1) AND status = 'UPLOADED'`,
      [fatia],
    );
    marcadas += r.rowCount ?? 0;
  }
  console.log(`[mortas] ${marcadas} partes marcadas como PENDING (file_id limpo)`);

  let enfileirados = 0;
  for (const v of enfileiraveis) {
    await q(`UPDATE videos SET status = 'PENDING' WHERE id = $1 AND status = 'COMPLETED'`, [v.id]);
    await enqueue('DOWNLOAD', { videoId: v.id }, 1);
    await trackJob('DOWNLOAD', v.id);
    enfileirados++;
  }
  console.log(`[mortas] ${enfileirados} vídeos reenfileirados (prioridade 1)`);

  const resumo = (await q<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM videos WHERE id = ANY($1) GROUP BY status`,
    [videoIds],
  )).rows;
  console.log('[mortas] situação final:', JSON.stringify(resumo));

  await pool.end();
}

function cortar<T>(xs: T[], tam: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += tam) out.push(xs.slice(i, i + tam));
  return out;
}

main().catch((e) => {
  console.error('[mortas] erro:', e);
  process.exitCode = 1;
  return pool.end().then(() => process.exit(1));
});
