import { q } from '../db/client.ts';
import { logger } from '../logger.ts';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-in-production';

export interface WebUser {
  id: number;
  email: string;
  name: string | null;
  telegram_id: number | null;
  status: string;
  email_verified: boolean;
  is_admin: boolean;
  created_at: Date;
}

export async function registerUser(email: string, password: string, name?: string): Promise<WebUser> {
  const hash = await bcrypt.hash(password, 10);
  const r = await q<WebUser>(
    `INSERT INTO web_users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id, email, name, telegram_id, status, email_verified, is_admin, created_at`,
    [email, hash, name ?? null],
  );
  return r.rows[0];
}

export async function loginUser(email: string, password: string): Promise<{ user: WebUser; token: string } | null> {
  const r = await q<{ id: number; email: string; password_hash: string; name: string | null; telegram_id: number | null; status: string; created_at: Date }>(
    `SELECT id, email, password_hash, name, telegram_id, status, is_admin, created_at FROM web_users WHERE email = $1`,
    [email],
  );
  if (!r.rows[0]) return null;
  const u = r.rows[0];
  const ok = await bcrypt.compare(password, u.password_hash);
  if (!ok) return null;
  if (u.status === 'banned') return null;
  const token = jwt.sign({ userId: u.id, email: u.email }, JWT_SECRET, { expiresIn: '7d' });
  const { password_hash: _, ...user } = u;
  return { user: user as WebUser, token };
}

export function isAdmin(user: { is_admin?: boolean; email?: string } | null): boolean {
  if (!user) return false;
  if (user.is_admin) return true;
  return user.email === 'admin@admin.com';
}

export async function hasAccess(userId: number): Promise<boolean> {
  const u = await getUserById(userId);
  if (!u || u.status === 'banned') return false;
  if (isAdmin(u)) return true;
  const sub = await getActiveSubscription(userId);
  return !!sub;
}

export function verifyToken(token: string): { userId: number; email: string } | null {
  try {
    return jwt.verify(token, JWT_SECRET) as { userId: number; email: string };
  } catch {
    return null;
  }
}

/** Token curto (5 min) usado na URL do player; expira rápido se o link for copiado. */
export function createPlaybackToken(userId: number, email: string, ip?: string, ua?: string): string {
  return jwt.sign({ userId, email, purpose: 'web-play', ip, ua }, JWT_SECRET, { expiresIn: '5m' });
}

/** Cookie HttpOnly de longa duração: mantém a reprodução ativa sem token na URL. */
export function createStreamCookieToken(userId: number, email: string, ip?: string, ua?: string): string {
  return jwt.sign({ userId, email, purpose: 'web-stream', ip, ua }, JWT_SECRET, { expiresIn: '6h' });
}

export async function getUserById(id: number): Promise<WebUser | null> {
  const r = await q<WebUser>(
    `SELECT id, email, name, telegram_id, status, email_verified, is_admin, created_at FROM web_users WHERE id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function getActiveSubscription(userId: number): Promise<{ id: number; status: string; expires_at: Date | null } | null> {
  const r = await q<{ id: number; status: string; expires_at: Date | null }>(
    `SELECT id, status, expires_at FROM web_subscriptions WHERE user_id = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at > now()) ORDER BY expires_at DESC LIMIT 1`,
    [userId],
  );
  return r.rows[0] ?? null;
}

export async function hasActiveSubscription(userId: number): Promise<boolean> {
  const sub = await getActiveSubscription(userId);
  return sub !== null;
}

export async function createSubscription(userId: number, gatewayId?: string): Promise<number> {
  const r = await q<{ id: number }>(
    `INSERT INTO web_subscriptions (user_id, status, gateway_id) VALUES ($1, 'pending', $2) RETURNING id`,
    [userId, gatewayId ?? null],
  );
  return r.rows[0].id;
}

export async function activateSubscription(subscriptionId: number, paymentMethod: string, gatewayId: string): Promise<void> {
  await q(
    `UPDATE web_subscriptions SET status = 'active', started_at = now(), expires_at = now() + interval '30 days', payment_method = $2, gateway_id = $3, updated_at = now() WHERE id = $1`,
    [subscriptionId, paymentMethod, gatewayId],
  );
}

export async function createPayment(userId: number, subscriptionId: number, amount: number, gatewayId?: string): Promise<number> {
  const r = await q<{ id: number }>(
    `INSERT INTO web_payments (user_id, subscription_id, amount, gateway_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [userId, subscriptionId, amount, gatewayId ?? null],
  );
  return r.rows[0].id;
}

export async function updatePaymentStatus(paymentId: number, status: string, gatewayResponse?: unknown): Promise<void> {
  await q(
    `UPDATE web_payments SET status = $2, gateway_response = $3, paid_at = CASE WHEN $2 = 'approved' THEN now() ELSE paid_at END WHERE id = $1`,
    [paymentId, status, gatewayResponse ? JSON.stringify(gatewayResponse) : null],
  );
}

export async function createTicket(userId: number, subject: string, message: string): Promise<number> {
  const r = await q<{ id: number }>(
    `INSERT INTO web_tickets (user_id, subject, message) VALUES ($1, $2, $3) RETURNING id`,
    [userId, subject, message],
  );
  return r.rows[0].id;
}

export async function listTickets(userId?: number): Promise<Array<{ id: number; user_id: number; subject: string; message: string; status: string; priority: string; admin_reply: string | null; created_at: Date }>> {
  if (userId) {
    const r = await q(`SELECT id, user_id, subject, message, status, priority, admin_reply, created_at FROM web_tickets WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
    return r.rows as any;
  }
  const r = await q(`SELECT id, user_id, subject, message, status, priority, admin_reply, created_at FROM web_tickets ORDER BY created_at DESC LIMIT 100`);
  return r.rows as any;
}

export async function replyTicket(ticketId: number, reply: string): Promise<void> {
  await q(`UPDATE web_tickets SET admin_reply = $2, status = 'answered', replied_at = now(), updated_at = now() WHERE id = $1`, [ticketId, reply]);
}import crypto from 'node:crypto';

const VIDEO_TOKEN_SECRET = process.env.VIDEO_TOKEN_SECRET ?? 'change-me-video-token';

function normIp(ip?: string): string {
  if (!ip) return '';
  return ip.replace(/^::ffff:/, '');
}

export function generateVideoToken(slug: string, userId: number, ip?: string, adminMode?: boolean): string {
  const expires = adminMode
    ? Date.now() + 10 * 365 * 24 * 60 * 60 * 1000
    : Date.now() + 2 * 60 * 60 * 1000;
  const nip = adminMode ? '' : normIp(ip);
  const ipPart = nip ? ':' + nip : '';
  const payload = slug + ':' + userId + ':' + expires + ipPart;
  const hmac = crypto.createHmac('sha256', VIDEO_TOKEN_SECRET).update(payload).digest('hex');
  return Buffer.from(payload + ':' + hmac).toString('base64url');
}

export function verifyVideoToken(token: string, slug: string, ip?: string): { userId: number; valid: boolean } {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const parts = decoded.split(':');
    if (parts.length !== 4 && parts.length !== 5) return { userId: 0, valid: false };
    const tSlug = parts[0];
    const userIdStr = parts[1];
    const expiresStr = parts[2];
    const hasIp = parts.length === 5;
    const ipStr = hasIp ? parts[3] : '';
    const hmac = hasIp ? parts[4] : parts[3];
    if (tSlug !== slug) return { userId: 0, valid: false };
    const expires = parseInt(expiresStr, 10);
    if (Date.now() > expires) return { userId: 0, valid: false };
    const payload = hasIp
      ? tSlug + ':' + userIdStr + ':' + expiresStr + ':' + ipStr
      : tSlug + ':' + userIdStr + ':' + expiresStr;
    const expected = crypto.createHmac('sha256', VIDEO_TOKEN_SECRET).update(payload).digest('hex');
    if (hmac !== expected) return { userId: 0, valid: false };
    if (hasIp && ip && normIp(ipStr) !== normIp(ip)) return { userId: 0, valid: false };
    return { userId: parseInt(userIdStr, 10), valid: true };
  } catch {
    return { userId: 0, valid: false };
  }
}export async function requestPasswordReset(email: string): Promise<string | null> {
  const r = await q<{ id: number }>(`SELECT id FROM web_users WHERE email = $1`, [email]);
  if (!r.rows[0]) return null;
  const userId = r.rows[0].id;
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 30 * 60 * 1000);
  await q(`INSERT INTO web_password_resets (user_id, token, expires_at) VALUES ($1, $2, $3)`, [userId, token, expires]);
  return token;
}

export async function resetPassword(token: string, newPassword: string): Promise<boolean> {
  const r = await q<{ user_id: number; expires_at: Date; used: boolean }>(
    `SELECT user_id, expires_at, used FROM web_password_resets WHERE token = $1`, [token]);
  if (!r.rows[0]) return false;
  const row = r.rows[0];
  if (row.used) return false;
  if (new Date() > row.expires_at) return false;
  const hash = await bcrypt.hash(newPassword, 10);
  await q(`UPDATE web_users SET password_hash = $2, updated_at = now() WHERE id = $1`, [row.user_id, hash]);
  await q(`UPDATE web_password_resets SET used = true WHERE token = $1`, [token]);
  return true;
}import nodemailer from 'nodemailer';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST ?? 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT ?? '587', 10),
  secure: false,
  auth: {
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
  },
});

export async function sendPasswordResetEmail(email: string, token: string): Promise<void> {
  const { getSetting } = await import('./settings.ts');
  const systemName = (await getSetting('system_name')) || 'VOD Premium';
  const domain = process.env.WEB_DOMAIN || process.env.VOD_DOMAIN || 'http://localhost:8082';
  const link = domain.replace(/\/$/, '') + '/?reset_token=' + token;
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM ?? 'noreply@vod.com',
      to: email,
      subject: `Recuperação de senha - ${systemName}`,
      html: `<h2>Recuperação de senha - ${systemName}</h2>
             <p>Clique no link abaixo para definir uma nova senha:</p>
             <a href="${link}">Redefinir Senha</a>
             <p>Este link expira em 30 minutos.</p>`,
    });
  } catch (e) {
    console.error('Erro ao enviar email de reset:', e);
  }
}

export async function sendVerificationEmail(email: string, token: string): Promise<void> {
  const { getSetting } = await import('./settings.ts');
  const systemName = (await getSetting('system_name')) || 'VOD Premium';
  const domain = (process.env.WEB_DOMAIN || process.env.VOD_DOMAIN || 'http://localhost:8082').replace(/\/$/, '');
  const link = domain + '/?verify_token=' + token;
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM ?? 'noreply@vod.com',
      to: email,
      subject: `Confirme seu cadastro - ${systemName}`,
      html: `<h2>Bem-vindo ao ${systemName}!</h2>
             <p>Clique no link abaixo para confirmar seu email:</p>
             <a href="${link}">Confirmar Email</a>
             <p>Este link expira em 24 horas.</p>`,
    });
  } catch (e) {
    console.error('Erro ao enviar email:', e);
  }
}

export async function createVerificationToken(userId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await q(`UPDATE web_users SET verification_token = $2, verification_expires = $3 WHERE id = $1`, [userId, token, expires]);
  return token;
}

export async function verifyEmail(token: string): Promise<boolean> {
  const r = await q<{ id: number; verification_expires: Date }>(
    `SELECT id, verification_expires FROM web_users WHERE verification_token = $1 AND email_verified = false`,
    [token],
  );
  if (!r.rows[0]) return false;
  const row = r.rows[0];
  if (new Date() > row.verification_expires) return false;
  await q(`UPDATE web_users SET email_verified = true, verification_token = NULL, verification_expires = NULL WHERE id = $1`, [row.id]);
  return true;
}

// Update registerUser to not require email verification initially
// (will be handled separately)