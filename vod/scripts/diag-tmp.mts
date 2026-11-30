/**
 * Diagnóstico do `data/tmp`: quem é arquivo de download morto (órfão) e quem
 * está vivo agora. Só lê — quem remove é o `limpar-tmp.mts`.
 */
import { readdirSync, statSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const arqs = readdirSync('data/tmp').filter((f) => f.endsWith('.mp4'));
  const ativos = await q<{ slug: string }>(
    `SELECT slug FROM videos WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING')`,
  );
  const ativosSet = new Set(ativos.rows.map((r) => r.slug));
  const ff = execSync('pgrep -af ffmpeg || true').toString().split('\n');
  let orf = 0;
  let bytes = 0;
  for (const f of arqs) {
    const slug = f.replace(/\.mp4$/, '');
    const baixandoAgora = ff.some((l) => l.includes(slug));
    const ativo = ativosSet.has(slug);
    const sz = statSync('data/tmp/' + f).size;
    const tag = baixandoAgora ? 'BAIXANDO' : ativo ? 'ATIVO ' : 'ORFAO ';
    if (tag === 'ORFAO ') {
      orf++;
      bytes += sz;
    }
    console.log(`  ${tag} ${Math.round(sz / 1e6)}MB  ${slug}`);
  }
  console.log(`orfaos: ${orf} = ${Math.round((bytes / 1e9) * 100) / 100} GB`);
  await pool.end();
  process.exit(0);
}

void main();
