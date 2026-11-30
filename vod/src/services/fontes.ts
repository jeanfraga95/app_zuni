// Playlists importadas (m3u_sources): listar, priorizar e ativar/desativar.
//
// "Playlist" aqui e a LISTA de origem importada (arquivo/URL), nao as playlists
// geradas m3u:filmes/series/todos. A prioridade e uma so no sistema, guardada em
// source_priority. Desativar e soft-disable: os itens e videos continuam no
// banco, mas o alimentador deixa de envia-los enquanto active=false.
import { q } from '../db/client.ts';
import { getRedis } from '../queue/queues.ts';

export interface FonteResumo {
  id: number;
  nome: string;
  url: string;
  status: string;
  active: boolean;
  priority: boolean;
  itens: number;
  videos: number;
  pendentes: number;
  suspensos: number;
  concluidos: number;
  falhados: number;
  ultima_importacao: string | null;
  erro: string | null;
  import_status: string | null;
  import_total: number;
  import_done: number;
}

/** Padroes LIKE dos hosts suspensos; vazio quando nenhuma fonte caiu. */
export async function padroesSuspensos(): Promise<string[]> {
  try {
    const keys = await getRedis().keys('fonte:down:*');
    return keys.map((k) => `%${k.slice('fonte:down:'.length)}%`);
  } catch {
    return [];
  }
}

const CAMPOS = `
  s.id,
  COALESCE(NULLIF(s.name, ''), s.url) AS nome,
  s.url,
  s.status,
  s.active,
  EXISTS (SELECT 1 FROM source_priority sp WHERE sp.source_id = s.id) AS priority,
  (SELECT count(*) FROM m3u_items mi WHERE mi.source_id = s.id)::int AS itens,
  (SELECT count(DISTINCT mi.video_id) FROM m3u_items mi
    WHERE mi.source_id = s.id AND mi.video_id IS NOT NULL)::int AS videos,
  (SELECT count(DISTINCT v.id) FROM m3u_items mi
     JOIN videos v ON v.id = mi.video_id
    WHERE mi.source_id = s.id AND v.status = 'PENDING')::int AS pendentes,
  (SELECT count(DISTINCT v.id) FROM m3u_items mi
     JOIN videos v ON v.id = mi.video_id
    WHERE mi.source_id = s.id AND v.status = 'PENDING'
      AND mi.url IS NOT NULL AND mi.url LIKE ANY($1::text[]))::int AS suspensos,
  (SELECT count(DISTINCT v.id) FROM m3u_items mi
     JOIN videos v ON v.id = mi.video_id
    WHERE mi.source_id = s.id AND v.status = 'COMPLETED')::int AS concluidos,
  (SELECT count(DISTINCT v.id) FROM m3u_items mi
     JOIN videos v ON v.id = mi.video_id
    WHERE mi.source_id = s.id AND v.status = 'FAILED')::int AS falhados,
  to_char(s.last_import_at, 'DD/MM/YYYY HH24:MI') AS ultima_importacao,
  s.error AS erro,
  ij.status AS import_status,
  COALESCE(ij.total, 0)::int AS import_total,
  COALESCE(ij.done, 0)::int AS import_done
`;

const FROM = `
  FROM m3u_sources s
  LEFT JOIN LATERAL (
    SELECT status, total, done
      FROM import_jobs j
     WHERE j.source_id = s.id
     ORDER BY j.id DESC
     LIMIT 1
  ) ij ON true
`;

/** Todas as playlists, priorizada primeiro e depois as que tem itens. */
export async function listarFontes(): Promise<FonteResumo[]> {
  const padroes = await padroesSuspensos();
  const r = await q<FonteResumo>(
    `SELECT ${CAMPOS} ${FROM}
      ORDER BY priority DESC, itens DESC, s.created_at DESC`,
    [padroes],
  );
  return r.rows;
}

export async function fontePorId(id: number): Promise<FonteResumo | null> {
  if (!Number.isFinite(id) || id <= 0) return null;
  const padroes = await padroesSuspensos();
  const r = await q<FonteResumo>(
    `SELECT ${CAMPOS} ${FROM} WHERE s.id = $2`,
    [padroes, id],
  );
  return r.rows[0] ?? null;
}

/** Playlist priorizada, se ainda existir e estiver ativa. */
export async function prioridadeFonteAtiva(): Promise<FonteResumo | null> {
  const r = await q<{ source_id: string }>(
    `SELECT sp.source_id
       FROM source_priority sp
       JOIN m3u_sources s ON s.id = sp.source_id
      WHERE s.active = true
      LIMIT 1`,
  );
  const id = r.rows[0]?.source_id;
  return id ? fontePorId(Number(id)) : null;
}

/** Define a playlist priorizada (substitui a anterior). */
export async function definirPrioridadeFonte(id: number): Promise<FonteResumo | null> {
  const atual = await fontePorId(id);
  if (!atual || !atual.active) return null;
  await q(
    `INSERT INTO source_priority (id, source_id) VALUES (true, $1)
     ON CONFLICT (id) DO UPDATE SET source_id = EXCLUDED.source_id, created_at = now()`,
    [id],
  );
  return fontePorId(id);
}

export async function limparPrioridadeFonte(): Promise<void> {
  await q(`DELETE FROM source_priority`);
}

/** Ativa/desativa uma playlist. Desativar tambem remove a prioridade dela. */
export async function definirFonteAtiva(id: number, active: boolean): Promise<FonteResumo | null> {
  const r = await q<{ id: string }>(
    `UPDATE m3u_sources SET active = $2 WHERE id = $1 RETURNING id`,
    [id, active],
  );
  if (!r.rows[0]) return null;
  if (!active) await q(`DELETE FROM source_priority WHERE source_id = $1`, [id]);
  return fontePorId(id);
}
