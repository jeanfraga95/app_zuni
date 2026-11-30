import { MercadoPagoConfig, Preference } from 'mercadopago';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

const mpClient = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN ?? '',
});

export async function criarPagamentoMercadoPago(
  userId: number,
  email: string,
  subscriptionId: number,
  valor: number = 7.90,
): Promise<{ initPoint: string; preferenceId: string }> {
  const preference = new Preference(mpClient);
  const result = await preference.create({
    body: {
      items: [
        {
          id: 'mensal',
          title: 'VOD Premium - Assinatura Mensal',
          quantity: 1,
          unit_price: valor,
          currency_id: 'BRL',
        },
      ],
      payer: { email },
      back_urls: {
        success: `${config.webDomain}/pagamento/sucesso`,
        failure: `${config.webDomain}/pagamento/falha`,
        pending: `${config.webDomain}/pagamento/pendente`,
      },
      auto_return: 'approved',
      external_reference: `user:${userId}:sub:${subscriptionId}`,
      notification_url: `${config.webDomain}/api/webhook/mercadopago`,
    },
  });
  return {
    initPoint: result.init_point ?? '',
    preferenceId: result.id ?? '',
  };
}

export async function processarWebhookMercadoPago(body: any): Promise<{ status: string; userId: number | null; subscriptionId: number | null }> {
  const type = body?.type ?? body?.topic;
  const id = body?.data?.id ?? body?.id;
  if (!id) return { status: 'ignored', userId: null, subscriptionId: null };
  if (type && !String(type).includes('payment')) return { status: 'ignored', userId: null, subscriptionId: null };

  const token = process.env.MP_ACCESS_TOKEN ?? '';
  logger.info({ type, id }, 'Webhook Mercado Pago recebido');
  try {
    const res = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      logger.warn({ status: res.status }, 'falha ao consultar pagamento MP');
      return { status: 'error', userId: null, subscriptionId: null };
    }
    const payment = await res.json() as any;
    const payStatus = payment?.status ?? 'unknown';
    const ext = String(payment?.external_reference ?? '');
    const m = ext.match(/user:(\d+):sub:(\d+)/);
    const userId = m ? Number(m[1]) : null;
    const subscriptionId = m ? Number(m[2]) : null;

    if (payStatus === 'approved' && subscriptionId) {
      const { q } = await import('../db/client.ts');
      await q(
        `UPDATE web_payments SET status = 'approved', gateway_id = $2, paid_at = now()
         WHERE subscription_id = $1 AND status = 'pending'`,
        [subscriptionId, String(id)],
      );
      const { activateSubscription } = await import('./webAuth.ts');
      await activateSubscription(subscriptionId, 'mercadopago', String(id));
      logger.info({ subscriptionId, userId }, 'assinatura ativada via webhook');
    }
    return { status: payStatus, userId, subscriptionId };
  } catch (e: any) {
    logger.error({ err: e?.message }, 'erro ao processar webhook MP');
    return { status: 'error', userId: null, subscriptionId: null };
  }
}