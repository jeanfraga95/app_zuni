/**
 * Decomposição da reserva de disco: o que `espacoReservadoGb` está somando.
 * Uma reserva maior que o disco (45 GB) trava TODO download — foi o que
 * aconteceu (65 GB "reservados" com 21 GB livres).
 */
import { q, pool } from '../src/db/client.ts';

async function main(): Promise<void> {
  const r = await q<{ st: string; n: string; gb: string; mn: string; mx: string }>(
    `SELECT status AS st, count(*)::text AS n,
            round(sum(size_bytes)/1024.0/1024/1024, 1)::text AS gb,
            to_char(min(updated_at), 'MM-DD HH24:MI') AS mn,
            to_char(max(updated_at), 'MM-DD HH24:MI') AS mx
       FROM videos
      WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
        AND updated_at > now() - interval '30 minutes'
      GROUP BY 1 ORDER BY 3::float DESC`,
  );
  let tot = 0;
  for (const x of r.rows) {
    console.log(`  ${x.st}: n=${x.n} soma=${x.gb}GB upd ${x.mn}..${x.mx}`);
    tot += Number(x.gb);
  }
  console.log(`TOTAL em transito (30min): ${tot.toFixed(1)} GB`);

  // Quantos vídeos têm size_bytes absurdo?
  const g = await q<{ faixa: string; n: string }>(
    `SELECT CASE WHEN size_bytes > 10*1024*1024*1024 THEN '>10GB'
                 WHEN size_bytes > 5*1024*1024*1024 THEN '5-10GB'
                 WHEN size_bytes > 2*1024*1024*1024 THEN '2-5GB'
                 ELSE '<2GB' END AS faixa,
            count(*)::text AS n
       FROM videos
      WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
        AND updated_at > now() - interval '30 minutes'
      GROUP BY 1 ORDER BY 1`,
  );
  console.log('faixas: ' + g.rows.map((x) => `${x.faixa}=${x.n}`).join(' '));
  await pool.end();
  process.exit(0);
}

void main();
