/**
 * Reparo automático do pipeline ("os vídeos pararam de chegar ao storage").
 *
 * Contexto real que motivou este módulo: a série 623 (Rosario Tijeras México)
 * travou o pipeline inteiro num DEADLOCK circular —
 *
 *   - 27 episódios já PROCESSED (partes no disco, 17 GB) esperando a vez no
 *     portão de ORDEM das séries;
 *   - o portão exige que TODOS os episódios anteriores estejam COMPLETED;
 *   - os episódios 14–18 estavam PENDING e não baixavam porque
 *     `waitForPipelineSlot` só libera download com `PROCESSED <= MAX_WAITING_UPLOAD`
 *     (27 > 3) e `ativos < MAX_IN_FLIGHT_VIDEOS`;
 *   - nada subia => nada liberava disco => nada baixava. Fila entupida.
 *
 * A checagem antiga (`checarPipelineParada`) apenas AVISAVA no Telegram. Aqui
 * a IA (Gemini) é consultada com o diagnóstico e a correção é aplicada NA HORA,
 * sempre a partir de uma lista branca de ações idempotentes e seguras.
 *
 * Sem GEMINI_API_KEY (ou em erro) cai num plano determinístico — o reparo nunca
 * depende da IA para funcionar, só a usa para escolher melhor o caminho.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Redis from 'ioredis';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { chamar } from './gemini.ts';
import { sessaoMorta } from './mtprotoSaude.ts';

const execFileP = promisify(execFile);

/** Ações de reparo permitidas. Tudo fora desta lista é ignorado. */
export type AcaoReparo =
  | { acao: 'liberar_downloads'; minutos: number; motivo: string }
  | { acao: 'destravar_serie'; minutos: number; motivo: string }
  | { acao: 'liberar_disco'; motivo: string }
  | { acao: 'forcar_release_jobs'; motivo: string }
  | { acao: 'nada'; motivo: string };

export interface DiagnosticoReparo {
  /** Minutos desde o último vídeo COMPLETED. */
  minutosSemConcluir: number;
  /** Contagem de vídeos por status. */
  porStatus: Record<string, number>;
  /** Contagens reais das filas BullMQ (Redis). */
  filas: Record<string, number>;
  /** Espaço livre em GB no disco de download. */
  discoLivreGb: number;
  /** Limites atuais do portão do pipeline. */
  limites: { maxInFlightVideos: number; maxWaitingUpload: number; minFreeGb: number };
  /** Episódios mais antigos não-concluídos de séries já bloqueadas no portão. */
  seriesTravadas: { seriesId: number; videoId: number; status: string }[];
  /** Jobs `active` há mais de 8 min (seguram as vagas do portão). */
  jobsTravados: { tipo: string; jobId: string; videoId: number | null; idadeMin: number }[];
  /** Motivo pelo qual a sessão MTProto está fora do ar (null = saudável). */
  sessaoMorta: string | null;
}

/* ───────────────────────── portão de DOWNLOADS ───────────────────────────── */

// Folga temporária concedida pelo reparo: soma ao limite do portão para deixar
// o download do episódio que destrava a série acontecer mesmo com o backlog.
let folgaAte = 0;
let folgaExtra = 0;

/** Folga atual do portão (0 quando não há reparo ativo). */
export function folgaWaiting(): number {
  return Date.now() < folgaAte ? folgaExtra : 0;
}

/** Libera o portão de downloads por N minutos (com folga sobre os limites). */
export function liberarDownloads(minutos: number, folga = 30): void {
  folgaAte = Date.now() + minutos * 60_000;
  folgaExtra = Math.max(folgaExtra, folga);
  logger.warn({ minutos, folga }, 'reparo: portão de downloads liberado temporariamente');
}

/* ──────────────────────── portão de ORDEM das séries ─────────────────────── */

// Séries cujo portão de ordem foi temporariamente ignorado (o episódio anterior
// não tem como concluir: fonte morta/estacionada). Guarda o instante-limite.
//
// O registro é NO REDIS, não só em memória. Com o Map só (o comportamento
// antigo), o `destravarSerie` aplicado pelo reparo da PRINCIPAL não viaja para a
// COOPERATIVA nem sobrevive a restart — medido em produção: a série 623 ficava
// destravada por 30 min na principal enquanto a coop seguia segurando 20 uploads
// na fila, e o disco enchi de parte parada esperando ordem. O Map fica como
// reserva caso o Redis não responda (a regra do sistema é: erro de infra nunca
// pode travar o pipeline).
const seriesLiberadas = new Map<number, number>();
const CHAVE_SERIE = (seriesId: number) => `serie:liberada:${seriesId}`;

let cliSerie: Redis | null = null;
function redisSerie(): Redis | null {
  try {
    if (!cliSerie) {
      // enableOfflineQueue: o cliente é criado sob demanda e o comando precisava
      // ser ENVIADO antes de a conexão existir — com a fila desligada o `set` falhava
      // em silêncio e o destravamento morria só no Map local (medido: a chave
      // 'serie:liberada:623' ficava inexistente no Redis e a outra VPS seguia
      // segurando os uploads).
      cliSerie = new Redis(config.redisUrl, {
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        enableOfflineQueue: true,
      });
      cliSerie.on('error', () => undefined);
    }
    return cliSerie;
  } catch {
    return null;
  }
}

/** Esta série está com a ordem destravada agora? */
export async function serieLiberada(seriesId: number): Promise<boolean> {
  if (!Number.isFinite(seriesId) || seriesId <= 0) return false;
  const ate = seriesLiberadas.get(seriesId) ?? 0;
  if (Date.now() < ate) return true;
  const cli = redisSerie();
  if (!cli) return false;
  try {
    return (await cli.exists(CHAVE_SERIE(seriesId))) === 1;
  } catch {
    return false;
  }
}

/** Destrava a ordem de UMA série por N minutos (visível para as duas VPS). */
export async function destravarSerie(seriesId: number, minutos: number): Promise<void> {
  seriesLiberadas.set(seriesId, Date.now() + minutos * 60_000);
  const cli = redisSerie();
  if (cli) {
    try {
      await cli.set(CHAVE_SERIE(seriesId), '1', 'EX', Math.max(60, Math.round(minutos * 60)));
    } catch {
      /* memória local ainda vale */
    }
  }
  logger.warn({ seriesId, minutos }, 'reparo: ordem da série destravada temporariamente');
}

/* ───────────────────────────── diagnóstico ───────────────────────────────── */

async function freeGb(): Promise<number> {
  const { statfs } = await import('node:fs');
  const st = await new Promise<number>((resolve, reject) =>
    statfs(config.downloadDir, (err: NodeJS.ErrnoException | null, s: { bavail: number; bsize: number }) =>
      err ? reject(err) : resolve(s.bavail * s.bsize),
    ),
  );
  return st / 1024 ** 3;
}

/**
 * Monta o retrato do pipeline parado. É este objeto que vai para a IA: ela
 * decide a ação lendo números reais, não um texto solto.
 */
export async function diagnosticar(): Promise<DiagnosticoReparo> {
  const { q } = await import('../db/client.ts');
  const { queues } = await import('../queue/queues.ts');

  const st = await q<{ status: string; n: string }>(
    `SELECT status, count(*) n FROM videos GROUP BY 1`,
  );
  const porStatus: Record<string, number> = {};
  for (const r of st.rows) porStatus[r.status] = Number(r.n);

  const ult = await q<{ ultima: Date | null }>(
    `SELECT max(updated_at) AS ultima FROM videos WHERE status = 'COMPLETED'`,
  );
  const ultima = ult.rows[0]?.ultima ?? null;
  const minutosSemConcluir = ultima
    ? (Date.now() - new Date(ultima).getTime()) / 60_000
    : Number.POSITIVE_INFINITY;

  const filas: Record<string, number> = {};
  for (const nome of ['DOWNLOAD', 'PROCESS', 'UPLOAD'] as const) {
    const c = await queues[nome].getJobCounts('waiting', 'active', 'delayed', 'prioritized');
    filas[nome] = Number(c.waiting) + Number(c.active) + Number(c.delayed) + Number(c.prioritized);
    filas[`${nome}_delayed`] = Number(c.delayed);
    filas[`${nome}_active`] = Number(c.active);
  }

  // Séries já bloqueadas no portão de ordem: existe episódio PRONTO para subir
  // (PROCESSED/UPLOADING — já ocupa disco e está parado) mas o episódio mais
  // antigo dessa série (na ordem temporada→episódio) ainda não está COMPLETED.
  // São exatamente as séries que valem destravar. PENDING NÃO entra em "prontos":
  // ele ainda vai baixar, então não é bloqueio de upload.
  const trav = await q<{ series_id: string; id: string; status: string }>(`
    WITH prontos AS (
      SELECT DISTINCT se.series_id
        FROM videos v
        JOIN episodes e ON e.video_id = v.id
        JOIN seasons  se ON se.id = e.season_id
       WHERE v.status IN ('PROCESSED','UPLOADING')
    ), faltando AS (
      SELECT se.series_id, v.id, v.status,
             row_number() OVER (PARTITION BY se.series_id ORDER BY se.number, e.number) rn
        FROM videos v
        JOIN episodes e ON e.video_id = v.id
        JOIN seasons  se ON se.id = e.season_id
       WHERE se.series_id IN (SELECT series_id FROM prontos)
         AND v.status <> 'COMPLETED'
    )
    SELECT series_id, id, status FROM faltando WHERE rn = 1 ORDER BY series_id LIMIT 20`);

  return {
    minutosSemConcluir: Math.round(minutosSemConcluir),
    porStatus,
    filas,
    discoLivreGb: Number((await freeGb()).toFixed(1)),
    limites: {
      maxInFlightVideos: config.maxInFlightVideos,
      maxWaitingUpload: config.maxWaitingUpload,
      minFreeGb: config.minFreeGb,
    },
    seriesTravadas: trav.rows.map((r) => ({
      seriesId: Number(r.series_id),
      videoId: Number(r.id),
      status: r.status,
    })),
    jobsTravados: await (await import('./destravarFila.ts')).listarJobsTravados(),
    sessaoMorta: sessaoMorta(),
  };
}

/** Há trabalho parado que justifica reparo? (evita reparar sistema ocioso) */
function valeReparar(d: DiagnosticoReparo): boolean {
  const emAndamento =
    (d.porStatus.PROCESSED ?? 0) +
    (d.porStatus.UPLOADING ?? 0) +
    (d.porStatus.PROCESSING ?? 0) +
    (d.porStatus.DOWNLOADING ?? 0) +
    (d.porStatus.DOWNLOADED ?? 0);
  if (emAndamento === 0) return false;
  // Gatilho 0 — FILA SATURADA SEM PROGRESSO: o portão conta jobs `active`; se
  // há vários ativos há mais de 8 min e mesmo assim nada conclui, as vagas
  // estão todas presas. É o caso "os vídeos não sobem" da madrugada de 19/10.
  const saturado = (d.filas.DOWNLOAD_active ?? 0) >= d.limites.maxInFlightVideos;
  if (saturado && d.jobsTravados.length > 0 && d.minutosSemConcluir >= 3) return true;
  // Gatilho 1 — uploads PRONTOS e parados: há vídeo PROCESSED para subir, nada
  // ativo na fila de upload e jobs só re-avaliando o portão de ordem. Este é o
  // deadlock clássico e não pode esperar 15 min (cada re-avaliação é 30 s).
  const uploadTravado =
    (d.porStatus.PROCESSED ?? 0) > 0 &&
    (d.filas.UPLOAD_active ?? 0) === 0 &&
    (d.filas.UPLOAD_delayed ?? 0) > 0;
  if (uploadTravado && d.minutosSemConcluir >= 5) return true;
  // Gatilho 2 — rede de segurança ampla: nada conclui há 15 min com trabalho vivo.
  return d.minutosSemConcluir >= 15;
}

/* ───────────────────────────── decisão (IA) ──────────────────────────────── */

const SISTEMA =
  'Você é o supervisor de um pipeline de vídeo. Recebe um diagnóstico em JSON e ' +
  'escolhe UMA ação de reparo da lista branca para destravar a fila. Responda só JSON.';

/**
 * Consulta o Gemini para escolher a correção. Devolve null se a IA não puder
 * ajudar (sem chave/erro/timeout) — o chamador cai no plano determinístico.
 */
export async function decidirComIA(d: DiagnosticoReparo): Promise<AcaoReparo | null> {
  const menu = [
    'liberar_downloads: afrouxa o portão de downloads por N minutos para o episódio que destrava a série poder baixar (use quando há muitos PROCESSED esperando upload e downloads bloqueados).',
    'destravar_serie: ignora o portão de ORDEM de uma série por N minutos, deixando episódios prontos subirem mesmo com um anterior que nunca conclui (use quando o episódio anterior está preso em fonte morta/estacionada).',
    'liberar_disco: apaga logs do sistema e faz vacuum do journal para liberar espaço (use quando o disco está quase cheio e isso bloqueia os downloads).',
    'forcar_release_jobs: devolve à fila jobs de download ativos há mais de 8 min que estão segurando as vagas do portão (use quando jobsTravados não está vazio e a fila DOWNLOAD_active está saturada sem progresso).',
    'nada: o pipeline está saudável ou o bloqueio não é destravável com estas ações.',
  ].join('\n');
  const prompt =
    `Diagnóstico do pipeline:\n${JSON.stringify(d, null, 2)}\n\n` +
    `Ações disponíveis:\n${menu}\n\n` +
    'Responda APENAS com JSON no formato ' +
    '{"acao":"<nome>","minutos":<número>,"motivo":"<curto>"}. ' +
    'Se nada for aplicável, use {"acao":"nada","motivo":"..."}.';
  try {
    const texto = await chamar(prompt, SISTEMA);
    if (!texto) return null;
    const m = texto.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]) as { acao?: string; minutos?: number; motivo?: string };
    const motivo = typeof j.motivo === 'string' ? j.motivo : 'decisão da IA';
    const minutos = Math.min(Math.max(Number(j.minutos) || 30, 5), 120);
    switch (j.acao) {
      case 'liberar_downloads':
        return { acao: 'liberar_downloads', minutos, motivo };
      case 'destravar_serie':
        return { acao: 'destravar_serie', minutos, motivo };
      case 'liberar_disco':
        return { acao: 'liberar_disco', motivo };
      case 'forcar_release_jobs':
        return { acao: 'forcar_release_jobs', motivo };
      case 'nada':
        return { acao: 'nada', motivo };
      default:
        return null;
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'decisão de reparo pela IA falhou');
    return null;
  }
}

/**
 * Plano determinístico (sem IA). Cobre os dois deadlocks conhecidos:
 * backlog de PROCESSED travando downloads e episódio anterior impossível.
 */
export function decidirLocal(d: DiagnosticoReparo): AcaoReparo {
  const processed = (d.porStatus.PROCESSED ?? 0) + (d.porStatus.UPLOADING ?? 0);
  const travadas = d.seriesTravadas.filter((t) => t.status === 'PENDING' || t.status === 'DOWNLOADING');
  // FILA SATURADA com jobs ativos velhos: o portão está cheio porque os jobs
  // não morrem. Devolvê-los à fila é a ação imediata — os outros reparos não
  // resolvem se ninguém libera a vaga.
  const saturado = (d.filas.DOWNLOAD_active ?? 0) >= d.limites.maxInFlightVideos;
  if (saturado && d.jobsTravados.length > 0 && d.minutosSemConcluir >= 3) {
    return {
      acao: 'forcar_release_jobs',
      motivo: `${d.jobsTravados.length} job(s) ativo(s) há >8 min com a fila saturada (${d.filas.DOWNLOAD_active}/${d.limites.maxInFlightVideos})`,
    };
  }
  // Episódio mais antigo de série bloqueada está PENDING e não baixa: liberar o
  // download é o caminho que preserva a ORDEM da série (ele baixa, sobe, e o
  // portão abre sozinho para os prontos).
  if (travadas.length && processed > d.limites.maxWaitingUpload) {
    return {
      acao: 'liberar_downloads',
      minutos: 30,
      motivo: `backlog de ${processed} PROCESSED bloqueando o download de ${travadas.length} episódio(s) que destravam séries`,
    };
  }
  if (d.discoLivreGb < d.limites.minFreeGb + 2) {
    return { acao: 'liberar_disco', motivo: `disco com ${d.discoLivreGb}GB livres (mínimo ${d.limites.minFreeGb}GB)` };
  }
  if (travadas.length) {
    return {
      acao: 'destravar_serie',
      minutos: 30,
      motivo: `${travadas.length} série(s) com episódio anterior impossível de concluir`,
    };
  }
  return { acao: 'nada', motivo: 'sem bloqueio destravável pelas ações disponíveis' };
}

/* ─────────────────────────────── aplicar ─────────────────────────────────── */

/** Reenfileira com prioridade máxima os episódios que destravam as séries. */
async function impulsionarTravadas(d: DiagnosticoReparo): Promise<number> {
  const { enqueue } = await import('../queue/queues.ts');
  const alvos = d.seriesTravadas.filter((t) => t.status === 'PENDING' || t.status === 'DOWNLOADING');
  for (const t of alvos) await enqueue('DOWNLOAD', { videoId: t.videoId }, 1, 0);
  return alvos.length;
}

/** Apaga logs grandes e faz vacuum do journal (ganho típico de vários GB). */
async function liberarDisco(): Promise<void> {
  await execFileP('bash', [
    '-c',
    'truncate -s 0 /var/log/syslog /var/log/syslog.1 /var/log/auth.log /var/log/auth.log.1 /var/log/btmp /var/log/kern.log /var/log/ufw.log 2>/dev/null; journalctl --vacuum-size=200M >/dev/null 2>&1; true',
  ]).catch(() => undefined);
}

/**
 * Executa o reparo: diagnostica, pergunta à IA (com plano local de reserva) e
 * aplica na hora. Devolve a ação aplicada, ou null se nada foi necessário.
 */
export async function repararAgora(forcar = false): Promise<AcaoReparo | null> {
  const d = await diagnosticar();
  if (!forcar && !valeReparar(d)) return null;

  const acaoIA = await decidirComIA(d);
  let acao = acaoIA ?? decidirLocal(d);
  // Rede de segurança: a IA pode ser conservadora e dizer "nada" enquanto o
  // plano local enxerga um bloqueio concreto (backlog/disco). Nunca deixar o
  // deadlock seguir só porque o modelo hesitou.
  if (acao.acao === 'nada') {
    const local = decidirLocal(d);
    if (local.acao !== 'nada') acao = local;
  }
  if (acao.acao === 'nada') {
    logger.info({ motivo: acao.motivo, d }, 'reparo: nada a fazer');
    return acao;
  }

  let extra = '';
  if (acao.acao === 'liberar_downloads') {
    liberarDownloads(acao.minutos);
    const n = await impulsionarTravadas(d);
    extra = `${n} episódio(s) destravadores reenfileirados`;
  } else if (acao.acao === 'destravar_serie') {
    for (const t of d.seriesTravadas) await destravarSerie(t.seriesId, acao.minutos);
    extra = `${d.seriesTravadas.length} série(s) destravada(s)`;
  } else if (acao.acao === 'liberar_disco') {
    await liberarDisco();
    extra = `disco antes: ${d.discoLivreGb}GB`;
  } else if (acao.acao === 'forcar_release_jobs') {
    const { forcarLiberacaoJobsTravados } = await import('./destravarFila.ts');
    const r = await forcarLiberacaoJobsTravados({ forcar: true });
    extra = `${r.liberados} job(s) devolvido(s) à fila`;
  }

  logger.warn(
    { acao: acao.acao, motivo: acao.motivo, minutosSemConcluir: d.minutosSemConcluir, extra },
    'reparo automático aplicado no pipeline',
  );
  await avisarTelegram(d, acao, extra);
  return acao;
}

async function avisarTelegram(d: DiagnosticoReparo, acao: AcaoReparo, extra: string): Promise<void> {
  try {
    const { avisar } = await import('./fonteSaude.ts');
    const texto =
      `🔧 *Reparo automático aplicado*\n\n` +
      `Ação: \`${acao.acao}\`\n` +
      `Motivo: ${acao.motivo}\n` +
      (extra ? `${extra}\n` : '') +
      `\nSem concluir: ${d.minutosSemConcluir} min\n` +
      `PROCESSED: ${d.porStatus.PROCESSED ?? 0} | disco livre: ${d.discoLivreGb}GB`;
    // Cooldown de 5 min: o recovery roda a cada ciclo; não spammar o admin.
    await avisar('reparo-ia', texto, 300);
  } catch {
    /* aviso é acessório: nunca deixa o reparo falhar por causa dele */
  }
}
