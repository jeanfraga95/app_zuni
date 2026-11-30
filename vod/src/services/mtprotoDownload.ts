import { open, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import bigInt from 'big-integer';
import { Api, TelegramClient } from 'telegram';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { erroDeSessao, marcarSessaoMorta, sessaoMorta } from './mtprotoSaude.ts';

/**
 * Download MTProto de documento com VÁRIOS pedidos em paralelo.
 *
 * O `downloadMedia` do gramJS pede um bloco por vez: cada pedaço espera o RTT
 * até o DC (medido do Brasil até Amsterdã: 1,1-1,2 MB/s, ~200 ms por 256 KB).
 * Não é limite de banda. Aqui dividimos o arquivo em blocos de 1 MB e mantemos
 * N pedidos em voo, o que entrega ~13 MB/s pelo MESMO caminho (medido: K=16
 * satura; K=48 não melhora).
 *
 * O total de pedidos em voo é limitado por um semáforo COMPARTILHADO entre todos
 * os downloads do processo — com vários vídeos baixando ao mesmo tempo, o DC
 * continua recebendo ~16 pedidos (nem ociosidade, nem FLOOD_WAIT).
 */

/** 512 KB: o DC recusa `limit` de 1 MB em upload.GetFile ("LIMIT_INVALID"); 512 KB
 *  é o teto aceito e foi o valor com que medimos ~13 MB/s com 16 pedidos. */
const BLOCO = 512 * 1024;
const TIMEOUT_PEDIDO_MS = 90_000;
const TENTATIVAS = 6;

/** Semáforo simples: limita quantos GetFile ficam em voo no processo inteiro. */
class Semaforo {
  private livres: number;
  private fila: Array<() => void> = [];
  constructor(total: number) {
    this.livres = Math.max(1, total);
  }
  async pegar(): Promise<void> {
    if (this.livres > 0) {
      this.livres--;
      return;
    }
    await new Promise<void>((resolve) => this.fila.push(resolve));
  }
  soltar(): void {
    const prox = this.fila.shift();
    if (prox) prox();
    else this.livres++;
  }
}

const semaforo = new Semaforo(config.mtprotoDownloadParallel);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
    return Number((v as { value: unknown }).value);
  }
  return Number(v);
}

function floodWaitSeg(err: unknown): number {
  const msg = (err as Error)?.message ?? String(err);
  const m = /FLOOD_WAIT_(\d+)/.exec(msg);
  if (m) return Number(m[1]);
  const s = (err as { seconds?: number })?.seconds;
  return typeof s === 'number' ? s : 0;
}

function extrairDoc(msg: Api.Message): { location: Api.InputDocumentFileLocation; total: number } {
  const doc = (msg?.media as { document?: Api.Document } | undefined)?.document;
  if (!doc) throw new Error('mensagem sem documento');
  const location = new Api.InputDocumentFileLocation({
    id: doc.id as never,
    accessHash: doc.accessHash as never,
    fileReference: doc.fileReference as never,
    thumbSize: '',
  });
  return { location, total: num(doc.size) };
}

export interface OpcoesDownload {
  /** Re-resolve a mensagem quando o file_reference expira (obrigatório em canais). */
  recarregar?: () => Promise<Api.Message | undefined>;
  /** Chamado a cada bloco gravado (bytes já no disco, total esperado). */
  onProgresso?: (baixado: number, total: number) => void;
}

/**
 * Baixa o documento da mensagem para `destino` de forma paralela.
 * Devolve quantos bytes foram gravados (deve ser igual ao tamanho do arquivo).
 */
export async function baixarDocumentoParalelo(
  cliente: TelegramClient,
  msg: Api.Message,
  destino: string,
  opts: OpcoesDownload = {},
): Promise<number> {
  await mkdir(dirname(destino), { recursive: true });
  let { location, total } = extrairDoc(msg);
  if (!total) throw new Error('tamanho do documento desconhecido');
  // FILE_MIGRATE_X: o arquivo pode estar em outro DC (ex.: DC 4). O downloader
  // nativo do gramJS trata isso, mas invoke() direto NÃO — sem isto os blocos
  // falham com "The file to be accessed is currently stored in DC 4".
  let dcId: number | undefined;

  const fh = await open(destino, 'w');
  const paralelo = Math.max(1, Math.min(32, config.mtprotoDownloadParallel));
  let proximo = 0;
  let gravado = 0;
  let ultimoAviso = Date.now();

  async function pedirBloco(offset: number, limite: number): Promise<Buffer> {
    for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
      // Sessão marcada como inválida: nem tenta (evita 90 s por bloco até o
      // job estourar) — o downloadWorker devolve o job para a fila.
      const morta = sessaoMorta();
      if (morta) throw new Error(`SESSAO_MT_PROTO: fora do ar (${morta})`);
      try {
        const req = new Api.upload.GetFile({
          location,
          offset: bigInt(offset) as never,
          limit: limite,
        });
        // Depois da migração, TODOS os blocos deste arquivo precisam ir para o
        // DC correto — não só o que recebeu o erro.
        const res = await Promise.race([
          dcId ? cliente.invoke(req, dcId) : cliente.invoke(req),
          sleep(TIMEOUT_PEDIDO_MS).then(() => {
            throw new Error(`GetFile ${offset} sem resposta em ${TIMEOUT_PEDIDO_MS} ms`);
          }),
        ]);
        const bytes = (res as { bytes?: Buffer }).bytes;
        if (!bytes?.length) throw new Error(`GetFile ${offset} veio vazio`);
        return Buffer.from(bytes);
      } catch (e) {
        const texto = (e as Error)?.message ?? String(e);
        // Chave invalidada/expirada: não é falha do vídeo — marca a sessão e sai
        // na hora (o job volta para a fila em vez de queimar as 6 tentativas).
        if (erroDeSessao(e)) {
          await marcarSessaoMorta(texto);
          throw new Error(`SESSAO_MT_PROTO: ${texto}`);
        }
        if (texto.includes('FILE_REFERENCE_EXPIRED') && opts.recarregar) {
          const novo = await opts.recarregar();
          if (novo) {
            const d = extrairDoc(novo);
            location = d.location;
            total = Math.max(total, d.total);
            continue;
          }
        }
        // Arquivo migrou de DC: troca o destino e repete o bloco no DC novo.
        // (gramJS expõe newDc no erro; invoke(req, dcId) abre o sender certo.)
        const novoDc = (e as { newDc?: number })?.newDc;
        if (novoDc && novoDc !== dcId) {
          logger.info({ offset, de: dcId ?? 'padrao', para: novoDc }, 'arquivo migrou de DC; reconectando GetFile');
          dcId = novoDc;
          continue;
        }
        const espera = floodWaitSeg(e);
        if (espera > 0) {
          logger.warn({ offset, segundos: espera }, 'flood wait no download do canal; aguardando');
          await sleep(Math.min(120, espera + 1) * 1000);
          continue;
        }
        if (tentativa >= TENTATIVAS) throw e;
        await sleep(300 * tentativa);
      }
    }
    throw new Error(`bloco ${offset} esgotou as tentativas`);
  }

  try {
    const trabalhadores = Array.from({ length: paralelo }, async () => {
      while (true) {
        const meu = proximo;
        if (meu >= total) return;
        proximo = Math.min(total, meu + BLOCO);
        // [29/10/2026] O Telegram EXIGE `limit` múltiplo de 4096 (senão 400:
        // LIMIT_INVALID). O último bloco tinha `total - meu` bytes (ex.: 1730),
        // que não é alinhado — os downloads do canal morriam no bloco final
        // ("400: LIMIT_INVALID (caused by upload.GetFile)"). Agora pede SEMPRE
        // um bloco alinhado: o servidor devolve o que existe até o EOF e a
        // gravação abaixo usa só os bytes que vieram (gravado === total segue
        // garantindo o arquivo completo).
        const limite = BLOCO;
        await semaforo.pegar();
        let buf: Buffer;
        try {
          buf = await pedirBloco(meu, limite);
        } finally {
          semaforo.soltar();
        }
        await fh.write(buf, 0, buf.length, meu);
        gravado += buf.length;
        opts.onProgresso?.(gravado, total);
        if (Date.now() - ultimoAviso > 10_000) {
          ultimoAviso = Date.now();
          logger.info(
            { destino, baixadoMb: Math.round(gravado / 1048576), totalMb: Math.round(total / 1048576) },
            'baixando do canal (paralelo)',
          );
        }
      }
    });
    await Promise.all(trabalhadores);
  } finally {
    await fh.close();
  }

  if (gravado !== total) {
    throw new Error(`download incompleto: ${gravado} de ${total} bytes`);
  }
  return gravado;
}
