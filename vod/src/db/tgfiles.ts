import { q } from './client.ts';

export interface TgFileRow {
  id: number;
  video_id: number;
  part_no: number;
  chat_id: number;
  message_id: number | null;
  file_id: string | null;
  file_unique_id: string | null;
  size_bytes: number;
  offset_in_video: number;
  is_last: boolean;
  status: string;
  uploaded_at: Date | null;
  /** Bot que enviou esta parte — fixa o bot do vídeo nas retomadas. */
  bot: string | null;
}

export async function insertTelegramFile(f: {
  videoId: number;
  partNo: number;
  chatId: number;
  messageId: number;
  fileId: string;
  fileUniqueId: string;
  sizeBytes: number;
  offsetInVideo: number;
  isLast: boolean;
  /** Bot que enviou a parte. O outro devolve 404 no getFile/CDN. */
  bot?: string;
}): Promise<TgFileRow> {
  const r = await q<TgFileRow>(
    `INSERT INTO telegram_files
       (video_id, part_no, chat_id, message_id, file_id, file_unique_id,
        size_bytes, offset_in_video, is_last, bot, status, uploaded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'UPLOADED', now())
     ON CONFLICT (video_id, part_no) DO UPDATE SET
       chat_id = EXCLUDED.chat_id, message_id = EXCLUDED.message_id,
       file_id = EXCLUDED.file_id, file_unique_id = EXCLUDED.file_unique_id,
       size_bytes = EXCLUDED.size_bytes, offset_in_video = EXCLUDED.offset_in_video,
       is_last = EXCLUDED.is_last, bot = COALESCE(EXCLUDED.bot, telegram_files.bot),
       status = 'UPLOADED', uploaded_at = now()
     RETURNING *`,
    [f.videoId, f.partNo, f.chatId, f.messageId, f.fileId, f.fileUniqueId,
     f.sizeBytes, f.offsetInVideo, f.isLast, f.bot ?? null],
  );
  return r.rows[0];
}

/**
 * Grava o caminho do arquivo no disco do servidor.
 *
 * Resolver isso na hora de tocar o vídeo custa um getFile no Local Bot API
 * Server, que chega a demorar 176 s quando o servidor está saturado de upload —
 * era isso que dava TTFB de 1,5 s. Gravando o ponteiro quando a parte entra,
 * o player lê direto do disco e o getFile some do caminho crítico.
 */
export async function setLocalPath(videoId: number, partNo: number, localPath: string): Promise<void> {
  await q(
    `UPDATE telegram_files SET local_path = $3
      WHERE video_id = $1 AND part_no = $2 AND local_path IS NULL`,
    [videoId, partNo, localPath],
  );
}

export async function partsForVideo(videoId: number): Promise<TgFileRow[]> {
  const r = await q<TgFileRow>(
    `SELECT * FROM telegram_files WHERE video_id = $1 ORDER BY part_no`,
    [videoId],
  );
  return r.rows;
}

export async function clearParts(videoId: number): Promise<void> {
  await q('DELETE FROM telegram_files WHERE video_id = $1', [videoId]);
}

export interface VideoAssembled {
  totalBytes: number;
  parts: TgFileRow[];
}

/** Monta a visão lógica "arquivo contínuo = partes em ordem". */
export function assemble(videoId: number, parts: TgFileRow[]): VideoAssembled | null {
  if (!parts.length) return null;
  let total = 0;
  for (const p of parts) total += p.size_bytes;
  return { totalBytes: total, parts };
}