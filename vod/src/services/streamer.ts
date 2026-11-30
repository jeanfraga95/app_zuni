import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

/**
 * Streaming em Range sobre o storage de partes.
 *
 * O arquivo "lógico" (o MP4 remuxado com faststart) é fatiado por bytes nas partes
 * part_000.mp4, part_001.mp4, ... Os offsets das samples no moov são absolutos do
 * arquivo lógico; este módulo resolve qualquer byte range para as partes corretas
 * e emite os bytes concatenados — a divisão é invisível ao VLC/player.
 */

export interface VideoFile {
  /** tamanho total do arquivo lógico (bytes) */
  size: number;
  /** partes em ordem, path absoluto no host + tamanho */
  parts: Array<{ path: string; size: number; offsetInVideo?: number }>;
}

/** Metadados das partes (sem baixar): part_no, file_id, tamanho, offset. */

/**
 * Partes do disco local (storage compartilhado com o bot-api).
 * Retorna null se não houver partes no disco (vídeo já apagado após upload).
 */
export async function resolveLocalParts(slug: string): Promise<VideoFile | null> {
    const dir = join(config.storagePartsDir, slug);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((f) => /^part_\d+\.mp4$/.test(f)).sort();
    } catch {
      return null;
    }
    if (!names.length) return null;

    const parts: VideoFile['parts'] = [];
    let offset = 0;
    for (const n of names) {
      const path = join(dir, n);
      const st = await stat(path).catch(() => null);
      if (!st) return null;
      // offsetInVideo é o que permite o streamRange atravessar as partes: sem
      // ele, Math.max(start, offset) virava NaN e todo part>0 servia 0 bytes
      // (o part0 relia do zero e estourava o range). Mantemos a convenção do
      // nome (part_000, part_001, ...): o offset é a soma dos tamanhos anteriores.
      parts.push({ path, size: st.size, offsetInVideo: offset });
      offset += st.size;
    }
    const sizeLocal = parts.reduce((s, p) => s + p.size, 0);

    // INTEGRIDADE: o total servido tem de ser o do vídeo LÓGICO, não o que
    // sobrou em disco. Quando o sweeper apagava metade das partes, o handler
    // anunciava um total menor que o arquivo real: o VLC recebia 416 em qualquer
    // seek além desse total e, sem seek, um vídeo truncado que acabava no meio.
    // Agora, partes incompletas no disco caem no caminho do Telegram, que tem o
    // tamanho correto — o disco só é usado quando está 100% lá.
    try {
      const { q } = await import('../db/client.ts');
      const r = await q<{ n: number; total: number }>(
        `SELECT count(*)::int AS n, COALESCE(sum(size_bytes), 0)::bigint AS total
           FROM telegram_files
          WHERE video_id = (SELECT id FROM videos WHERE slug = $1)
            AND status = 'UPLOADED' AND file_id <> ''`,
        [slug],
      );
      const esp = r.rows[0];
      if (!esp || esp.n !== names.length || Number(esp.total) !== sizeLocal) {
        logger.warn(
          { slug, partesDisco: names.length, partesEsperadas: esp?.n ?? 0, bytesDisco: sizeLocal, bytesEsperados: Number(esp?.total ?? 0) },
          'partes incompletas no disco; servindo pelo Telegram',
        );
        return null;
      }
    } catch {
      // Sem banco não dá para garantir integridade: não serve nada incompleto.
      return null;
    }

    return { size: sizeLocal, parts };
  }






export interface RangeSpec {
  start: number;
  end: number; // inclusive
}

/** Parse do header Range ("bytes=start-end", "bytes=start-", "bytes=-suffix"). */
export function parseRange(header: string | undefined, total: number): RangeSpec | null {
  if (!header) return null;
  const m = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return null;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    // sufixo
    const suffix = Number.parseInt(m[2], 10);
    if (!suffix) return null;
    const start = Math.max(0, total - suffix);
    return { start, end: total - 1 };
  }
  const start = Number.parseInt(m[1], 10);
  const end = m[2] === '' ? total - 1 : Math.min(Number.parseInt(m[2], 10), total - 1);
  if (start >= total || start > end) return null;
  return { start, end };
}

/** Tamanho do bloco lido de cada vez por descritor (ver `streamRange`). */
const TAM_BLOCO = 4 * 1024 * 1024;

/**
 * Produz um Readable que emite os bytes [start, end] do arquivo lógico,
 * atravessando os limites das partes conforme necessário (0 a N partes).
 * Cada parte sabe seu offset no arquivo lógico, então os limites entre partes
 * não afetam a leitura — o player enxerga um único recurso contíguo.
 */
export function streamRange(vf: VideoFile, range: RangeSpec): Readable {
  const { start, end } = range;
  async function* gen(): AsyncGenerator<Buffer> {
    for (const p of vf.parts) {
      const partStart = p.offsetInVideo ?? 0;
      const partEnd = partStart + p.size - 1;
      if (partEnd < start) continue;
      if (partStart > end) break;

      const from = Math.max(start, partStart) - partStart;
      const to = Math.min(end, partEnd) - partStart;
      // Lê em blocos curtos, abrindo e FECHANDO um descritor por bloco. Com um
      // único createReadStream para a parte inteira, o descritor ficava aberto
      // durante toda a reprodução (minutos): o upload apagava a cópia local e o
      // Linux só devolvia os blocos quando o espectador saía — a VPS perdia
      // ~2 GB por espectador "fantasma" e enchia o disco sem existir nada
      // visível (22 GB presos assim na principal). Aqui a janela de retenção é
      // de ~bloco, então o espaço é liberado praticamente na hora.
      for (let ini = from; ini <= to; ini += TAM_BLOCO) {
        const fim = Math.min(to, ini + TAM_BLOCO - 1);
        const rs = createReadStream(p.path, { start: ini, end: fim });
        try {
          for await (const chunk of rs) yield chunk as Buffer;
        } finally {
          // Roda também quando o player desconecta no meio: sem destruir o
          // stream o descritor ficaria aberto para sempre.
          rs.destroy();
        }
      }
    }
  }
  return Readable.from(gen());
}

/** Gera os headers de resposta para um byte range. */
export function rangeHeaders(start: number, end: number, total: number, contentType: string) {
  return {
    'content-type': contentType,
    'content-range': `bytes ${start}-${end}/${total}`,
    'content-length': String(end - start + 1),
    accept: 'bytes',
  };
}

export function contentTypeFor(_vf?: VideoFile): string {
  // MP4 remuxado; suporta (quase permanentemente) os codecs comuns h264/aac
  return 'video/mp4';
}

export { logger };