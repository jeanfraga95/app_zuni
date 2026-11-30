/**
 * Teste controlado: sobe UM filme (~2GB) em DUAS partes grandes (~1GB cada) e
 * deixa o video pronto para reproducao, para comparar o TTFB com o das partes
 * de 18MB.
 *
 * Diferente do pipeline normal, aqui as partes sao <=1GB por isso vao por
 * MULTIPART no localhost: o Local Bot API Server grava copia propria e o
 * getFile devolve o caminho dessa copia (local_path), que e a UNICA forma de
 * servir parte >20MB (a API oficial recusa com "file is too big").
 *
 * Uso: npx tsx scripts/teste-2-partes.mts <slug>
 *   As partes ja devem estar em /var/lib/vod-tgapi/parts/<slug>/part_000.mp4 e part_001.mp4
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config/config.ts';
import { uploadPart, getFile } from '../src/services/telegramApi.ts';
import { insertTelegramFile, setLocalPath } from '../src/db/tgfiles.ts';
import { q } from '../src/db/client.ts';
import { logger } from '../src/logger.ts';

const slug = process.argv[2];
if (!slug) throw new Error('uso: npx tsx scripts/teste-2-partes.mts <slug>');

const dir = join(config.storagePartsDir, slug);
const nomes = ['part_000.mp4', 'part_001.mp4'];
const tamanhos = nomes.map((n) => statSync(join(dir, n)).size);
const total = tamanhos.reduce((a, b) => a + b, 0);
logger.info({ slug, dir, tamanhos, total }, 'partes encontradas');

const chatId = config.storageChat;
const token = config.botToken;

const video = await q<{ id: number }>(
  `INSERT INTO videos (slug, title, title_normalized, status, size_bytes, container, codec, is_series, duration_s)
   VALUES ($1, $2, $3, 'COMPLETED', $4, 'mp4', 'h264', false, 2070)
   RETURNING id`,
  [slug, `TESTE 2 PARTES ${slug}`, `teste 2 partes ${slug}`, total],
);
const videoId = video.rows[0].id;
logger.info({ videoId }, 'video de teste criado');

let offset = 0;
for (const [i, nome] of nomes.entries()) {
  const localContainer = `/data/parts/${slug}/${nome}`;
  const t0 = Date.now();
  const sent = await uploadPart(chatId, localContainer, i, slug, token);
  logger.info({ i, ms: Date.now() - t0, size: sent.size, fileId: sent.fileId }, 'parte enviada');

  await insertTelegramFile({
    videoId,
    partNo: i,
    chatId,
    messageId: sent.messageId,
    fileId: sent.fileId,
    fileUniqueId: sent.fileUniqueId,
    sizeBytes: tamanhos[i],
    offsetInVideo: offset,
    isLast: i === nomes.length - 1,
    bot: 'principal',
  });

  const g = await getFile(sent.fileId, token);
  if (g.path) await setLocalPath(videoId, i, g.path);
  logger.info({ i, localPath: g.path, size: g.size }, 'local_path gravado');
  offset += tamanhos[i];
}

logger.info({ videoId, slug, total }, 'pronto: teste de 2 partes publicado');
process.exit(0);
