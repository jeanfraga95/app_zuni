/**
 * Resolve e grava o caminho do CDN (telegram_files.cdn_path) de todas as partes.
 *
 * Por que: o player chamava getFile oficial a cada pedido, e um desses falhando
 * por rate limit derrubava o stream no meio do video — o player reiniciava do
 * zero. Com o caminho no banco, o getFile some do caminho do player.
 *
 * Isto NAO baixa nada: getFile devolve só um caminho. O que baixa e o
 * `getFile` do Local Bot API Server, e esse nao e usado aqui.
 *
 * Partes acima de 20MB sao puladas: a API oficial recusa ("file is too big") e
 * so reproduce com copia em disco.
 *
 * Uso: npx tsx scripts/resolver-cdn-path.ts [limite]
 */
import { q } from '../src/db/client.ts';
import { logger } from '../src/logger.ts';

const LIMITE = Number.parseInt(process.argv[2] ?? '100000', 10);
const PARALELO = 3;
const PAUSA_MS = 150;

interface Linha {
  video_id: number;
  part_no: number;
  file_id: string;
  bot: string | null;
}

async function main(): Promise<void> {
  const tokens = (await import('../src/config/config.ts')).config;
  const pendentes = await q<Linha>(
    `SELECT video_id, part_no, file_id, bot
       FROM telegram_files
      WHERE status = 'UPLOADED' AND file_id <> ''
        AND local_path IS NULL AND cdn_path IS NULL
        AND size_bytes <= 20971520
      ORDER BY uploaded_at DESC
      LIMIT $1`,
    [LIMITE],
  );
  logger.info({ total: pendentes.rows.length, PARALELO }, 'resolver cdn_path iniciado');

  let ok = 0;
  let grandeDemais = 0;
  let erro = 0;

  const um = async (p: Linha): Promise<void> => {
    const token = p.bot === 'secundario' ? tokens.botToken2 : tokens.botToken;
    try {
      const r = await fetch(
        `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(p.file_id)}`,
      );
      const j = (await r.json()) as { ok: boolean; result?: { file_path?: string }; description?: string };
      if (j.ok && j.result?.file_path) {
        await q(
          `UPDATE telegram_files SET cdn_path = $3 WHERE video_id = $1 AND part_no = $2`,
          [p.video_id, p.part_no, j.result.file_path],
        );
        ok++;
      } else {
        grandeDemais++;
      }
    } catch (e) {
      erro++;
      logger.debug({ err: (e as Error).message }, 'getFile falhou');
    }
  };

  let i = 0;
  const lote: Array<Promise<void>> = [];
  for (const p of pendentes.rows) {
    lote.push(um(p));
    if (lote.length >= PARALELO) {
      await Promise.all(lote.splice(0));
      i += PARALELO;
      if (i % 300 === 0) {
        logger.info({ i, ok, grandeDemais, erro }, 'progresso');
        const restam: any = await q(
          `SELECT count(*) n FROM telegram_files
            WHERE status='UPLOADED' AND file_id<>'' AND local_path IS NULL
              AND cdn_path IS NULL AND size_bytes <= 20971520`,
        );
        logger.info({ restantes: restam.rows[0].n }, 'restantes');
      }
      await new Promise((r) => setTimeout(r, PAUSA_MS));
    }
  }
  await Promise.all(lote);

  logger.info({ ok, grandeDemais, erro }, 'resolver cdn_path finished');
}

await main();
