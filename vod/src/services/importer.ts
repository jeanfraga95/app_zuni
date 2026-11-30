import { parseM3U, type M3UEntry } from './m3uParser.ts';
import { ehCanalAoVivo } from './live.ts';
import { identityFromM3U, sourceHashFor, dedupKeyOf, contentKeyHash, type VideoIdentity } from './dedup.ts';
import { detectarDuplicados, type MatchIA } from './dedupIA.ts';
import { resolveGenero } from './categories.ts';
import { q } from '../db/client.ts';
import { upsertVideo } from '../db/repos.ts';
import { getRedis } from '../queue/queues.ts';
import { logger } from '../logger.ts';

export interface ImportResult {
  sourceId: number;
  total: number;
  added: number;
  dup: number;
  failed: number;
  /** Quantos itens a IA reconheceu como já existentes (subconjunto de `dup`). */
  iaDup: number;
}

const XTREAM_OUTPUTS = ['m3u', 'm3u8', 'ts', 'wowza', 'mpegts'];

/** Tenta baixar a playlist; para provedores Xtream, prossegue testando outputs alternativos. */
export async function fetchM3U(source: string): Promise<{ content: string; url: string }> {
  const outputs = [source];
  if (/get\.php/i.test(source) && /output=[^&]+/.test(source)) {
    const chosen = (source.match(/output=([^&]+)/)?.[1] ?? 'm3u').toLowerCase();
    for (const o of XTREAM_OUTPUTS) {
      if (o !== chosen) outputs.push(source.replace(/output=[^&]+/, `output=${o}`));
    }
  }
  let lastErr: string | null = null;
  for (const url of outputs) {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', 'accept': '*/*' }, redirect: 'follow' });
    if (!res.ok) {
      lastErr = `HTTP ${res.status} (${url})`;
      continue;
    }
    const content = await res.text();
    if (content.includes('#EXTM3U') || /^#EXTM3U/.test(content.trimStart()) || content.trimStart().startsWith('<?xml') || content.trimStart().startsWith('{')) {
      return { content, url };
    }
    lastErr = `resposta sem #EXTM3U (${url})`;
  }
  throw new Error(lastErr ?? 'não foi possível baixar a playlist');
}

/**
 * Acima deste tamanho a IA de duplicados é pulada: o content_key (título
 * normalizado + ano ou série+temporada+episódio) já resolve o caso principal e
 * 306 mil chamadas ao Gemini travariam a importação por horas. Pode ser
 * ajustado por M3U_IA_MAX.
 */
const LIMIAR_IA = Math.max(0, Number(process.env.M3U_IA_MAX ?? 20_000) || 20_000);

/**
 * Importa um M3U (por URL ou conteúdo já baixado), faz parse, registra a
 * m3u_source, cria `m3u_items` e deixa os vídeos PENDING para o ALIMENTADOR
 * enfileirar. Não enfileira downloads aqui: o alimentador respeita categoria,
 * fonte priorizada e o horizonte da fila.
 *
 * A mesma URL pode pertencer a mais de uma playlist (unique por source_id +
 * item_hash), então reimportar uma lista nova liga os itens aos vídeos que já
 * existem (content_key) sem duplicar o catálogo e sem perder a lista antiga.
 */
export async function importM3U(
  source: string,
  opts: { name?: string; limit?: number; content?: string } = {},
): Promise<ImportResult> {
  const redis = getRedis();
  const lockKey = 'vod:import:lock';
  const token = `${process.pid}:${Date.now()}`;
  let lock: string | null = null;
  try {
    lock = await redis.set(lockKey, token, 'EX', 7200, 'NX');
  } catch (e) {
    throw new Error(`não foi possível travar a importação: ${(e as Error).message}`);
  }
  if (!lock) throw new Error('já existe uma importação em andamento; aguarde ela terminar');

  try {
    return await importar(source, opts);
  } finally {
    const atual = await redis.get(lockKey).catch(() => null);
    if (atual === token) await redis.del(lockKey).catch(() => undefined);
  }
}

async function importar(
  source: string,
  opts: { name?: string; limit?: number; content?: string },
): Promise<ImportResult> {
  const isLocal = opts.content !== undefined;
  const originalUrl = source;

  // Baixa primeiro para descobrir a URL efetiva (provedores Xtream trocam
  // output=m3u por m3u8/ts em silêncio) e só então resolver a fonte.
  let content: string;
  let url: string;
  if (isLocal) {
    content = opts.content!;
    url = `file://local:${opts.name ?? 'm3u'}`;
  } else {
    const fetched = await fetchM3U(source);
    content = fetched.content;
    url = fetched.url;
  }

  // resolve/reutiliza a fonte: primeiro pela URL efetiva, depois pela original
  const byUrl = await q<{ id: number }>('SELECT id FROM m3u_sources WHERE url = $1 LIMIT 1', [url]);
  let sourceId: number;
  if (byUrl.rows[0]) {
    sourceId = Number(byUrl.rows[0].id);
  } else if (!isLocal && originalUrl !== url) {
    const byOrig = await q<{ id: number }>('SELECT id FROM m3u_sources WHERE url = $1 LIMIT 1', [originalUrl]);
    if (byOrig.rows[0]) {
      sourceId = Number(byOrig.rows[0].id);
    } else {
      const ins = await q<{ id: number }>(
        `INSERT INTO m3u_sources (url, name, status) VALUES ($1, $2, 'IMPORTING') RETURNING id`,
        [url, opts.name ?? null],
      );
      sourceId = Number(ins.rows[0].id);
    }
  } else {
    const ins = await q<{ id: number }>(
      `INSERT INTO m3u_sources (url, name, status) VALUES ($1, $2, 'IMPORTING') RETURNING id`,
      [url, opts.name ?? null],
    );
    sourceId = Number(ins.rows[0].id);
  }

  const imp = await q<{ id: number }>(
    `INSERT INTO import_jobs (source_id, status) VALUES ($1, 'RUNNING') RETURNING id`,
    [sourceId],
  );
  const importJobId = imp.rows[0].id;

  try {
    await q(`UPDATE m3u_sources SET status = 'IMPORTING', error = NULL, url = $1 WHERE id = $2`, [url, sourceId]);

    const { entries } = await parseM3U(content);
    const items = opts.limit ? entries.slice(0, opts.limit) : entries;
    await q(`UPDATE import_jobs SET total = $2 WHERE id = $1`, [importJobId, items.length]);

    let added = 0;
    let dup = 0;
    let failed = 0;
    let pulados = 0;
    let iaDup = 0;

    // Mapas em memória: uma importação de 300 mil itens não pode fazer 300 mil
    // SELECTs no Postgres (era isso que travava a lista 15 por dezenas de
    // minutos). Uma leitura de cada tabela resolve a fase de pré-seleção.
    const itensExist = await q<{
      id: string;
      source_id: string;
      item_hash: string;
      video_id: string | null;
    }>('SELECT id, source_id, item_hash, video_id FROM m3u_items');
    const porFonte = new Map<string, { id: number; videoId: number | null }>();
    const porHash = new Map<string, number>();
    for (const row of itensExist.rows) {
      const sid = Number(row.source_id);
      const vid = row.video_id ? Number(row.video_id) : null;
      if (sid === sourceId) porFonte.set(row.item_hash, { id: Number(row.id), videoId: vid });
      if (vid && !porHash.has(row.item_hash)) porHash.set(row.item_hash, vid);
    }

    const vids = await q<{ id: string; content_key: string | null; source_hash: string | null; status: string }>(
      'SELECT id, content_key, source_hash, status FROM videos',
    );
    const porContent = new Map<string, { id: number; status: string }>();
    const porSource = new Map<string, number>();
    for (const row of vids.rows) {
      const id = Number(row.id);
      if (row.content_key && !porContent.has(row.content_key)) {
        porContent.set(row.content_key, { id, status: row.status });
      }
      if (row.source_hash && !porSource.has(row.source_hash)) porSource.set(row.source_hash, id);
    }

    type Pendente = { entry: M3UEntry; itemHash: string; identity: VideoIdentity; contentKey: string };
    type Ligacao = { entry: M3UEntry; itemHash: string; videoId: number };
    const pendentes: Pendente[] = [];
    const ligacoes: Ligacao[] = [];
    const vistos = new Set<string>();

    // Fase A — pré-seleção em memória.
    for (const entry of items) {
      // Canal ao vivo NÃO é VOD: fica fora do catálogo. O provedor devolve um
      // trecho curto (sem duração real), então viraria um "vídeo" de segundos
      // subindo partes pequenas sem parar. Ver services/live.ts.
      if (ehCanalAoVivo(entry.url, entry.groupTitle)) {
        pulados++;
        continue;
      }

      const itemHash = sourceHashFor(entry.url);
      if (porFonte.has(itemHash) || vistos.has(itemHash)) {
        dup++;
        continue;
      }
      vistos.add(itemHash);

      const vidItem = porHash.get(itemHash);
      const vidSource = porSource.get(itemHash);
      const vidExistente = vidItem ?? vidSource;
      if (vidExistente) {
        ligacoes.push({ entry, itemHash, videoId: vidExistente });
        dup++;
        continue;
      }

      const identity = identityFromM3U(entry);
      const contentKey = contentKeyHash(dedupKeyOf(identity));
      const alvo = porContent.get(contentKey);
      if (alvo && alvo.status !== 'FAILED') {
        ligacoes.push({ entry, itemHash, videoId: alvo.id });
        dup++;
        continue;
      }
      pendentes.push({ entry, itemHash, identity, contentKey });
    }

    // Fase B — a IA confere, entre os que sobraram, quais JÁ EXISTEM no catálogo
    // (mesmo conteúdo com o título escrito diferente). Em importação gigante a
    // IA é pulada; o content_key já ligou a maioria e a lista precisa terminar.
    const matchIA = new Map<string, MatchIA>();
    const usarIA = pendentes.length > 0 && pendentes.length <= LIMIAR_IA;
    if (pendentes.length > 0 && !usarIA) {
      logger.warn(
        { sourceId, pendentes: pendentes.length, limite: LIMIAR_IA },
        'import grande: dedup por IA pulado; usando content_key',
      );
    }
    if (usarIA) {
      try {
        for (const kind of ['m', 's'] as const) {
          const doTipo = pendentes.filter((p) => p.identity.kind === kind);
          if (!doTipo.length) continue;
          const achados = await detectarDuplicados(
            kind,
            doTipo.map((p) => ({
              ref: p.itemHash,
              titulo: p.entry.rawName,
              tituloNormalizado: p.identity.titleNormalized,
              ano: p.identity.year,
              tipo: kind === 's' ? ('serie' as const) : ('filme' as const),
              contentKey: p.contentKey,
            })),
          );
          for (const [k, v] of achados) matchIA.set(k, v);
        }
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'dedup por IA falhou na M3U; seguindo sem ela');
      }
    }

    // Fase C — grava em lotes. Itens novos ficam QUEUED e os vídeos PENDING:
    // quem enfileira é o alimentador, que respeita a categoria atual e a
    // playlist priorizada.
    type ItemLote = [number, string, string | null, string, number, string, string];
    const lote: ItemLote[] = [];
    const cacheCategorias = new Map<string, number>();
    let processados = 0;
    let desdeProgresso = 0;

    const flush = async (): Promise<void> => {
      if (!lote.length) return;
      const bloco = lote.splice(0, lote.length);
      const valores: string[] = [];
      const params: unknown[] = [];
      let p = 1;
      for (const row of bloco) {
        valores.push(`($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`);
        params.push(...row);
      }
      await q(
        `INSERT INTO m3u_items
           (source_id, raw_name, raw_group, url, video_id, item_hash, status)
         VALUES ${valores.join(',')}
         ON CONFLICT (source_id, item_hash) DO NOTHING`,
        params,
      );
    };

    const gravarLigacao = (l: Ligacao, status = 'DUP'): void => {
      lote.push([sourceId, l.entry.rawName, l.entry.groupTitle ?? null, l.entry.url, l.videoId, l.itemHash, status]);
    };

    const progresso = async (): Promise<void> => {
      if (processados - desdeProgresso < 2000) return;
      desdeProgresso = processados;
      await q(`UPDATE import_jobs SET done = $2 WHERE id = $1`, [importJobId, processados]).catch(
        () => undefined,
      );
    };

    for (const l of ligacoes) {
      gravarLigacao(l);
      processados++;
      if (lote.length >= 500) await flush();
      await progresso();
    }

    for (const p of pendentes) {
      try {
        const igual = matchIA.get(p.itemHash);
        if (igual) {
          gravarLigacao({ entry: p.entry, itemHash: p.itemHash, videoId: igual.id });
          iaDup++;
          dup++;
          processados++;
          if (lote.length >= 500) await flush();
          await progresso();
          continue;
        }

        const { video, isNew } = await upsertVideo(p.identity, {
          sourceUrl: p.entry.url,
          sourceHash: p.itemHash,
        });
        gravarLigacao({ entry: p.entry, itemHash: p.itemHash, videoId: video.id }, isNew ? 'QUEUED' : 'DUP');

        if (isNew) {
          added++;
          porContent.set(p.contentKey, { id: video.id, status: video.status });
          porSource.set(p.itemHash, video.id);
          // Só vídeo novo precisa de categoria; o já existente mantém as suas.
          await assignCategories(video.id, p.identity.kind, p.entry.categoria ?? '', p.entry.rawName, cacheCategorias);
        } else {
          dup++;
        }
        processados++;
      } catch (e) {
        failed++;
        processados++;
        // Um lote grande de episódios com problema pode gerar milhares de
        // linhas; guarda as primeiras e um resumo a cada 100 para o log não
        // engolir o disco (o total final vai no import_jobs).
        if (failed <= 20 || failed % 100 === 0) {
          logger.error({ err: (e as Error).message, name: p.entry.rawName, failed }, 'item falhou no import');
        }
      }
      if (lote.length >= 500) await flush();
      await progresso();
    }
    await flush();

    await q(`UPDATE m3u_sources SET status = 'IMPORTED', last_import_at = now(), error = NULL WHERE id = $1`, [
      sourceId,
    ]);
    await q(
      `UPDATE import_jobs
          SET status = 'COMPLETED', total = $2, done = $2, added = $3, dup = $4, failed = $5,
              ended_at = now(), error = NULL
        WHERE id = $1`,
      [importJobId, items.length, added, dup, failed],
    );

    logger.info({ sourceId, total: items.length, added, dup, failed, pulados, iaDup }, 'import M3U concluído');
    return { sourceId, total: items.length, added, dup, failed, iaDup };
  } catch (e) {
    await q(`UPDATE m3u_sources SET status = 'ERROR', error = $2 WHERE id = $1`, [sourceId, (e as Error).message]);
    await q(`UPDATE import_jobs SET status = 'FAILED', error = $2, ended_at = now() WHERE id = $1`, [
      importJobId,
      (e as Error).message,
    ]);
    throw e;
  }
}

export async function listSources() {
  const r = await q(`SELECT * FROM m3u_sources ORDER BY created_at DESC`);
  return r.rows;
}

/** Atribui gênero(s) a um vídeo (upsert idempotente em video_categories/categories). */
export async function assignCategories(
  videoId: number,
  kind: 'm' | 's',
  groupCat: string,
  rawName: string,
  cache?: Map<string, number>,
): Promise<void> {
  const cat = resolveGenero(groupCat, rawName);
  const slug = cat.slug ?? 'outros';
  const name = cat.name ?? 'Outros';
  const chave = `${kind}:${slug}`;

  let cid = cache?.get(chave);
  if (!cid) {
    const existing = await q<{ id: number }>(
      'SELECT id FROM categories WHERE slug = $1 AND kind = $2', [slug, kind]);
    if (existing.rows[0]) {
      cid = existing.rows[0].id;
    } else {
      const ins = await q<{ id: number }>(
        `INSERT INTO categories (slug, name, kind) VALUES ($1, $2, $3)
         ON CONFLICT (slug, kind) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`, [slug, name, kind]);
      cid = ins.rows[0].id;
    }
    if (cid) cache?.set(chave, cid);
  }
  if (!cid) return;
  await q(
    `INSERT INTO video_categories (video_id, category_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`, [videoId, cid]);
}
