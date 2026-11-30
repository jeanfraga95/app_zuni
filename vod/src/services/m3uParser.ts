import { normalizeTitle, detectSeries, extractYear, type SeriesMatch } from './normalizer.ts';

export interface M3UEntry {
  rawName: string;
  url: string;
  groupTitle: string | null;
  duration: number;
  name: string;
  nameNormalized: string;
  year: number | null;
  isSeries: boolean;
  series?: SeriesMatch;
  /** Detectado a partir do group-title: "Filmes | Ação" → { origem: 'm', categoria: 'Ação' } */
  origem: 'm' | 's';
  categoria?: string;
}

export interface M3UParseResult {
  entries: M3UEntry[];
}

const EXTINF_RE = /#EXTINF:(?:-?\d+)?(?:,)?(.*)$/;
const GROUP_RE = /group-title="([^"]*)"/;
// ex.: "Filmes | Ação", "Séries | Doramas", "FILMES — Ação", "Filme"
const GRUPO_SEP = /[|·–—:;,+]/;
// prefixos decorativos comuns em playlists ("▶️Acao", "★ Filmes", "  Guerra")
const GROUP_DECOR = /^\s*(?:[▶➤⚡⭐★🔥📺🎬▶️]+\s*)+/;
// termos que apenas indicam o tipo e não são uma categoria em si
const GENERIC_GROUPS = new Set(['filme', 'filmes', 'filme.', 'series', 'serie', 'séries', 'série', 'filme/', 'filmes/', 'series/', 'séries series', 'vod', 'bkp']);

function cleanGroup(s: string): string {
  return s.replace(GROUP_DECOR, '').trim();
}

function parseGroup(group: string | null): { origem: 'm' | 's'; categoria?: string } {
  if (!group) return { origem: 'm' };
  const cleaned = cleanGroup(group);
  if (!cleaned) return { origem: 'm' };
  const [first, ...rest] = cleaned.split(GRUPO_SEP).map((s) => cleanGroup(s)).filter(Boolean);
  const joined = first ?? cleaned;
  const lower = normalize(joined);
  let origem: 'm' | 's' = 'm';
  if (/s[éeə]ries|serie/i.test(lower)) origem = 's';
  else if (/dorama|anime|novela|temporada/i.test(lower)) origem = 's';
  else if (/filme|filmes|cinema|vod\b/i.test(lower)) origem = 'm';
  const restJoined = rest.join('/');
  let categoria = restJoined ? cleanGroup(restJoined) : '';
  // sem separador: usa o grupo inteiro como categoria (ex.: "▶️Acao", "Legendados")
  if (!categoria && first && !GENERIC_GROUPS.has(normalize(first))) {
    categoria = cleaned;
  }
  return { origem, categoria: categoria || undefined };
}

function normalize(s: string): string {
  return s.normalize('NFD').replace(/[^a-z0-9\s]/gi, '').toLowerCase().trim();
}

/**
 * Monta a entry canônica a partir do nome cru, URL e group-title. Exportada
 * para que reparos possam reprocessar itens já guardados em `m3u_items`
 * (reconstruindo a identidade) sem reparsear o arquivo M3U inteiro — assim a
 * MESMA regra de detecção de série/categoria vale para import e reparo.
 */
export function entryFromRaw(
  rawName: string,
  url: string,
  groupTitle: string | null,
  duration = -1,
): M3UEntry {
  const { origem, categoria } = parseGroup(groupTitle);
  const series = detectSeries(rawName);
  const name = series ? series.baseTitleRaw : rawName;
  const baseNorm = series ? series.baseTitle : normalizeTitle(rawName);
  return {
    rawName,
    url,
    groupTitle,
    duration,
    name,
    nameNormalized: baseNorm,
    year: extractYear(rawName),
    isSeries: origem === 's' || Boolean(series),
    series: series ?? undefined,
    origem,
    categoria,
  };
}

export async function parseM3U(content: string): Promise<M3UParseResult> {
  const lines = content.split(/\r?\n/);
  const entries: M3UEntry[] = [];
  let pendingExtinf: string | null = null;
  let pendingGroup: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXTINF')) {
      pendingExtinf = trimmed;
      pendingGroup = trimmed.match(GROUP_RE)?.[1] ?? null;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    if (!trimmed) { pendingExtinf = null; continue; }

    // linha com a URL
    const url = trimmed;
    let rawName = '';
    let duration = -1;
    if (pendingExtinf) {
      const durMatch = pendingExtinf.match(/^#EXTINF:\s*(-?\d+)/);
      duration = durMatch ? Number.parseInt(durMatch[1], 10) : -1;
      const nameMatch = pendingExtinf.match(EXTINF_RE);
      if (nameMatch) {
        let n = nameMatch[1].trim();
        // remove atributos que sobraram antes do nome
        const clean = n.replace(/^[^,]+,?\s*/, '');
        if (clean) n = clean;
        rawName = n;
      }
    }
    if (!rawName) rawName = url.split('/').pop()?.split('?')[0] ?? url;

    entries.push(entryFromRaw(rawName, url, pendingGroup, duration));

    pendingExtinf = null;
    pendingGroup = null;
  }
  return { entries };
}