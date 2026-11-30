/**
 * Mede se os vídeos quebrados de fonte morta têm URL VIVA em outra lista M3U.
 *
 * Para cada alvo (o mesmo critério de `reparar-quebrados.mts`), aplica a MESMA
 * normalização de título que `tentarUrlAlternativa` usa e procura em
 * `m3u_items` um item parecido, listando por host. Somado a um teste real de
 * HTTP em um pedaço, responde a pergunta que decide o próximo passo:
 *
 *   "dá para consertar com as URLs que já temos, ou precisa de um M3U novo?"
 *
 * Uso: npx tsx scripts/cobertura-alternativas.mts [--testar=30]
 */
import { q, pool } from '../src/db/client.ts';

const testar = Number(process.argv.find((a) => a.startsWith('--testar='))?.split('=')[1] ?? 0);

function base(titulo: string): string {
  return titulo
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(S\d{1,2}E\d{1,2}|EP?\d+)\b/gi, ' ')
    .replace(/[-_:.,'"`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const { rows } = await q<{ id: string; slug: string; title: string; host: string }>(
  `WITH agg AS (
      SELECT video_id, count(*)::int n, min(part_no)::int mn, max(part_no)::int mx,
             COALESCE(bool_or(is_last), false) tl
        FROM telegram_files GROUP BY video_id
   )
   SELECT v.id, v.slug, COALESCE(v.title, v.slug) AS title,
          split_part(regexp_replace(v.source_url, '^https?://', ''), '/', 1) AS host
     FROM videos v
     LEFT JOIN agg a ON a.video_id = v.id
    WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
      AND v.source_url LIKE 'http%'
      AND (COALESCE(a.n,0) = 0 AND v.status = 'COMPLETED'
           OR COALESCE(a.n,0) > 0 AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE))
    ORDER BY v.id`,
);

const porHostOrigem = new Map<string, { total: number; comProf33: number; comViva: number; semNenhuma: number; cand: string[] }>();
const candidatos: Array<{ id: string; slug: string; url: string; host: string }> = [];

for (const v of rows) {
  const b = base(v.title);
  const e = porHostOrigem.get(v.host) ?? { total: 0, comProf33: 0, comViva: 0, semNenhuma: 0, cand: [] as string[] };
  e.total++;
  if (b.length < 3) {
    e.semNenhuma++;
    porHostOrigem.set(v.host, e);
    continue;
  }
  const alvo = `%${b.slice(0, 25)}%`;
  const r = await q<{ url: string }>(
    `SELECT mi.url FROM m3u_items mi
      WHERE translate(lower(mi.raw_name), '-_.,', '    ') LIKE $1
      LIMIT 20`,
    [alvo],
  );
  const hosts = new Set(r.rows.map((x) => x.url.replace(/^https?:\/\//i, '').split('/')[0]));
  if (!r.rows.length) e.semNenhuma++;
  if (hosts.has('prof33.site:80')) e.comProf33++;
  if (r.rows.length) {
    e.comViva++;
    const c = r.rows.find((x) => x.url.includes('prof33')) ?? r.rows[0];
    const h = c.url.replace(/^https?:\/\//i, '').split('/')[0];
    candidatos.push({ id: v.id, slug: v.slug, url: c, host: h });
    e.cand.push(h);
  }
  porHostOrigem.set(v.host, e);
}

console.log(`[cobertura] ${rows.length} alvos`);
console.log('host de origem            total  comitem  tem no prof33  sem nenhum');
for (const [h, e] of [...porHostOrigem.entries()].sort((a, b) => b[1].total - a[1].total)) {
  console.log(
    `${h.padEnd(24)} ${String(e.total).padStart(5)}  ${String(e.comViva).padStart(6)}  ${String(e.comProf33).padStart(12)}  ${String(e.semNenhuma).padStart(9)}`,
  );
}
const porH = new Map<string, number>();
for (const c of candidatos) porH.set(c.host, (porH.get(c.host) ?? 0) + 1);
console.log('[cobertura] host do candidato escolhido:', Object.fromEntries(porH));

if (testar > 0) {
  const amostra = candidatos.filter((c) => c.host.includes('prof33')).slice(0, testar);
  let vivos = 0;
  for (const c of amostra) {
    try {
      const r = await fetch(c.url, { headers: { Range: 'bytes=0-1023', 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' } });
      if (r.status === 200 || r.status === 206) vivos++;
      await r.body?.cancel();
    } catch {
      /* morto */
    }
  }
  console.log(`[cobertura] teste real: ${vivos}/${amostra.length} candidatos prof33 responderam 200/206`);
}

await pool.end();
process.exit(0);
