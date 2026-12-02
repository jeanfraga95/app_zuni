import { startDownloadWorker } from './downloadWorker.ts';
import { startProcessWorker } from './processWorker.ts';
import { startUploadWorker } from './uploadWorker.ts';
import { readlink } from 'node:fs/promises';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { q } from '../db/client.ts';
import { runMigrations } from '../db/migrate.ts';
import { enqueue, PRIORIDADE_REPARO, PRIORIDADE_CATEGORIA, migrarFilasPorHost } from '../queue/queues.ts';
import {
  avisar,
  checarPipelineParada,
  fontesDown,
  hostDe,
  revalidarFontesDown,
  sondarFontes,
} from '../services/fonteSaude.ts';
import { prioridadeAtiva, limparPrioridade, ativarPrioridadePendente } from '../services/playlists.ts';
import { prioridadeFonteAtiva, limparPrioridadeFonte } from '../services/fontes.ts';
import { repararAgora } from '../services/reparoIA.ts';
import { iniciarAquecimento } from '../services/warmStreaming.ts';

import { verificarSessaoMtproto } from '../services/mtprotoSaude.ts';
import {
  lerCategoriaAtual,
  gravarCategoriaAtual,
  limparCategoriaAtual,
  situacaoCategoria,
  proximaCategoria,
  proximaCategoriaDaFonte,
  situacaoFonte,
  refazerFalhados,
  lerSerieAtual,
  gravarSerieAtual,
  limparSerieAtual,
  SQL_FONTE_OK,
  SQL_FONTE_ATIVA,
  SQL_FONTE_SUSPENSA,
  SQL_DEDUP_FILME,
  SQL_TENTATIVAS_OK,
  type CategoriaFila,
  type SerieAtual,
  type SituacaoCategoria,
} from '../services/categoriaFila.ts';
import type { Worker } from 'bullmq';
import type { JobType } from '../queue/queues.ts';

const role = process.env.WORKER_KIND ?? 'all';

logger.info({ role }, 'iniciando workers');

/**
 * Recuperação automática: vídeos presos em um estágio (DOWNLOADING/PROCESSING/
 * UPLOADING) cujo job correspondente não está mais em execução voltam ao
 * estágio anterior, evitando arquivos órfãos ocupando disco quando um worker
 * morre no meio. Olha a fila BullMQ real, não a tabela espelho.
 *
 * Regras para não entrar em loop:
 *  - se o job está VIVO (active/delayed) → não mexe;
 *  - se o job FALHOU recentemente → re-enfileira DOWNLOAD (re-download conserta
 *    arquivos truncados por disco cheio); se o provedor entregar placeholder,
 *    o downloadJob marca o vídeo como FAILED e a cadeia encerra;
 *  - se não há job nenhum (órfão real de worker morto) → re-enfileira o estágio.
 * Roda no boot e repete periodicamente.
 */
const STAGE_TO_JOB: Record<string, JobType> = {
  // DOWNLOADED -> PROCESS: o arquivo já está no disco, falta só fatiá-lo.
  DOWNLOADED: 'PROCESS',
  DOWNLOADING: 'DOWNLOAD',
  PROCESSING: 'PROCESS',
  // PROCESSED -> UPLOAD: fatiado e pronto, esperando só o envio. Sem esta entrada
  // o vídeo ficava ÓRFÃO no disco para sempre (arquivos ocupando GB, sem job).
  PROCESSED: 'UPLOAD',
  UPLOADING: 'UPLOAD',
};

/** videoIds com job VIVO (waiting/active/delayed) — não devem ser tocados. */
async function liveIds(type: JobType): Promise<Set<number>> {
  const { queues } = await import('../queue/queues.ts');
  const jobs = await queues[type].getJobs(['waiting', 'active', 'delayed']);
  return new Set(jobs.map((j) => j.data.videoId).filter((id): id is number => typeof id === 'number'));
}

/** videoIds com job em estado FAILED — precisam ser reprovados. */
async function failedIds(type: JobType): Promise<Set<number>> {
  const { queues } = await import('../queue/queues.ts');
  const jobs = await queues[type].getJobs(['failed']);
  return new Set(jobs.map((j) => j.data.videoId).filter((id): id is number => typeof id === 'number'));
}

/**
 * Backoff real por vídeo, com contador de tentativas.
 *
 * Antes: cooldown fixo de 2 min para sempre. Um vídeo genuinamente quebrado
 * (origem 5XX, parte inválida) voltava a cada 2 minutos, para sempre, e o
 * recovery observamos generates 911 "recuperando job" em 15 min — gastando os
 * workers de download/process sem nunca produzir parte para o upload.
 *
 * Agora: espera dobra a cada tentativa (2min → 4 → 8 → 16 → 32 → 60min, teto),
 * e depois de MAX_TENTATIVAS o vídeo é estacionado em vez de martelar origem,
 * provedor e disco indefinidamente.
 */
const tentativas = new Map<string, { vezes: number; ate: number }>();
const BASE_COOLDOWN_MS = 120_000;
const MAX_COOLDOWN_MS = 60 * 60_000;
const MAX_TENTATIVAS = 8;

type Retry = { acao: 'agora'; esperaMs: number } | { acao: 'esperar'; faltamMs: number } | { acao: 'estacionar' };

/**
 * Decide se o vídeo pode ser reenfileirado agora, aplicando backoff exponencial.
 * - agora: reenfileira com o atraso indicado
 * - esperar: ainda dentro da janela de backoff, não toca no vídeo
 * - estacionar: esgotou MAX_TENTATIVAS, para de martelar origem/provedor
 */
function esperaRetry(chave: string): Retry {
  const agora = Date.now();
  const reg = tentativas.get(chave);
  if (reg && reg.ate !== Infinity && agora < reg.ate) {
    return { acao: 'esperar', faltamMs: reg.ate - agora };
  }
  const vezes = (reg?.vezes ?? 0) + 1;
  if (vezes > MAX_TENTATIVAS) {
    tentativas.set(chave, { vezes, ate: Infinity });
    return { acao: 'estacionar' };
  }
  const esperaMs = Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * 2 ** (vezes - 1));
  tentativas.set(chave, { vezes, ate: agora + esperaMs });
  return { acao: 'agora', esperaMs };
}

/**
 * Mantém a fila de DOWNLOAD abastecida com vídeos PENDING.
 *
 * Sem isso o pipeline drena a fila uma vez e nunca mais enfileira: o recovery
 * abaixo só reavança quem está em DOWNLOADING/PROCESSING/UPLOADING, então
 * sobra 200k+ em PENDING com as três filas vazias e nada acontece.
 */
// Horizonte da fila. Configurável de propósito: para subir UMA série de teste
// sem disputar com os 174 jobs de filme que o alimentador repõe no mesmo ritmo,
// basta ALIMENTADOR_LOTE=0 — o alimentador enche até 0 e sai, sem precisar
// mexer nas prioridades nem apagar nada da fila. 200 = valor histórico.
const ALIMENTADOR_LOTE = Number(process.env.ALIMENTADOR_LOTE ?? 200);
/**
 * Modelo de seleção (substitui a antiga "fase filmes/séries").
 *
 * O alimentador processa UMA categoria por vez, do começo ao fim, e depois
 * escolhe sozinho a próxima com mais pendências (ver services/categoriaFila.ts).
 *
 * Regras:
 *  - a prioridade MANUAL do bot manda enquanto tiver vídeo elegível; quando
 *    termina, o automático assume;
 *  - "terminou" = sem PENDING elegível (fonte saudável, sem duplicata no caso de
 *    filme) e sem nada em voo. Um FAILED não segura a categoria para sempre —
 *    senão um título morto travaria a categoria inteira (o buraco é reportado);
 *  - categoria de FILMES: sobe tudo dela em ordem de id;
 *  - categoria de SÉRIES: sobe UMA série por vez, temporada→episódio, até
 *    completar; ao trocar de série, confere temporadas/episódios no TMDB e
 *    avisa o admin se faltar.
 *
 * A categoria atual fica em `vod:cat_atual` (Redis) e a série atual em
 * `vod:serie_atual`, para sobreviver a reinícios do worker.
 */

/**
 * Reorganiza a fila de DOWNLOAD para a categoria atual: tira o que NÃO é dela
 * (devolvendo a PENDING quem estava baixando) para o pipeline ficar focado numa
 * categoria só. Antes a reconciliação separava só filme/série, não categoria —
 * trocar de categoria deixava o lote antigo subindo na frente.
 *
 * O resultado é memorizado por 2 minutos, e SÓ isso — antes havia um
 * `categoriaReconciliada` que pulava a chamada inteira quando a categoria não
 * mudava. Isso parecia uma otimização, mas era o buraco: o alimentador
 * enfileirava a categoria AUTOMÁTICA (`legendados`, ~155 filmes a cada ciclo) e,
 * como a categoria não "mudava", a limpeza não rodava de novo — medido hoje com
 * 60 filmes na fila prioritária enquanto a prioridade manual era série
 * (`amazon_prime_video`). O cache agora expira: se sobrar filme na fila, o
 * próximo ciclo limpa.
 */
let categoriaReconciliada: { id: number; em: number } | null = null;
const RECONCILIA_MS = 2 * 60_000;
async function reconciliarFilaComCategoria(cat: CategoriaFila, opts: { forcar?: boolean } = {}): Promise<void> {
  const agora = Date.now();
  if (
    !opts.forcar &&
    categoriaReconciliada &&
    categoriaReconciliada.id === cat.category_id &&
    agora - categoriaReconciliada.em < RECONCILIA_MS
  ) {
    return;
  }
  categoriaReconciliada = { id: cat.category_id, em: agora };
  try {
    const { queues } = await import('../queue/queues.ts');
    const jobs = await queues.DOWNLOAD.getJobs(['prioritized', 'waiting', 'delayed']);
    if (!jobs.length) return;
    const ids = [...new Set(jobs.map((j) => Number(j.data.videoId)).filter((n) => Number.isFinite(n)))];
    if (!ids.length) return;
    const { rows } = await q<{ id: string }>(
      `SELECT DISTINCT v.id FROM videos v
         JOIN video_categories vc ON vc.video_id = v.id
        WHERE v.id = ANY($1::bigint[]) AND vc.category_id = $2`,
      [ids, cat.category_id],
    );
    const pertence = new Set(rows.map((r) => Number(r.id)));
    const removidos: number[] = [];
    let rebaixados = 0;
    let promovidos = 0;
    for (const j of jobs) {
      const vid = Number(j.data.videoId);
      // Job de REPARO (scripts/reparar-quebrados) é intencional e não tem a ver
      // com a categoria do alimentador: apagá-lo deixa o vídeo PENDING sem job
      // nenhum, e ele não volta mais sozinho (a fila só enche pela categoria).
      //
      // Mas o reparo não pode FURAR a categoria priorizada: com prioridade
      // igual, os reparos de filme subiam intercalados com os episódios da série
      // que o usuário pediu (21/10 — 55 reparos de filme na frente de 6 séries).
      // Aqui o reparo que ainda estiver com prioridade alta é rebaixado para
      // PRIORIDADE_REPARO; ele continua na fila, só cede a vez.
      if ((j.data as { origem?: string }).origem === 'reparo') {
        // EXCEÇÃO: se o vídeo É da categoria priorizada, ele não é "reparo"
        // nenhum agora — é exatamente o que o usuário mandou subir. Acontece
        // quando o reparo pegou um vídeo da série priorizada: o `enqueue` do
        // alimentador deduplica pelo jobId e devolve o job antigo, então o
        // episódio ficava preso com prioridade de reparo. Aqui devolve a vez:
        // tira a bandeira e põe na prioridade da categoria.
        if (pertence.has(vid)) {
          const d = j.data as { origem?: string };
          const { origem: _o, ...semFlag } = d;
          await j.updateData(semFlag).catch(() => undefined);
          await j.changePriority({ priority: PRIORIDADE_CATEGORIA }).catch(() => undefined);
          promovidos++;
          continue;
        }
        if ((j.opts.priority ?? PRIORIDADE_REPARO) < PRIORIDADE_REPARO) {
          await j.changePriority({ priority: PRIORIDADE_REPARO }).catch(() => undefined);
          rebaixados++;
        }
        continue;
      }
      if (!pertence.has(vid)) {
        await j.remove().catch(() => undefined);
        removidos.push(vid);
      }
    }
    if (rebaixados) {
      logger.info({ rebaixados }, 'reparos rebaixados para não furar a categoria priorizada');
    }
    if (promovidos) {
      logger.info({ promovidos, categoria: cat.slug }, 'vídeos da categoria priorizada promovidos (eram reparo)');
    }
    if (removidos.length) {
      await q(
        `UPDATE videos SET status = 'PENDING', updated_at = now()
          WHERE id = ANY($1::bigint[]) AND status = 'DOWNLOADING'`,
        [removidos],
      );
      logger.warn({ categoria: cat.slug, removidos: removidos.length }, 'fila de download reconciliada com a categoria atual');
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'reconciliação da fila com a categoria falhou');
  }
}

/** Série que deve subir agora dentro de uma categoria de séries: a que já está
 *  em andamento, senão a de menor id com pendência. */
async function escolherSerieDaCategoria(
  cat: CategoriaFila,
  padroes: string[],
  prioSourceId = 0,
): Promise<{ series_id: number; title: string; year: number | null } | null> {
  const r = await q<{ series_id: number; title: string; year: number | null }>(
    `SELECT se.series_id, s.title, s.year
       FROM episodes e
       JOIN seasons se ON se.id = e.season_id
       JOIN videos v ON v.id = e.video_id
       JOIN series s ON s.id = se.series_id
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $2 AND v.is_series AND ${SQL_FONTE_OK}
        AND ${SQL_TENTATIVAS_OK}
        AND v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L'
        AND v.status IN ('PENDING','DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')
      GROUP BY se.series_id, s.title, s.year
      ORDER BY bool_or(v.status <> 'PENDING') DESC,
               bool_or(EXISTS (
                 SELECT 1 FROM m3u_items mi
                  WHERE mi.video_id = v.id AND mi.source_id = $3
               )) DESC,
               MAX(v.rating) DESC NULLS LAST,
               se.series_id
      LIMIT 1`,
    [padroes, cat.category_id, prioSourceId],
  );
  const row = r.rows[0];
  return row ? { series_id: Number(row.series_id), title: row.title, year: row.year } : null;
}

/**
 * Confere no TMDB (e, se falhar, no Gemini) quantas temporadas/episódios a
 * série deveria ter. Não bloqueia nada: é o "garantir que tudo deu certo"
 * antes de passar para a próxima série.
 *
 * Se nem o TMDB nem o Gemini localizarem a série, ela não é pulada: é
 * incluída conforme consta na playlist e concluída com os episódios que
 * de fato estão no catálogo (independente da ordem da lista).
 */
async function conferirSerieTmdb(s: SerieAtual): Promise<void> {
  try {
    const { infoSerieTmdb, infoSerieGemini } = await import('../services/tmdb.ts');
    const { rows } = await q<{ temporadas: number; episodios: number }>(
      `SELECT count(DISTINCT se.id)::int AS temporadas, count(e.id)::int AS episodios
         FROM seasons se
         JOIN episodes e ON e.season_id = se.id
        WHERE se.series_id = $1 AND se.number > 0`,
      [s.series_id],
    );
    const temos = rows[0] ?? { temporadas: 0, episodios: 0 };

    // 1) TMDB (referência oficial de temporadas/episódios)
    let info = await infoSerieTmdb(s.title, s.year);
    let origem = info.casou ? 'TMDB' : null;

    // 2) Gemini como fallback de identificação
    if (!info.casou) {
      const g = await infoSerieGemini(s.title, s.year);
      if (g?.casou) {
        info = {
          casou: true,
          nome: g.nome ?? s.title,
          id: null,
          generos: [],
          temporadas: null,
          episodios: null,
          porTemporada: [],
        };
        origem = 'Gemini';
      }
    }

    // 3) Nem TMDB nem Gemini acharam: conclui conforme a playlist, sem pular
    if (!info.casou) {
      await avisar(
        `serie-verif:${s.series_id}`,
        `✅ *Série concluída conforme playlist*\n\nNão localizei *${s.title}* no TMDB nem pelo Gemini.\nIncluída conforme consta na playlist e concluída com *${temos.episodios}* episódio(s) em *${temos.temporadas}* temporada(s).\n\nSeguindo para a próxima série da categoria.`,
        30 * 24 * 3600,
      );
      return;
    }

    // Encontrada (TMDB ou Gemini): checa completude quando houver referência oficial
    const refT = info.temporadas ?? null;
    const refE = info.episodios ?? null;
    if (refT === null && refE === null) {
      // Só o Gemini confirmou, sem contagem oficial confiável: conclui com o que temos
      await avisar(
        `serie-verif:${s.series_id}`,
        `✅ *Série confirmada pelo Gemini e concluída conforme playlist*\n\n*${info.nome ?? s.title}* — *${temos.episodios}* episódio(s) em *${temos.temporadas}* temporada(s) no catálogo.\n\nSeguindo para a próxima série da categoria.`,
        30 * 24 * 3600,
      );
      return;
    }
    const faltaT = Math.max(0, (refT ?? 0) - temos.temporadas);
    const faltaE = Math.max(0, (refE ?? 0) - temos.episodios);
    if (faltaT > 0 || faltaE > 0) {
      await avisar(
        `serie-verif:${s.series_id}`,
        `⚠️ *Série incompleta: ${s.title}*\n\n${origem}: *${refT}* temporada(s) / *${refE}* episódio(s).\nNo catálogo: *${temos.temporadas}* / *${temos.episodios}*.\n` +
          (faltaT > 0 ? `Faltam *${faltaT}* temporada(s). ` : '') +
          (faltaE > 0 ? `Faltam *${faltaE}* episódio(s).` : '') +
          `\n\nSeguindo para a próxima série da categoria.`,
        30 * 24 * 3600,
      );
    }
  } catch (e) {
    logger.warn({ seriesId: s.series_id, err: (e as Error).message }, 'conferência TMDB/Gemini da série falhou');
  }
}


/** Fecha a série em andamento: limpa o marcador e confere no TMDB, se houver. */
async function finalizarSerieAtual(): Promise<void> {
  const s = await lerSerieAtual();
  if (!s) return;
  await limparSerieAtual();
  await conferirSerieTmdb(s);
}

/**
 * Escolhe a URL que o download vai usar para cada vídeo.
 *
 * A URL do item M3U manda (não a `videos.source_url` antiga): quando a mesma
 * série foi reimportada por outra playlist, queremos a cópia saudável, e a
 * playlist priorizada ganha a preferência. Vídeos sem item (canais) usam a
 * `source_url` gravada no próprio vídeo.
 */
async function urlsDosVideos(
  ids: number[],
  padroes: string[],
  prioSourceId: number,
): Promise<Map<number, { url: string; m3uItemId: number | null }>> {
  const mapa = new Map<number, { url: string; m3uItemId: number | null }>();
  if (!ids.length) return mapa;
  const { rows } = await q<{ video_id: string; id: string; url: string }>(
    `SELECT mi.video_id, mi.id, mi.url
       FROM m3u_items mi
       JOIN m3u_sources s ON s.id = mi.source_id
      WHERE mi.video_id = ANY($1::bigint[])
        AND s.active = true
        AND mi.status <> 'FAILED'
        AND NOT (mi.url LIKE ANY($2::text[]))
      ORDER BY (mi.source_id = $3) DESC, mi.id`,
    [ids, padroes, prioSourceId],
  );
  for (const row of rows) {
    const vid = Number(row.video_id);
    if (!mapa.has(vid)) mapa.set(vid, { url: row.url, m3uItemId: Number(row.id) });
  }
  const faltam = ids.filter((id) => !mapa.has(id));
  if (faltam.length) {
    const v = await q<{ id: string; source_url: string | null }>(
      `SELECT v.id, v.source_url
         FROM videos v
        WHERE v.id = ANY($1::bigint[])
          AND NOT EXISTS (SELECT 1 FROM m3u_items mi WHERE mi.video_id = v.id)
          AND NOT (v.source_url LIKE ANY($2::text[]))`,
      [faltam, padroes],
    );
    for (const row of v.rows) {
      if (row.source_url) mapa.set(Number(row.id), { url: row.source_url, m3uItemId: null });
    }
  }
  return mapa;
}

async function alimentarFila(downHostas: string[]): Promise<void> {
  // Pausado? não enche fila de novos downloads
  if (await estaPausado()) {
    logger.info("alimentador: pausado — não enfileirando novos downloads.");
    return;
  }
  // Fontes caídas ficam FORA da fila: um host morto não pode disputar o
  // horizonte inteiro com as fontes saudáveis (foi exatamente isso que parou
  // os envios — o lote da prioridade era todo de uma fonte sem DNS).
  const padroes = downHostas.map((h) => `%${h}%`);
  const { queues } = await import('../queue/queues.ts');
  const dl = queues.DOWNLOAD as unknown as {
    getWaitingCount(): Promise<number>;
    getDelayedCount(): Promise<number>;
    getActiveCount(): Promise<number>;
    getPrioritizedCount(): Promise<number>;
  };
  // BullMQ guarda jobs COM prioridade em 'prioritized' até haver vaga; eles não
  // aparecem em waiting/delayed. Sem contar esse estado, a folga dava sempre
  // ~197 e o alimentador enfileirava 197 a cada ciclo: a fila DOWNLOAD chegou a
  // 47.734 jobs de Comédia, todos parados atrás de 3 downloads travados.
  const [waiting, delayed, active, prioritized] = await Promise.all([
    dl.getWaitingCount(),
    dl.getDelayedCount(),
    dl.getActiveCount(),
    dl.getPrioritizedCount(),
  ]);
  // Só enche até um horizonte confortável: fila não precisa ter 200 mil jobs.
  let cota = ALIMENTADOR_LOTE - (waiting + delayed + active + prioritized);
  logger.debug(
    { waiting, delayed, active, prioritized, cota },
    'alimentador: ciclo',
  );

  // ---- 1) Qual categoria processar agora -----------------------------------
  // Uma categoria por vez, do começo ao fim. A prioridade MANUAL do bot fura a
  // fila enquanto tiver vídeo elegível; quando ela termina (ou nem existe), o
  // alimentador escolhe sozinho a categoria com MAIS pendências e segue. O
  // "terminou" leva em conta só o que dá para subir agora (PENDING em fonte
  // saudável) e o que está em voo: um vídeo que falhou não segura a categoria
  // para sempre (senão nunca se sairia de uma categoria com um título morto).
  const stored = await lerCategoriaAtual();
  const man = await prioridadeAtiva();
  const fontePrio = await prioridadeFonteAtiva();
  const prioSourceId = fontePrio?.id ?? 0;
  let cat: CategoriaFila | null = null;
  /** Prioridade ainda tem vídeos, mas nenhum elegível (fonte suspensa). */
  let prioridadeBloqueada: { cat: CategoriaFila; pendentes: number } | null = null;

  if (!cat && man) {
    // Chance única de retry dos FAILED da categoria priorizada (a flag no Redis
    // evita repetir a cada ciclo). Roda ANTES de olhar a situação para que uma
    // categoria só com FAILED ainda tenha sua tentativa.
    await refazerFalhados(man, padroes);
    const s = await situacaoCategoria(man, padroes);
    if (s.pendentes > 0 || s.emVoo > 0) {
      cat = man;
      // Mantém `vod:cat_atual` igual à categoria REALMENTE em produção. Sem isto,
      // com prioridade ativa a tela do bot ficava presa na categoria antiga
      // (ou mostrava a prioridade mesmo quando ela estava bloqueada).
      await gravarCategoriaAtual(man);
    } else if (s.pendentesSuspensos > 0) {
      // A prioridade AINDA TEM vídeos que dependem da fonte suspensa. O resto
      // (se houver) é duplicata/esgotado e não volta quando a fonte voltar; por
      // isso o número mostrado é o de SUSPENSOS, não o total de PENDING.
      prioridadeBloqueada = { cat: man, pendentes: s.pendentesSuspensos };
      logger.warn(
        { categoria: man.slug, pendentes: s.pendentesSuspensos, fontes: padroes },
        'categoria priorizada BLOQUEADA por fonte suspensa; seguindo para outra sem concluí-la',
      );
      await avisar(
        `cat-bloqueada:${man.category_id}`,
        `⏸️ *Categoria priorizada bloqueada: ${man.name}*\n\n` +
          `Ainda tem *${s.pendentesSuspensos}* vídeo(s) para subir, mas a fonte está suspensa.\n` +
          `*Não* vou marcá-la como concluída.\n\n` +
          `Enquanto isso o sistema segue enviando as outras categorias. ` +
          `Quando a fonte voltar, esta retoma sozinha.`,
        3600,
      );
    } else {
      logger.info(
        { categoria: man.slug, falhados: s.falhados },
        'categoria priorizada concluída; retomando a fila automática',
      );
      // Solta a prioridade para a tela refletir a categoria automática (senão o
      // bot continuaria mostrando a categoria já concluída como "sendo subida").
      await limparPrioridade();
      const ativada = await ativarPrioridadePendente().catch(() => null);
      if (ativada) logger.info({ categoria: ativada.name }, 'prioridade agendada ativada');
      await avisar(
        `cat-concluida:${man.category_id}`,
        `✅ *Categoria priorizada concluída: ${man.name}*\n\n` +
          (s.falhados > 0 ? `⚠️ ${s.falhados} vídeo(s) falharam e ficaram registrados.\n\n` : '') +
          `Seguindo automaticamente para a próxima categoria com mais pendências.`,
        6 * 3600,
      );
    }
  }

  // Prioridade de PLAYLIST. A prioridade de categoria continua mandando quando
  // tem vídeo elegível; se ela não existe ou está bloqueada, a playlist
  // priorizada escolhe a categoria com mais pendências dela.
  if (!cat && fontePrio) {
    const catFonte = await proximaCategoriaDaFonte(fontePrio.id, padroes);
    if (catFonte) {
      if (!stored || stored.category_id !== catFonte.category_id) {
        await finalizarSerieAtual();
        await refazerFalhados(catFonte, padroes);
        await gravarCategoriaAtual(catFonte);
        logger.warn(
          { fonte: fontePrio.id, de: stored?.slug ?? null, para: catFonte.slug, tipo: catFonte.kind },
          'alimentador: categoria da playlist priorizada',
        );
        await avisar(
          `fonte-prio:${fontePrio.id}:${catFonte.category_id}`,
          `⭐ *Playlist priorizada: ${fontePrio.nome}*\n\n` +
            `📂 Processando agora: *${catFonte.name}* ${catFonte.kind === 's' ? '📺 séries' : '🎬 filmes'}\n\n` +
            `As URLs saudáveis desta playlist têm preferência no envio.`,
          6 * 3600,
        );
      }
      cat = catFonte;
    } else if (fontePrio.status === 'IMPORTING' || fontePrio.itens === 0) {
      // Ainda importando (ou sem itens): não dá para escolher categoria nem
      // concluir. Mantém a prioridade para quando os itens entrarem.
      logger.info(
        { fonte: fontePrio.id, status: fontePrio.status, itens: fontePrio.itens },
        'playlist priorizada aguardando importação',
      );
    } else {
      const sf = await situacaoFonte(fontePrio.id, padroes);
      if (sf.pendentesTotais === 0 && sf.emVoo === 0) {
        await limparPrioridadeFonte();
        logger.info({ fonte: fontePrio.id }, 'playlist priorizada concluída');
        await avisar(
          `fonte-concluida:${fontePrio.id}`,
          `✅ *Playlist priorizada concluída: ${fontePrio.nome}*\n\n` +
            `Não há mais vídeos pendentes nela. A fila automática segue normalmente.`,
          6 * 3600,
        );
      } else if (sf.pendentes === 0 && sf.emVoo === 0 && sf.suspensos > 0) {
        logger.warn(
          { fonte: fontePrio.id, suspensos: sf.suspensos, fontes: padroes },
          'playlist priorizada BLOQUEADA por fonte suspensa; seguindo sem concluí-la',
        );
        await avisar(
          `fonte-bloqueada:${fontePrio.id}`,
          `⏸️ *Playlist priorizada bloqueada: ${fontePrio.nome}*\n\n` +
            `Ainda tem *${sf.suspensos}* vídeo(s) nela, mas a fonte está suspensa.\n` +
            `*Não* vou marcá-la como concluída. Quando a fonte voltar, ela retoma sozinha.`,
          3600,
        );
      } else if (sf.pendentes === 0 && sf.emVoo === 0) {
        // Só restou duplicata/esgotado: a prioridade já cumpriu o papel.
        await limparPrioridadeFonte();
        logger.info(
          { fonte: fontePrio.id, pendentesTotais: sf.pendentesTotais, falhados: sf.falhados },
          'playlist priorizada sem pendência elegível; prioridade liberada',
        );
        await avisar(
          `fonte-concluida:${fontePrio.id}`,
          `✅ *Playlist priorizada encerrada: ${fontePrio.nome}*\n\n` +
            (sf.falhados > 0 ? `⚠️ ${sf.falhados} vídeo(s) falharam.\n\n` : '') +
            `Seguindo automaticamente para a próxima categoria com mais pendências.`,
          6 * 3600,
        );
      }
    }
  }

  let sStored: SituacaoCategoria | null = null;
  if (!cat && stored) {
    sStored = await situacaoCategoria(stored, padroes);
  }

  if (!cat) {
    const prox = await proximaCategoria(padroes);
    if (!prox) {
      // Nada elegível em categoria nenhuma. NÃO apaga o marcador se a categoria
      // ainda tem vídeos (só bloqueados): apagar faria a tela do bot dizer
      // "concluída"/"tudo no ar" com milhares de títulos pendentes.
      if (stored) {
        const s = await situacaoCategoria(stored, padroes);
        // Só mantém o marcador se ainda há vídeo dependente da fonte suspensa.
        // Se o resto é duplicata/esgotado, a categoria acabou de verdade e o
        // marcador precisa sair (senão a tela do bot fica presa nela).
        if (s.pendentesSuspensos === 0) {
          await limparCategoriaAtual();
          await finalizarSerieAtual();
          const ativada2 = await ativarPrioridadePendente().catch(() => null);
          if (ativada2) logger.info({ categoria: ativada2.name }, 'prioridade agendada ativada');
        }
        if (s.pendentesSuspensos > 0) {
          logger.warn(
            { categoria: stored.slug, pendentesSuspensos: s.pendentesSuspensos, fontes: padroes },
            'nenhuma categoria com pendência elegível; aguardando fonte voltar',
          );
        } else {
          logger.info(
            { categoria: stored.slug, pendentesTotais: s.pendentesTotais },
            'categoria anterior sem pendência de fonte (duplicados/esgotados); marcador limpo',
          );
        }
      }
      if (prioridadeBloqueada) {
        logger.warn(
          { categoria: prioridadeBloqueada.cat.slug, pendentes: prioridadeBloqueada.pendentes },
          'prioridade preservada (bloqueada por fonte); será retomada quando a fonte voltar',
        );
      }
      return;
    }
    // Ao trocar de categoria, fecha a série que estava em andamento (conferindo
    // no TMDB) e dá uma chance única aos FAILED da categoria nova.
    await finalizarSerieAtual();
    await refazerFalhados(prox, padroes);
    await gravarCategoriaAtual(prox);
    cat = prox;
    if (!stored || stored.category_id !== prox.category_id) {
      logger.warn({ de: stored?.slug ?? null, para: prox.slug, tipo: prox.kind }, 'alimentador: nova categoria atual');
      // A categoria anterior pode ter vídeos que NÃO estão elegíveis agora porque
      // a fonte está suspensa. Nesse caso ela NÃO terminou: antes o bot anunciava
      // "concluída" com milhares de títulos ainda para subir (relato de 23/10).
      // Agora ela é anunciada como BLOQUEADA e o sistema volta a ela quando a
      // fonte responder (os vídeos continuam PENDING; `proximaCategoria` a
      // reencontra quando houver pendência elegível).
      let anteriorBloqueada: { pendentes: number } | null = null;
      if (stored) {
        const sa = sStored ?? (await situacaoCategoria(stored, padroes));
        if (sa.pendentes === 0 && sa.emVoo === 0 && sa.pendentesSuspensos > 0) {
          anteriorBloqueada = { pendentes: sa.pendentesSuspensos };
          logger.warn(
            { categoria: stored.slug, pendentes: sa.pendentesSuspensos, fontes: padroes },
            'categoria anterior BLOQUEADA por fonte suspensa; NÃO marcada como concluída',
          );
          await avisar(
            `cat-bloqueada:${stored.category_id}`,
            `⏸️ *Categoria bloqueada: ${stored.name}*\n\n` +
              `Ainda tem *${sa.pendentesSuspensos}* vídeo(s) para subir, mas a fonte está suspensa.\n` +
              `*Não* foi marcada como concluída.\n\n` +
              `Enquanto isso o sistema segue enviando as outras categorias. ` +
              `Quando a fonte voltar, esta retoma sozinha.`,
            3600,
          );
        }
      }
      const de = stored && !anteriorBloqueada ? `A categoria anterior (*${stored.name}*) foi concluída.\n\n` : '';
      await avisar(
        `cat-atual:${prox.category_id}`,
        `📂 *Processando agora: ${prox.name}* ${prox.kind === 's' ? '📺 séries' : '🎬 filmes'}\n\n${de}` +
          `Todos os títulos desta categoria serão enviados antes de passar para a próxima.`,
        6 * 3600,
      );
    }
  }

  if (!cat) return;
  await reconciliarFilaComCategoria(cat);

  // Horizonte cheio: nada novo agora (a categoria já está registrada).
  if (cota <= 0) return;

  const enfileirar = async (ids: number[], prioridade: number): Promise<number> => {
    const urls = await urlsDosVideos(ids, padroes, prioSourceId);
    let n = 0;
    for (const id of ids) {
      const escolha = urls.get(id);
      if (!escolha) {
        logger.warn({ videoId: id, categoria: cat?.slug }, 'alimentador: vídeo elegível sem URL saudável; pulando');
        continue;
      }
      const data: { videoId: number; url: string; m3uItemId?: number } = {
        videoId: id,
        url: escolha.url,
      };
      if (escolha.m3uItemId) data.m3uItemId = escolha.m3uItemId;
      await enqueue('DOWNLOAD', data, prioridade);
      n++;
    }
    return n;
  };

  // ---- 2) Categoria de FILMES: sobe TUDO dela, em ordem de id ---------------
  if (cat.kind === 'm') {
    await finalizarSerieAtual();
    const { rows } = await q<{ id: number }>(
      `SELECT v.id FROM videos v
         JOIN video_categories vc ON vc.video_id = v.id
        WHERE vc.category_id = $2 AND v.status = 'PENDING' AND v.is_series = false
          AND ${SQL_FONTE_OK} AND ${SQL_TENTATIVAS_OK} AND ${SQL_DEDUP_FILME}
        ORDER BY (EXISTS (
                   SELECT 1 FROM m3u_items mi
                    WHERE mi.video_id = v.id AND mi.source_id = $4
                 )) DESC, v.rating DESC NULLS LAST, v.id
        LIMIT $3`,
      [padroes, cat.category_id, cota, prioSourceId],
    );
    const ids = rows.map((r) => Number(r.id));
    if (ids.length) {
      const n = await enfileirar(ids, 1);
      logger.info(
        { enfileirados: n, categoria: cat.slug, tipo: 'filme', playlist: prioSourceId || null },
        'alimentador: filmes da categoria atual enfileirados',
      );
    }
    return;
  }

  // ---- 3) Categoria de SÉRIES: UMA série por vez, até COMPLETAR ------------
  //
  // A série escolhida é, com prioridade, a que JÁ está em andamento (tem algum
  // episódio baixando/processando/enviando) — sem isso o alimentador pulava
  // para outra assim que a atual ficava sem PENDING (todos em voo) e as séries
  // se embaralhavam. Só quando não há nenhuma em andamento começa a de menor id.
  //
  // Ao trocar de série, a anterior é conferida no TMDB (temporadas/episódios
  // oficiais) e o admin é avisado se faltar algo — o "garantir que tudo deu
  // certo". Não bloqueia: segue para a próxima série da categoria.
  const alvo = await escolherSerieDaCategoria(cat, padroes, prioSourceId);
  if (!alvo) {
    const sa = await situacaoCategoria(cat, padroes);
    // Se ainda há episódio BLOQUEADO por fonte (host suspenso ou playlist
    // inativa) ou em voo, a categoria NÃO terminou: mantém o marcador em vez de
    // anunciar "concluída". O próximo ciclo escolhe outra categoria elegível e
    // esta retoma sozinha quando a fonte voltar.
    // const sa = await situacaoCategoria(cat, padroes);
    if (sa.pendentesSuspensos > 0 || sa.emVoo > 0) {
      logger.warn(
        { categoria: cat.slug, bloqueados: sa.pendentesSuspensos, emVoo: sa.emVoo },
        'categoria sem série elegível agora, mas NÃO concluída (episódios bloqueados/em voo)',
      );
      await gravarCategoriaAtual(cat);
      return;
    }
    // Nenhuma série desta categoria tem mais o que subir: conclui e libera a
    // vez para a próxima categoria (no próximo ciclo).
    await finalizarSerieAtual();
    await limparCategoriaAtual();
    const ativada3 = await ativarPrioridadePendente().catch(() => null);
    if (ativada3) logger.info({ categoria: ativada3.name }, 'prioridade agendada ativada');
    return;
  }
  const serieAtual = await lerSerieAtual();
  if (serieAtual && serieAtual.series_id !== alvo.series_id) await finalizarSerieAtual();
  await gravarSerieAtual({ category_id: cat.category_id, ...alvo });

  const eps = (
    await q<{ id: number }>(
      `SELECT v.id
         FROM episodes e
         JOIN seasons se ON se.id = e.season_id
         JOIN videos v ON v.id = e.video_id
        WHERE se.series_id = $2 AND v.status = 'PENDING' AND ${SQL_FONTE_OK}
          AND ${SQL_TENTATIVAS_OK}
          AND v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L'
          ORDER BY (EXISTS (
                   SELECT 1 FROM m3u_items mi
                    WHERE mi.video_id = v.id AND mi.source_id = $4
                 )) DESC, se.number, e.number, v.id
        LIMIT $3`,
      [padroes, alvo.series_id, cota, prioSourceId],
    )
  ).rows;
  const epsIds = eps.map((r) => Number(r.id));
  if (epsIds.length) {
    const n = await enfileirar(epsIds, 1);
    logger.info(
      { enfileirados: n, serie: alvo.series_id, categoria: cat.slug, playlist: prioSourceId || null },
      'alimentador: episódios da série atual enfileirados',
    );
  }
}

/**
 * Sonda DNS dos hosts dos jobs de DOWNLOAD na fila. Um host com ≥20 jobs sem
 * resolver é fonte caída — decretada aqui mesmo, sem esperar os erros chegarem.
 */
async function sondarFilaDeDownload(): Promise<void> {
  try {
    const { queues } = await import('../queue/queues.ts');
    const jobs = await queues.DOWNLOAD.getJobs(['prioritized', 'waiting', 'delayed', 'active']);
    const ids = [...new Set(jobs.map((j) => Number(j.data.videoId)).filter((n) => Number.isFinite(n)))];
    if (ids.length < 20) return;
    const { rows } = await q<{ host: string; n: string }>(
      `SELECT regexp_replace(source_url, 'https?://([^/]+).*', '\\1') AS host, COUNT(*) AS n
         FROM videos
        WHERE id = ANY($1::bigint[]) AND source_url LIKE 'http%'
        GROUP BY 1`,
      [ids],
    );
    await sondarFontes(new Map(rows.map((r) => [r.host, Number(r.n)])));
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'sonda de fontes da fila falhou');
  }
}

/**
 * Tira da fila de download e do pipeline tudo que é de fonte caída: remove os
 * jobs (prioritized/waiting/delayed/failed) e devolve DOWNLOADING -> PENDING,
 * liberando as vagas do portão para as fontes que respondem. Jobs ativos são
 * pulados — falham sozinhos em segundos e o próximo ciclo os limpa.
 */
async function purgarJobsDeFontesBaixas(downHostas: string[]): Promise<void> {
  const { queues } = await import('../queue/queues.ts');
  const padroes = downHostas.map((h) => `%${h}%`);
  const ativos = new Set(
    (await queues.DOWNLOAD.getJobs(['active']))
      .map((j) => Number(j.data.videoId))
      .filter((n) => Number.isFinite(n)),
  );
  const devolver = new Set<number>();
  for (const estado of ['prioritized', 'waiting', 'delayed', 'failed'] as const) {
    const jobs = await queues.DOWNLOAD.getJobs([estado]);
    if (!jobs.length) continue;
    const ids = [...new Set(jobs.map((j) => Number(j.data.videoId)).filter((n) => Number.isFinite(n)))];
    const { rows } = await q<{ id: string }>(
      `SELECT v.id FROM videos v
        WHERE v.id = ANY($2::bigint[]) AND ${SQL_FONTE_SUSPENSA}`,
      [padroes, ids],
    );
    const alvo = new Set(rows.map((r) => Number(r.id)));
    if (!alvo.size) continue;
    for (const j of jobs) {
      const vid = Number(j.data.videoId);
      if (alvo.has(vid) && !ativos.has(vid)) await j.remove().catch(() => undefined);
    }
    for (const vid of alvo) if (!ativos.has(vid)) devolver.add(vid);
  }
  if (devolver.size) {
    const ids = [...devolver];
    const r = await q<{ id: string }>(
      `UPDATE videos SET status = 'PENDING', updated_at = now()
        WHERE id = ANY($1::bigint[]) AND status = 'DOWNLOADING' RETURNING id`,
      [ids],
    );
    logger.warn(
      { fontes: downHostas, jobsRemovidos: devolver.size, devolvidos: r.rows.length },
      'fila de fontes caídas purgada',
    );
  }
}

/**
 * Tira da fila jobs de vídeos cuja ÚNICA playlist está desativada. O vídeo fica
 * PENDING e volta sozinho se a playlist for reativada. Jobs ativos terminam.
 */
async function purgarJobsDeFontesDesativadas(): Promise<void> {
  const { queues } = await import('../queue/queues.ts');
  const ativos = new Set(
    (await queues.DOWNLOAD.getJobs(['active']))
      .map((j) => Number(j.data.videoId))
      .filter((n) => Number.isFinite(n)),
  );
  const devolver = new Set<number>();
  for (const estado of ['prioritized', 'waiting', 'delayed', 'failed'] as const) {
    const jobs = await queues.DOWNLOAD.getJobs([estado]);
    if (!jobs.length) continue;
    const ids = [...new Set(jobs.map((j) => Number(j.data.videoId)).filter((n) => Number.isFinite(n)))];
    const { rows } = await q<{ id: string }>(
      `SELECT v.id FROM videos v
        WHERE v.id = ANY($1::bigint[])
          AND EXISTS (SELECT 1 FROM m3u_items mi WHERE mi.video_id = v.id)
          AND NOT ${SQL_FONTE_ATIVA}`,
      [ids],
    );
    const alvo = new Set(rows.map((r) => Number(r.id)));
    if (!alvo.size) continue;
    for (const j of jobs) {
      const vid = Number(j.data.videoId);
      if (alvo.has(vid) && !ativos.has(vid)) await j.remove().catch(() => undefined);
    }
    for (const vid of alvo) if (!ativos.has(vid)) devolver.add(vid);
  }
  if (devolver.size) {
    const r = await q<{ id: string }>(
      `UPDATE videos SET status = 'PENDING', updated_at = now()
        WHERE id = ANY($1::bigint[]) AND status = 'DOWNLOADING' RETURNING id`,
      [[...devolver]],
    );
    logger.warn(
      { jobsRemovidos: devolver.size, devolvidos: r.rows.length },
      'fila de playlists desativadas purgada',
    );
  }
}

/**
/**
 * Vigia de jobs TRAVADOS.
 *
 * Aconteceu na prática (18/10): a chave da sessão MTProto foi invalidada e cada
 * chamada do gramJS ficou pendurada para SEMPRE. Oito jobs ficaram `active` sem
 * andar, o portão do pipeline (que conta jobs ativos) encheu e o catálogo parou
 * de receber vídeos — em silêncio, porque nada falhava.
 *
 * Cobertura em 3 camadas (todas automáticas):
 *  1. timeouts/fail-fast em toda operação MTProto (services/mtprotoSaude) —
 *     evita o travamento conhecido;
 *  2. este vigia — avisa no Telegram quando um job ativo passa do limite;
 *  3. `forcarLiberacaoJobsTravados` (services/destravarFila) — AGE no recovery
 *     devolvendo os antigos à fila, e também é uma AÇÃO BRANQUEADA do reparo IA
 *     (o Gemini pode escolher `forcar_release_jobs` no diagnóstico).
 */
const LIMITE_TRAVADO_MS = Number(process.env.WORKER_JOB_TRAVADO_MIN ?? 20) * 60_000;

async function checarJobsTravados(): Promise<void> {
  try {
    const { listarJobsTravados } = await import('../services/destravarFila.ts');
    const travados = await listarJobsTravados(LIMITE_TRAVADO_MS);
    if (!travados.length) return;
    const { avisar } = await import('../services/fonteSaude.ts');
    const texto = travados
      .slice(0, 8)
      .map((t) => `${t.tipo} job ${t.jobId} (vídeo ${t.videoId ?? '?'}) há ${t.idadeMin} min`)
      .join('\n');
    logger.warn({ travados }, 'jobs ativos há muito tempo sem terminar');
    await avisar(
      'pipeline:travado',
      `🐌 *Pipeline travado*\n\n${texto}\n\n` +
        'Se não andar sozinho em alguns minutos, a liberação automática ' +
        '(recovery) devolve esses jobs à fila. Reiniciar os workers também resolve.',
      3600,
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'vigia de jobs travados falhou');
  }
}

export async function recoverOrphanedJobs(): Promise<void> {
  // Fontes primeiro: revalida as suspensas (libera na hora se voltaram), sonda
  // os hosts da fila, decreta caídas e purga ANTES de alimentar — na ordem
  // contrária o alimentador enchia a fila com o lote morto de novo.
  await revalidarFontesDown();
  await sondarFilaDeDownload();
  const downHostas = await fontesDown();
  if (downHostas.length) await purgarJobsDeFontesBaixas(downHostas);
  await purgarJobsDeFontesDesativadas();
  await alimentarFila(downHostas);
  // CORREÇÃO AUTÁTICA (1ª camada): se a fila está saturada sem progresso e há
  // jobs `active` velhos segurando o portão, devolve-los à fila imediatamente.
  // Depois a IA (repararAgora) ainda pode escolher `forcar_release_jobs` se
  // ela julgar que é o caso — mesma ação, decisão diferente.
  await (await import('../services/destravarFila.ts')).forcarLiberacaoJobsTravados();
  const [qualquerJobVivo, dlFailed, procFailed, upFailed] = await Promise.all([
    // QUALQUER job vivo do vídeo, em qualquer fila. Antes só olhava a fila do
    // estágio mapeado pelo status, e a janela entre um job finishing e o
    // status ser atualizado deixava o recovery criar um job DUPLICADO — dois
    // PROCESS no mesmo vídeo competem pelo mesmo .mp4 e um morre com ENOENT.
    (async () => {
      const { queues } = await import('../queue/queues.ts');
      const s = new Set<number>();
      for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
        for (const j of await queues[type].getJobs(['waiting', 'active', 'delayed', 'prioritized'])) {
          if (typeof j.data.videoId === 'number') s.add(j.data.videoId);
        }
      }
      return s;
    })(),
    failedIds('DOWNLOAD'), failedIds('PROCESS'), failedIds('UPLOAD'),
  ]);
  // DOWNLOADED entra aqui: o .mp4 já está no disco mas o PROCESS nunca foi
  // enfileirado (worker caiu entre as duas etapas), então o vídeo ficaria
  // parado para sempre sem ninguém tocar nele.
  // PROCESSED entra aqui: as partes já estavam no disco sem job de UPLOAD
  // (órfão), então ocupavam gigabytes que nada liberava.
  const stuck = await q<{ id: string; slug: string; status: string; source_url: string | null; worker_host: string | null }>(
    `SELECT id, slug, status, source_url, worker_host FROM videos WHERE status IN ('DOWNLOADED','DOWNLOADING','PROCESSING','PROCESSED','UPLOADING')`,
  );
  const baixas = new Set(downHostas);

  for (const v of stuck.rows) {
    const id = Number(v.id);
    const stage = v.status as keyof typeof STAGE_TO_JOB;
    const failed = v.status === 'PROCESSING' || v.status === 'DOWNLOADED' ? procFailed : v.status === 'UPLOADING' || v.status === 'PROCESSED' ? upFailed : dlFailed;
    // qualquer job vivo (em qualquer etapa) → não mexe.
    if (qualquerJobVivo.has(id)) continue;
    // Fonte caída: o download não pode voltar para a fila, e o vídeo não pode
    // ficar preso em DOWNLOADING segurando vaga do portão — devolve a PENDING
    // (o alimentador já o exclui enquanto a fonte não responder).
    if (v.status === 'DOWNLOADING') {
      const host = hostDe(v.source_url);
      if (host && baixas.has(host)) {
        await q(
          `UPDATE videos SET status = 'PENDING', updated_at = now()
            WHERE id = $1 AND status = 'DOWNLOADING'`,
          [id],
        );
        logger.warn({ videoId: id, host }, 'vídeo de fonte caída devolvido a PENDING');
        continue;
      }
    }
    // Backoff exponencial POR VÍDEO, com teto de tentativas: sem ele, um vídeo
    // cuja origem devolve 403/5XX era reenfileirado a cada ciclo do recovery,
    // sem pausa. Isso martelava o provedor (que responde bloqueando), ocupava os
    // workers e o job nunca saía do lugar.
    const r = esperaRetry(`${v.status}:${id}`);
    if (r.acao !== 'agora') {
      if (r.acao === 'estacionar') {
        logger.warn({ videoId: id, slug: v.slug, status: v.status }, 'vídeo estacionado após tentativas repetidas');
      }
      continue;
    }
    logger.info(
      { videoId: id, slug: v.slug, status: v.status, failed: failed.has(id), esperaMs: r.esperaMs },
      'recuperando job',
    );
    await enqueue(STAGE_TO_JOB[stage], { videoId: id, ...(v.worker_host ? { worker: v.worker_host } : {}) }, 1, r.esperaMs);
  }

  await reconciliaConcluidos();
  await limparJobsFailedDeConcluidos();
  // Última linha de defesa do "os envios pararam e ninguém me contou":
  // nada concluído há 15 min com pipeline ocupado => aviso no Telegram.
  // Sessão da conta MTProto: se o Telegram invalidou a chave (ex.: a mesma
  // sessão em duas VPS), avisa o admin e marca a sessão — daí em diante as
  // operações de canal falham na hora e o job volta para a fila, em vez de
  // pendurar e segurar as vagas do pipeline (foi o que parou tudo em 18/10).
  await verificarSessaoMtproto();
  // Vigia de jobs travados: qualquer job ativo há muito tempo vira aviso.
  await checarJobsTravados();
  await checarPipelineParada();
  // Reparo automático: além de avisar, consulta a IA e aplica a correção NA HORA
  // (afrouxa o portão, destrava a ordem da série ou libera disco).
  await repararAgora();
}

/** Jobs failed de vídeos já concluídos/enfileirados são lixo: ocupam a fila à toa. */
async function limparJobsFailedDeConcluidos(): Promise<void> {
  const { queues } = await import('../queue/queues.ts');
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['failed'])) {
      const vid = j.data.videoId;
      if (typeof vid !== 'number') continue;
      const r = await q<{ status: string }>(`SELECT status FROM videos WHERE id = $1`, [vid]);
      const status = r.rows[0]?.status;
      if (status === 'COMPLETED' || status === 'FAILED') await j.remove().catch(() => undefined);
    }
  }
}

/**
 * Sweeper de disco: remove lixo que sobra quando o pipeline é interrompido
 * (crash/disco cheio) — dir de partes de vídeo já 100% no Telegram, e arquivos
 * temporários de download de vídeos que não estão mais baixando. Garante que a
 * VPS só retém o que está em uso, e nunca volta a encher o disco.
 */
/**
 * Reconcilia vídeos cujas partes JÁ estão todas no Telegram, mas que não foram
 * marcados como concluídos.
 *
 * Por que existe: o aviso de "vídeo pronto" só saía de dentro do job de UPLOAD.
 * Com partes falhando (o servidor local devolvendo 400 "can't find real file
 * path"), poucos vídeos terminavam por lá — 2 em 2 h — e o admin ficava sem
 * saber o que já tinha subido. Aqui a checagem é pelo estado do banco, então o
 * link é publicado assim que o último byte chega ao Telegram, mesmo que o job
 * tenha caído antes.
 */
async function reconciliaConcluidos(): Promise<void> {
  try {
    const { q } = await import('../db/client.ts');
    // A checagem PRECISA ser estrutural, não "todas as linhas que existem estão
    // UPLOADED". A versão antiga publicava o link de um vídeo que tinha só a
    // última parte no storage: o player pedia a parte 0 e travava (é o motivo
    // de centenas de vídeos "prontos" que não abriam). Mesma regra de
    // `jaEstaNoTelegram`: cadeia 0..N sem buraco, a última marcada e tudo
    // servível — e `bot = 'mtproto'` vale como servível (file_id fica vazio).
    const { rows } = await q<{ id: number; slug: string; title: string }>(
      `WITH cand AS (
         SELECT id, slug, title
           FROM videos
          WHERE status NOT IN ('COMPLETED','PENDING','FAILED')
       ),
       agg AS (
         SELECT tf.video_id,
                count(*)::int      AS n,
                min(tf.part_no)::int  AS mn,
                max(tf.part_no)::int  AS mx,
                COALESCE(bool_or(tf.is_last), false) AS tl,
                count(*) FILTER (WHERE tf.status = 'UPLOADED'
                                 AND (tf.file_id <> '' OR tf.bot = 'mtproto'))::int AS ok
           FROM telegram_files tf
           JOIN cand c ON c.id = tf.video_id
          GROUP BY tf.video_id
       )
       SELECT c.id, c.slug, c.title
         FROM cand c
         JOIN agg a ON a.video_id = c.id
        WHERE a.mn = 0
          AND a.n = a.mx - a.mn + 1
          AND a.n = a.ok
          AND a.tl
        LIMIT 20`,
    );
    if (!rows.length) return;
    const { config } = await import('../config/config.ts');
    const { sendTextMessage } = await import('../services/telegramApi.ts');
    for (const v of rows) {
      await q(`UPDATE videos SET status='COMPLETED', updated_at=now() WHERE id=$1`, [v.id]);
      const link = `${config.vodDomain}/v/${v.slug}.mp4`;
      const texto = `🎬 *${v.title}*\n✅ Todas as partes no Telegram\n▶️ Assistir: ${link}`;
      try {
        if (config.catalogChatId > 0) await sendTextMessage(config.catalogChatId, texto);
        await sendTextMessage(config.adminTgId, texto);
        logger.info({ videoId: v.id, slug: v.slug }, 'vídeo reconciliado e link publicado');
      } catch (e) {
        logger.warn({ videoId: v.id, err: (e as Error).message }, 'reconciliou mas não publicou o link');
      }
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'reconciliação de concluídos falhou');
  }
}

// Com o intervalo em 2 min, duas execuções podem se sobrepor (a varredura de
// 4.5k arquivos em temp/ não é instantânea). A segunda apagaria os arquivos que
// a primeira ainda está decidindo usar.
let sweepRodando = false;

async function sweepDisk(): Promise<void> {
  if (sweepRodando) return;
  sweepRodando = true;
  try {
    // Reclamação sob pressão PRIMEIRO: garante lugar para o próximo download
    // mesmo que nenhum diretório de vídeo finalizado exista para varrer.
    await liberarEspacoSobPressao();
    await sweepDiskInterno();
  } finally {
    sweepRodando = false;
  }
}

/**
 * Reclama espaço ATIVAMENTE quando o disco aperta, para que o próximo download
 * tenha lugar sem esperar o upload terminar.
 *
 * O sweeper sozinho não bastava: ele só apagava diretórios de vídeos já
 * finalizados e nunca tocava em vídeo travado em PROCESSED/UPLOADING — que é
 * exatamente o caso que travou 27 vídeos e consumiu o disco. Aqui a ordem
 * prioriza o que JÁ foi enviado (perda zero, o player usa o file_id) e só
 * depois descarta o que está parado (perde trabalho, mas libera o disco).
 *
 * Regra inviolável: nunca tocar em vídeo com job vivo, porque é o arquivo que o
 * worker está usando agora.
 */
async function liberarEspacoSobPressao(): Promise<void> {
  const { statfs } = await import('node:fs');
  const { rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { queues } = await import('../queue/queues.ts');

  const medir = async (): Promise<number> => {
    const b = await new Promise<number>((res, rej) =>
      statfs(config.downloadDir, (e: NodeJS.ErrnoException | null, s: { bavail: number; bsize: number }) =>
        e ? rej(e) : res(s.bavail * s.bsize),
      ),
    );
    return b / 1024 ** 3;
  };

  let livreGb = await medir();
  // Só age até 1.5x o piso: evita varrer o disco continuamente.
  const alvo = config.minFreeGb * 1.5;
  if (livreGb >= alvo) return;

  logger.warn({ livreGb: livreGb.toFixed(1), alvoGb: alvo.toFixed(1) }, 'disco abaixo do alvo; liberando espaço');

  const vivos = new Set<number>();
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['waiting', 'active', 'delayed'])) {
      const vid = Number(j.data.videoId);
      if (Number.isFinite(vid)) vivos.add(vid);
    }
  }

  const { rows } = await q<{ id: number; slug: string; status: string }>(
    `SELECT id, slug, status
       FROM videos
      WHERE status IN ('COMPLETED','PROCESSED','UPLOADING')
        AND updated_at < now() - interval '3 minutes'
      ORDER BY (status = 'COMPLETED') DESC, updated_at ASC
      LIMIT 200`,
  );

  for (const v of rows) {
    if (livreGb >= alvo) break;
    if (vivos.has(v.id)) continue;

    if (v.status !== 'COMPLETED') {
      // Não foi enviado: perde-se o trabalho, mas o vídeo volta a PENDING e é
      // refeito depois. Devolver a PENDING é o que impede que ele vire lixo
      // permanente ocupando o disco para sempre.
      await q(`UPDATE videos SET status = 'PENDING' WHERE id = $1`, [v.id]).catch(() => undefined);
      logger.warn({ videoId: v.id, slug: v.slug, status: v.status }, 'vídeo parado sem job; devolvido a PENDING para liberar disco');
    }

    await rm(join(config.storagePartsDir, v.slug), { recursive: true, force: true }).catch(() => undefined);
    await rm(join(config.downloadDir, `${v.slug}.mp4`), { force: true }).catch(() => undefined);

    const depois = await medir();
    logger.info(
      { videoId: v.id, slug: v.slug, status: v.status, livreAntes: livreGb.toFixed(1), livreDepois: depois.toFixed(1) },
      'espaço liberado',
    );
    livreGb = depois;
  }
}

async function sweepDiskInterno(): Promise<void> {
  const { readdir, rm, stat } = await import('node:fs/promises');
  const { basename, join } = await import('node:path');

  // Vídeos com job VIVO em qualquer etapa protegem seus arquivos: sem isto o
  // sweeper apaga o que o worker está usando no mesmo instante (corrida), e o
  // UPLOAD falha com ENOENT no scandir das partes.
  const { queues } = await import('../queue/queues.ts');
  const comJobVivo = new Set<number>();
  for (const type of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    for (const j of await queues[type].getJobs(['waiting', 'active', 'delayed', 'prioritized'])) {
      // Number() e não typeof: o Postgres devolve BIGINT como string, e um job com
      // videoId string NÃO entrava no conjunto de protegidos — o sweeper podia
      // apagar as partes de um vídeo que estava sendo enviado naquele instante.
      const vid = Number(j.data.videoId);
      if (Number.isFinite(vid)) comJobVivo.add(vid);
    }
  }
  const idDe = new Map<string, number>();
  for (const r of (await q<{ id: number; slug: string }>(
    `SELECT id, slug FROM videos`,
  )).rows) idDe.set(r.slug, r.id);
  const protegido = (slug: string): boolean => {
    const id = idDe.get(slug);
    return id !== undefined && comJobVivo.has(id);
  };

  // 1) dirs de partes de vídeos já finalizados (proxy usa fallback do Telegram)
  const inFlight = await q<{ slug: string }>(
    `SELECT slug FROM videos WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')`,
  );
  const busy = new Set(inFlight.rows.map((r) => r.slug));
  let partsRoot = config.storagePartsDir;
  for (const slug of await readdir(partsRoot).catch(() => [])) {
    if (busy.has(slug) || protegido(slug)) continue;
    const dir = join(partsRoot, slug);
    try {
      const st = await stat(dir);
      if (!st.isDirectory()) continue;
      // Rede de segurança: dir tocado há menos de 1h pode estar em uso agora.
      if (Date.now() - st.mtimeMs < 3_600_000) continue;
      const { apagarVideoDaVps } = await import('./uploadWorker.ts');
      const row = await q<{ id: number }>(`SELECT id FROM videos WHERE slug = $1`, [slug]);
      if (row.rows[0]) {
        await apagarVideoDaVps(row.rows[0].id, slug);
      } else {
        await rm(dir, { recursive: true, force: true });
        logger.info({ slug, dir }, 'sweeper: removido dir de partes órfão');
      }
    } catch {}
  }

  // 2) tmp de vídeos que não estão mais baixando (download abortado/finalizado).
  //    Só remove se o vídeo não estiver em nenhum estágio do pipeline **nem** tiver
  //    job vivo na fila: um .mp4 já baixado cujo PROCESS está waiting/delayed
  //    continua necessário, e apagá-lo quebra o PROCESS com ENOENT.
  const pipelineSlugs = new Set((await q<{ slug: string }>(
    `SELECT slug FROM videos WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')`,
  )).rows.map((r) => r.slug));
  for (const f of await readdir(config.downloadDir).catch(() => [])) {
    if (!f.endsWith('.mp4')) continue;
    const slug = basename(f, '.mp4');
    if (pipelineSlugs.has(slug) || protegido(slug)) continue;
    await rm(join(config.downloadDir, f), { force: true }).catch(() => undefined);
    logger.info({ file: f }, 'sweeper: removido tmp órfão');
  }

// 3) cache do bot-api: <bot id>/documents é o cache de streaming.
  //    NÃO removemos por idade: apagar o cache faz o getFile re-baixar a parte
  //    inteira do Telegram (dezenas de segundos) e o player trava. Limpamos
  //    apenas o mais antigo quando o cache passa de CACHE_TG_MAX_GB.
  //    O diretório é nomeado pelo id do bot (8751296477:AAG6… ), não pelo
  //    token: montar com o token fazia o readdir não achar nada e o cache
  //    crescia sem limite (chegou a 20 GB). Em vez de adivinhar a regra de
  //    nome, listamos os diretórios que têm documents/.
  const maxBytes = Number(process.env.CACHE_TG_MAX_GB ?? 8) * 1024 * 1024 * 1024;
  const entries: Array<{ p: string; size: number; mtime: number }> = [];
  let total = 0;
  for (const dir of await readdir(config.botApiDataHost, { withFileTypes: true }).catch(() => [])) {
    if (!dir.isDirectory()) continue;
    const root = join(config.botApiDataHost, dir.name, 'documents');
    for (const f of await readdir(root).catch(() => [])) {
      const p = join(root, f);
      const st = await stat(p).catch(() => null);
      if (!st?.isFile()) continue;
      entries.push({ p, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    }
  }
  if (total > maxBytes) {
    entries.sort((a, b) => a.mtime - b.mtime);
    let freed = 0;
    for (const e of entries) {
      if (total - freed <= maxBytes) break;
      await rm(e.p, { force: true }).catch(() => undefined);
      freed += e.size;
    }
    if (freed > 0) logger.info({ freedMb: Math.round(freed / 1024 / 1024) }, 'sweeper: cache do bot-api reduzido');
  }

  // 4) temp/ do bot-api: cada download/upload da API fica aqui enquanto corre e
  //    o servidor NÃO apaga ao terminar (ficou 22 GB com 4.5k arquivos) — e o
  //    abandono acontece em SEGUNDOS: um upload abortado deixa um arquivo de
  //    ~2 GB trancado lá na hora. O corte por idade (10 min) não acompanha esse
  //    ritmo e o disco oscila entre 0 e 5 GB livres, recusando os downloads do
  //    pipeline com SemEspacoError (273 episódios do Aeroporto ficaram presos
  //    assim em 29/10). O critério correto é propriedade: arquivo SEM fd aberto
  //    por qualquer processo é órfão garantido (o bot-api não reabre temp) e
  //    sai na hora. Um upload em uso tem o fd aberto e nunca é tocado.
  const fdAbertos = new Set<string>();
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const dirFd = `/proc/${pid}/fd`;
    for (const fd of await readdir(dirFd).catch(() => [])) {
      const alvo = await readlink(`${dirFd}/${fd}`).catch(() => null);
      if (alvo) fdAbertos.add(alvo);
    }
  }
  let freedTemp = 0;
  let nTemp = 0;
  for (const d of await readdir(config.botApiDataHost, { withFileTypes: true }).catch(() => [])) {
    if (!d.isDirectory()) continue;
    const tmp = join(config.botApiDataHost, d.name, 'temp');
    for (const f of await readdir(tmp).catch(() => [])) {
      const p = join(tmp, f);
      const st = await stat(p).catch(() => null);
      if (!st?.isFile()) continue;
      if (fdAbertos.has(p)) continue; // em uso por download/upload vivo
      await rm(p, { force: true }).catch(() => undefined);
      freedTemp += st.size;
      nTemp++;
    }
  }
  if (freedTemp > 0) {
    logger.info({ freedGb: +(freedTemp / 1073741824).toFixed(1), arquivos: nTemp }, 'sweeper: temp do bot-api limpo');
  }
}

// Antes de criar qualquer fila: numa maquina nova a API e o worker sobem
  // juntos pelo systemd, e se o worker consultar uma tabela antes da API criar
  // o schema ele morre com "relation does not exist". Idempotente e com lock.
  await runMigrations().catch((e: unknown) => {
    logger.error({ err: (e as Error).message }, 'worker seguiu sem confirmar o schema');
  });

  // Migra jobs legados das filas compartilhadas (`vod-process`/`vod-upload`)
  // para as filas dedicadas de cada VPS ANTES de os workers consumirem. Sem
  // isto, um job antigo ficaria na fila que ninguém mais lê. Idempotente.
  await migrarFilasPorHost().catch((e: unknown) => {
    logger.warn({ err: (e as Error).message }, 'não migrei as filas legadas por VPS');
  });

  // Rede de segurança: se um job legado aparecer DEPOIS do start (ex.: processo
  // antigo da outra VPS ainda criando jobs na janela de deploy) ou ficar órfão
  // em `active` após um restart, esta passagem o move para a fila da dona.
  // Idempotente e barata quando as filas legadas estão vazias.
  const migracaoPeriodica = setInterval(() => {
    void migrarFilasPorHost().catch((e: unknown) => {
      logger.warn({ err: (e as Error).message }, 'migração periódica de filas legadas falhou');
    });
  }, 60_000);
  migracaoPeriodica.unref();

  const workers: Worker[] = [];
if (role === 'all' || role === 'download') workers.push(startDownloadWorker(`dl-${process.pid}`));
if (role === 'all' || role === 'process') workers.push(startProcessWorker(`proc-${process.pid}`));
if (role === 'all' || role === 'upload') workers.push(startUploadWorker(`up-${process.pid}`));

// VPS COOPERATIVA (2ª máquina enviando em paralelo): só consome a fila.
//
// Alimentador, recovery, reparo automático, reconciliação e sweeper ficam em UMA
// VPS só (WORKER_RECOVERY=0 desliga aqui). Sem isso as duas:
//  - alimentariam a mesma fila ao mesmo tempo (dobrando o horizonte);
//   - mandariam o MESMO aviso duas vezes ao admin/canal;
//   - o sweeper/reparo de uma mexeria no status dos vídeos da outra via banco
//     (ex.: devolver a PENDING um vídeo que a outra está enviando agora).
// A fila em si é compartilhada (Redis) e o BullMQ garante um job por worker —
// é isso que faz "cada VPS pega um vídeo diferente" sem duplicar envio.
const recuperacaoAtiva = (process.env.WORKER_RECOVERY ?? '1') !== '0';
if (recuperacaoAtiva) {
  void Promise.race([
    recoverOrphanedJobs(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('recovery timeout 30s')), 30_000)),
  ]).catch((e: unknown) =>
    logger.error({ err: (e as Error).message }, 'recovery falhou'),
  );
  setInterval(
    () =>
      void Promise.race([
        recoverOrphanedJobs(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('recovery timeout 30s')), 30_000)),
      ]).catch((e: unknown) =>
        logger.error({ err: (e as Error).message }, 'recovery falhou'),
      ),
    60_000,
  );
}

// O SWEEPER roda nas DUAS VPS, mesmo com o recovery desligado na cooperativa.
//
// Ele só apaga arquivo LOCAL desta máquina (tmp de download, partes de vídeo
// finalizado, cache/temp do bot-api): não mexe em status no banco nem envia
// aviso, então não há a duplicação que motivou o `WORKER_RECOVERY=0`. E deixá-lo
// fora da cooperativa virava vazamento real de disco: medido 5,4 GB de cache do
// bot-api acumulados ali sem ninguém limpar, em máquina que só tem 45 GB —
// espaço que fazia falta justamente para os downloads. O gate próprio
// (SWEEPER=0) permite desligar nas duas se algum dia for preciso.
if ((process.env.SWEEPER ?? '1') !== '0') {
  // 2 min, não 5: o temp/ do bot-api enche ~1 GB por filme de 1,6 GB e o disco
  // tem folga curta. Com 5 min o pico passava de 100% e matava o bot-api.
  setInterval(() => void sweepDisk(), 120_000);
  void sweepDisk();
  if (!recuperacaoAtiva) logger.info('modo cooperativo: sweeper ATIVO (recovery/alimentador desligados)');
} else {
  logger.info('sweeper desligado por SWEEPER=0');
}

// DESTRAVAMENTO DE FILA nas DUAS VPS.
//
// O `forcarLiberacaoJobsTravados` vivia só dentro do bloco do recovery, então a
// cooperativa (WORKER_RECOVERY=0) NUNCA liberava os jobs `active` mortos dela.
// Medido em 21/10: 14 jobs `active` parados desde 03:17 segurando o portão e 19
// vídeos presos em DOWNLOADING sem job nenhum. Como a reserva de disco contava
// os `size_bytes` desses fantasmas, a reserva chegou a 65 GB numa máquina com
// 21 GB livres e NENHUM download passou — a fila parou inteira na coop enquanto
// a principal seguia. Só mexe em job do Redis local/BullMQ, não em status
// global, então é seguro nas duas.
setInterval(
  () =>
    void (async () => {
      try {
        await (await import('../services/destravarFila.ts')).forcarLiberacaoJobsTravados();
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'destravamento de fila falhou');
      }
    })(),
  120_000,
);
void (async () => {
  try {
    await (await import('../services/destravarFila.ts')).forcarLiberacaoJobsTravados();
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'destravamento de fila falhou');
  }
})();

// AUTOCORREÇÃO DO PIPELINE nas DUAS VPS.
//
// Fecha o ciclo dos estados incoerentes que já pararam a produção (21/10):
// vídeo PROCESSED sem job de UPLOAD (porque o job foi carimbado para a VPS sem
// as partes e "concluiu" sem enviar), job `completed` cujo vídeo não avançou,
// vídeo em PROCESSING/DOWNLOADED sem arquivo no disco, carimbo de dono
// divergente. Roda a cada 3 min; é idempotente e só toca Redis compartilhado +
// banco, então é seguro nas duas máquinas.
setInterval(
  () =>
    void (async () => {
      try {
        await (await import('../services/autocorrecao.ts')).corrigirPipeline();
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'autocorreção do pipeline falhou');
      }
    })(),
  180_000,
);
void (async () => {
  try {
    await (await import('../services/autocorrecao.ts')).corrigirPipeline();
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'autocorreção do pipeline falhou');
  }
})();

// RECONCILIAÇÃO DA FILA COM A CATEGORIA/ PRIORIDADE nas DUAS VPS.
//
// Sem isto a cooperativa só CONSUMIA a fila: quem enfileira é o alimentador (só
// na principal) e quem limpa o que não é da categoria era a mesma função, no
// mesmo ciclo. Resultado medido em 21/10: a prioridade era uma categoria de
// SÉRIES (`amazon_prime_video`), mas a fila prioritária tinha 60 FILMES — o
// alimentador automático repunha `legendados` e só a principal limpava, então a
// cooperativa ficava enviando filme enquanto o usuário esperava séries.
//
// A categoria efetiva é a prioridade MANUAL quando existe (é ela que o usuário
// escolheu no bot); senão a categoria atual gravada. Roda a cada 2 min com
// `forcar`, que ignora o cache de recém-reconciliado.
setInterval(
  () =>
    void (async () => {
      try {
        // A prioridade só manda na reconciliação se TIVER vídeo elegível. Se a
        // fonte dela está suspensa, usar a categoria atual (a que o alimentador
        // realmente está subindo) — senão esta rotina apagava, a cada 2 min, os
        // jobs da categoria que estava andando enquanto a prioridade esperava.
        const padroes = (await fontesDown()).map((h) => `%${h}%`);
        const man = await prioridadeAtiva();
        let cat: CategoriaFila | null = null;
        if (man) {
          const s = await situacaoCategoria(man, padroes);
          if (s.pendentes > 0 || s.emVoo > 0) cat = man;
        }
        if (!cat) cat = await lerCategoriaAtual();
        // Sem categoria ativa não há o que reconciliar; o próximo ciclo trata.
        if (cat) await reconciliarFilaComCategoria(cat, { forcar: true });
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'reconciliação periódica da fila falhou');
      }
    })(),
  120_000,
);

// O cache do streaming NÃO é aquecido: cada parte tem ~19 MB e um filme tem
// dezenas de partes — aquecer enche o disco. O CDN do Telegram resolve na hora.

logger.info({ count: workers.length, downloads: config.workersDownload }, 'workers registrados');

// Aquecimento de streaming: resolve cdn_path de todos os vídeos completados em background,
// para que a reprodução seja instantânea (sem getFile na hora). A VPS é apenas a ponte.
if (recuperacaoAtiva) {
  // iniciarAquecimento(); // DESABILITADO: causa FLOOD_WAIT no MTProto
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('encerrando workers...');
  await Promise.allSettled(workers.map((w) => w.close()));
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
async function estaPausado(): Promise<boolean> {
  try {
    const { getRedis } = await import('../queue/queues.ts');
    const r = getRedis();
    const v = await r.get('vod:pausa');
    return v === '1' || v === 'true' || v === 'sim';
  } catch {
    return false;
  }
}
