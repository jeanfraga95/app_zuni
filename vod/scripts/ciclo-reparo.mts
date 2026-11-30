/**
 * Ciclo do reparo dos vídeos quebrados: re-enfileira o que ficou para trás e
 * avisa no Telegram quando não sobra mais nenhum.
 *
 * POR QUE EXISTE
 * O reparo grande leva horas (1,4 TB para baixar de uma fonte só, ~25 MB/s
 * somando as duas VPS) e três coisas acontecem sozinhas nesse intervalo:
 * jobs de reparo sumindo da fila (o expurgo de fonte caída não olha a
 * origem), fonte morrendo no meio do caminho, e vídeo novo nascendo quebrado.
 * Este ciclo repete o `reparar-quebrados.mts --aplicar` de 20 em 20 minutos e,
 * quando a contagem chega a zero, manda o resultado para o admin — uma única
 * vez; se depois voltar a aparecer quebrado, o marcador some e o próximo
 * ciclo volta a poder avisar.
 *
 * Roda com o bot-lock do verificador: os dois batem no mesmo bot e sem a
 * trava um derruba o outro (as "falhas" de reprodução eram só contenção).
 *
 * Uso (como serviço, via vod-ciclo-reparo.timer):
 *   DATABASE_URL=... REDIS_URL=... npx tsx scripts/ciclo-reparo.mts
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { q, pool } from '../src/db/client.ts';
import { sendTextMessage } from '../src/services/telegramApi.ts';
import { config } from '../src/config/config.ts';
import { pegar, pegarEsperando, liberar } from './bot-lock.mts';

const MARCADOR = 'data/reparo-aviso.txt';

/** Mesma régua do `reparar-quebrados.mts`: o que ainda não reproduz direito. */
async function quebrados(): Promise<number> {
  const r = await q<{ n: string }>(
    `WITH agg AS (
        SELECT video_id, count(*)::int n, min(part_no)::int mn, max(part_no)::int mx,
               COALESCE(bool_or(is_last), false) tl
          FROM telegram_files GROUP BY video_id
     )
     SELECT count(*)::text AS n
       FROM videos v
       LEFT JOIN agg a ON a.video_id = v.id
      WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
        AND (COALESCE(a.n,0) = 0 AND v.status = 'COMPLETED'
             OR COALESCE(a.n,0) > 0 AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE))`,
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function main(): Promise<void> {
  mkdirSync('data', { recursive: true });
  const antes = await quebrados();
  console.log(`[ciclo] ${new Date().toISOString()} — quebrados no início: ${antes}`);

  if (antes > 0) {
    // Voltou a ter quebrado: o aviso de "tudo certo" anterior não vale mais.
    rmSync(MARCADOR, { force: true });

    const dono = await pegarEsperando(pegar, 90_000);
    if (!dono) {
      console.log('[ciclo] outro processo está com o bot; ciclo pulado');
      await pool.end();
      process.exit(0);
    }
    try {
      // Mesmo jeito que os serviços rodam os scripts (node + type stripping):
      // npx acharia o tsx, mas sob systemd o PATH é curto e não vale a pena.
      const r = spawnSync(
        '/usr/bin/node',
        ['--experimental-strip-types', 'scripts/reparar-quebrados.mts', '--aplicar'],
        { stdio: ['ignore', 'inherit', 'inherit'], timeout: 20 * 60_000, cwd: process.cwd() },
      );
      if (r.status !== 0) console.warn(`[ciclo] reparo terminou com status ${r.status}`);
    } finally {
      liberar();
    }
  }

  const restantes = await quebrados();
  console.log(`[ciclo] quebrados no fim: ${restantes}`);

  if (restantes === 0 && !existsSync(MARCADOR)) {
    const total = await q<{ n: string }>(`SELECT count(*)::text AS n FROM videos WHERE status = 'COMPLETED'`);
    const concluidos = await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM videos WHERE status = 'COMPLETED' AND updated_at > now() - interval '24 hours'`,
    );
    const texto =
      `✅ Reparo do acervo concluído\n\n` +
      `Sem nenhum vídeo quebrado: toda parte existe, começa na 0 e fecha com is_last.\n\n` +
      `🎬 no acervo: *${total.rows[0]?.n}*\n` +
      `🔁 concluídos nas últimas 24h: *${concluidos.rows[0]?.n}*\n\n` +
      `As fontes que morreram (protectioon/cdnbrasil/aranha) foram remanejadas para o prof33.`;
    if (config.adminTgId > 0 && (await sendTextMessage(config.adminTgId, texto))) {
      writeFileSync(MARCADOR, new Date().toISOString());
      console.log('[ciclo] aviso de conclusão enviado ao admin');
    } else {
      console.log('[ciclo] não consegui enviar o aviso; tento no próximo ciclo');
    }
  }

  await pool.end();
  process.exit(0);
}

await main();
