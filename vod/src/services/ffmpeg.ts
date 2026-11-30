import { execFile, spawn } from 'node:child_process';
import { copyFile, link, mkdir, open, rm, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { logger } from '../logger.ts';

export interface ProbeResult {
  sizeBytes: number;
  durationS: number;
  width: number | null;
  height: number | null;
  codec: string | null;
  container: string | null;
}

export interface FfmpegError extends Error {
  stderr: string;
}

function run(cmd: string, args: string[], timeoutMs = 0): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs || undefined, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(`${cmd} falhou: ${err.message}`) as FfmpegError;
        e.stderr = stderr;
        reject(e);
      } else resolve({ stdout, stderr });
    });
  });
}

export async function probeFile(path: string): Promise<ProbeResult> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format', '-show_streams',
    path,
  ]);
  const out = JSON.parse(stdout) as {
    format?: { size?: string; duration?: string; format_name?: string };
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
  };
  const videoStream = out.streams?.find((s) => s.codec_type === 'video');
  return {
    sizeBytes: Number.parseInt(out.format?.size ?? '0', 10),
    durationS: Math.round(Number.parseFloat(out.format?.duration ?? '0')),
    width: videoStream?.width ?? null,
    height: videoStream?.height ?? null,
    codec: videoStream?.codec_name ?? null,
    container: out.format?.format_name ?? null,
  };
}

// Provedores Xtream bloqueiam download que não venha de um player conhecido e
// às vezes passam a filtrar um agente específico (VLC/USUAIS). Rodamos uma
// rotação entre players/browsers comuns; o download usa o da vez conforme a
// tentativa. DOWNLOAD_USER_AGENT fixa um só (volta ao comportamento antigo).
export const USER_AGENTS = [
  'VLC/3.0.20 LibVLC/3.0.20',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'ExoPlayer/2.19.1 (Linux; Android 14)',
  'Lavf/60.16.100',
];

// Um download grande (filme de 2-3 GB) leva MAIS de 10 min em link médio. O
// vigia de jobs travados considerava "travado" qualquer ativo com >8-10 min e
// matava o ffmpeg: o parcial era apagado e o vídeo recomeçava do ZERO — em
// loop, sem nunca concluir (foi o que segurou o catálogo por 23 h em 22-23/10).
//
// Agora o download bate um HEARTBEAT a cada 15 s com os bytes já gravados. O
// vigia só libera quando o heartbeat para (job realmente morto). E, aqui dentro,
// se o arquivo não crescer por DOWNLOAD_STALL_MS, o ffmpeg é morto na hora e o
// job falha rápido — liberando a vaga em ~3 min em vez de 20.
const PROGRESSO_MS = 15_000;
const STALL_MS = Number(process.env.DOWNLOAD_STALL_MS ?? 180_000);
const MAX_DOWNLOAD_MS = Number(process.env.DOWNLOAD_MAX_MS ?? 2 * 3600_000);

/** Baixa a URL para um arquivo temporário (suporta HLS/MPEG-TS e arquivos diretos). */
export async function downloadToTemp(
  url: string,
  destDir: string,
  filename = 'input',
  userAgent?: string,
  onProgress?: (bytes: number) => void,
): Promise<string> {
  await mkdir(destDir, { recursive: true });
  const dest = join(destDir, `${filename}.mp4`);
  const ua = userAgent ?? process.env.DOWNLOAD_USER_AGENT ?? USER_AGENTS[0];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-loglevel', 'error', '-y',
        '-user_agent', ua,
        '-i', url,
        '-c', 'copy', '-movflags', '+faststart',
        dest,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    let stderr = '';
    // O `+faststart` faz uma SEGUNDA PASSADA no fim (move o moov para o início).
    // Nessa fase o arquivo pode parar de crescer por minutos (ou ser reescrito) e
    // o detector de stall matava o ffmpeg no meio da finalização, corrompendo um
    // download de 2–3 GB já completo. Durante a segunda passada, o stall não vale.
    let finalizando = false;
    child.stderr?.on('data', (b: Buffer) => {
      // guarda só o fim: é onde o provedor escreve o erro real (404/403)
      const txt = b.toString();
      stderr = (stderr + txt).slice(-8192);
      if (/second pass|moving the moov|faststart/i.test(txt)) finalizando = true;
    });

    let ultimoBytes = -1;
    let ultimoCrescimento = Date.now();
    const inicio = Date.now();
    let finalizado = false;

    const encerrar = (err: Error | null) => {
      if (finalizado) return;
      finalizado = true;
      clearInterval(monitor);
      if (err) {
        child.kill('SIGKILL');
        reject(err);
      } else {
        resolve();
      }
    };

    const monitor = setInterval(() => {
      void (async () => {
        if (finalizado) return;
        if (Date.now() - inicio > MAX_DOWNLOAD_MS) {
          encerrar(
            new Error(`download excedeu o teto de ${Math.round(MAX_DOWNLOAD_MS / 60_000)} min`),
          );
          return;
        }
        let bytes = 0;
        try {
          bytes = (await stat(dest)).size;
        } catch {
          bytes = 0;
        }
        if (bytes > ultimoBytes) {
          // cresceu: está vivo de verdade
          ultimoBytes = bytes;
          ultimoCrescimento = Date.now();
          try {
            onProgress?.(bytes);
          } catch {
            /* melhor esforço */
          }
        } else if (!finalizando && Date.now() - ultimoCrescimento >= STALL_MS) {
          encerrar(
            new Error(
              `download parado: sem crescimento há ${Math.round(STALL_MS / 1000)}s ` +
                `(${bytes} bytes gravados)`,
            ),
          );
        }
      })();
    }, PROGRESSO_MS);

    child.on('error', (e) => encerrar(new Error(`ffmpeg não iniciou: ${e.message}`)));
    child.on('close', (code, signal) => {
      if (finalizado) return;
      if (code === 0) {
        encerrar(null);
        return;
      }
      const detalhe = stderr.trim().slice(-1500) || `sinal ${signal ?? 'desconhecido'}`;
      const e = new Error(`ffmpeg falhou: ${detalhe}`) as FfmpegError;
      e.stderr = stderr;
      encerrar(e);
    });
  });

  const { size } = await stat(dest);
  if (size === 0) throw new Error('download produziu arquivo vazio');
  return dest;
}

export interface PrepareResult {
  parts: string[];
  totalBytes: number;
  /** formato/container final uniformizado */
  container: 'mp4';
}

/**
 * O input já é um MP4 com o moov ANTES do mdat (faststart)? Percorre as caixas
 * de topo do MP4 (size+type); se achar `moov` antes de `mdat`, o arquivo é
 * seekable e o player começa sem baixar tudo. Qualquer não-MP4 (MKV/AVI/TS) —
 * ou um MP4 com o moov no fim — devolve false.
 */
export async function ehMp4Faststart(path: string): Promise<boolean> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(path, 'r');
    const size = (await fh.stat()).size;
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= size) {
      const { bytesRead } = await fh.read(head, 0, 16, pos);
      if (bytesRead < 8) break;
      let boxSize = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      let headerLen = 8;
      if (boxSize === 1) {
        if (bytesRead < 16) break;
        boxSize = head.readUInt32BE(8) * 2 ** 32 + head.readUInt32BE(12);
        headerLen = 16;
      } else if (boxSize === 0) {
        boxSize = size - pos;
      }
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (boxSize < headerLen) break; // caixa malformada
      pos += boxSize;
    }
    return false;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Remux (stream copy, sem reencode) para MP4 com o moov no início. */
async function remuxFaststart(input: string, dest: string): Promise<void> {
  await run('ffmpeg', [
    '-loglevel', 'error', '-y',
    '-i', input,
    '-c', 'copy', '-movflags', '+faststart',
    dest,
  ]);
}

/**
 * Prepara o arquivo final para upload a partir de <input> (data/tmp/<slug>.mp4):
 *  0. GARANTE faststart/MP4: o caminho de URL (downloadToTemp) já aplica
 *     `+faststart`, mas o de CANAL (tgchan, MTProto) baixa o arquivo CRU — no
 *     container original e sem faststart. Sem o moov no início o streaming não
 *     começa (o player teria de baixar o arquivo inteiro) e um MKV/AVI nem é
 *     servível. Então remuxamos (stream copy) SÓ quando necessário;
 *  1. com o input já seekable, dividimos direto, SEM remux intermediário;
 *  2. se ultrapassar o limite, faz SPLIT FÍSICO por bytes (cut).
 *
 * O streaming servirá os bytes como um único recurso contíguo: os offsets
 * das samples no moov são absolutos do arquivo remuxado; o proxy de streaming
 * converte range → parte(x) + offset local. A divisão é invisível ao usuário.
 */
export async function prepareForUpload(input: string, destDir: string, maxBytes: number): Promise<PrepareResult> {
  await mkdir(destDir, { recursive: true });

  let origem = input;
  let remuxado: string | null = null;
  if (!(await ehMp4Faststart(input))) {
    remuxado = join(destDir, '.faststart.mp4');
    logger.info({ input }, 'input sem faststart/MP4; remuxando (stream copy)');
    await rm(remuxado, { force: true });
    await remuxFaststart(input, remuxado);
    origem = remuxado;
  }

  try {
    const inputSize = (await stat(origem)).size;
    if (inputSize === 0) throw new Error('arquivo de entrada vazio');

    if (inputSize <= maxBytes) {
      const single = join(destDir, 'part_000.mp4');
      // hardlink: zero cópia e zero disco extra (o PROCESS apaga o input depois, e
      // o dado fica só no nome da parte). Se estiver em outro filesystem, copia.
      await rm(single, { force: true });
      await link(origem, single).catch(() => copyFile(origem, single));
      return { parts: [single], totalBytes: inputSize, container: 'mp4' };
    }

    const partCount = Math.ceil(inputSize / maxBytes);
    // Partes no TAMANHO MÁXIMO (teto), não equilibradas: o pedido é "passou de
    // 2 GB, quebra em partes de 2 GB". Então a parte 1 sai cheia (2 GiB) e só a
    // última fica com o que sobrar. O player não percebe: o streaming recompõe
    // os bytes como um arquivo único (range → parte + offset local).
    logger.info({ bytes: inputSize, maxBytes, partCount }, 'arquivo excede limite; dividindo no teto por bytes');

    const parts: string[] = [];
    let offset = 0;
    let idx = 0;
    try {
      while (offset < inputSize) {
        const size = Math.min(maxBytes, inputSize - offset);
        const dest = join(destDir, `part_${String(idx).padStart(3, '0')}.mp4`);
        await splitBytes(origem, dest, offset, size);
        parts.push(dest);
        offset += size;
        idx++;
      }
    } catch (e) {
      // Sem isto, um split interrompido (disco cheio, queda) deixava as partes já
      // criadas — a primeira com 0 bytes — e o vídeo seguia para PROCESSED. O
      // upload passava a tentar enviar arquivo vazio ("file must be non-empty")
      // UPLOAD_ATTEMPTS vezes por parte, sem chance de sucesso.
      await Promise.all(parts.map((p) => rm(p, { force: true }).catch(() => undefined)));
      throw e;
    }
    return { parts, totalBytes: inputSize, container: 'mp4' };
  } finally {
    // o remux temporário já foi consumido (hardlink/split); some com ele
    if (remuxado) await rm(remuxado, { force: true }).catch(() => undefined);
  }
}

async function splitBytes(src: string, dest: string, offset: number, size: number): Promise<void> {
  const rs = createReadStream(src, { start: offset, end: offset + size - 1 });
  const ws = createWriteStream(dest);
  await pipeline(rs, ws);
  const st = await stat(dest);
  if (st.size === 0) {
    await rm(dest, { force: true }).catch(() => undefined);
    throw new Error(`split de bytes vazio em offset ${offset}`);
  }
}