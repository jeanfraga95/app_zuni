import { q } from './client.ts';
import type { VideoIdentity, DedupKey, Kind } from '../services/dedup.ts';
import { dedupKeyOf, contentKeyHash } from '../services/dedup.ts';
import { detectSeries } from '../services/normalizer.ts';

export interface VideoRow {
  id: number;
  slug: string;
  title: string;
  title_normalized: string;
  year: number | null;
  quality: string | null;
  duration_s: number | null;
  size_bytes: number | null;
  poster_url: string | null;
  backdrop_url: string | null;
  overview: string | null;
  rating: number | null;
  tmdb_id: number | null;
  container: string | null;
  codec: string | null;
  is_series: boolean;
  status: string;
  source_url: string | null;
  source_hash: string | null;
  content_key: string | null;
  error: string | null;
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

export interface SeriesRef {
  seriesId: number;
  seasonId: number;
  episodeId: number;
}

/**
 * Cria um vídeo com deduplicação:
 *  - source_hash (mesma URL) → retorna o existente
 *  - content_key (mesmo conteúdo: título+ano ou série+ep) → retorna o existente
 *  - senão insere novo.
 * Para séries cria (se preciso) series/seasons/episodes e liga o video.
 */
export async function upsertVideo(
  identity: VideoIdentity,
  opts: { sourceUrl: string; sourceHash: string; titleNormalizedForContentKey?: boolean },
): Promise<{ video: VideoRow; isNew: boolean; series?: SeriesRef }> {
  const key: DedupKey = dedupKeyOf(identity);
  const contentKey = contentKeyHash(key);

  const bySource = await q<VideoRow>(
    'SELECT * FROM videos WHERE source_hash = $1 LIMIT 1',
    [opts.sourceHash],
  );
  if (bySource.rows[0]) return { video: bySource.rows[0], isNew: false };

  const byContent = await q<VideoRow>(
    'SELECT * FROM videos WHERE content_key = $1 LIMIT 1',
    [contentKey],
  );
  if (byContent.rows[0]) {
    const existente = byContent.rows[0];
    // O dedup NÃO pode ser definitivo quando o vídeo existente FALHOU: o mesmo
    // conteúdo oferecido por outra fonte (URL/hash diferente, pois o bySource
    // acima já teria pego hash igual) merece nova chance. Sem isso, um FAILED de
    // fonte morta "marca" o conteúdo para sempre e a cópia boa nunca baixa —
    // foi assim que a temporada 1 de várias séries ficou de fora.
    if (existente.status === 'FAILED') {
      const rev = await q<VideoRow>(
        `UPDATE videos
            SET source_url = $2, source_hash = $3, status = 'PENDING',
                attempts = 0, error = NULL, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [existente.id, opts.sourceUrl, opts.sourceHash],
      );
      return { video: rev.rows[0], isNew: true };
    }
    return { video: existente, isNew: false };
  }

  // SÉRIE: o MESMO episódio pode chegar com título/ano/tags diferentes e o
  // content_key não casar. Temporada+número é a identidade real; sem esta busca
  // o INSERT em episodes viola UNIQUE(season_id, number), o item é perdido e
  // sobra um vídeo órfão. Reaproveita o vídeo do episódio existente e, se ele
  // tinha falhado, reativa com a URL nova.
  if (identity.isSeries && identity.seriesKey) {
    const { season, episode } = identity.seriesKey;
    const serie = await q<{ id: number }>(
      `SELECT id FROM series WHERE title_normalized = $1
        ORDER BY (year IS NOT DISTINCT FROM $2) DESC, id LIMIT 1`,
      [identity.titleNormalized, identity.year],
    );
    if (serie.rows[0]) {
      const temp = await q<{ id: number }>(
        `SELECT id FROM seasons WHERE series_id = $1 AND number = $2`,
        [serie.rows[0].id, season],
      );
      if (temp.rows[0]) {
        const ep = await q<{ video_id: number | string }>(
          `SELECT video_id FROM episodes WHERE season_id = $1 AND number = $2 LIMIT 1`,
          [temp.rows[0].id, episode],
        );
        if (ep.rows[0]) {
          const existente = await q<VideoRow>('SELECT * FROM videos WHERE id = $1', [
            Number(ep.rows[0].video_id),
          ]);
          const v = existente.rows[0];
          if (v) {
            if (v.status === 'FAILED') {
              const rev = await q<VideoRow>(
                `UPDATE videos
                    SET source_url = $2, source_hash = $3, status = 'PENDING',
                        attempts = 0, error = NULL, updated_at = now()
                  WHERE id = $1
                  RETURNING *`,
                [v.id, opts.sourceUrl, opts.sourceHash],
              );
              return { video: rev.rows[0], isNew: true };
            }
            return { video: v, isNew: false };
          }
        }
      }
    }
  }

  const year = identity.year ?? null;
  const slug = `${(identity.titleNormalized || `v${Date.now()}`).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)}-${Date.now().toString(36)}`;

  const ins = await q<VideoRow>(
    `INSERT INTO videos
       (slug, title, title_normalized, year, is_series, source_url, source_hash, content_key,
        status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')
     RETURNING *`,
    [slug, identity.title, identity.titleNormalized, year, identity.isSeries,
     opts.sourceUrl, opts.sourceHash, contentKey],
  );
  const video = ins.rows[0];

  let seriesRef: SeriesRef | undefined;
  if (identity.isSeries && identity.seriesKey) {
    const { season, episode } = identity.seriesKey;
    // A série é o NOME BASE, não o nome do episódio. Antes gravávamos
    // `identity.title` (nome cru do 1º episódio importado), então 5.610 de
    // 5.617 séries ficaram com "S01E01/E02..." no título — o bot listava
    // "Série X S01E02" e o TMDB nunca casava. O nome do episódio continua
    // íntegro em `episodes.title`; aqui vai só o baseTitle.
    const baseTitulo = (() => {
      const base = detectSeries(identity.title)?.baseTitleRaw?.trim();
      return base || identity.titleNormalized || identity.title;
    })();
    // Busca só pelo título normalizado (que já é o nome base). Incluir o ano no
    // WHERE partia a mesma série em duas quando um episódio tinha ano e outro
    // não (NULL nunca casa com NULL em UNIQUE/WHERE).
    let seriesRow = await q<{ id: number }>(
      `SELECT id FROM series WHERE title_normalized = $1
        ORDER BY (year IS NOT DISTINCT FROM $2) DESC, id LIMIT 1`,
      [identity.titleNormalized, identity.year],
    );
    let seriesId: number;
    if (seriesRow.rows[0]) {
      seriesId = seriesRow.rows[0].id;
    } else {
      const sIns = await q<{ id: number }>(
        `INSERT INTO series (title, title_normalized, year)
         VALUES ($1, $2, $3) RETURNING id`,
        [baseTitulo, identity.titleNormalized, identity.year],
      );
      seriesId = sIns.rows[0].id;
    }

    const seasonRow = await q<{ id: number }>(
      `SELECT id FROM seasons WHERE series_id = $1 AND number = $2`,
      [seriesId, season],
    );
    let seasonId: number;
    if (seasonRow.rows[0]) {
      seasonId = seasonRow.rows[0].id;
    } else {
      const seIns = await q<{ id: number }>(
        `INSERT INTO seasons (series_id, number) VALUES ($1, $2) RETURNING id`,
        [seriesId, season],
      );
      seasonId = seIns.rows[0].id;
    }

    const episodeRow = await q<{ id: number }>(
      `SELECT id FROM episodes WHERE season_id = $1 AND number = $2 AND video_id = $3`,
      [seasonId, episode, video.id],
    );
    let episodeId: number;
    if (episodeRow.rows[0]) {
      episodeId = episodeRow.rows[0].id;
    } else {
      const epIns = await q<{ id: number }>(
        `INSERT INTO episodes (season_id, number, title, video_id) VALUES ($1, $2, $3, $4) RETURNING id`,
        [seasonId, episode, identity.title, video.id],
      );
      episodeId = epIns.rows[0].id;
    }

    seriesRef = { seriesId, seasonId, episodeId };
  }

  return { video, isNew: true, series: seriesRef };
}

export async function videoById(id: number): Promise<VideoRow | null> {
  const r = await q<VideoRow>('SELECT * FROM videos WHERE id = $1', [id]);
  return r.rows[0] ?? null;
}

export async function videoBySlug(slug: string): Promise<VideoRow | null> {
  const r = await q<VideoRow>('SELECT * FROM videos WHERE slug = $1', [slug]);
  return r.rows[0] ?? null;
}

export async function setVideoStatus(
  id: number,
  status: string,
  extra: Partial<Pick<VideoRow, 'error'>> = {},
): Promise<void> {
  await q(
    `UPDATE videos SET status = $2, updated_at = now(), error = COALESCE($3, error) WHERE id = $1`,
    [id, status, extra.error ?? null],
  );
}

export async function setVideoMeta(
  id: number,
  meta: { sizeBytes?: number; durationS?: number; container?: string; codec?: string; quality?: string },
): Promise<void> {
  await q(
    `UPDATE videos
       SET size_bytes = COALESCE($2, size_bytes),
           duration_s   = COALESCE($3, duration_s),
           container    = COALESCE($4, container),
           codec        = COALESCE($5, codec),
           quality      = COALESCE($6, quality),
           updated_at   = now()
     WHERE id = $1`,
    [id, meta.sizeBytes ?? null, meta.durationS ?? null, meta.container ?? null,
     meta.codec ?? null, meta.quality ?? null],
  );
}

/** Lista vídeos com filtro útil para admin/playlists. */
export async function listVideos(opts: { status?: string; kind?: Kind; limit?: number } = {}): Promise<VideoRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) { params.push(opts.status); where.push(`status = $${params.length}`); }
  if (opts.kind) {
    if (opts.kind === 's') { where.push('is_series = true'); }
    else { where.push('is_series = false'); }
  }
  params.push(opts.limit ?? 100);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await q<VideoRow>(
    `SELECT * FROM videos ${w} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}