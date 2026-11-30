/** Normalização de títulos para deduplicação e busca. */
import { createHash } from 'node:crypto';

const REMOVE_BRACKETS = /\[[^\]]*\]|\([^)]*\)|{[^}]*}/g;
const REMOVE_QUALITY = /\b(480p|540p|576p|720p|1080p|2160p|4k|2k|hd|fhd|uhd|hdr|web-?dl|blu-?ray|bdrip|dvdrip|hdtv|x264|x265|hevc|avc|aac|h\.?264|h\.?265|10bit|amzn|netflix|disney)\b/gi;
const REMOVE_NOISE = /\b(www\.\w+\.\w+\/)*\w+\.(?:com|net|org|tv|club|xyz|site|info|online|live|play|stream|vip|zone|mp4|m3u8)\b\.?/g;
const REMOVE_JUNK = /[\u2019\u2018\u201c\u201d`']/g;
const REMOVE_EXT = /\.(mkv|mp4|avi|ts|m3u8|mov|webm)(\.\w+)*$/i;
const MULTI_SPACE = /\s{2,}/g;
const AFTER_COMMA = /,\s*\d+\s*$/; // sufixo ", 2023" já saiu pelo year

export function normalizeTitle(raw: string): string {
  let t = raw;
  // remove grupo-title quando vier embutido no nome
  t = t.replace(/group-title="[^"]*"\s*/g, '');
  t = t.replace(REMOVE_EXT, '');
  t = t.replace(REMOVE_BRACKETS, ' ');
  t = t.replace(REMOVE_QUALITY, ' ');
  t = t.replace(REMOVE_NOISE, ' ');
  t = t.replace(AFTER_COMMA, ' ');
  t = t
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(REMOVE_JUNK, '');
  t = t.replace(/\b(a\r\n|hd|sd)\b/gi, ' ');
  t = t.replace(MULTI_SPACE, ' ').trim().toLowerCase();
  return t;
}

export function extractYear(raw: string): number | null {
  const candidates = [...raw.matchAll(/\((\d{4})\)|\b(19|20)\d{2}\b/g)];
  const years = candidates
    .map((m) => Number.parseInt(m[1] ?? m[0], 10))
    .filter((y) => y >= 1900 && y <= 2100);
  return years.length ? years[0] : null;
}

export interface SeriesMatch {
  baseTitle: string;
  baseTitleRaw: string;
  season: number;
  episode: number;
}

const SEASON_EPISODE_PATTERNS: RegExp[] = [
  /\bS(\d{1,2})\s*E(\d{1,3})\b/i,
  /\b(\d{1,2})\s*[xX]\s*(\d{1,3})\b/,
  /\bS(?:EASON)?\s*(\d{1,2})\s*(?:EP(?:ISODE)?)\s*(\d{1,3})\b/i,
  /\bT(?:EMPORADA)?\s*(\d{1,2})\s*(?:EP(?:ISODIO)?\s*)?(\d{1,3})\b/i,
  /\bEP(?:ISODIO)?\s*(\d{1,3})\s*(?:S(?:EASON)?|T(?:EMPORADA)?)\s*(\d{1,2})\b/i,
];

/** Detecta temporada/episódio e retorna o título base (sem o marcador de ep). */
export function detectSeries(raw: string): SeriesMatch | null {
  for (const re of SEASON_EPISODE_PATTERNS) {
    const m = raw.match(re);
    if (m) {
      const s = Number.parseInt(m[1], 10);
      const e = Number.parseInt(m[2], 10);
      const baseRaw = raw.replace(re, ' ').replace(MULTI_SPACE, ' ').trim();
      if (s >= 0 && s <= 99 && e >= 1 && e <= 9999) {
        return { baseTitle: normalizeTitle(baseRaw), baseTitleRaw: baseRaw, season: s, episode: e };
      }
    }
  }
  return null;
}

export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}