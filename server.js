import express from 'express';
import path from 'path';
import { fileURLToPath } from 'node:url';

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM = process.env.VOD_UPSTREAM || 'http://127.0.0.1:8082';
const PORT = Number(process.env.PORT || 3001);
const DIST = process.env.VOD_DIST || path.join(__dirname, 'client', 'dist');

app.use(express.json());

// Arquivos estáticos do build React (JS/CSS com hash)
app.use(express.static(DIST, { index: false, maxAge: '1h' }));

// proxy helper
async function proxy(req, res, pathname) {
  const url = UPSTREAM + pathname + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
  const headers = { ...req.headers, host: '127.0.0.1:8082' };
  delete headers['content-length'];
  const r = await fetch(url, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
  });
  res.status(r.status);
  r.headers.forEach((v, k) => {
    if (!['content-encoding', 'transfer-encoding'].includes(k)) res.setHeader(k, v);
  });
  const buf = Buffer.from(await r.arrayBuffer());
  res.send(buf);
}

app.get('/api/playlist/categorias', async (req, res) => {
  const kind = req.query.kind || '';
  const url = UPSTREAM + '/playlist/categorias' + (kind ? '?kind=' + encodeURIComponent(kind) : '');
  try {
    const r = await fetch(url);
    const d = await r.json();
    res.json(d);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.all('/api/*', (req, res) => proxy(req, res, req.path).catch(e => res.status(502).json({ error: e.message })));
app.all('/v/*', (req, res) => proxy(req, res, req.path).catch(e => res.status(502).end()));
app.all('/stream/*', (req, res) => proxy(req, res, req.path).catch(e => res.status(502).end()));

// SPA fallback: qualquer rota não-API/devolve o index do React
app.get('*', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(DIST, 'index.html'));
});

app.listen(PORT, () => console.log('vod-web on', PORT, '->', DIST));
