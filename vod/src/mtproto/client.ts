import { Api, TelegramClient } from 'telegram';
// 'telegram/sessions' é um import de diretório, que o ESM nativo rejeita
// (ERR_UNSUPPORTED_DIR_IMPORT) — e o worker roda com --experimental-strip-types.
// A forma com /index.js resolve nos dois loaders (mesma solução já usada em
// services/mtprotoStream.ts).
import { StringSession } from 'telegram/sessions/index.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

/**
 * Cliente MTProto (conta de usuário).
 *
 * A Bot API não lê histórico de canal: mesmo como admin, o bot só recebe
 * mensagens a partir do momento em que é adicionado. Para varrer o conteúdo
 * que já está em canais privados é preciso logar como usuário, e só o MTProto
 * faz isso.
 *
 * A sessão fica num arquivo só. Depois do primeiro login o processo é
 * automático e não pede código de novo.
 */
const SESSION_PATH = config.sessionPath;

async function carregarSessao(): Promise<string> {
  try {
    return await readFile(SESSION_PATH, 'utf8');
  } catch {
    return '';
  }
}

/** Client compartilhado por processo. Criar um por operação faz o loop de
 *  updates do gramJS ficar repetindo TIMEOUT depois do disconnect (e custa um
 *  login novo toda vez). Um único client atende análise, download e stream. */
let clienteCache: TelegramClient | null = null;

export async function criarCliente(): Promise<TelegramClient> {
  // VPS sem MTProto (SEM_MT_PROTO=1): NUNCA conectar. Se a mesma sessão for
  // usada em duas máquinas, o Telegram devolve AUTH_KEY_DUPLICATED e invalida a
  // chave — foi o que derrubou a reprodução em 19/10.
  if (config.semMtProto) {
    throw new Error('MTProto desativado nesta VPS (SEM_MT_PROTO=1)');
  }
  if (clienteCache?.connected) return clienteCache;

  const sessao = await carregarSessao();
  const stringSession = new StringSession(sessao);
  const client = new TelegramClient(
    stringSession,
    Number(config.telegramApiId),
    config.telegramApiHash ?? '',
    { connectionRetries: 5 },
  );

  await client.start({
    phoneNumber: async () => {
      const f = process.env.TG_PHONE;
      if (!f) throw new Error('defina TG_PHONE com o número, com DDI (ex.: +5511999999999)');
      return f.replace(/\s/g, '');
    },
    phoneCode: async () => {
      const c = process.env.TG_CODE;
      if (!c) throw new Error('defina TG_CODE com o código de verificação do Telegram');
      return c.trim();
    },
    password: async () => {
      const p = process.env.TG_PASSWORD;
      if (!p) throw new Error('a conta tem senha em duas etapas: defina TG_PASSWORD');
      return p;
    },
    onError: async (err) => {
      logger.error({ err: err.message }, 'falha na autenticacao MTProto');
      return false;
    },
  });

  await mkdir(dirname(SESSION_PATH), { recursive: true });
  await writeFile(SESSION_PATH, stringSession.save(), { mode: 0o600 });
  const me = await client.getMe();
  logger.info({ usuario: me?.username ?? me?.firstName }, 'conta MTProto conectada');
  clienteCache = client;
  return client;
}

/** Aceita @username, t.me/xxx ou link de convite +t.me/+hash. */
export async function entrarNoCanal(client: TelegramClient, ref: string): Promise<Api.Channel> {
  const invite = /\+/.exec(ref) ? ref.slice(ref.indexOf('+') + 1).split(/[/?#]/)[0] : null;
  const inviteLink = ref.includes('joinchat/') ? ref.split('/').pop() ?? '' : null;

  if (invite || inviteLink) {
    const hash = invite ?? inviteLink!;
    const check = await client.invoke(new Api.messages.CheckChatInvite({ hash }));
    const chat = 'chat' in check ? check.chat : null;
    if (!chat) throw new Error(`convite inválido ou expirado: ${ref}`);
    if ('title' in chat && chat.title) {
      try {
        await client.invoke(new Api.channels.JoinChannel({ channel: chat as Api.Channel }));
      } catch (e) {
        // Já participa do canal: seguir em frente.
        logger.debug({ erro: (e as Error).message }, 'canal ja acessivel');
      }
      return chat as Api.Channel;
    }
    throw new Error(`link de convite nao aponta para um canal: ${ref}`);
  }

  const alvo = ref.replace(/^https?:\/\/(t\.me|telegram\.me)\//, '').replace(/^@/, '');
  const entity = await client.getEntity(alvo);
  if (!(entity instanceof Api.Channel)) throw new Error(`nao e um canal: ${ref}`);
  return entity;
}