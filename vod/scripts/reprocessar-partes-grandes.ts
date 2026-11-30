/**
 * Refaz em 19MB os videos que nunca vao reproduzir.
 *
 * CONTEXTO: durante um teste, 92 videos foram enviados com partes de 191 MB.
 * O Telegram recusa arquivo acima de 20 MB pela API oficial ("file is too big"),
 * e a copia em disco do servidor local foi descartada — entao esses videos
 * transmitido e nao reproduzem. Nao ha como recuperar: so reprocessar.
 *
 * O que este script faz, por video:
 *   1. apaga as mensagens do VOD Storage (as partes mortas nao servem para nada
 *      e so ocupam espaco no canal);
 *   2. apaga as linhas de telegram_files, para os offsets serem recalculados;
 *   3. volta o video para PENDING, e o pipeline normal refaz o download, fatia
 *      em 19 MB e reenvia.
 *
 * A ordem importa: apaga no Telegram antes de limpar o banco, porque as linhas
 * guardam o message_id de que precisamos.
 *
 * Uso: npx tsx scripts/reprocessar-partes-grandes.ts [limite]
 */
import { q } from '../src/db/client.ts';
import { config } from '../src/config/config.ts';
import { logger } from '../src/logger.ts';

const LIMITE_MB = 20 * 1024 * 1024;
const LIMITE = Number.parseInt(process.argv[2] ?? '1000', 10);

interface Video {
  id: number;
  slug: string;
}

interface Parte {
  chat_id: number;
  message_id: number;
  bot: string | null;
}

async function apagarMensagem(p: Parte): Promise<boolean> {
  if (!p.message_id || !p.chat_id) return true;
  const token = p.bot === 'secundario' ? config.botToken2 : config.botToken;
  try {
    const r = await fetch(`${config.botApiUrl}/bot${token}/deleteMessage`, {
      method: 'POST',
      body: new URLSearchParams({ chat_id: String(p.chat_id), message_id: String(p.message_id) }),
      // A API local pode entrar na fila de uploads e demorar; sem limite, uma
      // unica chamada presa trava o reprocessamento inteiro.
      signal: AbortSignal.timeout(20000),
    });
    const j = (await r.json()) as { ok: boolean; description?: string };
    if (!j.ok) {
      logger.debug({ msg: p.message_id, err: j.description }, 'nao consegui apagar a mensagem');
      return false;
    }
    return true;
  } catch (e) {
    logger.debug({ msg: p.message_id, err: (e as Error).message }, 'falha ao apagar mensagem');
    return false;
  }
}

async function main(): Promise<void> {
  const alvo = await q<Video>(
    `SELECT v.id, v.slug
       FROM videos v
      WHERE EXISTS (SELECT 1 FROM telegram_files t
                     WHERE t.video_id = v.id AND t.size_bytes > $1)
      ORDER BY v.id
      LIMIT $2`,
    [LIMITE_MB, LIMITE],
  );
  logger.info({ videos: alvo.rows.length }, 'reprocessamento iniciado');

  let refeitos = 0;
  let mensagens = 0;
  let comDuplicata = 0;

  for (const [i, v] of alvo.rows.entries()) {
    const partes = await q<Parte>(
      `SELECT chat_id, message_id, bot FROM telegram_files WHERE video_id = $1 ORDER BY part_no`,
      [v.id],
    );

    let antigas = 0;
    for (const p of partes.rows) {
      if (await apagarMensagem(p)) mensagens++;
      else antigas++;
    }

    // O Telegram so deixa o bot apagar mensagem com menos de 48h. Quando a
    // parte e antiga, deleteMessage volta "message can't be deleted" e nao ha
    // como contornar: a limpeza manual no canal e com conta de administrador.
    // Reprocessar mesmo assim e o que resolve o video, que esta quebrado e nao
    // tem como voltar; a parte morta fica no canal ocupando espaco.
    await q(`DELETE FROM telegram_files WHERE video_id = $1`, [v.id]);
    await q(
      `UPDATE videos SET status = 'PENDING', error = NULL, attempts = 0, updated_at = now() WHERE id = $1`,
      [v.id],
    );
    refeitos++;
    if (antigas > 0) comDuplicata += antigas;
    if ((i + 1) % 10 === 0) logger.info({ i: i + 1, refeitos, mensagens }, 'progresso');
  }

  logger.info({ refeitos, mensagensApagadas: mensagens, partesAntigas: comDuplicata }, 'reprocessamento finished');
}

await main();
