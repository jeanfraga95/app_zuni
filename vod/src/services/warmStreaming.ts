/**
 * Aquecimento em massa de vídeos para reprodução rápida via MTProto.
 *
 * Resolve o documento MTProto (id, access_hash, file_reference) de TODOS os
 * vídeos completados e persiste no banco. Assim o player usa o caminho direto
 * (upload.GetFile) sem getMessages na primeira reprodução.
 *
 * A VPS é apenas a ponte: não guarda vídeo, só o caminho para reprodução.
 *
 * Usa batch de getMessages por chat_id para ser ~20-40x mais rápido que
 * chamadas individuais.
 */

import { logger } from '../logger.ts';
import { q } from '../db/client.ts';
import { resolverDocsBatch } from './mtprotoStream.ts';

/** Quantos vídeos aquecer por chat_id por ciclo. */
const LOTE_POR_CHAT = Number(process.env.WARM_LOTE_POR_CHAT ?? 200);

/** Intervalo entre ciclos (ms). */
const INTERVALO_MS = Number(process.env.WARM_INTERVALO_MS ?? 30_000);

let rodando = false;

/**
 * Aquece vídeos em batch por chat_id.
 * Agrupa vídeos por chat_id e resolve todos de uma vez via getMessages.
 */
export async function aquecerVideosPendentes(): Promise<{ aquecidos: number; total: number }> {
  if (rodando) {
    logger.debug('aquecimento já em andamento; pulando ciclo');
    return { aquecidos: 0, total: 0 };
  }
  rodando = true;
  let aquecidos = 0;
  let total = 0;

  try {
    // Busca vídeos por chat_id (agrupados)
    const { rows: chats } = await q<{ chat_id: number }>(
      `SELECT DISTINCT tf.chat_id
         FROM telegram_files tf
         JOIN videos v ON v.id = tf.video_id
        WHERE v.status = 'COMPLETED'
          AND tf.status = 'UPLOADED'
          AND tf.message_id IS NOT NULL
          AND tf.mtproto_id IS NULL
        ORDER BY tf.chat_id`,
    );

    if (chats.length === 0) {
      logger.debug('aquecimento: nenhum vídeo pendente');
      return { aquecidos: 0, total: 0 };
    }

    logger.info({ chats: chats.length }, 'aquecimento: iniciando lote por chat_id');

    for (const chat of chats) {
      const chatId = Number(chat.chat_id);

      // Busca message_ids para este chat_id
      const { rows: msgs } = await q<{ message_id: number }>(
        `SELECT DISTINCT tf.message_id
           FROM telegram_files tf
           JOIN videos v ON v.id = tf.video_id
          WHERE v.status = 'COMPLETED'
            AND tf.status = 'UPLOADED'
            AND tf.chat_id = $1
            AND tf.message_id IS NOT NULL
            AND tf.mtproto_id IS NULL
          ORDER BY tf.message_id
          LIMIT $2`,
        [chatId, LOTE_POR_CHAT],
      );

      if (msgs.length === 0) continue;

      const msgIds = msgs.map((r) => Number(r.message_id));
      total += msgIds.length;

      try {
        const n = await resolverDocsBatch(chatId, msgIds);
        aquecidos += n;
        logger.info({ chatId, total: msgIds.length, resolvidos: n }, 'aquecimento: batch concluído');
      } catch (e) {
        logger.warn({ chatId, err: (e as Error).message }, 'aquecimento: falha no batch');
      }

      // Pausa curta entre chats
      await new Promise((r) => setTimeout(r, 500));
    }

    logger.info({ aquecidos, total }, 'aquecimento: ciclo concluído');
  } catch (e) {
    logger.error({ err: (e as Error).message }, 'aquecimento: erro no ciclo');
  } finally {
    rodando = false;
  }

  return { aquecidos, total };
}

/**
 * Inicia o loop de aquecimento em background.
 */
export function iniciarAquecimento(): void {
  logger.info({ intervalo: INTERVALO_MS, lote: LOTE_POR_CHAT }, 'aquecimento de streaming (MTProto batch) iniciado');

  setTimeout(() => {
    void aquecerVideosPendentes().catch((e) => logger.error({ err: (e as Error).message }, 'aquecimento inicial falhou'));
  }, 10_000);

  setInterval(() => {
    void aquecerVideosPendentes().catch((e) => logger.error({ err: (e as Error).message }, 'aquecimento periódico falhou'));
  }, INTERVALO_MS);
}
