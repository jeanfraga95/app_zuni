// Mutex entre processos que batem no mesmo bot do Telegram.
//
// O verificador e o reparo rodando juntos se atrapalhavam: o mesmo filme dava
// "FALHOU: timeout" no verificador e, no instante seguinte, passava sozinho
// (206, 0.6s). As 184 falhas eram ruido de contencao, nao bug de reproducao.
// Este lock garante que apenas UM deles segura o bot por vez.
import { mkdirSync, rmdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';

const DIR = '/var/lib/vod/.bot-lock';
const SESSAO = `${process.pid}-${Date.now()}`;
const ESTAGEM_MS = 25 * 60 * 1000; // dono morto sem release deve travar pra sempre

function donoEstaVivo(): boolean {
  if (!existsSync(DIR)) return false;
  try {
    const dono = readFileSync(`${DIR}/dono`, 'utf8');
    const nasceu = Number(dono.split('-').pop() ?? '0');
    if (Date.now() - nasceu > ESTAGEM_MS) {
      derrubar();
      return false;
    }
    return dono;
  } catch {
    return false;
  }
}

/** Derruba o lock por completo.
 *  rmdirSync em diretório NÃO vazio lança ENOTEMPTY — e como o `dono` sempre
 *  estava lá dentro, o catch engolia a exceção e o lock nunca saía: o primeiro
 *  processo a pegar segurava para sempre, o outro esperava infinitamente e a
 *  recuperação por staleness também falhava no mesmo rmdir. */
function derrubar(): void {
  try { unlinkSync(`${DIR}/dono`); } catch { /* pode ja ter ido */ }
  try { rmdirSync(DIR); } catch { /* pode ja ter ido */ }
}

/** Tenta pegar o bot. Devolve false se outro processo esta usando. */
export function pegar(): boolean {
  if (donoEstaVivo()) return false;
  try {
    mkdirSync(DIR);
    writeFileSync(`${DIR}/dono`, SESSAO);
    return true;
  } catch {
    return false;
  }
}

export function liberar(): void {
  try {
    const dono = readFileSync(`${DIR}/dono`, 'utf8');
    if (dono !== SESSAO) return;
    derrubar();
  } catch { /* ja liberado: inocente */ }
}

export async function pegarEsperando(tentar: () => boolean, ms: number): Promise<boolean> {
  for (;;) {
    if (tentar()) return true;
    if (parado()) return false;
    await new Promise((r) => setTimeout(r, ms));
  }
}

let devoParar = false;
export function pedirParada(): void { devoParar = true; }
export function parado(): boolean { return devoParar; }

process.on('SIGTERM', pedirParada);
process.on('SIGINT', pedirParada);
process.on('exit', liberar);
