// Configuração editável pelo próprio bot (tablea app_settings: key/value).
//
// Motivo: a chave TMDB não quer ficar no .env — quem opera o servidor precisa
// trocá-la pelo Telegram, sem logar na VPS. E um valor alterado por aqui vale
// na hora para todo mundo, porque é lido por requisição, não carregado na subida.
import { q } from '../db/client.ts';

const cache = new Map<string, string | null>();
let vazio = true;

export async function getSetting(key: string): Promise<string | null> {
  if (!vazio && cache.has(key)) return cache.get(key)!;
  try {
    const r = await q<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [key]);
    const valor = r.rows[0]?.value ?? null;
    if (vazio) cache.set(key, valor);
    return valor;
  } catch {
    return cache.get(key) ?? null;
  }
}

export async function setSetting(key: string, value: string): Promise<void> {
  await q(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
  cache.set(key, value);
}

export async function delSetting(key: string): Promise<void> {
  await q('DELETE FROM app_settings WHERE key = $1', [key]);
  cache.set(key, null);
}

export async function listSettings(): Promise<{ key: string; value: string }[]> {
  const r = await q<{ key: string; value: string }>('SELECT key, value FROM app_settings ORDER BY key');
  return r.rows;
}

/** Limpa o cache em memória (útil após restore de backup). */
export function resetCache(): void {
  cache.clear();
  vazio = true;
}
