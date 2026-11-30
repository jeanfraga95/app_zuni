// Fila de categorias do alimentador: qual categoria está sendo subida AGORA.
//
// Antes, "prioridade" era uma linha manual (`category_priority`) e, sem ela, o
// alimentador subia filme em geral e depois série em geral — não existia a
// noção de "categoria atual" e a tela do bot não refletia o que estava saindo.
//
// Agora o alimentador processa UMA categoria por vez, do começo ao fim, e
// guarda aqui (Redis) qual é ela. Quando a categoria termina, ele escolhe
// sozinho a próxima com mais pendências. O admin ainda pode "furar a fila"
// marcando uma prioridade no bot (a prioridade manual manda enquanto tiver
// vídeo elegível; quando ela acaba, a automática assume).
//
// Além da categoria, guardamos a SÉRIE atual dentro da categoria de séries,
// para subir uma série inteira antes de passar para a próxima e poder conferir
// com o TMDB ao terminar cada uma.
import { q } from '../db/client.ts';
import { logger } from '../logger.ts';
import { config } from '../config/config.ts';

export interface CategoriaFila {
  category_id: number;
  slug: string;
  name: string;
  /** 'm' = filmes, 's' = séries. */
  kind: string;
}

export interface SituacaoCategoria {
  /** PENDING elegível (fonte saudável; filme sem duplicata já no ar). */
  pendentes: number;
  /** Vindo no pipeline agora (DOWNLOADING..UPLOADING). */
  emVoo: number;
  /** FAILED elegível (fonte saudável) — usado só para o retry de 1ª visita. */
  falhados: number;
  /**
   * PENDING da categoria IGNORANDO a saúde da fonte e o teto de tentativas.
   *
   * É o guard contra o falso "categoria concluída": quando a fonte inteira cai,
   * `pendentes` zera (os vídeos saem da fila) mas ainda há milhares para subir.
   * Sem este número o alimentador anunciava "concluída" e seguia adiante.
   */
  pendentesTotais: number;
  /**
   * PENDING BLOQUEADO por fonte: nenhuma cópia ativa e saudável.
   *
   * Inclui host suspenso (lista `padroes`) E playlist INATIVA. Antes só o host
   * suspenso contava: ao desativar a playlist (active=false) os vídeos saíam
   * de `pendentes` e de `pendentesSuspensos` e a categoria era anunciada como
   * "concluída" com milhares de episódios parados.
   *
   * É o número que o bot deve mostrar como "bloqueado pela fonte": nem todo
   * `pendentesTotais` é fonte caída — parte pode ser duplicata de filme ou
   * tentativas esgotadas, que NÃO voltam quando a fonte responder. Usar o total
   * fazia o bot dizer "fonte suspensa" até em categoria só com duplicados.
   */
  pendentesSuspensos: number;
}

export interface SerieAtual {
  category_id: number;
  series_id: number;
  title: string;
  year: number | null;
}

const KEY_ATUAL = 'vod:cat_atual';
const KEY_SERIE = 'vod:serie_atual';

/** Snippets SQL compartilhados. Todos pressupõem o alias `v` (videos) e que o
 *  parâmetro $1 é a lista de padrões de host de fonte suspensa. */

/** O vídeo tem pelo menos uma fonte ativa. Vídeos sem item M3U (canais do
 *  Telegram) contam como ativos. Item de playlist desativada não conta. */
export const SQL_FONTE_ATIVA = `(
  NOT EXISTS (SELECT 1 FROM m3u_items mi0 WHERE mi0.video_id = v.id)
  OR EXISTS (
    SELECT 1 FROM m3u_items mi1
    JOIN m3u_sources s1 ON s1.id = mi1.source_id
    WHERE mi1.video_id = v.id AND s1.active = true
  )
)`;

/** Todas as cópias ATIVAS do vídeo estão em hosts suspensos.
 *
 *  A checagem olha as URLs dos itens M3U, não só `videos.source_url`: quando a
 *  mesma série é reimportada por outra playlist (ex.: aranha -> zjo), o vídeo
 *  continua elegível pela cópia saudável. Sem isso, a troca de playlist não
 *  destravava nada. */
export const SQL_FONTE_SUSPENSA = `(
  ${SQL_FONTE_ATIVA}
  AND CASE
    WHEN EXISTS (SELECT 1 FROM m3u_items mi2 WHERE mi2.video_id = v.id)
    THEN NOT EXISTS (
      SELECT 1 FROM m3u_items mi3
      JOIN m3u_sources s3 ON s3.id = mi3.source_id
      WHERE mi3.video_id = v.id AND s3.active = true
        AND (mi3.url IS NULL OR NOT (mi3.url LIKE ANY($1::text[])))
    )
    ELSE (v.source_url IS NOT NULL AND v.source_url LIKE ANY($1::text[]))
  END
)`;

/** Elegível: tem fonte ativa E pelo menos uma URL saudável. */
export const SQL_FONTE_OK = `(${SQL_FONTE_ATIVA} AND NOT ${SQL_FONTE_SUSPENSA})`;

/** Dedup por TÍTULO só vale para FILMES: títulos de episódio se repetem dentro
 *  da mesma série e não são duplicata. */
export const SQL_DEDUP_FILME = `NOT EXISTS (
  SELECT 1 FROM videos c
   WHERE c.title_normalized = v.title_normalized AND c.is_series = false
     AND c.id <> v.id
     AND c.status IN ('COMPLETED','DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING'))`;

/** Vídeo que já esgotou as tentativas finais não é mais elegível: o worker o
 *  marca FAILED, mas se algo o devolver a PENDING ele não pode travar a fila. */
export const SQL_TENTATIVAS_OK = `v.attempts < ${Math.max(1, config.downloadMaxTentativas)}`;

async function redis() {
  const { getRedis } = await import('../queue/queues.ts');
  return getRedis();
}

export async function lerCategoriaAtual(): Promise<CategoriaFila | null> {
  try {
    const v = await (await redis()).get(KEY_ATUAL);
    return v ? (JSON.parse(v) as CategoriaFila) : null;
  } catch {
    return null;
  }
}

export async function gravarCategoriaAtual(c: CategoriaFila): Promise<void> {
  try {
    await (await redis()).set(KEY_ATUAL, JSON.stringify(c));
  } catch {
    /* melhor esforço */
  }
}

export async function limparCategoriaAtual(): Promise<void> {
  try {
    await (await redis()).del(KEY_ATUAL);
  } catch {
    /* melhor esforço */
  }
}

export async function lerSerieAtual(): Promise<SerieAtual | null> {
  try {
    const v = await (await redis()).get(KEY_SERIE);
    return v ? (JSON.parse(v) as SerieAtual) : null;
  } catch {
    return null;
  }
}

export async function gravarSerieAtual(s: SerieAtual): Promise<void> {
  try {
    await (await redis()).set(KEY_SERIE, JSON.stringify(s));
  } catch {
    /* melhor esforço */
  }
}

export async function limparSerieAtual(): Promise<void> {
  try {
    await (await redis()).del(KEY_SERIE);
  } catch {
    /* melhor esforço */
  }
}

/** Situação de uma categoria: quanto ainda falta e quanto está em voo. */
export async function situacaoCategoria(cat: CategoriaFila, padroes: string[]): Promise<SituacaoCategoria> {
  const eSerie = cat.kind === 's';
  const dedup = eSerie ? '' : `AND ${SQL_DEDUP_FILME}`;
  // Vídeo de série SEM episódio (importação antiga, especiais S00, duplicata)
  // não é alimentável: contá-lo aqui fazia a categoria parecer cheia — ou
  // travada em "tem pendência" sem nenhuma série para escolher.
  const soEpisodio = eSerie
    ? `AND EXISTS (SELECT 1 FROM episodes e WHERE e.video_id = v.id) AND (v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L')`
    : '';
  const r = await q<{ pendentes: number; emVoo: number; falhados: number; pendentesTotais: number; pendentesSuspensos: number }>(
    `SELECT
       count(*) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK} AND ${SQL_TENTATIVAS_OK} ${dedup})::int AS pendentes,
       count(*) FILTER (WHERE v.status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING'))::int AS "emVoo",
       count(*) FILTER (WHERE v.status = 'FAILED' AND ${SQL_FONTE_OK})::int AS falhados,
       count(*) FILTER (WHERE v.status = 'PENDING')::int AS "pendentesTotais",
       count(*) FILTER (WHERE v.status = 'PENDING' AND NOT ${SQL_FONTE_OK})::int AS "pendentesSuspensos"
     FROM videos v
     JOIN video_categories vc ON vc.video_id = v.id
    WHERE vc.category_id = $2 AND v.is_series = $3 ${soEpisodio}`,
    [padroes, cat.category_id, eSerie],
  );
  return r.rows[0] ?? { pendentes: 0, emVoo: 0, falhados: 0, pendentesTotais: 0, pendentesSuspensos: 0 };
}

export interface SituacaoFonte {
  /** PENDING elegível de vídeos que pertencem à playlist. */
  pendentes: number;
  /** Em pipeline agora (download/process/upload). */
  emVoo: number;
  /** Todos os PENDING da playlist (inclui suspensos e duplicados). */
  pendentesTotais: number;
  /** PENDING cuja única cópia ativa está em host suspenso. */
  suspensos: number;
  falhados: number;
}

/** Situação de uma playlist priorizada (contagem por vídeos distintos). */
export async function situacaoFonte(sourceId: number, padroes: string[]): Promise<SituacaoFonte> {
  const r = await q<SituacaoFonte>(
    `SELECT
       count(DISTINCT v.id) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK}
         AND ${SQL_TENTATIVAS_OK}
         AND (v.is_series OR ${SQL_DEDUP_FILME}))::int AS pendentes,
       count(DISTINCT v.id) FILTER (WHERE v.status IN
         ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING'))::int AS "emVoo",
       count(DISTINCT v.id) FILTER (WHERE v.status = 'PENDING')::int AS "pendentesTotais",
       count(DISTINCT v.id) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_SUSPENSA})::int AS suspensos,
       count(DISTINCT v.id) FILTER (WHERE v.status = 'FAILED' AND ${SQL_FONTE_OK})::int AS falhados
     FROM m3u_items mi
     JOIN videos v ON v.id = mi.video_id
    WHERE mi.source_id = $2
      AND (NOT v.is_series OR EXISTS (SELECT 1 FROM episodes ep WHERE ep.video_id = v.id))
      AND (v.is_series = false OR (v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L'))`,
    [padroes, sourceId],
  );
  return r.rows[0] ?? { pendentes: 0, emVoo: 0, pendentesTotais: 0, suspensos: 0, falhados: 0 };
}

/** Próxima categoria a processar: a que tem mais vídeos PENDING elegíveis.
 *  `null` quando não há mais nada elegível em nenhuma categoria. */
export async function proximaCategoria(padroes: string[]): Promise<CategoriaFila | null> {
  const r = await q<CategoriaFila & { pendentes: number }>(
    `SELECT c.id AS category_id, c.slug, c.name, c.kind,
            count(*) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK}
                               AND ${SQL_TENTATIVAS_OK}
                               AND (c.kind = 's' OR ${SQL_DEDUP_FILME}))::int AS pendentes
       FROM categories c
       JOIN video_categories vc ON vc.category_id = c.id
       JOIN videos v ON v.id = vc.video_id
      WHERE v.is_series = (c.kind = 's')
        AND (c.kind <> 's' OR EXISTS (SELECT 1 FROM episodes ep WHERE ep.video_id = v.id))
        AND (v.is_series = false OR (v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L'))
      GROUP BY c.id
     HAVING count(*) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK}
                               AND ${SQL_TENTATIVAS_OK}
                               AND (c.kind = 's' OR ${SQL_DEDUP_FILME})) > 0
      ORDER BY pendentes DESC, c.id
      LIMIT 1`,
    [padroes],
  );
  const row = r.rows[0];
  return row
    ? { category_id: Number(row.category_id), slug: row.slug, name: row.name, kind: row.kind }
    : null;
}

/** Categoria com mais pendências ELEGÍVEIS que tenham item da playlist `sourceId`.
 *  Usada quando a playlist priorizada não está bloqueada e não há prioridade de
 *  categoria ativa. */
export async function proximaCategoriaDaFonte(
  sourceId: number,
  padroes: string[],
): Promise<CategoriaFila | null> {
  const r = await q<CategoriaFila & { pendentes: number }>(
    `SELECT c.id AS category_id, c.slug, c.name, c.kind,
            count(DISTINCT v.id) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK}
              AND ${SQL_TENTATIVAS_OK}
              AND (c.kind = 's' OR ${SQL_DEDUP_FILME}))::int AS pendentes
       FROM categories c
       JOIN video_categories vc ON vc.category_id = c.id
       JOIN videos v ON v.id = vc.video_id
      WHERE v.is_series = (c.kind = 's')
        AND (c.kind <> 's' OR EXISTS (SELECT 1 FROM episodes ep WHERE ep.video_id = v.id))
        AND (v.is_series = false OR (v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L'))
        AND EXISTS (
          SELECT 1 FROM m3u_items mi
           WHERE mi.video_id = v.id AND mi.source_id = $2
        )
      GROUP BY c.id
     HAVING count(DISTINCT v.id) FILTER (WHERE v.status = 'PENDING' AND ${SQL_FONTE_OK}
              AND ${SQL_TENTATIVAS_OK}
              AND (c.kind = 's' OR ${SQL_DEDUP_FILME})) > 0
      ORDER BY pendentes DESC, c.id
      LIMIT 1`,
    [padroes, sourceId],
  );
  const row = r.rows[0];
  return row
    ? { category_id: Number(row.category_id), slug: row.slug, name: row.name, kind: row.kind }
    : null;
}

/**
 * Retry de 1ª visita: quando uma categoria passa a ser a atual, devolve os
 * FAILED elegíveis dela a PENDING UMA vez (flag no Redis com TTL). Sem isso,
 * um vídeo que falhou nunca mais era tentado; com isso a cada ciclo, um vídeo
 * cronicamente quebrado era reenfileirado a cada 2 min (martelando a origem).
 * Uma tentativa por visita é o meio-termo.
 */
export async function refazerFalhados(cat: CategoriaFila, padroes: string[]): Promise<number> {
  try {
    const flag = `vod:cat_refeita:${cat.category_id}`;
    const ok = await (await redis()).set(flag, '1', 'EX', 6 * 3600, 'NX');
    if (ok !== 'OK') return 0;
    const eSerie = cat.kind === 's';
    const res = await q(
      `UPDATE videos v SET status = 'PENDING', attempts = 0, updated_at = now()
         FROM video_categories vc
        WHERE vc.video_id = v.id AND vc.category_id = $2
          AND v.status = 'FAILED' AND v.is_series = $3 AND ${SQL_FONTE_OK}`,
      [padroes, cat.category_id, eSerie],
    );
    const n = res.rowCount ?? 0;
    if (n) logger.info({ categoria: cat.slug, reabilitados: n }, 'alimentador: FAILED da categoria devolvidos a PENDING (retry da visita)');
    return n;
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'retry de FAILED da categoria falhou');
    return 0;
  }
}
