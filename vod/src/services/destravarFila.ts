/**
 * Destravamento da fila: detecta e libera jobs `active` que seguram o portão.
 *
 * POR QUE EXISTE (caso real, 18-19/10)
 * Jobs ficavam `active` para sempre (sessão MTProto morta, gramJS em loop de
 * reconexão). O portão do pipeline (`waitForPipelineSlot`) conta jobs ativos: com
 * 8 de 8 travados, NENHUM vídeo novo entrava e o catálogo parava — em silêncio.
 * Reiniciar os workers à mão destravava, mas era manual.
 *
 * AQUI (3 camadas de correção automática)
 *  1. `listarJobsTravados` — só observa (watchdog/alertas);
 *  2. `forcarLiberacaoJobsTravados` — AGE: move os ativos antigos de volta para
 *     a fila (moveToFailed + retry), liberando as vagas. Roda a cada ciclo do
 *     recovery na VPS principal;
 *  3. A mesma função vira AÇÃO BRANQUEADA do `reparoIA`: o Gemini pode escolher
 *     `forcar_release_jobs` quando o diagnóstico mostrar fila saturada sem
 *     progresso. Sem IA (sem chave/erro) o plano local decide o mesmo.
 *
 * Sempre idempotente: só mexe em jobs ativos com idade mínima, e o retry do
 * BullMQ reprocessa com o código atual (timeouts/fail-fast já no lugar).
 */
import { logger } from '../logger.ts';

export interface JobTravado {
  tipo: 'DOWNLOAD' | 'PROCESS' | 'UPLOAD';
  jobId: string;
  videoId: number | null;
  idadeMin: number;
}

/** Idade mínima para considerar um job ativo "travado".
 *
 *  Era 8 min, mas um filme de 2-3 GB baixando a ~4 MB/s leva 10-15 min de
 *  verdade: o vigia matava o ffmpeg no meio, o parcial era apagado e o vídeo
 *  recomeçava do zero, em loop. O sinal de vida real agora é o heartbeat de
 *  progresso (bytes gravados a cada 15 s); esta idade é só o piso para olhar. */
export const IDADE_MINIMA_MS = 20 * 60_000;

/** Heartbeat mais velho que isto = download realmente parado. */
const HEARTBEAT_VALIDO_MS = 3 * 60_000;

/**
 * Lista jobs `active` mais antigos que `idadeMin` em qualquer fila.
 * Só observa — usado pelo watchdog, pelo diagnóstico da IA e pelo repair.
 */
export async function listarJobsTravados(idadeMin = IDADE_MINIMA_MS): Promise<JobTravado[]> {
  const { queues } = await import('../queue/queues.ts');
  const out: JobTravado[] = [];
  const agora = Date.now();
  for (const tipo of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    let jobs;
    try {
      jobs = await queues[tipo].getJobs(['active']);
    } catch (e) {
      logger.warn({ tipo, err: (e as Error).message }, 'não consegui listar jobs ativos');
      continue;
    }
    for (const j of jobs) {
      const inicio = (j as { processedOn?: number }).processedOn ?? (j as { timestamp?: number }).timestamp ?? agora;
      const idade = agora - inicio;
      if (idade < idadeMin) continue;
      const vid = (j.data as { videoId?: unknown } | undefined)?.videoId;
      out.push({
        tipo,
        jobId: String(j.id),
        videoId: typeof vid === 'number' ? vid : null,
        idadeMin: Math.floor(idade / 60_000),
      });
    }
  }
  return out;
}

/**
 * Força a liberação de jobs ativos muito antigos: `moveToFailed` com motivo de
 * "forçado" faz o BullMQ reprocessá-los (retry), e o worker novo já tem os
 * timeouts — então eles falham rápido/deferem em vez de segurar vaga.
 *
 * Só age quando faz sentido: (a) passou a idade mínima e (b) a fila está
 * saturada OU não há progresso há alguns minutos. Devolve quantos liberou.
 */
export async function forcarLiberacaoJobsTravados(
  opts: { idadeMinMs?: number; forcar?: boolean } = {},
): Promise<{ liberados: number; motivos: string[] }> {
  const idadeMinMs = opts.idadeMinMs ?? IDADE_MINIMA_MS;
  try {
    const { queues } = await import('../queue/queues.ts');
    const { config } = await import('../config/config.ts');
    const { q } = await import('../db/client.ts');
    const { avisar } = await import('./fonteSaude.ts');

    const maxInFlight = config.maxInFlightVideos || 8;
    const dlActive = await queues.DOWNLOAD.getActiveCount();

    if (!opts.forcar) {
      // Só age quando há pressão real: portão saturado ou quase.
      const saturado = dlActive >= Math.max(4, Math.floor(maxInFlight * 0.6));
      if (!saturado) return { liberados: 0, motivos: [] };

      const ultCompl = await q<{ ultima: Date | null }>(
        `SELECT max(updated_at) AS ultima FROM videos WHERE status = 'COMPLETED'`,
      );
      const ultima = ultCompl.rows[0]?.ultima
        ? new Date(ultCompl.rows[0].ultima).getTime()
        : Date.now() - 10 * 60_000;
      const semProgressoMin = (Date.now() - ultima) / 60_000;
      // Saturado E sem progresso por 3 min, ou portão totalmente cheio.
      if (semProgressoMin < 3 && dlActive < maxInFlight) return { liberados: 0, motivos: [] };
    }

    const jobs = await queues.DOWNLOAD.getJobs(['active']);
    const agora = Date.now();
    let liberados = 0;
    const motivos: string[] = [];
    for (const j of jobs) {
      const inicio = (j as { processedOn?: number }).processedOn ?? (j as { timestamp?: number }).timestamp ?? agora;
      const idadeMin = (agora - inicio) / 60_000;
      if (idadeMin * 60_000 < idadeMinMs) continue;

      // Se o worker está batendo o heartbeat (arquivo crescendo), NÃO é travado:
      // é só um arquivo grande. Matá-lo apagava o parcial e recomeçava do zero.
      const prog = j.progress as { at?: unknown } | null | undefined;
      const batida = prog && typeof prog === 'object' ? Number(prog.at) : 0;
      if (Number.isFinite(batida) && batida > 0 && agora - batida < HEARTBEAT_VALIDO_MS) {
        continue;
      }

      try {
        await j.moveToFailed(new Error('forçado: job ativo muito antigo segurando o pipeline'), j.token as string);
        liberados++;
        motivos.push(`${j.id} (${Math.floor(idadeMin)} min)`);
        logger.warn(
          { jobId: j.id, videoId: (j.data as { videoId?: number })?.videoId, idadeMin: Math.floor(idadeMin) },
          'forçando liberação de job ativo travado',
        );
      } catch (e) {
        logger.warn({ err: (e as Error).message, jobId: j.id }, 'não consegui forçar liberação do job ativo');
      }
    }

    if (liberados > 0) {
      await avisar(
        'pipeline:forced-release',
        `🔧 *Liberação automática da fila*\n\n` +
          `${liberados} job(s) de download ativos há >${Math.floor(idadeMinMs / 60_000)} min ` +
          `(ativos=${dlActive}/${maxInFlight}) foram devolvidos à fila.\n\n` +
          `${motivos.slice(0, 6).join('\n')}\n\n` +
          `Reprocessados com os timeouts/fail-fast atuais.`,
        900,
      );
    }
    return { liberados, motivos };
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'falha na liberação automática de jobs travados');
    return { liberados: 0, motivos: [] };
  }
}
