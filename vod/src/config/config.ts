import 'dotenv/config';
import { hostname } from 'node:os';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variavel de ambiente obrigatoria ausente: ${name}`);
  return v;
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Variavel ${name} nao e numero: ${v}`);
  return n;
}

function parseIntNum(v: string): number {
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Valor nao numerico: ${v}`);
  return n;
}

export const config = {
  vodDomain: req('VOD_DOMAIN').replace(/\/+$/, ''),
  webDomain: (process.env.WEB_DOMAIN || process.env.VOD_DOMAIN || '').replace(/\/+$/, ''),
  botToken: req('BOT_TOKEN'),
  adminTgId: Number.parseInt(req('ADMIN_TG_ID'), 10),
  // Bots extras (BOT_TOKEN2, BOT_TOKEN3, ...): cada token tem orçamento próprio
  // de requisições no Telegram, então é a única forma real de aumentar a vazão
  // (o 429 é por bot, não por endpoint nem por VPS — medido: 7-9 MB/s por token
  // sem flood). As duas VPS compartilham os MESMOS tokens.
    botToken2: process.env.BOT_TOKEN2 ?? '',
    botToken3: process.env.BOT_TOKEN3 ?? '',
    /**
     * Todos os bots disponíveis, em ordem fixa: principal, secundario, terciario,
     * quarto, ... `botDoVideo` escolhe por `videoId % bots.length`.
     *
     * A ordem NUNCA pode mudar num deploy: trocá-la reatribui os vídeos em
     * trânsito para outro bot e as partes restantes subiriam pelo canal errado.
     * Só se ADICIONA token no fim (BOT_TOKEN4, BOT_TOKEN5, ...). Remover ou
     * reordenar um token existente quebra a fixação por nome — o nome grava em
     * `telegram_files.bot` e é ele que mantém o vídeo no mesmo bot nas retomadas.
     *
     * Cada bot novo precisa existir e ser admin do VOD Storage com
     * `can_post_messages` (senão o envio falha com "not enough rights").
     */
    bots: (() => {
      const ordem = ['principal', 'secundario', 'terciario', 'quarto', 'quinto', 'sexto', 'setimo', 'oitavo', 'nono', 'decimo'];
      const entradas = Object.keys(process.env)
        .map((k) => {
          if (k === 'BOT_TOKEN') return { k, n: 1 };
          const m = /^BOT_TOKEN(\d+)$/.exec(k);
          // BOT_TOKEN1 seria o principal com outro nome; não entra.
          if (!m || m[1] === '1') return null;
          return { k, n: Number(m[1]) };
        })
        .filter((e): e is { k: string; n: number } => e !== null && Boolean(process.env[e.k]))
        .sort((a, b) => a.n - b.n);
      return entradas.map(({ k, n }, i) => ({ nome: ordem[i] ?? `bot${n}`, token: process.env[k]! }));
    })(),
    // Chave TMDB para gênero real dos filmes/séries.
    // PREFERENCIA é a do app_settings, porque é editável pelo bot pelo admin
    // (comando /tmdb) sem precisar tocar no .env; isto aqui é só fallback.
    tmdbApiKey: process.env.TMDB_API_KEY ?? '',
    // Chave Gemini (Google AI Studio) — interpreta consultas de busca que o
    // LIKE direto não resolve (ex.: "temporada 2 de X", erro de digitação).
    // Vazio = busca cai no caminho antigo (sem IA).
    geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  // Canal onde entra o link do filme assim que TODAS as partes sobem.
  // 0 = usa apenas o aviso privado para o admin.
  catalogChatId: Number.parseInt(process.env.TG_CATALOG_CHAT ?? '0', 10),
  botApiUrl: process.env.BOT_API_URL ?? 'https://api.telegram.org',
  /** Diretório de trabalho do Local Bot API Server (host). O file_path do getFile vem como /data/... */
  botApiDataHost: process.env.BOT_API_DATA_HOST ?? '/var/lib/vod-tgapi',
  /** Path (host) onde as partes ficam servidas: é o mesmo storage do telegram.
   *  O container do bot-api vê como /data/parts/... **/
  storagePartsDir: process.env.STORAGE_PARTS_DIR ?? (process.env.BOT_API_DATA_HOST ?? '/var/lib/vod-tgapi') + '/parts',
  telegramApiId: process.env.TELEGRAM_API_ID,
  telegramApiHash: process.env.TELEGRAM_API_HASH,
  /** Sessão MTProto da conta de usuário; criada no primeiro login. */
  sessionPath: process.env.TG_SESSION_PATH ?? '/root/vod/data/mtproto.session',
  storageChat: parseIntNum(process.env.TG_STORAGE_CHAT_VIDEO ?? req('TG_STORAGE_CHAT_VIDEO')),
  storageChatSerie: parseIntNum(process.env.TG_STORAGE_CHAT_SERIE ?? process.env.TG_STORAGE_CHAT_VIDEO ?? req('TG_STORAGE_CHAT_VIDEO')),
  databaseUrl: req('DATABASE_URL'),
  redisUrl: req('REDIS_URL'),
  workersDownload: int('WORKERS_DOWNLOAD', 2),
  workersProcess: int('WORKERS_PROCESS', 1),
  workersUpload: int('WORKERS_UPLOAD', 1),
  /** Streams de upload simultâneos (global, somando todos os vídeos). Acima de 3 o Telegram só reparte a banda. */
  uploadStreams: int('UPLOAD_STREAMS', 3),
  // ~2 GB: o servidor Bot API local (TELEGRAM_LOCAL=1) aceita arquivos de até
  // 2000 MB por método. Com este teto, um vídeo de até ~2 GB vira UMA parte
  // (streaming direto, sem costura) e um maior vira 2 partes equilibradas —
  // menos requisições de upload que o esquema antigo de ~190 MB.
  // Teto de UMA parte enviada ao Telegram. Medido contra o servidor local
  // (Bot API 10.3) em produção: 2.097.152.000 bytes = 4000 partes de 512 KB é o
  // máximo que o Telegram aceita num único arquivo de bot. Um byte a mais
  // devolve "FILE_PARTS_INVALID" na hora; e acima de 4.194.304.000 o próprio
  // servidor local recusa ("file is too big"). Este é, portanto, o maior
  // "parte única" possível — vídeos acima disso são divididos no menor número
  // de partes (2, 3…), nunca em pedaços pequenos.
  maxPartBytes: int('MAX_PART_BYTES', 2097152000),
  /**
   * Pedidos simultâneos de `upload.GetFile` (MTProto) por processo ao baixar
   * arquivos de canais. O gramJS baixa UM pedaço por vez e cada pedaço espera o
   * RTT do DC (medido: 1,1-1,2 MB/s do Brasil até Amsterdã). Com pedidos
   * paralelos o MESMO caminho entrega ~13 MB/s (medido: K=16). 16 satura o link;
   * acima disso não melhora e só aumenta o risco de FLOOD_WAIT.
   */
  mtprotoDownloadParallel: int('MTPROTO_DOWNLOAD_PARALELO', 16),
  /**
   * VPS sem sessão MTProto própria (a cooperativa). Fontes que dependem da conta
   * do usuário (`tgchan:`) são devolvidas à fila para a VPS principal: usar a
   * mesma sessão nos dois lugares faz o Telegram derrubar as duas.
   */
  semMtProto: process.env.SEM_MT_PROTO === '1',
  /**
   * Identidade desta VPS. Os arquivos de trabalho (data/tmp e parts/) são LOCAIS
   * de cada máquina, então o DOWNLOAD/PROCESS/UPLOAD do mesmo vídeo têm de rodar
   * na MESMA VPS — senão o processamento/enviô cai na outra e não acha o arquivo
   * (era o "origem e partes ausentes" que re-baixava tudo e deixava vídeos presos
   * em PROCESSED com GB parados no disco). O nome tem de ser ESTÁVEL entre
   * reinícios; por isso vem de env (systemd) e só cai no hostname como reserva.
   */
  workerHost: process.env.WORKER_HOST ?? hostname(),
  minFreeGb: int('MIN_FREE_GB', 10),
  /** Quantos vídeos podem estar no pipeline (download→upload) simultaneamente. */
  maxInFlightVideos: int('MAX_IN_FLIGHT_VIDEOS', 2),
  /**
   * Limite de vídeos fatiados AGUARDANDO upload (PROCESSED/UPLOADING).
   * Estes não são jobs ativos, mas seus arquivos ocupam disco — sem este teto o
   * download enche o disco de vídeos prontos que o upload (bem mais lento) não
   * consegue consumir.
   */
  maxWaitingUpload: int('MAX_WAITING_UPLOAD', 3),
  /** Quantos episódios de uma série podem ser enviados em paralelo. */
  seriesUploadParallel: int('SERIES_UPLOAD_PARALLEL', 3),
  downloadDir: process.env.DOWNLOAD_DIR ?? '/root/vod/data/tmp',
  cacheDir: process.env.CACHE_DIR ?? '/root/vod/data/cache',
  cacheMaxGb: int('CACHE_MAX_GB', 10),
  cacheTtlSec: int('CACHE_TTL_SEC', 3600),
  uploadAttempts: int('UPLOAD_ATTEMPTS', 4),
  /** Teto de reagendamentos do UPLOAD por vídeo antes de voltar para PENDING. */
  maxUploadRetries: int('MAX_UPLOAD_RETRIES', 4),
  /**
   * Tentativas FINAIS de download por vídeo (cada "final" = um ciclo inteiro de
   * retries do BullMQ). Depois disso o vídeo vira FAILED e o alimentador passa
   * para o próximo. Sem este teto, um punhado de URLs mortas (ex.: host que
   * responde 404) era reenfileirado a cada 2 min para sempre e travava a
   * categoria/série inteira — foi o que parou os envios em 22-23/10.
   */
  downloadMaxTentativas: int('DOWNLOAD_MAX_TENTATIVAS', 3),
  /** Duração mínima (segundos) para aceitar um download como vídeo real
   *  (protege contra placeholders/erros do provedor, ex. "método não autorizado"). */
  minVideoDuration: int('MIN_VIDEO_DURATION_S', 60),
  /** Tamanho mínimo (bytes) do arquivo baixado para ser considerado vídeo. */
  minVideoBytes: int('MIN_VIDEO_BYTES', 1024 * 1024),
  appPort: int('APP_PORT', 8082),
  webhookPath: process.env.WEBHOOK_PATH ?? '/webhook/bot',
  botEnabled: (process.env.BOT_ENABLED ?? '1') === '1',
  // Instância de leitura (validação de backup, mirror): sobe a API para consultar
  // o catálogo restaurado sem competir com a produção pelo long polling do bot
  // nem baixar/enviar arquivos.
  workerEnabled: (process.env.WORKER_ENABLED ?? '1') === '1',
  panelUser: process.env.PANEL_USER ?? 'admin',
  panelPass: process.env.PANEL_PASS ?? 'change-me',
  gatewayInternal: process.env.GATEWAY_INTERNAL ?? 'http://127.0.0.1:8082',
};

export const logLevel = (process.env.LOG_LEVEL as 'fatal'|'error'|'warn'|'info'|'debug'|'trace') ?? 'info';

/** Gera o link fixo público de um vídeo (ligação permanente com o slug). */
export function vlcLink(slug: string): string {
  return `${config.vodDomain}/v/${slug}`;
}