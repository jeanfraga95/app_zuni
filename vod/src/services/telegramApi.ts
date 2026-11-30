import { openAsBlob } from 'node:fs';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

/**
 * Cliente do Telegram Bot API — SEM MTProto.
 * Todas as chamadas são HTTP contra o Local Bot API Server oficial (~127.0.0.1:8081)
 * ou api.telegram.org. Suporta upload de arquivo até 2000 MB por método.
 */

const TELEGRAM_METHOD_ORDER: Record<string, number> = {};

/** /data/... dentro do container  ->  caminho no host (para o multipart do backup). */
function hostPathOf(filePath: string): string {
  return filePath.replace(/^file:\/\//, '').replace(/^\/data\//, `${config.botApiDataHost}/`);
}

async function apiCall<T = unknown>(method: string, fields: Record<string, string> = {}, token?: string): Promise<T> {
  const url = `${config.botApiUrl}/bot${token || config.botToken}/${method}`;
  const body = new URLSearchParams(fields);
  const res = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const data = (await res.json()) as {
    ok: boolean; description?: string; result: T; error_code?: number; parameters?: { retry_after?: number };
  };
  if (!data.ok) {
    throw new TelegramApiError(
      method,
      `${data.description ?? 'erro desconhecido'} (code=${data.error_code})`,
      data.parameters?.retry_after ?? 0,
    );
  }
  return data.result;
}

export class TelegramApiError extends Error {
  /** `parameters.retry_after` do Bot API: segundos a esperar antes de repetir. */
  readonly retryAfter: number;
  readonly method: string;
  constructor(method: string, description: string, retryAfter = 0) {
    super(`BotAPI ${method}: ${description}`);
    this.name = 'TelegramApiError';
    this.retryAfter = retryAfter;
    this.method = method;
  }
}

/** Extrai `retry after N` de um erro do Bot API. */
export function retryAfterOf(err: unknown): number {
  if (err instanceof TelegramApiError) return err.retryAfter;
  const m = /retry after (\d+)/i.exec((err as Error)?.message ?? '');
  return m ? Number(m[1]) : 0;
}

export interface SentDocument {
  messageId: number;
  chatId: number;
  fileId: string;
  fileUniqueId: string;
  size: number;
  fileName: string;
}

/**
 * Envio via caminho local — modo --local do Local Bot API Server.
 * O valor do campo `document` é um caminho absoluto acessível ao servidor do bot-api.
 * (O modo --local aceita "upload files using their local path" — docs do telegram-bot-api.)
 * Robusto para arquivos de 2 GB: sem buffer em memória no cliente.
 * NOTA: o arquivo precisa estar acessível dentro do filesystem do container do bot-api;
 * para isso os diretórios de trabalho compartilham volume (ver .env DOWNLOAD_DIR e docker).
 */
export async function sendDocumentLocal(
  chatId: number,
  filePath: string,
  filename: string,
  token?: string,
  opcoes?: { mime?: string; sempreMultipart?: boolean },
): Promise<SentDocument> {
  const method = 'sendDocument';
  const botToken = token || config.botToken;
  const url = `${config.botApiUrl}/bot${botToken}/${method}`;
  // modo --local: caminho absoluto dentro do filesystem do container do bot-api,
  // usando o esquema file:// (validado na VPS). Ex.: file:///data/parts/<slug>/part_000.mp4
  const localUri = filePath.includes('://') ? filePath : `file://${filePath}`;

  // Envio NORMAL (partes de vídeo): sempre via file:// — o servidor lê direto do
  // caminho compartilhado, sem o cliente streamar o corpo pelo loopback.
  // Medido nesta VPS com uma parte de 190 MB e a produção ociosa:
  //   - file://   -> 18,6–19,1 MB/s (bate no teto do link)
  //   - multipart -> 14,1–16,6 MB/s (~23% mais lento; custo do Blob no loopback)
  // Como o playback é via MTProto (o arquivo já está no Telegram), não precisamos
  // mais da cópia própria em documents/ que o multipart criava para o /file/ do CDN.
  //
  // `sempreMultipart` continua para arquivos que o usuário baixa depois (backup):
  // ali a cópia própria em documents/ é necessária para o /file/ sobreviver à
  // remoção do original da VPS.
  const viaMultipart = opcoes?.sempreMultipart === true;
  let document: string | Blob = localUri;
  if (viaMultipart) {
    document = await openAsBlob(hostPathOf(filePath), { type: opcoes?.mime ?? 'video/mp4' });
  }
  const body = new FormData();
  body.append('chat_id', String(chatId));
  // Atencao: no undici, passar o 3o argumento (filename) exige que o valor seja
  // um Blob. Com uma string (file://) ele lanca
  // "FormData.append: Expected value (...)" e NENHUMA parte e enviada.
  if (typeof document === 'string') {
    body.append('document', document);
    body.append('filename', filename);
  } else {
    body.append('document', document, filename);
  }
  body.append('supports_streaming', 'true');

  const res = await fetch(url, { method: 'POST', body });
  const data = (await res.json()) as {
    ok: boolean; description?: string; error_code?: number; parameters?: { retry_after?: number };
    result?: {
      message_id: number;
      chat: { id: number };
      document?: { file_id: string; file_unique_id: string; file_size: number; file_name?: string };
      video?: { file_id: string; file_unique_id: string; file_size: number; file_name?: string };
    };
  };
  if (!data.ok) {
    throw new TelegramApiError(
      method,
      `${data.description ?? 'erro desconhecido'} (code=${data.error_code})`,
      data.parameters?.retry_after ?? 0,
    );
  }
  const r = data.result!;
  const doc = r.document ?? r.video;
  return {
    messageId: r.message_id,
    chatId: r.chat.id,
    fileId: doc?.file_id ?? '',
    fileUniqueId: doc?.file_unique_id ?? '',
    size: doc?.file_size ?? 0,
    fileName: doc?.file_name ?? filename,
  };
}

/**
 * Envia o arquivo como documento para o chat de storage e retorna os ids.
 *
 * O nome inclui o slug do vídeo. Antes era só `video_<n>.mp4`, e como TODOS os
 * vídeos têm partes com os mesmos números, o canal ficava cheio de arquivos de
 * nome idêntico (87 vídeos já têm uma parte 55) — parecia reenvio do mesmo
 * arquivo. O player não usa o nome: resolve a parte pelo file_id/file_path
 * gravados no banco, então isto é puramente cosmético.
 */
export async function uploadPart(
  chatId: number,
  filePath: string,
  partNo: number,
  slug: string,
  token?: string,
): Promise<SentDocument> {
  // O Telegram trunca nomes de documento; mantemos o sufixo da parte sempre
  // visível e cortamos o slug se preciso.
  const sufixo = `_part_${partNo}.mp4`;
  const base = slug.length + sufixo.length > 60 ? slug.slice(0, 60 - sufixo.length) : slug;
  const filename = `${base}${sufixo}`;
  logger.info({ chatId, filePath, partNo, filename }, 'enviando parte ao Telegram');
  const start = Date.now();
  const doc = await sendDocumentLocal(chatId, filePath, filename, token);
  logger.info({ partNo, filename, ms: Date.now() - start, size: doc.size }, 'parte enviada ao Telegram');
  return doc;
}

/**
 * Busca informações de um arquivo já enviado via getFile (dá o caminho local no --local).
 * Retorna o caminho do arquivo já traduzido para o filesystem do HOST (o file_path do
 * Local Server vem como `/data/...`, que mapeia para config.botApiDataHost).
 */
export async function getFile(fileId: string, token?: string): Promise<{ size: number; path: string }> {
  // Sem o token do dono, o Local Bot API Server procura no diretório do bot
  // errado e devolve 404: cada bot só enxerga os arquivos que ele enviou.
  const r = await apiCall<{ file_size?: number; file_path?: string }>('getFile', { file_id: fileId }, token);
  const fpath = r.file_path ?? '';
  let hostPath: string;
  if (fpath.startsWith('/data/')) {
    const rest = fpath.slice('/data/'.length);
    hostPath = `${config.botApiDataHost}/${rest}`;
  } else {
    hostPath = fpath;
  }
  return { size: r.file_size ?? 0, path: hostPath };
}

/**
 * Divide os vídeos entre os bots disponíveis.
 *
 * Cada bot tem limite de flood control próprio, então cada bot a mais dobra a
 * taxa de upload disponível (o 429 é por token). A escolha é determinística
 * (módulo do id) para que um vídeo NUNCA mude de bot: se o worker reiniciar no
 * meio, as partes restantes voltam pelo mesmo bot e não se duplicam no VOD
 * Storage.
 *
 * `botPreferido` carimba a escolha a partir do que já foi ENVIADO para o vídeo
 * (coluna `telegram_files.bot`). Sem isto, ligar um 3º bot reatribuiria na hora
 * os vídeos em trânsito (o `id % 3` não bate mais com o `id % 2` antigo) e as
 * partes que faltavam subiriam por outro bot — vídeo com a metade das partes no
 * canal de um e a outra metade no do outro.
 */
export function botDoVideo(videoId: number, botPreferido?: string | null): { token: string; nome: string } {
  const lista = config.bots;
  if (lista.length === 0) return { token: config.botToken, nome: 'principal' };
  if (botPreferido) {
    const fixo = lista.find((b) => b.nome === botPreferido);
    if (fixo) return fixo;
  }
  const i = ((videoId % lista.length) + lista.length) % lista.length;
  return lista[i];
}

/** Envia um texto simples para um chat (ex.: aviso ao admin). */
export async function sendTextMessage(chatId: number, text: string): Promise<boolean> {
  // Só o bot PRINCIPAL fala no PV do admin (os extras não têm acesso e o envio
  // dar-se-ia "chat not found"). Os demais confirmam a mensagem no VOD Storage,
  // que é onde o conteúdo realmente está. Se o principal levar flood, o aviso
  // não se perde: o chamador tenta de novo no próximo ciclo.
  const alvos: Array<{ nome: string; token: string; chatId: number }> = [
    { nome: 'principal', token: config.botToken, chatId },
  ];
  for (const b of config.bots) {
    if (b.nome === 'principal') continue;
    alvos.push({ nome: b.nome, token: b.token, chatId: config.storageChat });
  }

  let algumOk = false;
  for (const { nome, token, chatId: destino } of alvos) {
    try {
      const url = `${config.botApiUrl}/bot${token}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ chat_id: String(destino), text }),
      });
      const data = (await res.json()) as { ok: boolean; description?: string };
      if (!data.ok) throw new Error(data.description ?? 'erro ao enviar mensagem');
      logger.info({ chatId: destino, bot: nome }, 'notificação enviada');
      algumOk = true;
    } catch (e) {
      logger.warn({ err: (e as Error).message, chatId: destino, bot: nome }, 'falha ao enviar notificação');
    }
  }
  return algumOk;
}

export { TELEGRAM_METHOD_ORDER };