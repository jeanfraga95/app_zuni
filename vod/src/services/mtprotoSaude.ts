/**
 * Saúde da sessão MTProto (conta de usuário) e TIMEOT em toda operação.
 *
 * POR QUE EXISTE (caso real, 18-19/10)
 * A mesma sessão MTProto foi copiada para a segunda VPS. O Telegram aceita uma
 * chave só uma vez: ao ver a mesma chave em duas máquinas devolve
 * `AUTH_KEY_DUPLICATED` e invalida a chave. Sem timeout, o gramJS entra em loop
 * de reconexão e cada `invoke` fica pendurado PARA SEMPRE — o job do vídeo
 * continua "active" na fila BullMQ, o portão do pipeline (`waitForPipelineSlot`
 * conta jobs ativos) fica 100% ocupado por 8 jobs que nunca terminam e NENHUM
 * vídeo novo entra. Foi exatamente o "os vídeos não estão indo": upload zerado,
 * 642 na fila e o log repetindo "pipeline cheio".
 *
 * O QUE ESTE MÓDULO GARANTE
 *  1. nenhuma operação do Telegram pode pendurar: `comSessao` põe teto de tempo;
 *  2. erro de sessão deixa a sessão marcada como inválida por um tempo e AVISA o
 *     admin no Telegram com o que fazer (relogin), em vez de falhar em silêncio;
 *  3. com a sessão marcada como inválida, as operações falham NA HORA (sem
 *     tentar conectar) — o job volta para a fila em segundos e a vaga é
 *     liberada; o resto do pipeline (fontes HTTP, upload) continua rodando.
 */
import { logger } from '../logger.ts';

/** Por quanto tempo tratamos a sessão como inválida depois de um erro de sessão. */
const MORTA_MS = 30 * 60_000;

let mortaAte = 0;
let ultimoErro = '';

/** Marcador estável: erros nossos que significam "a conta precisa entrar de novo". */
export const TOKEN_SESSAO = 'SESSAO_MT_PROTO';

/** Erro que indica que a CONTA precisa entrar de novo (não é falha do vídeo). */
export function erroDeSessao(e: unknown): boolean {
  const m = (e as Error)?.message ?? String(e);
  return (
    m.includes(TOKEN_SESSAO) ||
    m.includes('AUTH_KEY_DUPLICATED') ||
    m.includes('AUTH_KEY_UNREGISTERED') ||
    m.includes('AUTH_KEY_INVALID') ||
    m.includes('SESSION_REVOKED') ||
    m.includes('SESSION_EXPIRED') ||
    m.includes('SESSION_PASSWORD_NEEDED') ||
    m.includes('USER_DEACTIVATED')
  );
}

/** Motivo (se houver) pelo qual a sessão MTProto está fora do ar neste instante. */
export function sessaoMorta(): string | null {
  return Date.now() < mortaAte ? ultimoErro || 'sessão inválida' : null;
}

/** Marca a sessão como inválida por um tempo e avisa o admin (com cooldown). */
export async function marcarSessaoMorta(erro: string): Promise<void> {
  const primeiraVez = Date.now() >= mortaAte;
  mortaAte = Date.now() + MORTA_MS;
  ultimoErro = erro;
  if (!primeiraVez) return;
  logger.error({ erro }, 'sessão MTProto inválida: import de canal suspenso até novo login');
  try {
    const { avisar } = await import('./fonteSaude.ts');
    await avisar(
      'mtproto:morta',
      '🔑 *Sessão MTProto caiu* (o Telegram invalidou a chave da conta)\n\n' +
        `Motivo: ${erro}\n\n` +
        'O que isso afeta: import de canal (`t.me/...`) e o caminho MTProto da ' +
        'reprodução. Upload, fontes HTTP e catálogo seguem normais — os vídeos ' +
        'do canal ficam na fila esperando.\n\n' +
        'Como resolver: refazer o login da conta (telefone + código). ' +
        'Os jobs voltam sozinhos depois disso.',
      1800,
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'não consegui avisar o admin sobre a sessão');
  }
}

/** Operação deu certo: se havia marca de sessão morta, limpa. */
export function marcarSessaoBoa(): void {
  if (mortaAte) {
    mortaAte = 0;
    ultimoErro = '';
    logger.info('sessão MTProto voltou a responder');
  }
}

/**
 * Aplica teto de tempo a CADA passo de um iterador assíncrono do gramJS
 * (`iterMessages`). Sem isso, um canal grande com a sessão morta deixava o
 * `for await` pendurado para sempre.
 */
export async function* iterarComTimeout<T>(
  fonte: AsyncIterable<T>,
  ms: number,
  descricao: string,
): AsyncGenerator<T> {
  const it = fonte[Symbol.asyncIterator]();
  for (;;) {
    const passo = await comTimeout(Promise.resolve(it.next()), ms, descricao);
    if (passo.done) return;
    yield passo.value;
  }
}

/** Promessa com teto de tempo (nada do Telegram pode pendurar para sempre). */
export function comTimeout<T>(p: Promise<T>, ms: number, descricao: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`tempo esgotado (${Math.round(ms / 1000)}s) em: ${descricao}`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Executa uma operação que depende da conta MTProto, com:
 *  - falha imediata se a sessão já está marcada como inválida;
 *  - teto de tempo (padrão 60 s);
 *  - marcação automática da sessão como inválida quando o erro for de sessão
 *    (ou quando o próprio connect estourar o tempo).
 */
export async function comSessao<T>(
  descricao: string,
  fn: () => Promise<T>,
  timeoutMs = 60_000,
): Promise<T> {
  const morta = sessaoMorta();
  if (morta) throw new Error(`${TOKEN_SESSAO}: fora do ar (${morta}); ${descricao} ignorada`);

  try {
    const r = await comTimeout(fn(), timeoutMs, descricao);
    marcarSessaoBoa();
    return r;
  } catch (e) {
    const texto = (e as Error)?.message ?? String(e);
    if (erroDeSessao(e) || /tempo esgotado/.test(texto)) {
      await marcarSessaoMorta(texto);
      // O downloadWorker reconhece este token: devolve o job para a fila em vez
      // de marcar o vídeo como FAILED.
      throw new Error(`${TOKEN_SESSAO}: ${texto} (em ${descricao})`);
    }
    throw e;
  }
}

/**
 * Verificação periódica da sessão (roda no ciclo de manutenção da VPS principal).
 * Só tenta quando existe trabalho de canal pendente: sessão parada sem nada de
 * canal na fila não é problema.
 */
export async function verificarSessaoMtproto(): Promise<void> {
  if (process.env.SEM_MT_PROTO === '1') return;
  if (sessaoMorta()) return;
  try {
    const { q } = await import('../db/client.ts');
    const r = await q<{ n: string }>(
      `SELECT count(*)::int AS n FROM videos
        WHERE source_url LIKE 'tgchan:%'
          AND status IN ('PENDING','DOWNLOADING','PROCESSING','DOWNLOADED','PROCESSED','UPLOADING')`,
    );
    if (Number(r.rows[0]?.n ?? 0) === 0) return;
    const { criarCliente } = await import('../mtproto/client.ts');
    const cliente = await comSessao('conectar ao Telegram', () => criarCliente(), 40_000);
    await comSessao('checar a conta (getMe)', () => cliente.getMe() as Promise<unknown>, 30_000);
  } catch (e) {
    const texto = (e as Error)?.message ?? String(e);
    // Sessão sem autorização: o gramJS cai no fluxo de login e pede telefone/
    // código. Aqui isso significa "a conta precisa entrar de novo".
    if (/TG_PHONE|TG_CODE|TG_PASSWORD/.test(texto) || erroDeSessao(e)) {
      await marcarSessaoMorta(`conta precisa entrar de novo (${texto})`);
      return;
    }
    logger.warn({ err: texto }, 'verificação da sessão MTProto falhou');
  }
}
