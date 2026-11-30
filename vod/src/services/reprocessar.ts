// Categorias já concluídas que ainda podem ter trabalho pendente:
//  - FAILED que nunca chegaram ao Telegram;
//  - episódios/temporadas novos aparecidos na playlist desde a importação.
// Toda consulta ignora legendados ([L] / " L"), como o resto da fila.

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { q } from '../db/client.ts';

const SEM_LEGENDADO = `(v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L')`;
const RAIZ = '/root/vod';

export interface CategoriaParaReprocesso {
  category_id: number;
  slug: string;
  name: string;
  kind: string;
  total: number;
  concluidos: number;
  falhados: number;
  pendentes: number;
}

export interface FonteReprocesso {
  id: number;
  nome: string;
  url: string;
  tipo: 'remoto' | 'local' | 'outro';
  disponivel: boolean;
}

export interface DetalheReprocesso extends CategoriaParaReprocesso {
  fontes: FonteReprocesso[];
}

// Query da LISTA não entra em m3u_items: são 1,2 milhões de itens e o JOIN
// tornava a tela do bot lenta. A contagem de playlists é feita só no detalhe
// de uma categoria (uma consulta por clique).
const SELECT_CATS = `
  SELECT c.id AS category_id, c.slug, c.name, c.kind,
         count(*)::int AS total,
         count(*) FILTER (WHERE v.status = 'COMPLETED')::int AS concluidos,
         count(*) FILTER (WHERE v.status = 'FAILED')::int AS falhados,
         count(*) FILTER (WHERE v.status = 'PENDING')::int AS pendentes
    FROM categories c
    JOIN video_categories vc ON vc.category_id = c.id
    JOIN videos v ON v.id = vc.video_id
   WHERE v.is_series = (c.kind = 's')
     AND ${SEM_LEGENDADO}
`;

/** Categorias "terminadas" (sem PENDING elegível) que ainda têm FAILED, ou
 *  que já estão 100% no ar e podem receber novas temporadas da playlist. */
export async function listarCategoriasParaReprocesso(kind: 'm' | 's'): Promise<CategoriaParaReprocesso[]> {
  const r = await q<CategoriaParaReprocesso>(
    `${SELECT_CATS}
       AND c.kind = $1
     GROUP BY c.id
    HAVING count(*) FILTER (WHERE v.status = 'COMPLETED') > 0
       AND (count(*) FILTER (WHERE v.status = 'PENDING') = 0
            OR count(*) FILTER (WHERE v.status = 'FAILED') > 0)
     ORDER BY falhados DESC, concluidos DESC`,
    [kind],
  );
  return r.rows.map((row) => ({ ...row, category_id: Number(row.category_id) }));
}

async function fonteDisponivel(url: string): Promise<{ tipo: FonteReprocesso['tipo']; disponivel: boolean }> {
  if (/^https?:\/\//i.test(url)) return { tipo: 'remoto', disponivel: true };
  if (url.startsWith('file://local:')) {
    const nome = url.slice('file://local:'.length);
    for (const base of [RAIZ, join(RAIZ, 'data')]) {
      try {
        await access(join(base, nome));
        return { tipo: 'local', disponivel: true };
      } catch {
        /* tenta o próximo diretório */
      }
    }
    return { tipo: 'local', disponivel: false };
  }
  return { tipo: 'outro', disponivel: false };
}

/** Contadores + playlists ativas vinculadas à categoria, para o aviso antes
 *  de rodar. Playlist local ausente aparece como indisponível (o reprocesso a
 *  ignora em vez de apagar ou duplicar o que já está no ar). */
export async function detalhesCategoriaParaReprocesso(categoryId: number): Promise<DetalheReprocesso | null> {
  const r = await q<CategoriaParaReprocesso>(
    `${SELECT_CATS}
       AND c.id = $1
     GROUP BY c.id`,
    [categoryId],
  );
  const cat = r.rows[0];
  if (!cat) return null;

  const f = await q<{ id: string; nome: string | null; url: string | null }>(
    `SELECT DISTINCT s.id, s.name AS nome, s.url
       FROM m3u_sources s
       JOIN m3u_items mi ON mi.source_id = s.id
       JOIN videos v ON v.id = mi.video_id
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $1 AND s.active = true
      ORDER BY s.id`,
    [categoryId],
  );
  const fontes: FonteReprocesso[] = [];
  for (const row of f.rows) {
    const url = row.url ?? '';
    const info = await fonteDisponivel(url);
    fontes.push({
      id: Number(row.id),
      nome: row.nome || `#${row.id}`,
      url,
      ...info,
    });
  }
  return { ...cat, category_id: Number(cat.category_id), fontes };
}
