/**
 * Reparo de itens órfãos de `m3u_items` (video_id NULL).
 *
 * POR QUE EXISTE
 * A remoção de fontes mortas (cdnbrasil e depois protectioon) apagou os vídeos
 * FAILED/PENDING daquelas origens. O problema: vários itens de fontes SAUDÁVEIS
 * (ex.: ragnarplay, cujo conteúdo mora em aranha.vip) haviam sido marcados DUP
 * apontando para aqueles vídeos — o dedup por `content_key` tratava um FAILED de
 * fonte morta como "já tenho", então a cópia boa nunca era baixada. Ao excluir a
 * fonte, o `video_id` do item virou NULL e, quando o vídeo era um EPISÓDIO, a
 * linha de `episodes` caiu em cascata. Efeito visível: séries passaram a subir
 * "começando na 2ª temporada" porque a 1ª tinha sumido inteira do banco.
 *
 * O QUE FAZ
 * Para cada item órfão elegível, reconstrói a identidade com a MESMA regra do
 * import (`entryFromRaw`) e refaz o upsert do vídeo: recria série/temporada/
 * episódio quando faltam, religa o item e reatribui categorias. NÃO enfileira
 * download — quem ordena é o alimentador (por categoria e, dentro dela, por
 * temporada/episódio), então a temporada 1 volta a ser a primeira da fila.
 *
 * MODOS (env MODO)
 *   temp1  (default) → só a 1ª temporada de séries que hoje não têm a 1ª
 *   series           → todos os episódios de série órfãos
 *   tudo             → todos os itens órfãos (séries + filmes)
 *
 * Extras: HOST=aranha.vip limita por host; LOTE ajusta o lote; DRY=1 só mede.
 * Idempotente: item já religado (video_id não nulo) é ignorado na seleção.
 * Uso: MODO=temp1 node --experimental-strip-types scripts/reparar-orfaos.mts
 */
import { q, pool } from '../src/db/client.ts';
import { entryFromRaw } from '../src/services/m3uParser.ts';
import { identityFromM3U } from '../src/services/dedup.ts';
import { upsertVideo } from '../src/db/repos.ts';
import { resolveGenero } from '../src/services/categories.ts';

const MODO = (process.env.MODO ?? 'temp1').toLowerCase();
const LOTE = Number(process.env.LOTE ?? 500);
const HOST = process.env.HOST ?? null;
const DRY = process.env.DRY === '1';

const cont = { lidos: 0, criados: 0, religados: 0, serie: 0, filme: 0, pulados: 0, erros: 0 };
let cursor = Number(process.env.CURSOR ?? 0);

/** Categoriza o vídeo — mesma regra do importer (`assignCategories`). */
async function categorizar(videoId: number, kind: 'm' | 's', groupCat: string, rawName: string): Promise<void> {
  const cat = resolveGenero(groupCat, rawName);
  const slug = cat.slug ?? 'outros';
  const name = cat.name ?? 'Outros';
  const existe = await q<{ id: number }>('SELECT id FROM categories WHERE slug = $1 AND kind = $2', [slug, kind]);
  let cid = existe.rows[0]?.id;
  if (!cid) {
    const ins = await q<{ id: number }>(
      `INSERT INTO categories (slug, name, kind) VALUES ($1, $2, $3)
       ON CONFLICT (slug, kind) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [slug, name, kind]);
    cid = ins.rows[0]?.id;
  }
  if (cid) {
    await q(`INSERT INTO video_categories (video_id, category_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [videoId, cid]);
  }
}

/** Normalizados das séries que hoje NÃO têm a 1ª temporada. */
async function seriesSemTemp1(): Promise<Set<string>> {
  const r = await q<{ title_normalized: string }>(
    `SELECT s.title_normalized
       FROM series s
       JOIN seasons se ON se.series_id = s.id
      GROUP BY s.id
     HAVING min(se.number) > 1`);
  return new Set(r.rows.map((x) => x.title_normalized));
}

async function repararItem(
  item: { id: number; raw_name: string; raw_group: string | null; url: string; item_hash: string },
  alvoTemp1: Set<string> | null,
): Promise<void> {
  const entry = entryFromRaw(item.raw_name, item.url, item.raw_group);
  const identity = identityFromM3U(entry);

  if (alvoTemp1) {
    if (!identity.isSeries || identity.seriesKey?.season !== 1 || !alvoTemp1.has(identity.titleNormalized)) {
      cont.pulados++;
      return;
    }
  } else if (MODO === 'series' && !identity.isSeries) {
    cont.pulados++;
    return;
  }

  if (DRY) {
    cont.criados++;
    if (identity.isSeries) cont.serie++; else cont.filme++;
    return;
  }

  const { video, isNew } = await upsertVideo(identity, { sourceUrl: item.url, sourceHash: item.item_hash });
  await q(`UPDATE m3u_items SET video_id = $2, status = $3 WHERE id = $1`, [item.id, video.id, isNew ? 'QUEUED' : 'DUP']);
  await categorizar(video.id, identity.kind, entry.categoria ?? '', entry.rawName);

  if (isNew) {
    cont.criados++;
    if (identity.isSeries) cont.serie++; else cont.filme++;
  } else {
    cont.religados++;
  }
}

async function main(): Promise<void> {
  console.log(`[orfaos] inicio modo=${MODO} host=${HOST ?? 'todos'} lote=${LOTE} dry=${DRY}`);
  const alvoTemp1 = MODO === 'temp1' ? await seriesSemTemp1() : null;
  if (alvoTemp1) console.log(`[orfaos] ${alvoTemp1.size} séries sem 1ª temporada`);

  for (;;) {
    const params: unknown[] = [cursor, LOTE];
    let sql = `SELECT id, raw_name, raw_group, url, item_hash FROM m3u_items
                WHERE id > $1 AND status = 'DUP' AND video_id IS NULL`;
    if (HOST) {
      params.push(`%${HOST}%`);
      sql += ` AND url LIKE $${params.length}`;
    }
    sql += ` ORDER BY id LIMIT $2`;

    const r = await q<{ id: number; raw_name: string; raw_group: string | null; url: string; item_hash: string }>(sql, params);
    if (!r.rows.length) break;

    for (const item of r.rows) {
      cont.lidos++;
      try {
        await repararItem(item, alvoTemp1);
      } catch (e) {
        cont.erros++;
        console.log(`[orfaos] item ${item.id} falhou: ${(e as Error).message}`);
      }
    }
    cursor = r.rows[r.rows.length - 1].id;
    console.log(`[orfaos] id<=${cursor} ${JSON.stringify(cont)}`);
  }

  console.log(`[orfaos] fim ${JSON.stringify(cont)}`);
  await pool.end();
  process.exit(0);
}

await main();
