import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

/**
 * Escolha do transporte de envio, com failover automático.
 *
 * Por que existe: o limite de envio do Telegram é POR BOT, não por conexão.
 * Medido nesta VPS com um arquivo de 19 MB:
 *   - Local Bot API Server (file://, sem banda): 5,70 MB/s
 *   - api.telegram.org (multipart, pela internet): 3,14 MB/s
 * Trocar de endpoint NÃO aumenta a vazão — o 429 (retry_after) é do token. O
 * teste direto recebeu "Too Many Requests: retry after 11" nos dois.
 *
 * A única via que realmente dobra o envio é um SEGUNDO BOT: cada token tem
 * orçamento próprio de requisições. Com BOT_TOKEN2 configurado, o worker manda
 * pelo token secundário assim que o principal entra em flood control, e volta
 * ao principal sozinho quando ele normaliza.
 */

export interface Transporte {
  nome: string;
  url: string;
  token: string;
  /** bloqueio atual até (epoch ms) — enquanto for futuro, não usamos. */
  bloqueadoAte: number;
  /** flood controls seguidos, para histerese na volta. */
  floodSeguidos: number;
  /** média móvel exponencial do tempo de envio (ms). */
  msMedio: number;
  enviadosOk: number;
  falhas: number;
}

function novoTransporte(nome: string, url: string, token: string): Transporte {
  return { nome, url, token, bloqueadoAte: 0, floodSeguidos: 0, msMedio: 0, enviadosOk: 0, falhas: 0 };
}

const principal = novoTransporte('principal', config.botApiUrl, config.botToken);
/** Só existe se BOT_TOKEN2 estiver configurado (criado no @BotFather). */
const secundario = config.botToken2
  ? novoTransporte('secundario', config.botApiUrl, config.botToken2)
  : null;

export const transportes: Transporte[] = secundario ? [principal, secundario] : [principal];

/** Tempo de espera para considerar o principal normalizado de novo. */
const CURA_MS = 90_000;

export function escolheTransporte(): Transporte {
  const agora = Date.now();
  if (!secundario) return principal;
  if (principal.bloqueadoAte > agora) {
    // Principal em flood control: quem assume é o secundário, em velocidade cheia.
    if (secundario.bloqueadoAte <= agora) {
      logger.warn({ principal: principal.nome, ate: new Date(principal.bloqueadoAte).toISOString() },
        'principal em flood control; secundário assumiu o envio');
      return secundario;
    }
    // Os dois bloqueados: usa o que libera primeiro.
    return principal.bloqueadoAte <= secundario.bloqueadoAte ? principal : secundario;
  }
  return principal;
}

/** Registra o resultado de um envio para manter a saúde do transporte. */
export function registraEnvio(t: Transporte, ms: number, floodControl: boolean, erro: boolean): void {
  t.msMedio = t.msMedio ? Math.round(t.msMedio * 0.7 + ms * 0.3) : ms;
  if (floodControl) {
    t.floodSeguidos++;
    // Escalonamento: 2s, 4s, 8s… até 10 min. O Telegram já manda o retry_after;
    // aqui seguramos o transporte inteiro para não alimentar a penalidade.
    const espera = Math.min(600_000, 2_000 * 2 ** Math.min(t.floodSeguidos, 8));
    t.bloqueadoAte = Math.max(t.bloqueadoAte, Date.now() + espera);
    t.falhas++;
    logger.warn({ transporte: t.nome, flood: t.floodSeguidos, esperaMs: espera },
      'flood control no transporte');
  } else if (erro) {
    t.falhas++;
  } else {
    t.enviadosOk++;
    if (t.floodSeguidos > 0 && t.bloqueadoAte < Date.now() + CURA_MS) {
      logger.info({ transporte: t.nome, msMedio: t.msMedio }, 'transporte normalizado');
      t.floodSeguidos = 0;
      t.bloqueadoAte = 0;
    }
  }
}

/** Só existe alternativa real quando há um segundo token de bot. */
export function temSegundoToken(): boolean {
  return secundario !== null;
}
