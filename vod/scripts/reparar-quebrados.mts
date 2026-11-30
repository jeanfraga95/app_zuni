/**
 * Corrige os vídeos marcados COMPLETED cujo conjunto de partes no Telegram está
 * INCOMPLETO — falta a parte 0, tem buraco no meio ou não tem a última marcada.
 * O player trava nesses porque pede a parte 0 (que carrega o moov) e ela não
 * existe. Ver a causa raiz em `jaEstaNoTelegram` (downloadWorker.ts).
 *
 * Estratégia: rebaixar para PENDING e reenfileirar o DOWNLOAD. As partes que já
 * existem e BATEREM de tamanho com o novo corte são reaproveitadas (o upload só
 * reenvia o que falta); as que não baterem são descartadas pelo uploadWorker.
 * O `jaEstaNoTelegram` corrigido deixa o download acontecer; a guarda final do
 * uploadWorker só marca COMPLETED quando o conjunto estiver íntegro de verdade.
 *
 * Uso:
 *   npx tsx scripts/reparar-quebrados.mts                     # dry-run (relata)
 *   npx tsx scripts/reparar-quebrados.mts --host=prof33.site   # só um host
 *   npx tsx scripts/reparar-quebrados.mts --limit=20 --aplicar
 *   npx tsx scripts/reparar-quebrados.mts --aplicar            # todos
 *   npx tsx scripts/reparar-quebrados.mts --aplicar --limpar-fila
 *       além de enfileirar, tira da fila o que não é reparo (dá a frente da
 *       fila aos alvos) e carimba os jobs de alvo que já existiam
 */
import { q, pool } from '../src/db/client.ts';
import { enqueue, trackJob, queues, PRIORIDADE_REPARO } from '../src/queue/queues.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const APLICAR = process.argv.includes('--aplicar');
const LIMPAR = process.argv.includes('--limpar-fila');

function opcao(nome: string): string | undefined {
  const p = `--${nome}=`;
  const achado = process.argv.find((a) => a.startsWith(p));
  return achado ? achado.slice(p.length) : undefined;
}

interface Quebrado {
  id: number;
  slug: string;
  host: string;
  itens: number;
}

async function main(): Promise<void> {
  const hostFiltro = opcao('host');
  const limite = Number(opcao('limit') ?? '0') || 0;

  // Não é mais só COMPLETED: o que importa é o CONJUNTO estar incompleto.
  // Vídeo que ficou PENDING no meio do caminho (job apagado pela reconciliação
  // de categoria, VPS reiniciada) também precisa ser reenfileirado — senão ele
  // só reaparece aqui quando volta a COMPLETED quebrado. Exclui quem está em
  // DOWNLOADING/PROCESSING/PROCESSED/UPLOADING: para quem está trabalhando,
  // conjunto incompleto é o estado NORMAL do meio do caminho.
  const { rows } = await q<{ id: string; slug: string; host: string; itens: string }>(
    `WITH agg AS (
        SELECT video_id,
               count(*)::int           AS n,
               min(part_no)::int       AS mn,
               max(part_no)::int       AS mx,
               COALESCE(bool_or(is_last), false) AS tl
          FROM telegram_files
         GROUP BY video_id
     )
     SELECT v.id, v.slug,
            split_part(regexp_replace(v.source_url, '^https?://', ''), '/', 1) AS host,
            (SELECT count(*) FROM m3u_items mi WHERE mi.video_id = v.id)::int AS itens
       FROM videos v
       LEFT JOIN agg a ON a.video_id = v.id
      WHERE v.status IN ('COMPLETED','PENDING','DOWNLOADED')
        AND v.source_url LIKE 'http%'
        AND (
          -- pronto mas sem nada no storage: quebra total
          (COALESCE(a.n, 0) = 0 AND v.status = 'COMPLETED')
          -- tem partes, mas o conjunto não é uma cadeia 0..N com a última marcada
          OR COALESCE(a.n, 0) > 0
         AND (a.mn IS DISTINCT FROM 0 OR a.n <> a.mx - a.mn + 1 OR a.tl IS NOT TRUE)
        )
      ORDER BY v.id`,
  );

  const quebrados: Quebrado[] = rows.map((r) => ({ id: Number(r.id), slug: r.slug, host: r.host, itens: Number(r.itens) }));

  const porHost = new Map<string, { total: number; comAlt: number }>();
  for (const v of quebrados) {
    const e = porHost.get(v.host) ?? { total: 0, comAlt: 0 };
    e.total++;
    if (v.itens > 1) e.comAlt++;
    porHost.set(v.host, e);
  }
  console.log(`[reparar] ${quebrados.length} vídeos com conjunto de partes incompleto`);
  console.log('[reparar] por host (total / com alternativa M3U):');
  for (const [h, e] of [...porHost.entries()].sort((a, b) => b[1].total - a[1].total)) {
    console.log(`  ${h.padEnd(24)} ${String(e.total).padStart(4)}  ${e.comAlt}`);
  }

  const filtrados = hostFiltro ? quebrados.filter((v) => v.host.startsWith(hostFiltro)) : quebrados;
  const selecionados = limite ? filtrados.slice(0, limite) : filtrados;

  console.log(`[reparar] selecionados para reparo: ${selecionados.length}`);
  for (const v of selecionados.slice(0, 20)) console.log(`  - ${v.slug}  #${v.id}  ${v.host}`);
  if (selecionados.length > 20) console.log(`  ... e mais ${selecionados.length - 20}`);

  // Persiste a lista de alvos. Sem isto não dá para medir o progresso: os
  // vídeos mudam de status e somem da consulta que os selecionou, e a única
  // forma de saber quantos reparos andaram é reler este arquivo.
  await writeFile(join(import.meta.dirname, '..', 'data', 'reparo-alvos.txt'), selecionados.map((v) => `${v.id}|${v.slug}|${v.host}`).join('\n') + '\n');

  if (!APLICAR) {
    console.log('[reparar] dry-run — rode com --aplicar para rebaixar e enfileirar');
    await pool.end();
    // As conexões Redis da fila seguram o processo vivo: sem isto o script
    // nunca sai e quem chama (timeout) o mata com 124.
    process.exit(0);
  }

  let enfileirados = 0;
  for (const v of selecionados) {
    // Só rebaixa quem ainda está num estado parado (evita corrida com um download
    // que começou nesse meio-tempo) e zera contadores para o download não herdar
    // tentativas antigas.
    const r = await q(
      `UPDATE videos
          SET status = 'PENDING', attempts = 0, error = NULL, worker_host = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('COMPLETED','PENDING','DOWNLOADED')`,
      [v.id],
    );
    if (!r.rowCount) continue;
    // `origem: 'reparo'` marca o job para a reconciliação de categoria NÃO
    // apagá-lo. Ela roda a cada restart do worker e tira da fila tudo que não
    // pertence à categoria atual — na primeira tentativa os 573 jobs de reparo
    // sumiram assim (log "fila de download reconciliada com a categoria atual",
    // 00:47) e os vídeos ficaram PENDING sem job nenhum, órfãos para sempre.
    // Prioridade BAIXA (PRIORIDADE_REPARO): o reparo cede a vez para a categoria
    // priorizada — ver o comentário da constante em queue/queues.ts.
    await enqueue('DOWNLOAD', { videoId: v.id, origem: 'reparo' }, PRIORIDADE_REPARO);
    // O `enqueue` deduplica: se o vídeo JÁ tinha job (o alimentador encheu antes),
    // ele devolve o job antigo SEM a bandeira e SEM a prioridade nova. Carimba a
    // bandeira e rebaixa a prioridade aqui, senão a proteção acima não pega (o
    // próximo ciclo de categoria apaga o mesmo) e o reparo fura a fila pelo
    // resto da vida.
    const job = await queues.DOWNLOAD.getJob(`DOWNLOAD--${v.id}`);
    if (job) {
      const d = job.data as { origem?: string };
      if (d.origem !== 'reparo') await job.updateData({ ...d, origem: 'reparo' }).catch(() => undefined);
      await job.changePriority({ priority: PRIORIDADE_REPARO }).catch(() => undefined);
    }
    await trackJob('DOWNLOAD', v.id);
    console.log(`[reparar] enfileirado #${v.id} ${v.slug}`);
    enfileirados++;
  }
  console.log(`[reparar] ${enfileirados} vídeos rebaixados para PENDING e reenfileirados`);

  if (LIMPAR) await limparFilaAlemDoReparo(new Set(selecionados.map((v) => Number(v.id))));

  await pool.end();
  process.exit(0);
}

/**
 * Tira da fila de DOWNLOAD tudo que NÃO é do reparo e carimba `origem: 'reparo'`
 * nos jobs dos alvos.
 *
 * Por quê: a fila é FIFO dentro da mesma prioridade, e o alimentador mantém
 * centenas de jobs da categoria atual na frente — os 574 reparos entravam por
 * último e só começariam muito depois (com a fila saturada de fonte morta, isso
 * virava dias). Apagar o que não é reparo devolve a fila para os alvos: nada se
 * perde, porque o que sai continua PENDING e o alimentador reenfileira a
 * categoria dele sozinho — e como esses jobs seriam novos, entram POR TRÁS dos
 * reparos, que já estavam lá.
 */
async function limparFilaAlemDoReparo(alvos: Set<number>): Promise<void> {
  let removidos = 0;
  let carimbados = 0;
  for (const estado of ['prioritized', 'waiting', 'delayed'] as const) {
    for (const j of await queues.DOWNLOAD.getJobs([estado])) {
      const vid = Number(j.data?.videoId);
      if (!Number.isFinite(vid)) continue;
      if (alvos.has(vid)) {
        if (j.data.origem !== 'reparo') {
          await j.updateData({ ...j.data, origem: 'reparo' }).catch(() => undefined);
          carimbados++;
        }
        continue;
      }
      await j.remove().catch(() => undefined);
      removidos++;
    }
  }
  console.log(`[reparar] fila limpa: ${removidos} jobs alheios saíram, ${carimbados} alvos carimbados`);
}

main().catch((e) => {
  console.error('[reparar] erro:', e);
  return pool.end().then(() => process.exit(1));
});
