import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import rateLimit from '@fastify/rate-limit';
import { config } from './config/config.ts';
import { logger } from './logger.ts';
import {
  parseRange, streamRange, rangeHeaders, contentTypeFor, resolveLocalParts,
} from './services/streamer.ts';
import { remoteVideoParts, streamRemoteRange, warmVideoOrigins } from './services/tgStream.ts';
import { listForPlaylist, renderM3U, listCategories, countForPlaylist, buscarCandidatos } from './services/playlists.ts';
import { importM3U } from './services/importer.ts';
import {
  listarFontes, definirPrioridadeFonte, limparPrioridadeFonte, definirFonteAtiva,
  type FonteResumo,
} from './services/fontes.ts';

/** Envia o stream ao player, logando falhas que acontecem após os headers. */
function replyStream(reply: FastifyReply, stream: Readable, slug: string): FastifyReply {
  stream.on('error', (err: Error) => {
    logger.error({ slug, err: err.message }, 'falha no stream de vídeo');
    reply.raw.destroy(err);
  });
  return reply.send(stream);
}

/** Chave derivada do segredo JWT: só o servidor consegue embrocar/reverter o slug. */
const PLAY_KEY = crypto.createHash('sha256')
  .update('web-play:' + (process.env.JWT_SECRET ?? 'change-me-in-production')).digest();

function encryptPlaySlug(slug: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', PLAY_KEY, iv);
  const enc = Buffer.concat([cipher.update(slug, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url');
}

function decryptPlaySlug(token: string): string | null {
  try {
    const b = Buffer.from(token, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', PLAY_KEY, b.subarray(0, 12));
    decipher.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8');
  } catch { return null; }
}

function uaHash(req: any): string {
  return crypto.createHash('sha256').update(String(req.headers?.['user-agent'] ?? '')).digest('hex').slice(0, 16);
}

function cookieValue(req: any, name: string): string {
  const raw = String(req.headers?.cookie ?? '');
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return '';
}

/** Escapa texto do banco para HTML (nomes/URLs/erros). */
function escHtml(t: string): string {
  return t
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Painel mínimo (sem framework) para priorizar/desativar playlists. */
function renderAdmin(fontes: FonteResumo[]): string {
  const prio = fontes.find((f) => f.priority);
  const linhas = fontes
    .map((f) => {
      const acoes: string[] = [];
      if (f.active && !f.priority) {
        acoes.push(
          `<button class="btn" onclick="acao('/admin/sources/${f.id}/priority')">⭐ Priorizar</button>`,
        );
      }
      if (f.priority) acoes.push('<button class="btn" disabled>⭐ Priorizada</button>');
      if (f.active) {
        acoes.push(
          `<button class="btn danger" onclick="if(confirm('Desativar esta playlist? Os videos ja concluidos continuam no player.')) acao('/admin/sources/${f.id}/disable')">⛔ Desativar</button>`,
        );
      } else {
        acoes.push(
          `<button class="btn" onclick="acao('/admin/sources/${f.id}/enable')">♻️ Reativar</button>`,
        );
      }
      const status = f.import_status === 'RUNNING'
        ? `${escHtml(f.status)}<div class="url">importando ${f.import_done}/${f.import_total}</div>`
        : escHtml(f.status);
      const erro = f.erro ? `<div class="url">⚠️ ${escHtml(f.erro.slice(0, 240))}</div>` : '';
      return `<tr>
        <td>
          <div class="name" title="${escHtml(f.url)}">${escHtml(f.nome)}</div>
          <div class="url">${escHtml(f.url)}</div>
          ${f.priority ? '<span class="badge prio">⭐ priorizada</span>' : ''}
          <span class="badge ${f.active ? 'on' : 'off'}">${f.active ? 'ativa' : 'desativada'}</span>
        </td>
        <td>${status}${erro}</td>
        <td class="num">${f.itens}</td>
        <td class="num">${f.pendentes}<div class="url">${f.suspensos} aguardando fonte</div></td>
        <td class="num">${f.concluidos}</td>
        <td class="num">${f.falhados}</td>
        <td class="acoes">${acoes.join(' ')}</td>
      </tr>`;
    })
    .join('');

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VOD — Playlists importadas</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, "Segoe UI", Arial, sans-serif; background: #0f1115; color: #e8e8ea; margin: 0; padding: 24px; }
  h1 { margin: 0 0 4px; font-size: 22px; }
  .sub { color: #9aa0aa; font-size: 13px; }
  .top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
  .banner { background: #161a22; border: 1px solid #262b36; border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; font-size: 14px; }
  table { width: 100%; border-collapse: collapse; background: #161a22; border: 1px solid #262b36; border-radius: 10px; overflow: hidden; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #262b36; vertical-align: top; text-align: left; font-size: 13px; }
  th { color: #9aa0aa; font-weight: 600; background: #12151c; }
  tr:last-child td { border-bottom: none; }
  .name { font-weight: 600; margin-bottom: 2px; }
  .url { color: #6f7683; font-size: 11px; word-break: break-all; margin-top: 2px; }
  .num { text-align: right; white-space: nowrap; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; margin-top: 6px; margin-right: 4px; }
  .on { background: #12351f; color: #6ee7a0; }
  .off { background: #3a1b1b; color: #fca5a5; }
  .prio { background: #3a2f12; color: #facc15; }
  .btn { background: #1f2530; color: #e8e8ea; border: 1px solid #323a48; border-radius: 8px; padding: 7px 10px; font-size: 12px; cursor: pointer; text-decoration: none; display: inline-block; }
  .btn:hover:not(:disabled) { background: #283040; }
  .btn:disabled { opacity: .45; cursor: default; }
  .btn.danger { border-color: #5a2525; color: #fca5a5; }
  .acoes { white-space: nowrap; }
</style>
</head>
<body>
  <div class="top">
    <div>
      <h1>Playlists importadas</h1>
      <div class="sub">Priorizar define qual lista o alimentador envia primeiro. Desativar é reversível: não apaga vídeos nem itens.</div>
    </div>
    <div><a class="btn" href="/admin">Atualizar</a></div>
  </div>
  <div class="banner">
    ${prio ? `⭐ <b>Priorizada:</b> ${escHtml(prio.nome)}` : '⭐ Nenhuma playlist priorizada.'}
    ${prio ? `<button class="btn" style="margin-left:12px" onclick="acao('/admin/sources/priority/clear')">Remover prioridade</button>` : ''}
  </div>
  <table>
    <thead>
      <tr><th>Playlist</th><th>Importação</th><th>Itens</th><th>Pendentes</th><th>Concluídos</th><th>Falhados</th><th>Ações</th></tr>
    </thead>
    <tbody>${linhas || '<tr><td colspan="7">Nenhuma playlist importada.</td></tr>'}</tbody>
  </table>
  <script>
    async function acao(url) {
      const r = await fetch(url, { method: 'POST' });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        alert(j.error || ('HTTP ' + r.status));
        return;
      }
      location.reload();
    }
  </script>
</body>
</html>`;
}

export async function buildApp() {
  const app = Fastify({ loggerInstance: logger, trustProxy: true });

  void app.register(rateLimit, { max: 300, timeWindow: '1 minute' });

  // Permite body vazio em POST com content-type application/json
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (!body || body === '') { done(null, {}); return; }
    try { done(null, JSON.parse(body as string)); }
    catch (e) { done(e as Error, undefined); }
  });

  app.get('/health', async () => ({ ok: true }));

  // PWA manifest
  app.get('/manifest.json', async (_req, reply) => {
    const fs = await import('node:fs');
    const data = fs.readFileSync('/root/vod/web/manifest.json', 'utf8');
    reply.header('Content-Type', 'application/manifest+json');
    reply.header('Cache-Control', 'no-cache');
    return reply.send(data);
  });

  // Service worker (no cache of API/video)
  app.get('/sw.js', async (_req, reply) => {
    const fs = await import('node:fs');
    const data = fs.readFileSync('/root/vod/web/sw.js', 'utf8');
    reply.header('Content-Type', 'application/javascript');
    reply.header('Cache-Control', 'no-cache');
    reply.header('Service-Worker-Allowed', '/');
    return reply.send(data);
  });

  // Serve web frontend
  app.get('/', async (_req, reply) => {
    const fs = await import('node:fs');
    const html = fs.readFileSync('/root/vod/web/index.html', 'utf8');
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    reply.header('Surrogate-Control', 'no-store');
    reply.header('Vary', '*');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  // ---------- STREAMING ----------
  const streamVideoHandler = async (
    req: FastifyRequest<{ Params: { slug: string } }>,
    reply: FastifyReply,
    slugForcado?: string,
  ) => {
      const slug = slugForcado ?? req.params.slug;

      // Partes no disco local: resolução imediata.
      const local = await resolveLocalParts(slug);

      if (local) {
        const total = local.size;
        const range = parseRange(req.headers.range, total);

        // Range presente mas inválido/além do fim -> 416 (não stream inteiro).
        if (!range && req.headers.range) {
          reply.code(416);
          reply.header('content-range', `bytes */${total}`);
          return reply.send();
        }
        if (!range) {
          reply.header('accept-ranges', 'bytes');
          reply.header('content-type', contentTypeFor(local));
          reply.header('content-length', String(total));
          reply.header('content-disposition', `inline; filename="${slug}.mp4"`);
          if (req.method === 'HEAD') return reply.send();
          return reply.send(streamRange(local, { start: 0, end: total - 1 }));
        }
        if (range.start > range.end || range.start >= total) {
          reply.code(416);
          reply.header('content-range', `bytes */${total}`);
          return reply.send();
        }
        const h = rangeHeaders(range.start, range.end, total, contentTypeFor(local));
        reply.code(206);
        reply.header('accept-ranges', 'bytes');
        for (const [k, v] of Object.entries(h)) reply.header(k, v);
        reply.header('content-disposition', `inline; filename="${slug}.mp4"`);
        if (req.method === 'HEAD') return reply.send();
        return reply.send(streamRange(local, range));
      }

      // Vídeo já apagado da VPS: as partes estão no Telegram. Servimos o range
      // pedido direto do servidor do bot-api (Range por parte), sem baixar
      // o arquivo inteiro — o player começa a reproduzir imediatamente.
      const video = await remoteVideoParts(slug);
      if (!video) return reply.code(404).send({ error: 'not found' });

      // "Proxy de caminho": aquece o file_path/cdn_path das partes em segundo
      // plano (sem baixar bytes). O primeiro viewer resolve a parte 0 no stream;
      // esta chamada resolve as demais para seeks e próximos viewers saírem sem
      // getFile. Não bloqueia o primeiro byte.
      void warmVideoOrigins(slug).catch(() => undefined);

      const total = video.size;
      const range = parseRange(req.headers.range, total);

      if (!range && req.headers.range) {
        reply.code(416);
        reply.header('content-range', `bytes */${total}`);
        reply.header('accept-ranges', 'bytes');
        return reply.send();
      }
      reply.header('accept-ranges', 'bytes');
      reply.header('content-type', contentTypeFor());
      reply.header('content-disposition', `inline; filename="${slug}.mp4"`);

      if (!range) {
        reply.header('content-length', String(total));
        if (req.method === 'HEAD') return reply.send();
        return replyStream(reply, streamRemoteRange(video, 0, total - 1), slug);
      }
      if (range.start > range.end || range.start >= total) {
        reply.code(416);
        reply.header('content-range', `bytes */${total}`);
        return reply.send();
      }
      const h = rangeHeaders(range.start, range.end, total, contentTypeFor());
      reply.code(206);
      for (const [k, v] of Object.entries(h)) reply.header(k, v);
      if (req.method === 'HEAD') return reply.send();
      return replyStream(reply, streamRemoteRange(video, range.start, range.end), slug);
  };

  // /v/<slug> e /v/<slug>.mp4 na MESMA rota: o find-my-way exige o wildcard como
  // ultimo caractere, entao o sufixo .mp4 e removido aqui dentro. A extensao faz
  // VLC, navegador e ffmpeg abrirem direto como arquivo de video.
  // Links do Telegram/canal: públicos e reproduzem em qualquer lugar.
  app.route<{ Params: { '*': string } }>({
    method: ['GET', 'HEAD'],
    url: '/v/*',
    handler: async (req, reply) => {
      const slug = decodeURIComponent(req.params['*']).replace(/\.mp4$/i, '');
      return streamVideoHandler(req as never, reply, slug);
    },
  });

  // Player web: link opaco, curto e vinculado ao navegador/sessão.
  app.route<{ Params: { '*': string } }>({
    method: ['GET', 'HEAD'],
    url: '/stream/*',
    handler: async (req, reply) => {
      const auth = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const query = req.query as { token?: string };
      const candidates = [auth, String(query?.token ?? ''), cookieValue(req, 'vod_play')]
        .map((x) => String(x).trim())
        .filter(Boolean);
      const { verifyToken } = await import('./services/webAuth.ts');
      let payload: any = null;
      for (const candidate of candidates) {
        const p: any = verifyToken(candidate);
        if (p && (p.purpose === 'web-play' || p.purpose === 'web-stream')) { payload = p; break; }
      }
      if (!payload) return reply.code(401).send({ error: 'Link expirado' });
      if (payload.ip !== req.ip || payload.ua !== uaHash(req)) {
        return reply.code(403).send({ error: 'Link vinculado a outro acesso' });
      }
      const origins = [config.vodDomain, config.webDomain].filter(Boolean).map((x) => x.replace(/\/$/, ''));
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
      const allowed = [...origins];
      if (host) {
        const scheme = String(req.headers['x-forwarded-proto'] ?? 'https').split(',')[0].trim();
        allowed.push(scheme + '://' + host, 'https://' + host, 'http://' + host);
      }
      const ref = String(req.headers.referer ?? '');
      const sec = String(req.headers['sec-fetch-site'] ?? '');
      const refOk = !ref || allowed.some((a) => ref.startsWith(a.replace(/\/$/, '') + '/'));
      if (!ref && !sec) return reply.code(403).send({ error: 'Reprodução permitida apenas no site' });
      if (!refOk) return reply.code(403).send({ error: 'Reprodução permitida apenas no site' });
      if (sec && sec !== 'same-origin' && sec !== 'same-site') return reply.code(403).send({ error: 'Reprodução permitida apenas no site' });
      const slug = decryptPlaySlug(decodeURIComponent(req.params['*']).replace(/\.mp4$/i, ''));
      if (!slug) return reply.code(404).send({ error: 'Vídeo não encontrado' });
      return streamVideoHandler(req as never, reply, slug);
    },
  });

  // ---------- PLAYGROUND M3U ----------
  // /playlist/maiuscula.m3u ou /playlist/<categoria>.m3u (gender por tipo)
  app.route<{ Params: { cat: string } }>({
    method: ['GET'],
    url: '/playlist/:cat.m3u',
    handler: async (req, reply) => {
      const { verifyToken } = await import('./services/webAuth.ts');
      const payload = verifyToken((req.headers.authorization ?? '').replace('Bearer ', ''));
      if (!payload) return reply.code(401).send({ error: 'Não autenticado' });
      const { isAdmin, hasAccess } = await import('./services/webAuth.ts');
      const u = await (await import('./services/webAuth.ts')).getUserById(payload.userId);
      if (!isAdmin(u) && !(await hasAccess(payload.userId))) {
        return reply.code(403).send({ error: 'Assinatura ativa necessária' });
      }
      const raw = req.params.cat; // ex.: "acao" ou "series" ou "todos"
      const lower = raw.toLowerCase();
      let entries;
      if (lower === 'todos' || lower === 'all') {
        entries = await listForPlaylist({});
      } else if (lower === 'series' || lower === 's') {
        entries = await listForPlaylist({ kind: 's' });
      } else if (lower === 'filmes' || lower === 'filme' || lower === 'm') {
        entries = await listForPlaylist({ kind: 'm' });
      } else {
        // tenta por categoria em filmes; se não achar, tenta em séries
        entries = await listForPlaylist({ categorySlug: lower, kind: 'm' });
        if (!entries.length) entries = await listForPlaylist({ categorySlug: lower, kind: 's' });
      }
      reply.header('content-type', 'audio/x-mpegurl; charset=utf-8');
      reply.header('content-disposition', `attachment; filename="${lower}.m3u"`);
      return reply.send(await renderM3U(entries, { title: lower, userId: payload.userId }));
    },
  });

  // /playlist/categorias (JSON)
  app.get('/playlist/categorias', async (req, reply) => {
    const kind = (req.query as { kind?: string }).kind ?? undefined;
    return { categorias: await listCategories(kind as 'm' | 's' | undefined) };
  });

  // ---------- API PARA MINI APP ----------
  // Lista videos com paginacao
  app.get('/api/videos', async (req, reply) => {
    const q = req.query as { kind?: string; category?: string; page?: string; limit?: string };
    const kind = (q.kind === 's' ? 's' : 'm') as 'm' | 's';
    const page = Math.max(1, parseInt(q.page ?? '1', 10) || 1);
    const limit = Math.min(10000, Math.max(1, parseInt(q.limit ?? '20', 10) || 20));
    const offset = (page - 1) * limit;
    const opts: Record<string, unknown> = { kind, limit, offset };
    if (q.category) opts.categorySlug = q.category;
    const [entries, total] = await Promise.all([
      listForPlaylist(opts as never),
      countForPlaylist(opts as never),
    ]);
    return {
      videos: entries.map((e: { video: { slug: string; title: string; year: number | null; duration_s: number | null; is_series: boolean; poster_url: string | null; backdrop_url: string | null; status: string }; genreName: string | null }) => ({
        slug: encryptPlaySlug(e.video.slug),
        title: e.video.title,
        year: e.video.year,
        duration: e.video.duration_s,
        isSeries: e.video.is_series,
        genre: e.genreName,
        poster: e.video.poster_url,
        backdrop: e.video.backdrop_url ?? null,
        status: e.video.status,
      })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  });

  // Busca de videos
  app.get('/api/search', async (req, reply) => {
    const q = req.query as { q?: string; kind?: string };
    const termo = (q.q ?? '').trim();
    if (termo.length < 2) return { series: [], videos: [], total: 0 };
    const { q: dbq } = await import('./db/client.ts');
    const kind = q.kind === 's' ? 's' : q.kind === 'm' ? 'm' : undefined;
    const params: unknown[] = [`%${termo}%`];

    const series: any[] = [];
    if (kind !== 'm') {
      const sr = await dbq<any>(
        `SELECT s.id, s.title, s.year, m.poster_url, m.rating
         FROM series s
         LEFT JOIN LATERAL (
           SELECT v.poster_url, v.rating
           FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id
           WHERE se.series_id = s.id AND v.status = 'COMPLETED' AND v.poster_url IS NOT NULL LIMIT 1
         ) m ON true
         WHERE s.title ILIKE $1
           AND EXISTS (SELECT 1 FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id
                       WHERE se.series_id = s.id AND v.status = 'COMPLETED')
         ORDER BY s.title_normalized ASC LIMIT 30`, params);
      series.push(...sr.rows.map((s: any) => ({
        id: s.id, title: s.title, year: s.year, poster: s.poster_url, rating: s.rating,
      })));
    }

    const videos: any[] = [];
    if (kind !== 's') {
      const r = await dbq<{ slug: string; title: string; year: number | null; status: string; poster_url: string | null; genre: string | null }>(
        `SELECT slug, title, year, status, poster_url,
           (SELECT c.name FROM video_categories vc JOIN categories c ON c.id = vc.category_id WHERE vc.video_id = videos.id LIMIT 1) AS genre
         FROM videos WHERE title ILIKE $1 AND status = 'COMPLETED' AND is_series = false
         ORDER BY title_normalized ASC LIMIT 30`, params);
      videos.push(...r.rows.map((v) => ({
        slug: encryptPlaySlug(v.slug), title: v.title, year: v.year, isSeries: false, status: v.status,
        genre: v.genre, poster: v.poster_url,
      })));
    }

    return { series, videos, total: series.length + videos.length };
  });

  // Detalhes de um video
  app.get<{ Params: { slug: string } }>('/api/video/:slug', async (req, reply) => {
    const { verifyToken } = await import('./services/webAuth.ts');
    const payload = verifyToken((req.headers.authorization ?? '').replace('Bearer ', ''));
    if (!payload) return reply.code(401).send({ error: 'Não autenticado' });
    const { isAdmin, hasAccess } = await import('./services/webAuth.ts');
    const u = await (await import('./services/webAuth.ts')).getUserById(payload.userId);
    if (!isAdmin(u) && !(await hasAccess(payload.userId))) {
      return reply.code(403).send({ error: 'Assinatura ativa necessária' });
    }
    const { q: dbq } = await import('./db/client.ts');
    const requested = decryptPlaySlug(req.params.slug) ?? req.params.slug;
    const r = await dbq<{ slug: string; title: string; year: number | null; duration_s: number | null; is_series: boolean; size_bytes: number | null; poster_url: string | null; backdrop_url: string | null; overview: string | null; rating: number | null; status: string }>(
      'SELECT slug, title, year, duration_s, is_series, size_bytes, poster_url, backdrop_url, overview, rating, status FROM videos WHERE slug = $1',
      [requested],
    );
    if (!r.rows[0]) return reply.code(404).send({ error: 'not found' });
    const v = r.rows[0];
    // Buscar detalhes do TMDB se não tiver poster
    if (!v.poster_url) {
      try {
        const { detalhesTmdb } = await import('./services/tmdb.ts');
        const det = await detalhesTmdb(v.title, v.year, v.is_series);
        if (det.casou) {
          await dbq(`UPDATE videos SET poster_url = $2, backdrop_url = $3, overview = $4, rating = $5, tmdb_id = $6 WHERE slug = $1`,
            [v.slug, det.posterUrl, det.backdropUrl, det.overview, det.rating, det.tmdbId]);
          v.poster_url = det.posterUrl;
          v.backdrop_url = det.backdropUrl;
          v.overview = det.overview;
          v.rating = det.rating;
        }
      } catch { /* ignora */ }
    }
    const playSlug = encryptPlaySlug(v.slug);
    return {
      slug: playSlug,
      title: v.title,
      year: v.year,
      duration: v.duration_s,
      isSeries: v.is_series,
      size: v.size_bytes,
      poster: v.poster_url,
      backdrop: v.backdrop_url ?? null,
      overview: v.overview,
      rating: v.rating,
      status: v.status,
      url: v.status === 'COMPLETED' ? `${config.webDomain}/stream/${playSlug}` : null,
    };
  });

  // ---------- SÉRIES (agrupadas) ----------
  app.get('/api/series', async (req, reply) => {
    const qy = req.query as { category?: string; page?: string; limit?: string };
    const page = Math.max(1, parseInt(qy.page ?? '1', 10) || 1);
    const limit = Math.min(10000, Math.max(1, parseInt(qy.limit ?? "24", 10) || 24));
    const offset = (page - 1) * limit;
    const { q: dbq } = await import('./db/client.ts');
    const params: unknown[] = [];
    let where = `WHERE EXISTS (SELECT 1 FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id WHERE se.series_id = s.id AND v.status = 'COMPLETED')`;
    if (qy.category) {
      params.push(qy.category);
      where += ` AND EXISTS (SELECT 1 FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id JOIN video_categories vc ON vc.video_id = v.id JOIN categories c ON c.id = vc.category_id WHERE se.series_id = s.id AND c.slug = $${params.length})`;
    }
    const totalR = await dbq<{ n: number }>(`SELECT count(*)::int AS n FROM series s ${where}`, params);
    const total = totalR.rows[0]?.n ?? 0;
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    params.push(limit, offset);
    const r = await dbq<any>(
      `SELECT s.id, s.title, s.year,
        m.poster_url, m.backdrop_url, m.overview, m.rating,
        COALESCE(sc.c, 0)::int AS seasons_count,
        COALESCE(ec.c, 0)::int AS episodes_count
       FROM series s
       LEFT JOIN LATERAL (
         SELECT v.poster_url, v.backdrop_url, v.overview, v.rating
           FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id
          WHERE se.series_id = s.id AND v.poster_url IS NOT NULL
          LIMIT 1
       ) m ON true
       LEFT JOIN LATERAL (SELECT count(*)::int AS c FROM seasons WHERE series_id = s.id) sc ON true
       LEFT JOIN LATERAL (SELECT count(*)::int AS c FROM seasons se JOIN episodes e ON e.season_id = se.id WHERE se.series_id = s.id) ec ON true
       ${where}
       ORDER BY s.title_normalized ASC
       LIMIT $${limitParam} OFFSET $${offsetParam}`,
      params,
    );
    return {
      series: r.rows.map((s: any) => ({
        id: s.id,
        title: s.title,
        year: s.year,
        poster: s.poster_url,
        backdrop: s.backdrop_url,
        overview: s.overview,
        rating: s.rating,
        seasons: Number(s.seasons_count ?? 0),
        episodes: Number(s.episodes_count ?? 0),
      })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  });

  app.get<{ Params: { id: string } }>('/api/series/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const { q: dbq } = await import('./db/client.ts');
    const s = await dbq<{ id: number; title: string; year: number | null }>('SELECT id, title, year FROM series WHERE id = $1', [id]);
    if (!s.rows[0]) return reply.code(404).send({ error: 'not found' });
    const meta = await dbq<{ poster_url: string | null; backdrop_url: string | null; overview: string | null; rating: number | null }>(
      `SELECT v.poster_url, v.backdrop_url, v.overview, v.rating
       FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id
       WHERE se.series_id = $1 AND v.poster_url IS NOT NULL LIMIT 1`, [id]);
    const seasons = await dbq<{ id: number; number: number; title: string | null; episode_count: number; completed_count: number }>(
      `SELECT se.id, se.number,
         se.title,
         (SELECT count(*)::int FROM episodes e WHERE e.season_id = se.id) AS episode_count,
         (SELECT count(*)::int FROM episodes e JOIN videos v ON v.id = e.video_id WHERE e.season_id = se.id AND v.status = 'COMPLETED') AS completed_count
       FROM seasons se WHERE se.series_id = $1 ORDER BY se.number`, [id]);
    const m = meta.rows[0] ?? {};
    return {
      series: {
        id: s.rows[0].id,
        title: s.rows[0].title,
        year: s.rows[0].year,
        poster: m.poster_url ?? null,
        backdrop: m.backdrop_url ?? null,
        overview: m.overview ?? null,
        rating: m.rating ?? null,
      },
      seasons: seasons.rows.map((se) => ({
        id: se.id,
        number: se.number,
        title: se.title,
        episodes: Number(se.episode_count ?? 0),
        completed: Number(se.completed_count ?? 0),
      })),
    };
  });

  app.get<{ Params: { id: string; num: string } }>('/api/series/:id/seasons/:num/episodes', async (req, reply) => {
    const id = Number(req.params.id);
    const num = Number(req.params.num);
    const { q: dbq } = await import('./db/client.ts');
    const season = await dbq<{ id: number }>('SELECT id FROM seasons WHERE series_id = $1 AND number = $2', [id, num]);
    if (!season.rows[0]) return reply.code(404).send({ error: 'not found' });
    const sid = season.rows[0].id;
    const r = await dbq<{ slug: string; title: string; year: number | null; duration_s: number | null; status: string; poster_url: string | null; number: number }>(
      `SELECT v.slug, v.title, v.year, v.duration_s, v.status, v.poster_url, e.number
       FROM episodes e JOIN videos v ON v.id = e.video_id
       WHERE e.season_id = $1 ORDER BY e.number`, [sid]);
    return {
      episodes: r.rows.map((v) => ({
        slug: encryptPlaySlug(v.slug),
        title: v.title,
        year: v.year,
        duration: v.duration_s,
        status: v.status,
        poster: v.poster_url,
        episode: v.number,
      })),
    };
  });

  // Stats do sistema
  app.get('/api/stats', async (req, reply) => {
    const { q: dbq } = await import('./db/client.ts');
    const total = await dbq<{ n: number }>(`SELECT COUNT(*)::int AS n FROM videos WHERE status='COMPLETED'`);
    const byStatus = await dbq<{ status: string; n: number }>(`SELECT status, COUNT(*)::int AS n FROM videos GROUP BY status ORDER BY n DESC`);
    const parts = await dbq<{ n: number }>(`SELECT count(*)::int AS n FROM telegram_files`);
    return { total: total.rows[0]?.n, byStatus: byStatus.rows, parts: parts.rows[0]?.n };
  });

  // ---------- ADMIN (basic auth) ----------
  const adminOnly = (handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const auth = req.headers.authorization ?? '';
      const [scheme, creds] = auth.split(' ');
      if (scheme !== 'Basic' || !creds) return reply.code(401).header('www-authenticate', 'Basic realm="vod-admin"').send({ error: 'unauthorized' });
      const decoded = Buffer.from(creds, 'base64').toString('utf8');
      const [u, p] = decoded.split(':');
      if (u !== config.panelUser || p !== config.panelPass) {
        return reply.code(401).header('www-authenticate', 'Basic realm="vod-admin"').send({ error: 'unauthorized' });
      }
      return handler(req, reply);
    };

  app.post('/admin/import', adminOnly(async (req, reply) => {
    const { url, name, limit } = req.body as { url?: string; name?: string; limit?: number };
    if (!url) return reply.code(400).send({ error: 'url é obrigatória' });
    const r = await importM3U(url, { name, limit });
    return r;
  }));

  app.get('/admin', adminOnly(async (_req, reply) => {
    const fontes = await listarFontes();
    return reply.type('text/html; charset=utf-8').send(renderAdmin(fontes));
  }));

  app.get('/admin/', adminOnly(async (_req, reply) => {
    const fontes = await listarFontes();
    return reply.type('text/html; charset=utf-8').send(renderAdmin(fontes));
  }));

  app.get('/admin/sources', adminOnly(async () => {
    return { sources: await listarFontes() };
  }));

  app.post<{ Params: { id: string } }>('/admin/sources/:id/priority', adminOnly(async (req, reply) => {
    const f = await definirPrioridadeFonte(Number((req.params as { id: string }).id));
    if (!f) return reply.code(404).send({ error: 'playlist não encontrada ou desativada' });
    return { ok: true, fonte: f };
  }));

  app.post<{ Params: { id: string } }>('/admin/sources/:id/disable', adminOnly(async (req, reply) => {
    const f = await definirFonteAtiva(Number((req.params as { id: string }).id), false);
    if (!f) return reply.code(404).send({ error: 'playlist não encontrada' });
    return { ok: true, fonte: f };
  }));

  app.post<{ Params: { id: string } }>('/admin/sources/:id/enable', adminOnly(async (req, reply) => {
    const f = await definirFonteAtiva(Number((req.params as { id: string }).id), true);
    if (!f) return reply.code(404).send({ error: 'playlist não encontrada' });
    return { ok: true, fonte: f };
  }));

  app.post('/admin/sources/priority/clear', adminOnly(async () => {
    await limparPrioridadeFonte();
    return { ok: true };
  }));

  app.get('/admin/stats', adminOnly(async () => {
    const { q } = await import('./db/client.ts');
    const total = await q<{ n: number }>(`SELECT COUNT(*)::int AS n FROM videos WHERE status='COMPLETED'`);
    const byStatus = await q<{ status: string; n: number }>(`SELECT status, COUNT(*)::int AS n FROM videos GROUP BY status ORDER BY n DESC`);
    const parts = await q<{ n: number; bytes: string }>(`SELECT count(*)::int AS n, COALESCE(sum(size_bytes),0)::bigint AS bytes FROM telegram_files`);
    const chats = await q<{ chat_id: string; n: number }>(`SELECT chat_id, count(*)::int AS n FROM telegram_files GROUP BY chat_id`);
    return { total: total.rows[0]?.n, byStatus: byStatus.rows, parts: parts.rows[0], chats: chats.rows };
  }));

  // Download temporário do pacote de instalação, protegido por token.
  // Rota removível: some assim que o arquivo é baixado uma vez.
  const pacote = process.env.DOWNLOAD_PACOTE;
  if (pacote) {
    app.get<{ Querystring: { t?: string } }>(`/pacote/${pacote}`, async (req, reply) => {
      if (req.query.t !== pacote) return reply.code(404).send({ error: 'not found' });
      const arquivo = process.env.DOWNLOAD_PACOTE_FILE ?? '/tmp/vod-system.zip';
      const fs = await import('node:fs');
      if (!fs.existsSync(arquivo)) return reply.code(410).send({ error: 'pacote ja removido' });
      const buf = fs.readFileSync(arquivo);
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', 'attachment; filename="vod-system.zip"');
      return reply.send(buf);
    });
  }

  // ---------- WEB AUTH & SUBSCRIPTION ----------
  const { registerUser, loginUser, verifyToken, getUserById, getActiveSubscription, hasActiveSubscription, createSubscription, createPayment, updatePaymentStatus, createTicket, listTickets, replyTicket } = await import('./services/webAuth.ts');

  // Middleware de autenticação
  const authMiddleware = async (req: any, reply: any) => {
    const auth = req.headers.authorization ?? '';
    const token = auth.replace('Bearer ', '');
    const payload = verifyToken(token);
    if (!payload) return reply.code(401).send({ error: 'Não autenticado' });
    req.userId = payload.userId;
    req.userEmail = payload.email;
  };

  // Cadastro
  app.post('/api/auth/register', async (req, reply) => {
    const { email, password, name } = req.body as { email?: string; password?: string; name?: string };
    if (!email || !password) return reply.code(400).send({ error: 'Email e senha obrigatórios' });
    if (password.length < 6) return reply.code(400).send({ error: 'Senha deve ter pelo menos 6 caracteres' });
    try {
      const user = await registerUser(email, password, name);
      // Enviar email de verificação
      const { createVerificationToken, sendVerificationEmail } = await import('./services/webAuth.ts');
      const verifyToken = await createVerificationToken(user.id);
      await sendVerificationEmail(email, verifyToken);
      return { user, message: 'Cadastro realizado! Verifique seu email para confirmar.' };
    } catch (e: any) {
      if (e.message?.includes('unique')) return reply.code(409).send({ error: 'Email já cadastrado' });
      return reply.code(500).send({ error: 'Erro ao cadastrar' });
    }
  });

  // Verificar email
  app.get('/api/auth/verify-email', async (req, reply) => {
    const token = (req.query as { token?: string }).token;
    if (!token) return reply.code(400).send({ error: 'Token obrigatório' });
    const { verifyEmail } = await import('./services/webAuth.ts');
    const ok = await verifyEmail(token);
    if (!ok) return reply.code(400).send({ error: 'Token inválido ou expirado' });
    return { message: 'Email verificado com sucesso!' };
  });

  // Login
  app.post('/api/auth/login', async (req, reply) => {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) return reply.code(400).send({ error: 'Email e senha obrigatórios' });
    const result = await loginUser(email, password);
    if (!result) return reply.code(401).send({ error: 'Email ou senha incorretos' });
    // Verificar se email foi confirmado
    const u = await getUserById(result.user.id);
    if (!u?.email_verified) return reply.code(403).send({ error: 'Email não verificado. Verifique sua caixa de entrada.' });
    return result;
  });

  // Solicitar reset de senha
  app.post('/api/auth/forgot-password', async (req, reply) => {
    const { email } = req.body as { email?: string };
    if (!email) return reply.code(400).send({ error: 'Email obrigatório' });
    const { requestPasswordReset, sendPasswordResetEmail } = await import('./services/webAuth.ts');
    const token = await requestPasswordReset(email);
    // Sempre retorna sucesso (não revela se email existe)
    if (token) {
      await sendPasswordResetEmail(email, token);
      logger.info({ email }, 'Reset de senha solicitado');
    }
    return { message: 'Se o email existir, um link de recuperação será enviado.' };
  });

  // Trocar senha (usuário logado)
  app.post('/api/auth/change-password', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
    if (!currentPassword || !newPassword) return reply.code(400).send({ error: 'Senha atual e nova obrigatórias' });
    if (newPassword.length < 6) return reply.code(400).send({ error: 'Nova senha deve ter pelo menos 6 caracteres' });
    const { q: dbq } = await import('./db/client.ts');
    const r = await dbq<{ password_hash: string }>('SELECT password_hash FROM web_users WHERE id = $1', [req.userId]);
    if (!r.rows[0]) return reply.code(404).send({ error: 'Usuário não encontrado' });
    const bcrypt = await import('bcrypt');
    const ok = await bcrypt.default.compare(currentPassword, r.rows[0].password_hash);
    if (!ok) return reply.code(401).send({ error: 'Senha atual incorreta' });
    const hash = await bcrypt.default.hash(newPassword, 10);
    await dbq('UPDATE web_users SET password_hash = $2, updated_at = now() WHERE id = $1', [req.userId, hash]);
    return { ok: true, message: 'Senha alterada com sucesso' };
  });

  // Admin: trocar senha de usuário
  app.post<{ Params: { id: string } }>('/api/admin/users/:id/password', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await (await import('./services/webAuth.ts')).getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const { password } = req.body as { password?: string };
    if (!password || password.length < 6) return reply.code(400).send({ error: 'Senha deve ter pelo menos 6 caracteres' });
    const bcrypt = await import('bcrypt');
    const hash = await bcrypt.default.hash(password, 10);
    const { q: dbq } = await import('./db/client.ts');
    await dbq('UPDATE web_users SET password_hash = $2, updated_at = now() WHERE id = $1', [Number(req.params.id), hash]);
    return { ok: true, message: 'Senha alterada' };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/verify-email', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await (await import('./services/webAuth.ts')).getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const { q: dbq } = await import('./db/client.ts');
    await dbq('UPDATE web_users SET email_verified = true, verification_token = NULL, verification_expires = NULL WHERE id = $1', [Number(req.params.id)]);
    return { ok: true, message: 'Email verificado' };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/users/:id', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await (await import('./services/webAuth.ts')).getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const { q: dbq } = await import('./db/client.ts');
    const id = Number(req.params.id);
    await dbq('DELETE FROM web_subscriptions WHERE user_id = $1', [id]);
    await dbq('DELETE FROM web_payments WHERE user_id = $1', [id]);
    await dbq('DELETE FROM web_tickets WHERE user_id = $1', [id]);
    await dbq('DELETE FROM web_users WHERE id = $1', [id]);
    return { ok: true, message: 'Usuário excluído' };
  });

  // Resetar senha com token
  app.post('/api/auth/reset-password', async (req, reply) => {
    const { token, password } = req.body as { token?: string; password?: string };
    if (!token || !password) return reply.code(400).send({ error: 'Token e senha obrigatórios' });
    if (password.length < 6) return reply.code(400).send({ error: 'Senha deve ter pelo menos 6 caracteres' });
    const { resetPassword } = await import('./services/webAuth.ts');
    const ok = await resetPassword(token, password);
    if (!ok) return reply.code(400).send({ error: 'Token inválido ou expirado' });
    return { message: 'Senha alterada com sucesso' };
  });

  // Perfil do usuário
  app.get('/api/auth/me', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await getUserById(req.userId);
    if (!user) return reply.code(404).send({ error: 'Usuário não encontrado' });
    const sub = await getActiveSubscription(req.userId);
    return { user, subscription: sub };
  });

  // Status da assinatura
  app.get('/api/subscription/status', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { getUserById } = await import('./services/webAuth.ts');
    const user = await getUserById(req.userId);
    if (user?.is_admin) return { active: true, subscription: { id: 0, status: 'active', expires_at: null } };
    const sub = await getActiveSubscription(req.userId);
    return { active: !!sub, subscription: sub };
  });

  // Token curto para a URL + cookie HttpOnly para manter a sessão de reprodução.
  app.get('/api/playback-token', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { getUserById, isAdmin, hasAccess, createPlaybackToken, createStreamCookieToken } = await import('./services/webAuth.ts');
    const user = await getUserById(req.userId);
    if (!isAdmin(user) && !(await hasAccess(req.userId))) {
      return reply.code(403).send({ error: 'Assinatura ativa necessária' });
    }
    const email = req.userEmail || user?.email || '';
    const cookieToken = createStreamCookieToken(req.userId, email, req.ip, uaHash(req));
    reply.header('Set-Cookie', `vod_play=${cookieToken}; Path=/; Max-Age=21600; HttpOnly; Secure; SameSite=Strict`);
    return { token: createPlaybackToken(req.userId, email, req.ip, uaHash(req)) };
  });

  // Criar pagamento (Mercado Pago)
  app.post('/api/subscription/create', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await getUserById(req.userId);
    if (!user) return reply.code(404).send({ error: 'Usuário não encontrado' });
    const body = req.body as { paymentMethod?: string; cpf?: string; phone?: string; name?: string };
    const cpf = String(body?.cpf ?? '').replace(/\D/g, '');
    const phone = String(body?.phone ?? '').replace(/\D/g, '');
    const nome = String(body?.name ?? user.name ?? '').trim();
    if (!cpf || cpf.length < 11) return reply.code(400).send({ error: 'CPF obrigatório' });
    if (!phone || phone.length < 10) return reply.code(400).send({ error: 'Telefone obrigatório' });
    const { getSetting } = await import('./services/settings.ts');
    const priceStr = await getSetting('subscription_price');
    const price = priceStr ? Number(priceStr) : 7.90;
    const subId = await createSubscription(req.userId);
    const paymentId = await createPayment(req.userId, subId, price);
    try {
      const { criarPagamentoSyncPay } = await import('./services/syncPay.ts');
      const { pixCode, identifier } = await criarPagamentoSyncPay(
        req.userId,
        user.email,
        nome,
        cpf,
        phone,
        price,
        `${config.webDomain}/api/webhook/syncpay`,
        `user:${req.userId}:sub:${subId}`,
      );
      const { q: dbq2 } = await import('./db/client.ts');
      await dbq2('UPDATE web_payments SET gateway_id = $2 WHERE id = $1', [paymentId, identifier]);
      return { subscriptionId: subId, paymentId, pixCode, identifier, message: 'PIX gerado. Pague para ativar a assinatura.' };
    } catch (e: any) {
      logger.error({ err: e.message }, 'falha ao criar pagamento SyncPay');
      return reply.code(500).send({ error: 'Erro ao criar pagamento' });
    }
  });

  // Webhook SyncPay
  app.post('/api/webhook/syncpay', async (req, reply) => {
    const body = req.body as any;
    logger.info({ body }, 'Webhook SyncPay recebido');
    const data = body?.data ?? body;
    const status = String(data?.status ?? data?.payment_status ?? body?.status ?? '').toLowerCase();
    const ext = String(data?.external_reference ?? data?.externalReference ?? body?.external_reference ?? '');
    const m = ext.match(/user:(\d+):sub:(\d+)/);
    let subId = m ? Number(m[2]) : null;
    const identifier = data?.identifier ?? data?.id ?? body?.identifier ?? body?.id;
    if (!subId && identifier) {
      const { q: dbq } = await import('./db/client.ts');
      const r = await dbq<{ subscription_id: number }>('SELECT subscription_id FROM web_payments WHERE gateway_id = $1 LIMIT 1', [String(identifier)]);
      if (r.rows[0]) subId = Number(r.rows[0].subscription_id);
    }
    if (identifier && !subId) {
      try {
        const { consultarTransacaoSyncPay } = await import('./services/syncPay.ts');
        const st = await consultarTransacaoSyncPay(String(identifier));
        logger.info({ identifier, st }, 'status consultado');
      } catch {}
    }
    if (subId && (status === 'paid' || status === 'approved' || status === 'completed' || status === 'paid_out')) {
      const { activateSubscription } = await import('./services/webAuth.ts');
      await activateSubscription(subId, 'syncpay', String(identifier ?? ''));
      const { q: dbq } = await import('./db/client.ts');
      await dbq(`UPDATE web_payments SET status = 'approved', gateway_id = $2, paid_at = now() WHERE subscription_id = $1 AND status = 'pending'`, [subId, String(identifier ?? '')]);
      logger.info({ subId }, 'assinatura ativada via webhook SyncPay');
    }
    return { ok: true };
  });

  // Webhook do Mercado Pago
  app.post('/api/webhook/mercadopago', async (req, reply) => {
    const body = req.body as any;
    const { processarWebhookMercadoPago } = await import('./services/mercadoPago.ts');
    const r = await processarWebhookMercadoPago(body);
    return { ok: true, ...r };
  });

  // Tickets de suporte
  app.post('/api/tickets', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { subject, message } = req.body as { subject?: string; message?: string };
    if (!subject || !message) return reply.code(400).send({ error: 'Assunto e mensagem obrigatórios' });
    const id = await createTicket(req.userId, subject, message);
    return { id, message: 'Ticket criado com sucesso' };
  });

  app.get('/api/tickets', { preHandler: authMiddleware }, async (req: any, reply) => {
    const tickets = await listTickets(req.userId);
    return { tickets };
  });

  // Histórico de episódios assistidos (por usuário)
  app.get('/api/watch-history', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { q: dbq } = await import('./db/client.ts');
    const sid = (req.query as any)?.seriesId;
    let sql = `SELECT series_id, season, episode, watched_at FROM web_watch_history WHERE user_id = $1`;
    const params: unknown[] = [req.userId];
    if (sid !== undefined && sid !== '') {
      sql += ' AND series_id = $2';
      params.push(Number(sid));
    }
    sql += ' ORDER BY watched_at DESC';
    const r = await dbq<any>(sql, params);
    return {
      history: r.rows.map((x: any) => ({
        seriesId: String(x.series_id), season: Number(x.season),
        episode: Number(x.episode), watchedAt: x.watched_at,
      })),
    };
  });

  app.post('/api/watch-history', { preHandler: authMiddleware }, async (req: any, reply) => {
    const { seriesId, season, episode } = req.body as {
      seriesId?: string | number; season?: number; episode?: number;
    };
    const sid = Number(seriesId);
    const s = Number(season);
    const e = Number(episode);
    if (!Number.isFinite(sid) || !Number.isFinite(s) || !Number.isFinite(e) || s < 1 || e < 1) {
      return reply.code(400).send({ error: 'Dados de episódio inválidos' });
    }
    const { q: dbq } = await import('./db/client.ts');
    await dbq(
      `INSERT INTO web_watch_history (user_id, series_id, season, episode, watched_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (user_id, series_id, season, episode) DO UPDATE SET watched_at = now()`,
      [req.userId, sid, s, e],
    );
    return { ok: true };
  });

  // Admin: listar tickets
  app.get('/api/admin/tickets', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const tickets = await listTickets();
    return { tickets };
  });

  // Admin: responder ticket
  app.post<{ Params: { id: string } }>('/api/admin/tickets/:id/reply', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const { reply: r } = req.body as { reply?: string };
    if (!r) return reply.code(400).send({ error: 'Resposta obrigatória' });
    await replyTicket(Number(req.params.id), r);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/tickets/:id', { preHandler: authMiddleware }, async (req: any, reply) => {
    const user = await getUserById(req.userId);
    if (!user?.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
    const { q: dbq } = await import('./db/client.ts');
    await dbq('DELETE FROM web_tickets WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // Admin: dashboard de usuários/assinaturas/pagamentos
  const adminGuard = async (req: any, reply: any) => {
    const { getUserById } = await import('./services/webAuth.ts');
    const user = await getUserById(req.userId);
    if (!user || !user.is_admin) return reply.code(403).send({ error: 'Acesso negado' });
  };

  app.get('/api/admin/users', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { q: dbq } = await import('./db/client.ts');
    const r = await dbq<any>(`
      SELECT u.id, u.email, u.name, u.status, u.email_verified, u.is_admin, u.created_at,
        s.status AS sub_status, s.expires_at AS sub_expires
      FROM web_users u
      LEFT JOIN LATERAL (SELECT status, expires_at FROM web_subscriptions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) s ON true
      ORDER BY u.created_at DESC LIMIT 200`);
    return { users: r.rows };
  });

  app.get('/api/admin/subscriptions', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { q: dbq } = await import('./db/client.ts');
    const r = await dbq<any>(`
      SELECT s.id, s.user_id, u.email, s.status, s.started_at, s.expires_at, s.payment_method, s.gateway_id, s.created_at
      FROM web_subscriptions s JOIN web_users u ON u.id = s.user_id
      ORDER BY s.created_at DESC LIMIT 200`);
    return { subscriptions: r.rows };
  });

  app.get('/api/admin/payments', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { q: dbq } = await import('./db/client.ts');
    const r = await dbq<any>(`
      SELECT p.id, p.user_id, u.email, p.subscription_id, p.amount, p.status, p.gateway_id, p.paid_at, p.created_at
      FROM web_payments p JOIN web_users u ON u.id = p.user_id
      ORDER BY p.created_at DESC LIMIT 200`);
    return { payments: r.rows };
  });

  // Tendências (TMDB) filtradas pelo catálogo disponível
  app.get('/api/trending', async (req, reply) => {
    const { chaveTmdb } = await import('./services/tmdb.ts');
    const chave = await chaveTmdb();
    const { q: dbq } = await import('./db/client.ts');
    const items: any[] = [];
    const seen = new Set<string>();
    if (chave) {
      for (const type of ['movie', 'tv']) {
        const isSeries = type === 'tv';
        try {
          const r = await fetch(`https://api.themoviedb.org/3/trending/${type}/week?api_key=${chave}&language=pt-BR`);
          const j = await r.json() as any;
          for (const t of (j?.results ?? []).slice(0, 15)) {
            const title = t.title || t.name;
            if (!title) continue;
            if (isSeries) {
              const s = await dbq<{ id: number; title: string; year: number | null }>(
                `SELECT id, title, year FROM series WHERE lower(title) = lower($1) LIMIT 1`, [title]);
              if (!s.rows[0]) continue;
              const sid = s.rows[0].id;
              const meta = await dbq<{ poster_url: string | null; backdrop_url: string | null; overview: string | null; rating: number | null }>(
                `SELECT v.poster_url, v.backdrop_url, v.overview, v.rating
                 FROM seasons se JOIN episodes e ON e.season_id = se.id JOIN videos v ON v.id = e.video_id
                 WHERE se.series_id = $1 AND v.poster_url IS NOT NULL LIMIT 1`, [sid]);
              const m = meta.rows[0] ?? {};
              const key = 's:' + sid;
              if (seen.has(key)) continue;
              seen.add(key);
              items.push({
                type: 'series', id: sid, title: s.rows[0].title, year: s.rows[0].year,
                poster: m.poster_url ?? null, backdrop: m.backdrop_url ?? t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null,
                overview: m.overview ?? t.overview ?? null,
                rating: m.rating ?? (t.vote_average ? Math.round(t.vote_average * 10) / 10 : null),
              });
            } else {
              let v = await dbq<{ slug: string; title: string; year: number | null; poster_url: string | null; backdrop_url: string | null; overview: string | null; rating: number | null }>(
                `SELECT slug, title, year, poster_url, backdrop_url, overview, rating
                 FROM videos WHERE is_series = false AND status = 'COMPLETED' AND lower(title) = lower($1) LIMIT 1`, [title]);
              if (!v.rows[0]) {
                v = await dbq<{ slug: string; title: string; year: number | null; poster_url: string | null; backdrop_url: string | null; overview: string | null; rating: number | null }>(
                  `SELECT slug, title, year, poster_url, backdrop_url, overview, rating
                   FROM videos WHERE is_series = false AND status = 'COMPLETED' AND title ILIKE $1 LIMIT 1`, [title + '%']);
              }
              if (!v.rows[0]) continue;
              const row = v.rows[0];
              const key = 'm:' + row.slug;
              if (seen.has(key)) continue;
              seen.add(key);
              items.push({
                type: 'movie', slug: encryptPlaySlug(row.slug), title: row.title, year: row.year,
                poster: row.poster_url ?? (t.poster_path ? `https://image.tmdb.org/t/p/w500${t.poster_path}` : null),
                backdrop: row.backdrop_url ?? (t.backdrop_path ? `https://image.tmdb.org/t/p/w1280${t.backdrop_path}` : null),
                overview: row.overview ?? t.overview ?? null,
                rating: row.rating ?? (t.vote_average ? Math.round(t.vote_average * 10) / 10 : null),
              });
            }
          }
        } catch (e) { /* ignora */ }
      }
    }
    // fallback: if no matches, return recent completed videos
    if (!items.length) {
      const r = await dbq<any>(`SELECT slug, title, year, poster_url, backdrop_url, overview, rating FROM videos WHERE status='COMPLETED' AND title ~ '[A-Za-z0-9À-ÿ]' ORDER BY created_at DESC LIMIT 12`);
      for (const row of r.rows) {
        items.push({ type: 'movie', slug: encryptPlaySlug(row.slug), title: row.title, year: row.year, poster: row.poster_url, backdrop: row.backdrop_url, overview: row.overview, rating: row.rating });
      }
    }
    return { items };
  });

  // Admin: renovar/banir usuários
  app.post<{ Params: { id: string } }>('/api/admin/users/:id/renew', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { activateSubscription, createSubscription } = await import('./services/webAuth.ts');
    const userId = Number(req.params.id);
    const subId = await createSubscription(userId);
    await activateSubscription(subId, 'admin', 'manual');
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/ban', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { q: dbq } = await import('./db/client.ts');
    await dbq(`UPDATE web_users SET status = 'banned' WHERE id = $1`, [Number(req.params.id)]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/unban', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { q: dbq } = await import('./db/client.ts');
    await dbq(`UPDATE web_users SET status = 'active' WHERE id = $1`, [Number(req.params.id)]);
    return { ok: true };
  });

  // Settings públicas
  app.get('/api/settings', async () => {
    const { getSetting } = await import('./services/settings.ts');
    const systemName = (await getSetting('system_name')) ?? 'VOD Premium';
    const priceStr = await getSetting('subscription_price');
    const subscriptionPrice = priceStr ? Number(priceStr) : 7.90;
    return { systemName, subscriptionPrice };
  });

  // Admin: salvar settings
  app.post('/api/admin/settings', { preHandler: authMiddleware }, async (req: any, reply) => {
    await adminGuard(req, reply);
    if (reply.sent) return;
    const { systemName, subscriptionPrice } = req.body as { systemName?: string; subscriptionPrice?: number };
    if (systemName) {
      const { setSetting } = await import('./services/settings.ts');
      await setSetting('system_name', systemName);
    }
    if (subscriptionPrice !== undefined && Number.isFinite(subscriptionPrice) && subscriptionPrice > 0) {
      const { setSetting } = await import('./services/settings.ts');
      await setSetting('subscription_price', String(subscriptionPrice));
    }
    return { ok: true };
  });

  return app;
}

export type { FastifyRequest, FastifyReply };
export { logger, config };