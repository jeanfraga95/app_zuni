import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import Redis from 'ioredis';

/**
 * Saúde da ORIGEM dos downloads (host de source_url).
 *
 * O que aconteceu para isto existir: a fonte `protectioon.site` morreu (DNS
 * deixou de resolver às 01:30) e o sistema não tratou — o alimentador seguia
 * enchendo a fila SÓ com os vídeos dela (a prioridade de categoria vem antes,
 * e a ordenação por id pegava o lote morto primeiro), tudo falhava em loop
 * (85 mil falhas em 70 min), nenhum vídeo virava FAILED (voltava a PENDING e
 * era reenfileirado na hora) e os envios pararam sem ninguém ser avisado.
 *
 * Regras:
 *  - falha de CONEXÃO (DNS/recusa/timeout) conta; erro de conteúdo/403 não;
 *  - LIMIAR falhas na janela OU sonda DNS falhando com muitos jobs => fonte
 *    CAÍDA: sai da fila (alimentador e recovery), com TTL — quando a fonte
 *    voltar, a fila sozinha volta a encher e o admin recebe o aviso;
 *  - 1º aviso por transição (cooldown por tag), enviado pela API OFICIAL —
 *    nunca pelo bot-api local, que é justamente o que morre junto.
 */

const JANELA_FALHAS_S = 600; // janela do contador de falhas de conexão
const LIMIAR_FALHAS = 10; // falhas de conexão na janela para decretar a fonte caída
const LIMIAR_CONTEUDO = 200; // falhas de conteúdo (404/403/5xx) na janela para decretar a fonte caída.
// Um bloco pequeno de vídeos mortos (404 determinístico no CDN) era processado
// primeiro (ordem por id) e estourava o limiar antigo (40) sozinho, suspendendo
// a fonte inteira por 90 min e bloqueando os milhares de vídeos saudáveis.
// Contando só a tentativa FINAL (attempts=4) e com limiar alto, poucos mortos
// não derrubam mais a fonte.
//
// PORÉM o limiar alto criou o problema oposto (23/10): quando a categoria/série
// atual tem só POUCOS vídeos (7 episódios), eles falham para sempre e nunca
// chegam a 200 — a categoria inteira ficava travada neles. Por isso existe a
// amostra: alguns vídeos DISTINTOS falhando por conteúdo já disparam uma sonda
// de 3 URLs; se todas falharem, o host é decretado caído NA HORA. É o caso do
// provedor que passa a responder 404 no catálogo inteiro (aranha.vip).
const LIMIAR_CONTEUDO_AMOSTRA = 6;
const SONDA_TIMEOUT_MS = 10_000;
const DOWN_TTL_S = 5400; // caída por até 90 min; expira => retomada automática
const AVISO_COOLDOWN_S = 6 * 3600; // no máximo 1 aviso por tipo por 6 h

const PADRAO_CONEXAO =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|Failed to resolve hostname|socket hang up|EHOSTUNREACH|ENETUNREACH|Connection timed out|Connection to tcp/i;

// Host no ar mas SEM CONTEÚDO (conta cortada, conteúdo removido, CDN com
// licença vencida): o ffmpeg reporta "Server returned 404 Not Found" etc.
// Sem contar estes, uma fonte que responde mas 404 dá um catálogo inteiro em
// loop infinito (cdnbrasil: 274 mil filmes PENDING, todos 404) e o pipeline
// fica "em andamento" sem nunca concluir — foi o cenário real de 12/10.
const PADRAO_CONTEUDO =
  /Server returned (4\d\d|5\d\d)|HTTP error (4\d\d|5\d\d)|403 Forbidden|404 Not Found|410 Gone|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|End of file|Invalid data found/i;

let cli: Redis | null = null;
function redis(): Redis {
  if (!cli) {
    cli = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    cli.on('error', () => undefined);
  }
  return cli;
}

/** Porta padrão sai do host: 'x:80' e 'x' são a MESMA fonte — sem isto a
 *  chave de "caída" virava duas ('site' e 'site:80') e o sucesso de uma forma
 *  de URL não limpava a outra, prendendo a fila por 90 min. */
function normalizarHost(h: string): string {
  return h.replace(/:(80|443)$/, '');
}

export function hostDe(url?: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return normalizarHost(u.host);
  } catch {
    return null;
  }
}

export function ehFalhaDeConexao(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  return PADRAO_CONEXAO.test(msg);
}

/** Sonda UMA URL como o download faria: true se o host ainda entrega bytes. */
async function urlAindaResponde(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, {
      headers: {
        range: 'bytes=0-1023',
        'user-agent': 'VLC/3.0.20 LibVLC/3.0.20',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(SONDA_TIMEOUT_MS),
    });
    // Só o cabeçalho importa: não deixa o corpo (que pode ser o vídeo inteiro,
    // quando o host ignora Range) ocupar banda/tempo.
    await r.body?.cancel().catch(() => undefined);
    return r.ok || r.status === 206;
  } catch {
    return false;
  }
}

/**
 * Confirma por amostragem se o host está REALMENTE sem conteúdo.
 *
 * Pega até 3 URLs PENDING de vídeos DIFERENTES do mesmo host e tenta baixar
 * 1 KB de cada. Se todas falharem, é catálogo morto (404/403 em massa) e não
 * "alguns títulos ruins": a fonte pode ser suspensa sem medo.
 */
export async function confirmarHostSemConteudo(host: string): Promise<boolean> {
  try {
    const { q } = await import('../db/client.ts');
    const r = await q<{ source_url: string }>(
      `SELECT DISTINCT source_url FROM videos
        WHERE status = 'PENDING' AND source_url LIKE $1
        LIMIT 3`,
      [`%${host}%`],
    );
    if (!r.rows.length) return false;
    for (const row of r.rows) {
      if (await urlAindaResponde(row.source_url)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function urlDoVideo(videoId: number, url?: string | null): Promise<string | undefined> {
  if (url) return url;
  if (!videoId) return undefined;
  try {
    const { q } = await import('../db/client.ts');
    const r = await q<{ source_url: string | null }>(
      `SELECT source_url FROM videos WHERE id = $1`,
      [videoId],
    );
    return r.rows[0]?.source_url ?? undefined;
  } catch {
    return undefined;
  }
}

/** Manda uma mensagem ao admin pela API OFICIAL, SEM cooldown. Para eventos que
 *  precisam chegar sempre (troca de categoria, fim de série conferida no TMDB).
 *  A API oficial é usada de propósito: o bot-api local é o que morre junto. */
export async function notificarAdmin(texto: string): Promise<boolean> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ chat_id: String(config.adminTgId), text: texto }),
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return true;
    logger.warn({ http: r.status }, 'notificação ao admin não foi aceita');
    return false;
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'falha ao notificar o admin');
    return false;
  }
}

/** Envia pela API oficial com cooldown por tag; falhou => libera p/ tentar de novo. */
export async function avisar(tag: string, texto: string, cooldownS = AVISO_COOLDOWN_S): Promise<boolean> {
  try {
    const ok = await redis().set(`aviso:${tag}`, '1', 'EX', cooldownS, 'NX');
    if (ok !== 'OK') return false;
    const enviado = await notificarAdmin(texto);
    if (enviado) return true;
    await redis().del(`aviso:${tag}`);
    return false;
  } catch (e) {
    logger.warn({ tag, err: (e as Error).message }, 'falha ao enviar aviso de operação');
    return false;
  }
}

export async function marcarFonteDown(host: string, motivo: string): Promise<void> {
  try {
    const criado = await redis().set(`fonte:down:${host}`, motivo, 'EX', DOWN_TTL_S, 'NX');
    if (criado !== 'OK') return; // já estava decretada — sem aviso repetido
    logger.error({ host, motivo }, 'fonte de download caída; fila suspensa para ela');
    await avisar(
      `fonte:down:${host}`,
      `🚨 *Fonte de download caída*: ${host}\n\n` +
        `Motivo: ${motivo}\n` +
        `Os vídeos dessa fonte saíram da fila e não martelam o provedor. ` +
        `Retomada automática assim que a fonte voltar (revalidada a cada ~1 min).`,
    );
  } catch (e) {
    logger.warn({ host, err: (e as Error).message }, 'não consegui registrar fonte caída');
  }
}

export async function fonteDown(host: string): Promise<boolean> {
  try {
    return (await redis().exists(`fonte:down:${host}`)) === 1;
  } catch {
    return false;
  }
}

/** Hosts de fonte caída agora (para excluir do alimentador/recovery). */
export async function fontesDown(): Promise<string[]> {
  try {
    const hosts = new Set<string>();
    for (const c of await redis().keys('fonte:down:*')) hosts.add(c.slice('fonte:down:'.length));
    // Suspensão por placeholder: a sonda HTTP comum vê 200/206 e devolveria a
    // fonte na hora; este marcador impede a revalidação até o TTL expirar.
    for (const c of await redis().keys('fonte:bloqueio:*')) hosts.add(c.slice('fonte:bloqueio:'.length));
    return [...hosts].filter(Boolean);
  } catch {
    return [];
  }
}

/** Chamado a cada download concluído: baixa o contador e, se a fonte estava
 *  decretada, encerra a suspensão e avisa que voltou. */
export async function registrarSucessoDeVideo(videoId: number, url?: string | null): Promise<void> {
  try {
    const u = await urlDoVideo(videoId, url);
    const host = hostDe(u);
    if (!host) return;
    const eraDown = await redis().del(
      `fonte:down:${host}`,
      `fonte:down:${host}:80`,
      `fonte:down:${host}:443`,
      `fonte:bloqueio:${host}`,
    );
    await redis().del(`fonte:falha:${host}`, `fonte:falha:${host}:80`, `fonte:falha:${host}:443`);
    await redis().del(`fonte:conteudo:${host}`, `fonte:conteudo:${host}:80`, `fonte:conteudo:${host}:443`);
    await redis().del(`fonte:placeholder:${host}`);
    if (eraDown) {
      logger.info({ host }, 'fonte de download voltou');
      await avisar(
        `fonte:up:${host}`,
        `✅ *Fonte de download voltou*: ${host}\nDownloads retomados automaticamente.`,
        3600,
      );
    }
  } catch {
    /* melhor esforço */
  }
}

/** Chamado a cada download que falha; só erros de conexão alimentam o contador. */
export async function registrarFalhaDeVideo(
  videoId: number,
  url: string | null | undefined,
  err: unknown,
): Promise<void> {
  const ehConexao = ehFalhaDeConexao(err);
  const msg = err instanceof Error ? err.message : String(err);
  const ehConteudo = !ehConexao && PADRAO_CONTEUDO.test(msg);
  if (!ehConexao && !ehConteudo) return;
  try {
    const u = await urlDoVideo(videoId, url);
    const host = hostDe(u);
    if (!host) return;

    if (ehConexao) {
      const n = await redis().incr(`fonte:falha:${host}`);
      if (n === 1) await redis().expire(`fonte:falha:${host}`, JANELA_FALHAS_S);
      if (n >= LIMIAR_FALHAS) {
        await marcarFonteDown(
          host,
          `${n} falhas de conexão em ${JANELA_FALHAS_S / 60} min (última: ${msg.slice(0, 140)})`,
        );
      }
      return;
    }

    // Erro de CONTEÚDO (404/403/5xx): conta cada VÍDEO uma vez por janela.
    // As 4 tentativas do MESMO vídeo não podem valer por 4 vídeos diferentes —
    // era isso que ora derrubava a fonte cedo demais, ora nunca a derrubava.
    const dedup = await redis().set(
      `fonte:conteudo:v:${host}:${videoId}`,
      '1',
      'EX',
      JANELA_FALHAS_S,
      'NX',
    );
    if (dedup !== 'OK') return;
    const n = await redis().incr(`fonte:conteudo:${host}`);
    if (n === 1) await redis().expire(`fonte:conteudo:${host}`, JANELA_FALHAS_S);

    // Poucos vídeos distintos já falhando do mesmo jeito => investiga o host
    // AGORA. Sem isto, um lote pequeno (7 episódios) que respondia 404 ficava
    // em loop para sempre e travava a categoria inteira.
    if (n >= LIMIAR_CONTEUDO_AMOSTRA && (await confirmarHostSemConteudo(host))) {
      await marcarFonteDown(
        host,
        `${n} vídeos distintos com erro de conteúdo em ${JANELA_FALHAS_S / 60} min; ` +
          `sonda em 3 URLs confirmou que o catálogo não responde (última: ${msg.slice(0, 140)})`,
      );
      return;
    }
    if (n >= LIMIAR_CONTEUDO) {
      await marcarFonteDown(
        host,
        `${n} vídeos distintos com erro de conteúdo em ${JANELA_FALHAS_S / 60} min (última: ${msg.slice(0, 140)})`,
      );
    }
  } catch {
    /* melhor esforço */
  }
}

/**
 * Download terminou com HTTP 200/206, mas o arquivo é placeholder (vídeo de
 * 10-50s, sem stream, ffprobe inválido). A sonda de saúde NORTH normal não
 * detecta isto — o host responde — e o alimentador continua enchendo a fila só
 * com esses vídeos, sem sobrar nada para PROCESS/UPLOAD.
 *
 * Conta vídeos DISTINTOS na janela; ao atingir o limiar, suspende o host e
 * grava um marcador que a revalidação respeita. O primeiro download válido
 * limpa tudo e a fonte volta automaticamente.
 */
export async function registrarPlaceholderDeVideo(
  videoId: number,
  url: string | null | undefined,
  motivo: string,
): Promise<void> {
  try {
    const u = await urlDoVideo(videoId, url);
    const host = hostDe(u);
    if (!host) return;
    if (await redis().exists(`fonte:bloqueio:${host}`)) return;

    const dedup = await redis().set(
      `fonte:placeholderv:${host}:${videoId}`,
      '1',
      'EX',
      JANELA_FALHAS_S,
      'NX',
    );
    if (dedup !== 'OK') return;

    const n = await redis().incr(`fonte:placeholder:${host}`);
    if (n === 1) await redis().expire(`fonte:placeholder:${host}`, JANELA_FALHAS_S);
    if (n < 6) return;

    await marcarFonteDown(
      host,
      `${n} vídeos distintos com placeholder/arquivo inválido em ${JANELA_FALHAS_S / 60} min (última: ${motivo.slice(0, 140)})`,
    );
    // Marcador "sticky": a revalidação por HTTP não pode levantar a suspensão
    // enquanto o provedor continuar servindo placeholder com status 200.
    await redis().set(`fonte:bloqueio:${host}`, motivo.slice(0, 200), 'EX', DOWN_TTL_S);
    logger.warn({ host, n, motivo }, 'fonte suspensa por placeholder em massa');
  } catch {
    /* melhor esforço */
  }
}

/**
 * Revalidação RÁPIDA das fontes suspensas.
 *
 * Antes a fonte ficava fora da fila por até 90 min mesmo que voltasse em 1 min.
 * Aqui, a cada ciclo do recovery, pegamos até 2 vídeos PENDING de cada host
 * suspenso e tentamos 1 KB: se responder, a suspensão cai na hora e o
 * alimentador volta a enfileirar sozinho. Se não responder, o TTL continua.
 */
export async function revalidarFontesDown(): Promise<string[]> {
  const recuperados: string[] = [];
  const hosts = await fontesDown();
  if (!hosts.length) return recuperados;
  const { q } = await import('../db/client.ts');
  for (const host of hosts) {
    try {
      if (await redis().exists(`fonte:bloqueio:${host}`)) continue;
      const r = await q<{ source_url: string }>(
        `SELECT DISTINCT source_url FROM videos
          WHERE status = 'PENDING' AND source_url LIKE $1
          LIMIT 2`,
        [`%${host}%`],
      );
      if (!r.rows.length) continue;
      let voltou = false;
      for (const row of r.rows) {
        if (await urlAindaResponde(row.source_url)) {
          voltou = true;
          break;
        }
      }
      if (!voltou) continue;
      await redis().del(
        `fonte:down:${host}`,
        `fonte:falha:${host}`,
        `fonte:conteudo:${host}`,
      );
      recuperados.push(host);
      logger.info({ host }, 'fonte de download voltou (revalidação automática)');
      await avisar(
        `fonte:up:${host}`,
        `✅ *Fonte de download voltou*: ${host}\nDownloads retomados automaticamente.`,
        3600,
      );
    } catch {
      /* melhor esforço */
    }
  }
  return recuperados;
}

/**
 * Sonda DNS dos hosts da fila de download. Um host com ≥20 jobs e sem DNS é
 * fonte caída — decreta na hora, sem esperar os LIMIAR_FALHAS erros chegar
 * (os jobs podem estar todos em backoff quando o worker reinicia).
 */
export async function sondarFontes(jobsPorHost: Map<string, number>): Promise<void> {
  const { lookup } = await import('node:dns/promises');
  const normalizados = new Map<string, number>();
  for (const [h, n] of jobsPorHost) {
    const host = normalizarHost(h);
    normalizados.set(host, (normalizados.get(host) ?? 0) + n);
  }
  for (const [host, n] of normalizados) {
    if (n < 20) continue;
    if (await fonteDown(host)) continue;
    const nome = host.split(':')[0];
    try {
      await Promise.race([
        lookup(nome),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sonda DNS estourou 5 s')), 5_000)),
      ]);
    } catch (e) {
      await marcarFonteDown(
        host,
        `DNS não resolve (sonda com ${n} jobs na fila): ${(e as Error).message}`,
      );
    }
  }
}

/**
 * Rede de segurança: pipeline rodando (há vídeos em andamento e catálogo na
 * espera), mas NINGUÉM conclui nada há 15 min => avisa. É o "os envios
 * pararam e ninguém me contou" — cobre quedas de fonte, worker morto, fila
 * presa, o que for. Cooldown de 1 h por aviso.
 */
export async function checarPipelineParada(): Promise<void> {
  try {
    const { q } = await import('../db/client.ts');
    const r = await q<{ ultima: Date | null; pendentes: string; em_andamento: string }>(`
      SELECT (SELECT max(updated_at) FROM videos WHERE status = 'COMPLETED') AS ultima,
             (SELECT COUNT(*) FROM videos WHERE status = 'PENDING') AS pendentes,
             (SELECT COUNT(*) FROM videos
               WHERE status IN ('DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING')) AS em_andamento`);
    const { ultima, pendentes, em_andamento: emAndamento } = r.rows[0];
    if (Number(emAndamento) === 0 || Number(pendentes) === 0) return;
    const idadeMin = ultima ? (Date.now() - new Date(ultima).getTime()) / 60_000 : Number.POSITIVE_INFINITY;
    if (idadeMin < 15) return;
    const baixas = await fontesDown();
    const texto =
      `⚠️ *Pipeline sem concluir nada há ${Math.floor(idadeMin)} min*\n\n` +
      `Em andamento: ${emAndamento} vídeos\n` +
      `Pendentes (filmes + séries): ${pendentes}` +
      (baixas.length ? `\nFontes suspensas: ${baixas.join(', ')}` : '') +
      `\n\nVerifique workers e filas — nada está saindo sozinho.`;
    if (await avisar('pipeline', texto, 3600)) {
      logger.warn({ idadeMin, emAndamento }, 'aviso de pipeline parada enviado');
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'checagem de pipeline parada falhou');
  }
}
