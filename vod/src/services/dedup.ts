import { normalizeTitle, extractYear, detectSeries, digest } from './normalizer.ts';

export type Kind = 'm' | 's';

export interface DedupKey {
  normalTitle: string;
  year: number | null;
  kind: Kind;
  season?: number;
  episode?: number;
}

export interface VideoIdentity {
  title: string;
  titleNormalized: string;
  year: number | null;
  isSeries: boolean;
  kind: Kind;
  seriesKey?: { season: number; episode: number };
}

/**
 * Gera a identidade canônica de um item M3U para deduplicação.
 * Para séries a chave é (título normalizado + temporada/ep). Para filmes,
 * (título normalizado + ano).
 */
export function identityFromM3U(entry: {
  rawName: string;
  nameNormalized: string;
  year: number | null;
  isSeries: boolean;
  origem: 'm' | 's';
  series?: { season: number; episode: number } | null;
}): VideoIdentity {
  const isSeries = entry.isSeries;
  const kind: Kind = entry.origem === 's' ? 's' : 'm';
  const series = entry.series;
  return {
    title: entry.rawName,
    titleNormalized: entry.nameNormalized,
    year: entry.year,
    isSeries,
    kind,
    seriesKey: isSeries && series ? { season: series.season, episode: series.episode } : undefined,
  };
}

export interface VideoDedupResult {
  key: DedupKey;
  hash: string;
  canonicalTitle: string;
}

/** Chave de dedup (o que identifica unicamente o conteúdo). */
export function dedupKeyOf(id: VideoIdentity): DedupKey {
  let key: DedupKey = {
    normalTitle: id.titleNormalized,
    year: id.isSeries ? null : id.year,
    kind: id.kind,
  };
  if (id.isSeries && id.seriesKey) {
    key = { ...key, season: id.seriesKey.season, episode: id.seriesKey.episode };
  }
  return key;
}

/** Hash estável da chave (para comparação rápida. Não é o source_hash de conteúdo). */
export function contentKeyHash(key: DedupKey): string {
  return digest(JSON.stringify(key));
}

/** Hash do conteúdo-origem (URL, bytes) — para não tornar a recomprar o mesmo arquivo. */
export function sourceHashFor(url: string): string {
  return digest(`url:${url}`);
}

/** Identidade a partir de um nome cru (usado no import M3U na ausência de parse estruturado). */
export function normalizeTitleForIdentity(raw: string): { title: string; titleNormalized: string; year: number | null } {
  const year = extractYear(raw);
  const series = detectSeries(raw);
  return {
    title: raw,
    titleNormalized: series ? series.baseTitle : normalizeTitle(raw),
    year,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Limpeza de título + idioma da versão (28/10/2026)
// ─────────────────────────────────────────────────────────────────────────────
// Nomes do Telegram/canais vêm com lixo ("@tudovariado1", "720p", "MP4",
// "WEB-DL", "BaixarSeriesMP4 Club"…) e marcador de idioma ("DUB", "DUBLADO",
// "LEGENDADO", "LEG"). O título limpo é a identidade da série/filme; o idioma
// DISTINGUE versões: DUBLADO e LEGENDADO da mesma obra são séries diferentes.

/** Padrões de lixo técnico/propaganda em nomes de canais do Telegram. */
const LIXO_TITULO: RegExp[] = [
  /@\w[\w.-]*/g,                       // @canal, @tudovariado1
  /\b(?:baixar|download|assistir|confira|lançamento)\S*/gi,
  /\b(?:720|1080|2160|480)p\b/gi,      // 720p, 1080p
  /\b\d{3,4}[x×]\d{3,4}\b/g,           // 1280x720
  /\b(?:bdrip|blu-?ray|brrip|web-?dl|webrip|hdtv|dvdrip|hdcam|\bts\b|hdrip)\b/gi,
  /\b(?:x264|x265|h\.?264|h\.?265|hevc|aac|ac3|10bit|hdr(?:10)?\+?)\b/gi,
  /\b(?:mkv|mp4|avi|mov|flv|wmv|m4v)\b/gi,
  /\b(?:temp(?:orada)?\s*(?:completa|s?\d+))\b/gi,
  /\b5\.1\b/g,
  /\b(?:invite|gratis|free|vip|club|hd)\b/gi,
  /\b(?:ctv)\b/gi,
];

/** Palavras que marcam o idioma da versão (inclusive marcadores [D]/[L]). */
const RX_DUB = /\b(?:dublado|dublada|dub|dublagem)\b|\[[Dd]\]/i;
const RX_LEG = /\b(?:legendado|legendada|leg|legenda|legend|subtitulado)\b|\[[Ll]\]/i;

/** Idioma detectável num texto bruto (nome do arquivo/descrição/título). */
export function idiomaDoTitulo(texto: string): 'dub' | 'leg' | undefined {
  if (RX_DUB.test(texto)) return 'dub';
  if (RX_LEG.test(texto)) return 'leg';
  return undefined;
}

/** Sufixo canônico do idioma — a identidade da série no catálogo usa isto. */
export function sufixoIdioma(idioma?: 'dub' | 'leg'): string {
  return idioma === 'dub' ? '(Dublado)' : idioma === 'leg' ? '(Legendado)' : '';
}

/** Título COM sufixo de idioma — é assim que a série entra no catálogo. */
export function tituloComIdioma(tituloLimpo: string, idioma?: 'dub' | 'leg'): string {
  const base = tituloLimpo.trim();
  if (!base) return base;
  // Se o próprio título JÁ tem o sufixo, não duplica.
  if (idioma === 'dub' && /\(\s*dublado\s*\)\s*$/i.test(base)) return base;
  if (idioma === 'leg' && /\(\s*legendado\s*\)\s*$/i.test(base)) return base;
  return `${base} ${sufixoIdioma(idioma)}`.trim();
}

/** Palavra de idioma que SOBREVIVE ao normalizeTitle (remove "()"/"[]"): sem
 * chaves, um token em texto corrido. É o que separa DUB × LEG na dedup e no
 * `series.title_normalized` — "X (Dublado)" normalizaria para "x" e colidiria
 * com a versão legendada. */
export function normIdioma(idioma?: 'dub' | 'leg'): string {
  return idioma === 'dub' ? 'dublado' : idioma === 'leg' ? 'legendado' : '';
}

/** title_normalized da série: título limpo normalizado + token de idioma. */
export function normSerieComIdioma(tituloLimpo: string, idioma?: 'dub' | 'leg'): string {
  const n = normalizeTitle(tituloLimpo);
  const i = idioma ? normIdioma(idioma) : '';
  return `${n}${i ? ` ${i}` : ''}`.trim();
}

/**
 * Remove o lixo do título (canal/site/resolução/codec) SEM tocar no marcador de
 * idioma — o marcador é extraído à parte, por `idiomaDoTitulo`.
 *
 * Vence a colisão DUB × LEG: antes "O Som da Magia DUB" e "O Som da Magia"
 * (legendado) caiam no MESMO title_normalized e o dedup misturava as versões;
 * agora cada versão ganha o sufixo "(Dublado)"/"(Legendado)" e fica distinta.
 */
export function limparTituloSerie(bruto: string): { titulo: string; idioma: 'dub' | 'leg' | undefined } {
  const idioma = idiomaDoTitulo(bruto);
  let t = bruto;
  for (const rx of LIXO_TITULO) t = t.replace(rx, ' ');
  // Sufixos de idioma saem do título (viram o sufixo canônico à parte).
  t = t.replace(RX_DUB, ' ').replace(RX_LEG, ' ');
  t = t.replace(/\(\s*\)|\[\s*\]|{\s*}/g, ' ');  // parênteses ficados vazios
  // Série: corta o código SxxExx / 1x02 que sobrou (a IA/detecção cuida dele).
  t = t.replace(/\bS\d{1,2}\s?[Ee]\s?\d{1,3}\b/g, ' ').replace(/\b\d{1,2}x\d{1,3}\b/g, ' ');
  // Ano com parênteses é LIMPO (faz parte da identidade de filme); remove só
  // a extensão e separadores repetidos.
  t = t.replace(/\.(?:mkv|mp4|avi|mov|flv|wmv|m4v)\b/gi, ' ');
  // Underscore/ponto viram espaço; HÍFEN fica (títulos tipo "Rubí - Rubi [MEX]").
  t = t.replace(/[_.]+/g, ' ');
  t = t.replace(/\[([^\[\]]{0,3})\]/g, (m, inner: string) => (/[DL]/i.test(inner) ? ' ' : m));  // [D]/[L]
  t = t.replace(/\s+/g, ' ').trim().replace(/^[-–—:,\s]+|[-–—:\s]+$/g, '');
  return { titulo: t, idioma };
}


export { normalizeTitle, extractYear, detectSeries };