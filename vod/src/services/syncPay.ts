import { logger } from '../logger.ts';

const BASE = 'https://api.syncpayments.com.br/api/partner/v1';

let cachedToken: { token: string; expires: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expires) return cachedToken.token;
  const res = await fetch(`${BASE}/auth-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: process.env.SYNC_PAY_CLIENT_ID,
      client_secret: process.env.SYNC_PAY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error(`auth-token falhou: ${res.status}`);
  const j = await res.json() as any;
  const token = j?.data?.access_token ?? j?.access_token ?? j?.token;
  if (!token) throw new Error('access_token ausente');
  cachedToken = { token, expires: Date.now() + 50 * 60_000 };
  return token;
}

export async function criarPagamentoSyncPay(
  userId: number,
  email: string,
  nome: string,
  cpf: string,
  phone: string,
  valor: number,
  webhookUrl: string,
  externalRef: string,
): Promise<{ pixCode: string; identifier: string }> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/cash-in`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      amount: valor,
      client: { name: nome, email, cpf, phone },
      description: 'VOD Premium - Assinatura Mensal',
      webhook_url: webhookUrl,
      external_reference: externalRef,
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    logger.error({ status: res.status, body: t }, 'falha cash-in syncpay');
    throw new Error(`cash-in falhou: ${res.status}`);
  }
  const j = await res.json() as any;
  const data = j?.data ?? j;
  const pixCode = data?.pix_code ?? data?.pixCode ?? data?.copy_and_paste ?? data?.qr_code ?? '';
  const identifier = data?.identifier ?? data?.id ?? data?.transaction_id ?? '';
  return { pixCode, identifier };
}

export async function consultarTransacaoSyncPay(identifier: string): Promise<string> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE}/transaction/${encodeURIComponent(identifier)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) return 'unknown';
  const j = await res.json() as any;
  const data = j?.data ?? j;
  return String(data?.status ?? data?.payment_status ?? 'unknown');
}
