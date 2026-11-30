/**
 * Vídeos em estado INCONSISTENTE: status diz que passaram do download, mas não
 * têm arquivo em tmp NEM partes no disco. São os que geram "nenhuma parte em
 * ..." no upload e ficam estacionados para sempre.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { q, pool } from '../src/db/client.ts';
import { config } from '../src/config/config.ts';

async function main(): Promise<void> {
  const r = await q<{ id: string; slug: string; status: string; updated: string }>(
    `SELECT id::text, slug, status, to_char(updated_at, 'MM-DD HH24:MI') AS updated
       FROM videos
      WHERE status IN ('DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
      ORDER BY updated_at`,
  );
  let semNada = 0;
  const porStatus: Record<string, number> = {};
  for (const v of r.rows) {
    const tmp = join(config.downloadDir, `${v.slug}.mp4`);
    let temTmp = false;
    let temPartes = false;
    try {
      temTmp = (await stat(tmp)).size > 0;
    } catch {}
    try {
      const dir = join(config.storagePartsDir, v.slug);
      const fs = await readdir(dir);
      temPartes = fs.length > 0;
    } catch {}
    if (!temTmp && !temPartes) {
      semNada++;
      porStatus[v.status] = (porStatus[v.status] ?? 0) + 1;
      console.log(`  ORFAO ${v.status} ${v.id} ${v.slug} (upd ${v.updated})`);
    }
  }
  console.log(`total no pipeline=${r.rows.length} sem arquivo nem partes=${semNada} ${JSON.stringify(porStatus)}`);
  await pool.end();
  process.exit(0);
}

void main();
