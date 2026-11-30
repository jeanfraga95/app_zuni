// Gênero real do título pela TMDB.
//
// Antes: `assignCategories` classificava pelo `group-title` da playlist de
// origem (e nem esse group-title era salvo). Deu 45% do acervo em "Ação" —
// Aladdin e Hércules entre eles — e 92,7% dos filmes com uma categoria só.
//
// Agora: title+year -> TMDB -> gêneros oficiais, quantos o filme tiver.
// A chave é lida do app_settings (editável pelo bot), com fallback no .env.
import { getSetting } from './settings.ts';
import { config } from '../config/config.ts';
import { chamar } from './gemini.ts';

const TMDB = 'https://api.themoviedb.org/3';

/** Gênero TMDB -> slug da nossa tabela categories. */
export const TMDB_GENERO_SLUG: Record<number, string> = {
  28: 'acao', 12: 'aventura', 16: 'animacao', 35: 'comedia', 80: 'crime',
  18: 'drama', 14: 'fantasia', 37: 'faroeste', 878: 'ficcao_cientifica',
  10752: 'guerra', 10751: 'familia', 27: 'terror', 10749: 'romance', 53: 'suspense',
  9648: 'suspense',   // Mistério cai em Suspense: melhor do que descartar
};

/** Gêneros da TMDB sem casa aqui — ficam de fora, mas ficam registrados. */
export const TMDB_GENERO_FORA: Record<number, string> = {
  99: 'Documentário', 36: 'História', 10402: 'Música', 10770: 'TV Movie',
};

/**
 * Gênero TMDB -> NOME (pt-BR). Usado para CASAR com as categorias já criadas
 * (a importação por TMDB não deve criar uma categoria se já existe uma). Inclui
 * também os gêneros que antes ficavam de fora (Documentário, História…).
 */
export const TMDB_GENERO_NOME: Record<number, string> = {
  28: 'Ação', 12: 'Aventura', 16: 'Animação', 35: 'Comédia', 80: 'Crime',
  99: 'Documentário', 18: 'Drama', 10751: 'Família', 14: 'Fantasia',
  36: 'História', 27: 'Terror', 10402: 'Música', 9648: 'Mistério',
  10749: 'Romance', 878: 'Ficção Científica', 10770: 'Cinema TV',
  53: 'Suspense', 10752: 'Guerra', 37: 'Faroeste',
  // ids de TV (fallback, caso venham de um search/movie por engano)
  10759: 'Ação & Aventura', 10762: 'Infantil', 10763: 'Notícias',
  10764: 'Reality', 10765: 'Ficção Científica & Fantasia', 10766: 'Novela',
  10767: 'Talk Show', 10768: 'Guerra & Política',
};

export const norm = (s: string) =>
  (s || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

/** "Os Incríveis 2 (2018)" -> { base: "Os Incríveis 2", ano: 2018 } */
export function separarTituloAno(t: string): { base: string; ano: number | null } {
  const m = (t || '').match(/^(.*?)\s*\((\d{4})\)\s*$/);
  if (m) return { base: m[1], ano: Number(m[2]) };
  const y = (t || '').match(/\b(?:19|20)\d{2}\b/);
  return {
    base: (t || '').replace(/\s*\((?:19|20)\d{2}\)/g, '').trim(),
    ano: y ? Number(y[0]) : null,
  };
}

/** Chave vigente: bot primeiro, .env como fallback. */
export async function chaveTmdb(): Promise<string | null> {
  const doBot = await getSetting('tmdb_api_key');
  if (doBot) return doBot.trim();
  const doEnv = (process.env.TMDB_API_KEY ?? config.tmdbApiKey ?? '').trim();
  return doEnv || null;
}

export async function chaveFonte(): Promise<'bot' | 'env' | null> {
  if ((await getSetting('tmdb_api_key'))?.trim()) return 'bot';
  if ((process.env.TMDB_API_KEY ?? config.tmdbApiKey ?? '').trim()) return 'env';
  return null;
}

const memo = new Map<string, GeneroTmdb | null>();

async function chamada(url: string, tentativa = 1): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (r.status === 429) {
      await new Promise((x) => setTimeout(x, Number(r.headers.get('retry-after') ?? 1) * 1000));
      return tentativa < 4 ? chamada(url, tentativa + 1) : null;
    }
    if (!r.ok) return tentativa < 3 ? chamada(url, tentativa + 1) : null;
    return await r.json();
  } catch {
    await new Promise((x) => setTimeout(x, 1000));
    return tentativa < 3 ? chamada(url, tentativa + 1) : null;
  }
}

export type GeneroTmdb = {
  slugs: string[];        // slugs que existem no nosso catálogo
  fora: string[];         // gêneros da TMDB sem casa (ex.: Documentário)
  nomes: string[];        // NOMES dos gêneros (pt-BR), p/ casar com categoria existente
  score: number;          // confiança do casamento title+year
  titulo: string;         // título como a TMDB conhece
  id: number | null;
  casou: boolean;
};

/**
 * Busca os gêneros de um título. `casou=false` significa que não deu para
 * casar com segurança — nesse caso NÃO se deve classificar às cegas.
 */
export async function generosTmdb(titulo: string): Promise<GeneroTmdb> {
  const vazio: GeneroTmdb = { slugs: [], fora: [], nomes: [], score: 0, titulo: '', id: null, casou: false };
  const chave = await chaveTmdb();
  if (!chave) return vazio;

  const { base, ano } = separarTituloAno(titulo);
  // Sem ano a unica evidencia forte e o titulo exato (=60). Com ano exige 62.
  const limite = ano ? 62 : 60;
  const memKey = `${norm(base)}|${ano ?? ''}`;
  if (memo.has(memKey)) {
    const guardado = memo.get(memKey);
    if (!guardado) return vazio;
    return { ...guardado, fora: [], score: 100, casou: true };
  }

  let melhor: GeneroTmdb | null = null;
  for (const lang of ['language=pt-BR', 'language=en-US']) {
    const p = new URLSearchParams({ api_key: chave, query: base, include_adult: 'false' });
    if (ano) p.set('year', String(ano));
    const j = await chamada(`${TMDB}/search/movie?${lang}&${p.toString()}`);
    const results: any[] = j?.results ?? [];
    if (!results.length) continue;

    const alvo = norm(base);
    for (const r of results) {
      const tituloT = norm(r.title || r.original_title || '');
      const data: string = r.release_date || '';
      const a = data ? Number(data.slice(0, 4)) : null;
      let score = 0;
      if (tituloT === alvo) score += 60;
      else if (tituloT.includes(alvo) || alvo.includes(tituloT)) score += 35;
      else {
        const palavras = alvo.split(/\s+/).filter((w) => w.length > 3);
        const bate = palavras.filter((w) => tituloT.includes(w)).length;
        score += palavras.length ? (bate / palavras.length) * 30 : 0;
      }
      if (ano && a) {
        const d = Math.abs(a - ano);
        score += d === 0 ? 40 : d === 1 ? 30 : d === 2 ? 12 : -25;
      }
      if (score > (melhor?.score ?? -1)) {
        const ids: number[] = Array.isArray(r.genre_ids) ? r.genre_ids : [];
        const slugs: string[] = [...new Set(
          ids.map((g: number) => TMDB_GENERO_SLUG[g]).filter((x: unknown): x is string => typeof x === 'string'),
        )];
        const fora: string[] = [...new Set(
          ids.map((g: number) => TMDB_GENERO_FORA[g]).filter((x: unknown): x is string => typeof x === 'string'),
        )];
        // Nomes dos gêneros, na ordem em que a TMDB devolveu (o 1º é o principal).
        const nomes: string[] = [...new Set(
          ids.map((g: number) => TMDB_GENERO_NOME[g]).filter((x: unknown): x is string => typeof x === 'string'),
        )];
        melhor = { slugs, fora, nomes, score, titulo: r.title || '', id: r.id, casou: score >= limite };
      }
    }
    if (melhor && melhor.score >= limite) break;
  }

  const out = melhor ?? vazio;
  memo.set(memKey, out.casou ? out : null);
  return out;
}

export function chaveMascarada(chave: string | null): string {
  if (!chave) return 'não configurada';
  if (chave.length <= 8) return '****';
  return `${chave.slice(0, 4)}…${chave.slice(-4)} (len ${chave.length})`;
}

/**
 * Tira do título de série o ruído que vem da playlist de origem.
 *
 * Os títulos chegam assim: `Channel Zero S01E01`, `Brilhante Victória S01E01`,
 * e às vezes com o lixo inteiro do M3U colado — `Morte e Ressurreição
 * (Dublado)" tvg-logo="https://…" group-title="▶️Dramas Curtos",Amor, Morte e
 * Ressurreição (Dublado)`. Sem limpar, a busca na TMDB não casa nada.
 */
export function limparTituloSerie(t: string): string {
  let s = (t || '').trim();
  // Formato playlist: mantém só o que vem depois de group-title="…",
  const gt = s.match(/group-title="[^"]*"\s*,\s*(.*)$/s);
  if (gt) s = gt[1];
  else {
    const logo = s.indexOf('tvg-logo=');
    if (logo > 0) s = s.slice(0, logo);
  }
  s = s
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/S\d{1,2}\s*E\d{1,3}/gi, ' ') // S01E01
    .replace(/\bS\d{1,2}\b/gi, ' ') // S01
    .replace(/\((?:dublado|legendado|dub|leg)\)/gi, ' ')
    .replace(/^\s*[,;|/-]+|[,;|/-]+\s*$/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return s;
}

export interface SerieTmdb {
  casou: boolean; // achou com confiança suficiente
  nome: string;
  id: number | null;
  generos: string[]; // nomes dos gêneros (pt-BR) da série, p/ casar c/ categoria
  temporadas: number | null; // só temporadas regulares (fora a 0/Especiais)
  episodios: number | null; // soma dos episódios das temporadas regulares
  porTemporada: Array<{ temporada: number; episodios: number }>;
}

const vazioSerie: SerieTmdb = { casou: false, nome: '', id: null, generos: [], temporadas: null, episodios: null, porTemporada: [] };

/** Cache em memória das infos de série (o nome-base não muda; evita N chamadas
 *  à TMDB quando o mesmo título aparece em vários episódios). */
const memoSerie = new Map<string, SerieTmdb>();

/** Temporadas/episódios oficiais de uma série pela TMDB (busca por nome). */
export async function infoSerieTmdb(titulo: string, ano?: number | null): Promise<SerieTmdb> {
  // A chave usa o nome-base (sem SxxExx), então todos os episódios de uma série
  // reaproveitam a mesma resposta.
  const chaveMemo = `${norm(limparTituloSerie(titulo))}|${ano ?? ''}`;
  const guardado = memoSerie.get(chaveMemo);
  if (guardado) return guardado;
  const r = await infoSerieTmdbCalc(titulo, ano);
  memoSerie.set(chaveMemo, r);
  return r;
}

async function infoSerieTmdbCalc(titulo: string, ano?: number | null): Promise<SerieTmdb> {
  const chave = await chaveTmdb();
  if (!chave) return vazioSerie;

  const base = limparTituloSerie(titulo);
  if (base.length < 2) return vazioSerie;

  const alvo = norm(base);
  const melhor = async (results: any[]): Promise<{ id: number; nome: string; score: number } | null> => {
    let best: { id: number; nome: string; score: number } | null = null;
    for (const r of results) {
      const nomeT = norm(r.name || r.original_name || '');
      let score = 0;
      if (nomeT === alvo) score += 60;
      else if (nomeT.includes(alvo) || alvo.includes(nomeT)) score += 35;
      else {
        const palavras = alvo.split(/\s+/).filter((w) => w.length > 3);
        const bate = palavras.filter((w) => nomeT.includes(w)).length;
        score += palavras.length ? (bate / palavras.length) * 30 : 0;
      }
      const data: string = r.first_air_date || '';
      const a = data ? Number(data.slice(0, 4)) : null;
      if (ano && a) {
        const d = Math.abs(a - ano);
        score += d === 0 ? 40 : d === 1 ? 30 : d === 2 ? 12 : -25;
      }
      if (!best || score > best.score) best = { id: r.id, nome: r.name || r.original_name || '', score };
    }
    return best;
  };

  let escolhido: { id: number; nome: string; score: number } | null = null;
  for (const lang of ['language=pt-BR', 'language=en-US']) {
    const p = new URLSearchParams({ api_key: chave, query: base, include_adult: 'false' });
    if (ano) p.set('first_air_date_year', String(ano));
    const j = await chamada(`${TMDB}/search/tv?${lang}&${p.toString()}`);
    const cand = await melhor(j?.results ?? []);
    if (cand && (!escolhido || cand.score > escolhido.score)) escolhido = cand;
    if (escolhido && escolhido.score >= (ano ? 62 : 60)) break;
  }
  if (!escolhido || escolhido.score < (ano ? 62 : 60)) return vazioSerie;

  const detalhe = await chamada(`${TMDB}/tv/${escolhido.id}?api_key=${chave}&language=pt-BR`);
  const generos: string[] = Array.isArray(detalhe?.genres)
    ? detalhe.genres.map((g: any) => String(g?.name ?? '')).filter((x: string) => x.length > 0)
    : [];
  const temporadas: any[] = Array.isArray(detalhe?.seasons) ? detalhe.seasons : [];
  const porTemporada = temporadas
    .filter((s) => Number(s?.season_number) > 0)
    .map((s) => ({ temporada: Number(s.season_number), episodios: Number(s.episode_count ?? 0) }))
    .sort((a, b) => a.temporada - b.temporada);
  if (!porTemporada.length) {
    // Sem a lista de temporadas ainda dá para usar os totais, se vierem.
    const t = Number(detalhe?.number_of_seasons ?? 0);
    const e = Number(detalhe?.number_of_episodes ?? 0);
    return {
      casou: true,
      nome: escolhido.nome,
      id: escolhido.id,
      generos,
      temporadas: t > 0 ? t : null,
      episodios: e > 0 ? e : null,
      porTemporada: [],
    };
  }
  return {
    casou: true,
    nome: escolhido.nome,
    id: escolhido.id,
    generos,
    temporadas: porTemporada.length,
    episodios: porTemporada.reduce((acc, s) => acc + s.episodios, 0),
    porTemporada,
  };
}


/**
 * Consulta o Gemini como fallback quando a TMDB nao casa uma serie.
 *
 * O Gemini NAO e fonte oficial de temporadas/episodios (pode alucinar), entao
 * so usamos para confirmar se a serie EXISTE. Quando confirma, o preenchimento
 * da serie segue pelo que de fato esta na playlist/catalogo.
 *
 * Sem chave ou em erro, devolve casou: false (nunca bloqueia).
 */
export interface GeminiSerie {
  casou: boolean;
  nome: string | null;
}

export async function infoSerieGemini(
  titulo: string,
  ano?: number | null,
): Promise<GeminiSerie> {
  const vazio: GeminiSerie = { casou: false, nome: null };
  if (!config.geminiApiKey) return vazio;
  const base = limparTituloSerie(titulo);
  if (base.length < 2) return vazio;
  const txt = await chamar(
    'Identifique se a serie de TV "' + base + '"' + (ano ? ' (' + ano + ')' : '') + ' existe.\n' +
      'Responda APENAS JSON: {"casou": true|false, "nome": "titulo oficial ou null"}. Se nao tiver certeza, casou: false.',
    'Voce identifica series de TV. Responda so JSON.',
  );
  if (!txt) return vazio;
  try {
    const rx = new RegExp('^\`\`\`(?:json)?|\`\`\`$', 'gm');
    const j = JSON.parse(txt.replace(rx, '').trim());
    if (j.casou === true) return { casou: true, nome: j.nome ?? base };
  } catch {
    // ignora resposta invalida
  }
  return vazio;
}
export interface DetalhesTmdb {
  posterUrl: string | null;
  backdropUrl: string | null;
  overview: string | null;
  rating: number | null;
  tmdbId: number | null;
  casou: boolean;
}

const TMDB_IMG = 'https://image.tmdb.org/t/p';

export async function detalhesTmdb(titulo: string, ano?: number | null, isSerie = false): Promise<DetalhesTmdb> {
  const vazio: DetalhesTmdb = { posterUrl: null, backdropUrl: null, overview: null, rating: null, tmdbId: null, casou: false };
  const chave = await chaveTmdb();
  if (!chave) return vazio;

  const { base } = separarTituloAno(titulo);
  const endpoint = isSerie ? 'search/tv' : 'search/movie';
  const byId = new Map<number, any>();
  for (const lang of ['pt-BR', 'en-US']) {
    const p = new URLSearchParams({ api_key: chave, query: base, language: lang, include_adult: 'false' });
    if (ano) {
      if (isSerie) p.set('first_air_date_year', String(ano));
      else p.set('year', String(ano));
    }
    const j = await chamada(`${TMDB}/${endpoint}?${p.toString()}`);
    for (const r of (j?.results ?? [])) {
      if (!byId.has(r.id)) byId.set(r.id, { ...r });
      else {
        const ex = byId.get(r.id);
        if (!ex.original_title && r.original_title) ex.original_title = r.original_title;
        if (!ex.original_name && r.original_name) ex.original_name = r.original_name;
        if (!ex.overview && r.overview) ex.overview = r.overview;
        if (!ex.poster_path && r.poster_path) ex.poster_path = r.poster_path;
        if (!ex.backdrop_path && r.backdrop_path) ex.backdrop_path = r.backdrop_path;
      }
    }
  }
  const results: any[] = Array.from(byId.values());
  if (!results.length) return vazio;

  const alvo = norm(base);
  let melhor: any = null;
  let melhorScore = -1;
  for (const r of results) {
    const cands = [norm(r.title || r.name || ''), norm(r.original_title || r.original_name || '')].filter(Boolean);
    let score = 0;
    for (const tituloT of cands) {
      let s = 0;
      if (tituloT === alvo) s = 60;
      else if (tituloT.includes(alvo) || alvo.includes(tituloT)) s = 35;
      else {
        const palavras = alvo.split(/\s+/).filter((w) => w.length > 3);
        const bate = palavras.filter((w) => tituloT.includes(w)).length;
        s = palavras.length ? (bate / palavras.length) * 30 : 0;
      }
      if (s > score) score = s;
    }
    if (ano && (r.release_date || r.first_air_date)) {
      const a = Number((r.release_date || r.first_air_date).slice(0, 4));
      const d = Math.abs(a - ano);
      score += d === 0 ? 40 : d === 1 ? 30 : d === 2 ? 12 : -25;
    }
    if (score > melhorScore) { melhorScore = score; melhor = r; }
  }

  if (!melhor || melhorScore < 60) return vazio;

  return {
    posterUrl: melhor.poster_path ? `${TMDB_IMG}/w500${melhor.poster_path}` : null,
    backdropUrl: melhor.backdrop_path ? `${TMDB_IMG}/w1280${melhor.backdrop_path}` : null,
    overview: melhor.overview || null,
    rating: melhor.vote_average ? Math.round(melhor.vote_average * 10) / 10 : null,
    tmdbId: melhor.id ?? null,
    casou: true,
  };
}