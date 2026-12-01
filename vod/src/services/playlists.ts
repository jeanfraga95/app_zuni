import { q } from '../db/client.ts';
import { vlcLink } from '../config/config.ts';
import { config } from '../config/config.ts';
import { normalizeTitle } from './normalizer.ts';
import { normalizeTitleForIdentity } from './dedup.ts';
import type { VideoRow } from '../db/repos.ts';

export interface PlaylistEntry {
  video: VideoRow;
  categorySlug: string | null;
  genreName: string | null;
}

export interface FiltroPlaylist {
  kind?: 'm' | 's';
  categorySlug?: string;
  search?: string;
  /** Restringe às temporadas desta série (número em `seasons.number`). */
  seasonNumber?: number;
}

/** Monta o WHERE compartilhado entre a listagem e a contagem de páginas. */
function montarFiltro(opts: FiltroPlaylist): { where: string; params: unknown[] } {
  const where: string[] = [`v.status = 'COMPLETED'`, `v.title ~ '[A-Za-z0-9À-ÿ]'`];
  const params: unknown[] = [];
  // Quando uma categoria específica é pedida, mostra todos os vídeos daquela
  // categoria (inclusive os marcados como série que foram classificados em
  // categoria de filme, e vice-versa). O filtro por tipo só vale na listagem
  // geral (sem categoria).
  if (!opts.categorySlug) {
    if (opts.kind === 'm') where.push('v.is_series = false');
    if (opts.kind === 's') where.push('v.is_series = true');
  }
  if (opts.categorySlug) {
    params.push(opts.categorySlug);
    where.push(`EXISTS (
      SELECT 1 FROM video_categories vc
      JOIN categories c ON c.id = vc.category_id
      WHERE vc.video_id = v.id AND c.slug = $${params.length}
    )`);
  }
  if (opts.search) {
    params.push(`%${opts.search}%`);
    where.push(`(v.title_normalized LIKE $${params.length} OR v.title ILIKE $${params.length})`);
  }
  if (opts.seasonNumber !== undefined) {
    params.push(opts.seasonNumber);
    where.push(`EXISTS (
      SELECT 1 FROM episodes e
      JOIN seasons s ON s.id = e.season_id
      WHERE e.video_id = v.id AND s.number = $${params.length}
    )`);
  }
  return { where: where.join(' AND '), params };
}

/** Quantos vídeos batem com o filtro — usado para calcular o número de páginas. */
export async function countForPlaylist(opts: FiltroPlaylist = {}): Promise<number> {
  const { where, params } = montarFiltro(opts);
  const r = await q<{ n: number }>(
    `SELECT count(DISTINCT v.id)::int AS n FROM videos v WHERE ${where}`,
    params,
  );
  return r.rows[0]?.n ?? 0;
}

/** Busca vídeos COMPLETED com os gêneros, com filtros por tipo/slug de categoria. */
export async function listForPlaylist(opts: FiltroPlaylist & { limit?: number; offset?: number } = {}): Promise<PlaylistEntry[]> {
  const { where, params } = montarFiltro(opts);
  params.push(opts.limit ?? 500);
  const limite = `$${params.length}`;
  params.push(opts.offset ?? 0);
  const desloc = `$${params.length}`;

  const r = await q<VideoRow & { category_slug: string | null; genre_name: string | null }>(
    `SELECT DISTINCT v.*,
            (SELECT c.slug FROM video_categories vc2 JOIN categories c ON c.id = vc2.category_id
             WHERE vc2.video_id = v.id LIMIT 1) AS category_slug,
            (SELECT c.name FROM video_categories vc3 JOIN categories c ON c.id = vc3.category_id
             WHERE vc3.video_id = v.id LIMIT 1) AS genre_name
     FROM videos v
     WHERE ${where}
     ORDER BY v.title_normalized ASC
     LIMIT ${limite} OFFSET ${desloc}`,
    params,
  );
  return r.rows.map((row) => {
    const { category_slug, genre_name, ...video } = row;
    return { video, categorySlug: category_slug, genreName: genre_name };
  });
}

/** Gera o conteúdo de um arquivo M3U (fixo) para a busca. */
export async function renderM3U(entries: PlaylistEntry[], opts: { title?: string; userId?: number } = {}): Promise<string> {
  const lines: string[] = ['#EXTM3U'];
  for (const e of entries) {
    const v = e.video;
    const title = v.title
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/\[[^\]]*\]/g, '')
      .trim();
    const dur = v.duration_s ? Math.round(v.duration_s) : -1;
    const genre = e.genreName ? ` group-title="${e.genreName}"` : '';
    const link = vlcLink(v.slug);
    lines.push(`#EXTINF:${dur}${genre},${title}`);
    lines.push(link);
  }
  return lines.join('\n') + '\n';
}

/** Nome legível do gênero, para o cabeçalho da página. */
export async function nomeDaCategoria(kind: string, slug: string): Promise<string> {
  const r = await q<{ name: string }>(`SELECT name FROM categories WHERE slug = $1 AND kind = $2`, [slug, kind]);
  return r.rows[0]?.name ?? slug;
}

/** Gêneros com o que ainda falta subir, para o usuário escolher o que priorizar.
 *
 *  Conta TODO vídeo que não está COMPLETED — inclusive os que estão em fontes
 *  suspensas (PENDING bloqueado) e os FAILED. Antes os dois eram excluídos: uma
 *  categoria com milhares de títulos numa fonte caída desaparecia da lista e a
 *  tela dizia "não resta nada para enviar", dando a impressão de que tudo tinha
 *  subido (relato de 23/10). */
export async function listCategoriasComFila(): Promise<Array<{ slug: string; name: string; kind: string; pendentes: number; falhados: number; total: number; concluidos: number }>> {
  const r = await q<{ slug: string; name: string; kind: string; pendentes: number; falhados: number; total: number; concluidos: number }>(
    `SELECT c.slug, c.name, c.kind,
            count(*) FILTER (WHERE v.status <> 'COMPLETED')::int AS pendentes,
            count(*) FILTER (WHERE v.status = 'FAILED')::int AS falhados,
            count(*)::int AS total,
            count(*) FILTER (WHERE v.status = 'COMPLETED')::int AS concluidos
     FROM categories c
     JOIN video_categories vc ON vc.category_id = c.id
     JOIN videos v ON v.id = vc.video_id
     GROUP BY c.id
     HAVING count(*) FILTER (WHERE v.status <> 'COMPLETED') > 0
     ORDER BY pendentes DESC`,
  );
  return r.rows;
}

/** Categorias com pendência que pertencem a uma fonte (playlist) específica. */
export async function listCategoriasComFilaDaFonte(sourceId: number): Promise<Array<{ slug: string; name: string; kind: string; pendentes: number; falhados: number; total: number; concluidos: number }>> {
  const r = await q<{ slug: string; name: string; kind: string; pendentes: number; falhados: number; total: number; concluidos: number }>(
    `SELECT c.slug, c.name, c.kind,
            count(DISTINCT v.id) FILTER (WHERE v.status <> 'COMPLETED')::int AS pendentes,
            count(DISTINCT v.id) FILTER (WHERE v.status = 'FAILED')::int AS falhados,
            count(DISTINCT v.id)::int AS total,
            count(DISTINCT v.id) FILTER (WHERE v.status = 'COMPLETED')::int AS concluidos
     FROM categories c
     JOIN video_categories vc ON vc.category_id = c.id
     JOIN videos v ON v.id = vc.video_id
     WHERE EXISTS (
       SELECT 1 FROM m3u_items mi
        WHERE mi.video_id = v.id AND mi.source_id = $1
     )
     GROUP BY c.id
     HAVING count(DISTINCT v.id) FILTER (WHERE v.status <> 'COMPLETED') > 0
     ORDER BY pendentes DESC`,
    [sourceId],
  );
  return r.rows;
}

export interface Prioridade {
  slug: string;
  name: string;
  /** 'm' = filmes, 's' = séries. O slug sozinho NÃO basta: existe em ambos. */
  kind: string;
  category_id: number;
}

/** Temporadas de uma categoria de série, com quantos episódios já estão no ar.
 *  É a "subcategoria por temporada": os vínculos series→seasons→episodes já
 *  existem no banco, aqui é só onde eles passam a ser consumidos. */
export async function listSeasons(categorySlug: string): Promise<Array<{ number: number; eps: number; ok: number }>> {
  const r = await q<{ number: number; eps: number; ok: number }>(
    `SELECT s.number::int AS number,
            count(e.id)::int AS eps,
            count(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS ok
     FROM video_categories vc
     JOIN categories c ON c.id = vc.category_id
     JOIN episodes e ON e.video_id = vc.video_id
     JOIN seasons s ON s.id = e.season_id
     LEFT JOIN videos v ON v.id = e.video_id
     WHERE c.slug = $1 AND c.kind = 's'
     GROUP BY s.number
     ORDER BY s.number`,
    [categorySlug],
  );
  return r.rows;
}

/** Categoria marcada para ir primeiro na fila; null quando não há nenhuma. */
export async function prioridadeAtiva(): Promise<Prioridade | null> {
  const r = await q<Prioridade>(
    `SELECT cp.slug, cp.name, cp.category_id, c.kind
       FROM category_priority cp
       LEFT JOIN categories c ON c.id = cp.category_id
      LIMIT 1`,
  );
  const p = r.rows[0];
  return p ? { ...p, category_id: Number(p.category_id) } : null;
}

/**
 * Define a categoria prioritária.
 *
 * O `kind` é OBRIGATÓRIO de propósito: o slug não identifica a categoria
 * sozinho. Existem DUAS linhas por marca — 'disney' (filme, id 135) e 'disney'
 * (série, id 115), o mesmo para netflix/amazon/romance etc. O antigo
 * `WHERE slug = $1 LIMIT 1` pegava uma linha arbitrária (normalmente a de
 * série) e era exatamente o "priorizei FILMES e está subindo SÉRIE".
 */
export async function definirPrioridade(slug: string, kind?: 'm' | 's'): Promise<Prioridade | null> {
  const c = await q<{ id: number; slug: string; name: string; kind: string }>(
    `SELECT id, slug, name, kind FROM categories
      WHERE slug = $1 ${kind ? 'AND kind = $2' : ''}
      ORDER BY id
      LIMIT 1`,
    kind ? [slug, kind] : [slug],
  );
  if (!c.rows[0]) return null;
  await q(`DELETE FROM category_priority`);
  await q(
    `INSERT INTO category_priority (category_id, slug, name) VALUES ($1, $2, $3)`,
    [c.rows[0].id, c.rows[0].slug, c.rows[0].name],
  );

  // Só gravar a linha não basta: os jobs da categoria ANTERIOR já estão
  // waiting/delayed na fila DOWNLOAD e continuariam sendo consumidos primeiro,
  // então o usuário troca a prioridade e "não acontece nada". Aqui tiramos da
  // frente o que já está enfileirado sem começar e colocamos a categoria nova
  // na frente da fila. Jobs já ACTIVE não são tocados (não dá para cancelar um
  // download no meio) — eles terminam sozinhos, que é o comportamento correto.
  try {
    const { queues } = await import('../queue/queues.ts');
    const dl = queues.DOWNLOAD as unknown as {
      getJobs(t: string[]): Promise<Array<{ data: { videoId?: number; origem?: string }; remove(): Promise<void> }>>;
    };
    const { enqueue } = await import('../queue/queues.ts');

    // Inclui 'prioritized': jobs com prioridade no BullMQ ficam nesse estado até
    // haver vaga, invisíveis em waiting/delayed. Ler só waiting/delayed deixava
    // 47 mil jobs da categoria antiga na frente, e a troca parecia não ter efeito.
    const naFila = await dl.getJobs(['waiting', 'delayed', 'prioritized']);
    let removidos = 0;
    let adiantados = 0;
    for (const job of naFila) {
      const vid = job.data?.videoId;
      // Reparo manual não é da categoria: tirar aqui deixa o vídeo PENDING sem
      // job (mesma pegadinha de `reconciliarFilaComCategoria`).
      if (job.data?.origem === 'reparo') continue;
      // Postgres devolve BIGINT como string; sem normalizar, o vídeo era
      // tratado como "não pertence" e removido da fila mesmo sendo da categoria.
      const n = Number(vid);
      if (!Number.isFinite(n)) continue;
      const pertence = await q<{ n: number }>(
        `SELECT 1 AS n FROM video_categories WHERE video_id = $1 AND category_id = $2 LIMIT 1`,
        [n, c.rows[0].id],
      );
      if (pertence.rows[0]) {
        // É da categoria nova: recoloca com prioridade máxima (1) para ir antes
        // de qualquer coisa que o feeder reenfileirar a seguir.
        await job.remove().catch(() => undefined);
        await enqueue('DOWNLOAD', { videoId: n }, 1);
        adiantados++;
      } else {
        await job.remove().catch(() => undefined);
        removidos++;
      }
    }

    if (removidos || adiantados) {
      console.log(
        `[prioridade] trocada para ${c.rows[0].name}: ${adiantados} adiantados, ${removidos} withdrawn`,
      );
    }
  } catch (e) {
    console.warn(`[prioridade] não reorganizei a fila: ${(e as Error).message}`);
  }

  return { slug: c.rows[0].slug, name: c.rows[0].name, kind: c.rows[0].kind, category_id: Number(c.rows[0].id) };
}

export async function ativarPrioridadePendente(): Promise<Prioridade | null> {
  const { getRedis } = await import('../queue/queues.ts');
  const r = getRedis();
  const raw = await r.get('vod:pending_priority');
  if (!raw) return null;
  if (await prioridadeAtiva()) return null;
  let parsed: { slug: string; kind: 'm' | 's' };
  try { parsed = JSON.parse(raw); } catch { await r.del('vod:pending_priority'); return null; }
  const p = await definirPrioridade(parsed.slug, parsed.kind);
  if (p) await r.del('vod:pending_priority');
  return p;
}

export async function limparPrioridade(): Promise<void> {
  await q(`DELETE FROM category_priority`);
}

/** Lista categorias/gêneros com contagem de títulos. */
export async function listCategories(kind?: 'm' | 's'): Promise<Array<{ slug: string; name: string; kind: string; total: number }>> {
  if (kind === 's') {
    const r = await q<{ slug: string; name: string; kind: string; total: number }>(
      `SELECT c.slug, c.name, c.kind,
              COUNT(DISTINCT se.series_id)::int AS total
       FROM categories c
       JOIN video_categories vc ON vc.category_id = c.id
       JOIN episodes e ON e.video_id = vc.video_id
       JOIN seasons se ON se.id = e.season_id
       JOIN videos v ON v.id = e.video_id
       WHERE c.kind = 's' AND v.status IN ('COMPLETED','UPLOADING','PROCESSED','PROCESSING','DOWNLOADED','DOWNLOADING')
       GROUP BY c.id
       ORDER BY total DESC`,
      [],
    );
    return r.rows;
  }
  const r = await q<{ slug: string; name: string; kind: string; total: number }>(
    `SELECT c.slug, c.name, c.kind,
            COUNT(DISTINCT v.id)::int AS total
     FROM categories c
     JOIN video_categories vc ON vc.category_id = c.id
     JOIN videos v ON v.id = vc.video_id AND v.status = 'COMPLETED'
     WHERE ($1::text IS NULL OR c.kind = $1::text)
     GROUP BY c.id
     ORDER BY total DESC`,
    [kind ?? null],
  );
  return r.rows;
}
export interface Show {
  series_id: number;
  title: string;
  year: number | null;
  slug: string | null;
  eps_ok: number;
  eps_total: number;
  temporadas: number;
}

/** Lista séries (shows) que têm pelo menos 1 episódio COMPLETED. */
export async function listShows(): Promise<Show[]> {
  const r = await q<Show>(
    `SELECT s.id AS series_id,
            s.title,
            s.year,
            (SELECT c.slug FROM categories c
               JOIN video_categories vc ON vc.category_id = c.id
               JOIN episodes e2 ON e2.video_id = vc.video_id
               JOIN seasons se2 ON se2.id = e2.season_id
               WHERE se2.series_id = s.id
               LIMIT 1) AS slug,
            COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS eps_ok,
            COUNT(e.id)::int AS eps_total,
            COUNT(DISTINCT se.id)::int AS temporadas
     FROM series s
     JOIN seasons se ON se.series_id = s.id
     JOIN episodes e ON e.season_id = se.id
     JOIN videos v ON v.id = e.video_id
     GROUP BY s.id, s.title, s.year
     HAVING COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED') > 0
     ORDER BY s.title ASC`
  );
  return r.rows;
}

/** Séries COMPLETED de UMA categoria, numa única query.
 *
 *  [28/10/2026] O bot fazia `listShows()` (TODAS as séries do sistema) e depois
 *  checava "é desta categoria?" uma a uma, limitado às 200 primeiras em ordem
 *  alfabética. Resultado: o botão da categoria dizia "Amazon Prime Video (15)"
 *  mas ao clicar apareciam só as séries que estivessem entre as 200 primeiras
 *  (5) — e 200 queries N+1 no Telegram, pesadas para o Postgres (era um dos
 *  gatilhos do "No space left on device" no /dev/shm com paralelismo). */
export async function listShowsCategoria(slug: string): Promise<Show[]> {
  const r = await q<Show>(
    `SELECT s.id AS series_id,
            s.title,
            s.year,
            $2 AS slug,
            COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS eps_ok,
            COUNT(e.id)::int AS eps_total,
            COUNT(DISTINCT se.id)::int AS temporadas
     FROM series s
     JOIN seasons se ON se.series_id = s.id
     JOIN episodes e ON e.season_id = se.id
     JOIN videos v ON v.id = e.video_id
     WHERE EXISTS (
       SELECT 1 FROM video_categories vc
       JOIN categories c ON c.id = vc.category_id
       WHERE vc.video_id = e.video_id AND c.slug = $1
     )
     GROUP BY s.id, s.title, s.year
     HAVING COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED') > 0
     ORDER BY s.title ASC`,
    [slug, slug],
  );
  return r.rows;
}

export interface SeasonByShow {
  number: number;
  eps: number;
  ok: number;
}

/** Temporadas de uma série (show) específica. */
export async function listSeasonsByShow(seriesId: number): Promise<SeasonByShow[]> {
  const r = await q<SeasonByShow>(
    `SELECT se.number::int AS number,
            COUNT(e.id)::int AS eps,
            COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS ok
     FROM seasons se
     JOIN episodes e ON e.season_id = se.id
     JOIN videos v ON v.id = e.video_id
     WHERE se.series_id = $1
     GROUP BY se.number
     ORDER BY se.number`,
    [seriesId]
  );
  return r.rows;
}

export async function getShow(seriesId: number): Promise<{ title: string; year: number | null } | null> {
  const r = await q<{ title: string; year: number | null }>(
    `SELECT title, year FROM series WHERE id = $1`,
    [seriesId]
  );
  return r.rows[0] ?? null;
}

export interface CandidatoBusca {
  title: string;
  tipo: 'serie' | 'video';
}

/** Stopwords que poluem a consulta ("temporada 2 de X" → o núcleo é só "X"). */
const STOP_BUSCA = new Set([
  'o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'e', 'em', 'um', 'uma',
  'uns', 'umas', 'para', 'com', 'no', 'na', 'nos', 'nas', 'num', 'numa', 'por',
  'mais', 'menos', 'the', 'of', 'and', 'filme', 'filmes', 'serie', 'series',
  'temporada', 'temporadas', 'ep', 'episodio', 'episodios', 'temp', 'ano',
  'lancamento', 'brasil', 'dub', 'dublado', 'leg', 'legendado',
]);

/**
 * Títulos REAIS do catálogo (séries e vídeos) próximos da consulta — candidatos
 * para a IA escolher quando a busca direta falha.
 *
 * O "núcleo" da consulta sai sem stopwords, senão a similaridade trigram seria
 * diluída por "temporada 2 de". Score = similaridade ao núcleo (dominante, pega
 * erro de digitação: "breking bad"→"breaking bad") + bônus por bater palavra.
 */
export async function buscarCandidatos(consulta: string, limite = 16): Promise<CandidatoBusca[]> {
  const norm = normalizeTitle(consulta);
  if (!norm) return [];
  const nucleo = norm.split(/\s+/).filter((w) => w.length >= 2 && !STOP_BUSCA.has(w)).join(' ') || norm;
  const palavras = nucleo.split(/\s+/).filter((w) => w.length >= 3);
  // marcador que nunca casa, p/ evitar ILIKE ANY('{}') com array vazio
  const likes = palavras.length ? palavras.map((w) => `%${w}%`) : ['%\u0000nada%'];
  const params: unknown[] = [nucleo, likes, limite];
  const r = await q<{ title: string; tipo: 'serie' | 'video' }>(
    `SELECT title, tipo FROM (
       SELECT s.title, 'serie' AS tipo,
              similarity(s.title_normalized, $1)
                + 0.25 * (s.title_normalized ILIKE ANY($2::text[]))::int AS score
       FROM series s
       UNION ALL
       SELECT v.title, 'video' AS tipo,
              similarity(v.title_normalized, $1)
                + 0.25 * (v.title_normalized ILIKE ANY($2::text[]))::int AS score
       FROM videos v
       WHERE v.status = 'COMPLETED'
     ) t
     WHERE score > 0.3
     ORDER BY score DESC, length(title)
     LIMIT $3`,
    params,
  );
  return r.rows.map((x) => ({ title: x.title, tipo: x.tipo }));
}

/** Id de uma série pelo título (normalizado) — para a IA navegar direto à temporada. */
export async function findShowByTitle(titulo: string): Promise<number | null> {
  // Séries guardam title_normalized SEM o "S01E01" (baseTitle, via identidade) —
  // usar a mesma normalização, senão "12 Monkeys S01E01" não casa com "12 monkeys".
  const norm = normalizeTitleForIdentity(titulo).titleNormalized;
  if (!norm) return null;
  const r = await q<{ id: number }>(
    `SELECT id FROM series WHERE title_normalized = $1 LIMIT 1`,
    [norm],
  );
  return r.rows[0]?.id ?? null;
}

/** Lista episódios COMPLETED (ou todos?) de um show+temporada. Por padrão só COMPLETED para exibir link. */
export async function listEpisodesByShow(seriesId: number, seasonNumber: number, limit?: number, offset?: number): Promise<PlaylistEntry[]> {
  const params: unknown[] = [seriesId, seasonNumber];
  // e.number precisa estar no select: com DISTINCT, Postgres exige que toda
  // expressão do ORDER BY apareça na lista de seleção.
  let qstr = `SELECT DISTINCT v.*, e.number AS episode_number,
                    (SELECT c.slug FROM video_categories vc2 JOIN categories c ON c.id = vc2.category_id WHERE vc2.video_id = v.id LIMIT 1) AS category_slug,
                    (SELECT c.name FROM video_categories vc3 JOIN categories c ON c.id = vc3.category_id WHERE vc3.video_id = v.id LIMIT 1) AS genre_name
              FROM videos v
              JOIN episodes e ON e.video_id = v.id
              JOIN seasons se ON se.id = e.season_id
              WHERE se.series_id = $1 AND se.number = $2 AND v.status = 'COMPLETED'
              ORDER BY e.number ASC`;
  if (limit !== undefined) {
    params.push(limit);
    qstr += ` LIMIT $${params.length}`;
  }
  if (offset !== undefined) {
    params.push(offset);
    qstr += ` OFFSET $${params.length}`;
  }
  const r = await q<VideoRow & { category_slug: string | null; genre_name: string | null }>(qstr, params);
  return r.rows.map((row) => {
    const { category_slug, genre_name, ...video } = row;
    return { video, categorySlug: category_slug, genreName: genre_name };
  });
}

export async function countEpisodesByShow(seriesId: number, seasonNumber: number): Promise<number> {
  const r = await q<{ n: number }>(
    `SELECT COUNT(DISTINCT v.id)::int AS n
     FROM videos v
     JOIN episodes e ON e.video_id = v.id
     JOIN seasons se ON se.id = e.season_id
     WHERE se.series_id = $1 AND se.number = $2 AND v.status = 'COMPLETED'`,
    [seriesId, seasonNumber]
  );
  return r.rows[0]?.n ?? 0;
}

export interface MovieCategoryAvailability {
  slug: string;
  name: string;
  available: number;
}

export async function listMovieAvailabilityByCategory(): Promise<MovieCategoryAvailability[]> {
  const r = await q<MovieCategoryAvailability>(
    `SELECT c.slug, c.name, COUNT(DISTINCT v.id)::int AS available
     FROM categories c
     JOIN video_categories vc ON vc.category_id = c.id
     JOIN videos v ON v.id = vc.video_id
     WHERE c.kind = 'm' AND v.status = 'COMPLETED'
     GROUP BY c.id, c.slug, c.name
     ORDER BY c.name ASC`,
  );
  return r.rows;
}

export interface SeriesCategoryAvailability {
  slug: string;
  name: string;
  series_available: number;
  episodes_available: number;
}

export async function listSeriesAvailabilityByCategory(): Promise<SeriesCategoryAvailability[]> {
  const r = await q<SeriesCategoryAvailability>(
    `SELECT c.slug, c.name,
            COUNT(DISTINCT se.series_id) FILTER (WHERE v.status = 'COMPLETED')::int AS series_available,
            COUNT(DISTINCT e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS episodes_available
     FROM categories c
     JOIN video_categories vc ON vc.category_id = c.id
     JOIN episodes e ON e.video_id = vc.video_id
     JOIN seasons se ON se.id = e.season_id
     JOIN videos v ON v.id = e.video_id
     WHERE c.kind = 's'
     GROUP BY c.id, c.slug, c.name
     HAVING COUNT(DISTINCT e.id) FILTER (WHERE v.status = 'COMPLETED') > 0
     ORDER BY c.name ASC`,
  );
  return r.rows;
}

export async function listSeriesSeasonAvailabilityByCategory(slug: string): Promise<SeriesSeasonAvailability[]> {
  const r = await q<{ series_id: number; title: string; year: number | null; seasons: Array<{ number: number; ok: number; total: number }> | string }>(
    `SELECT s.id AS series_id, s.title, s.year,
            COALESCE(json_agg(
              json_build_object('number', x.number, 'ok', x.ok, 'total', x.total)
              ORDER BY x.number
            ), '[]'::json) AS seasons
     FROM series s
     JOIN (
       SELECT se.series_id, se.number::int AS number,
              COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS ok,
              COUNT(e.id)::int AS total
       FROM seasons se
       JOIN episodes e ON e.season_id = se.id
       JOIN videos v ON v.id = e.video_id
       WHERE EXISTS (
         SELECT 1 FROM video_categories vc
         JOIN categories c ON c.id = vc.category_id
         WHERE vc.video_id = e.video_id AND c.slug = $1
       )
       GROUP BY se.series_id, se.number
     ) x ON x.series_id = s.id
     WHERE x.ok > 0
     GROUP BY s.id, s.title, s.year
     ORDER BY s.title ASC`,
    [slug],
  );
  return r.rows.map((row) => ({
    series_id: row.series_id,
    title: row.title,
    year: row.year,
    seasons: typeof row.seasons === 'string' ? JSON.parse(row.seasons) : row.seasons,
  }));
}

export interface SeriesSeasonAvailability {
  series_id: number;
  title: string;
  year: number | null;
  seasons: Array<{ number: number; ok: number; total: number }>;
}

export async function listSeriesSeasonAvailability(): Promise<SeriesSeasonAvailability[]> {
  const r = await q<{ series_id: number; title: string; year: number | null; seasons: Array<{ number: number; ok: number; total: number }> | string }>(
    `SELECT s.id AS series_id, s.title, s.year,
            COALESCE(json_agg(
              json_build_object('number', x.number, 'ok', x.ok, 'total', x.total)
              ORDER BY x.number
            ), '[]'::json) AS seasons
     FROM series s
     JOIN (
       SELECT se.series_id, se.number::int AS number,
              COUNT(e.id) FILTER (WHERE v.status = 'COMPLETED')::int AS ok,
              COUNT(e.id)::int AS total
       FROM seasons se
       JOIN episodes e ON e.season_id = se.id
       JOIN videos v ON v.id = e.video_id
       GROUP BY se.series_id, se.number
     ) x ON x.series_id = s.id
     WHERE x.ok > 0
     GROUP BY s.id, s.title, s.year
     ORDER BY s.title ASC`,
  );
  return r.rows.map((row) => ({
    series_id: row.series_id,
    title: row.title,
    year: row.year,
    seasons: typeof row.seasons === 'string' ? JSON.parse(row.seasons) : row.seasons,
  }));
}
