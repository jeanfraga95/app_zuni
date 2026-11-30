# Cine Zunivox

Repositório com dois sistemas separados:

- **Web (raiz)** — frontend React (Vite) + proxy Express.
- **VOD (`vod/`)** — backend/API que importa, baixa, processa e envia vídeos para o Telegram, além de servir streaming e APIs do sistema.

## Estrutura

```text
.
├── client/                 # Frontend React
│   ├── src/App.jsx
│   ├── src/styles.css
│   └── ...
├── server.js               # Express: estáticos do build + proxy /api, /v, /stream
├── package.json
└── vod/                    # Sistema VOD/Telegram (backend)
    ├── src/                # API Fastify, bot, workers, serviços, DB
    ├── migrations/         # SQL migrations
    ├── scripts/            # Scripts de manutenção/diagnóstico
    ├── docs/
    ├── package.json
    ├── tsconfig.json
    └── .env.example
```

## Web (frontend + proxy)

```bash
npm ci
cd client && npm ci && npm run build && cd ..
npm start
```

Variáveis opcionais:

- `PORT` — porta do Express (padrão `3001`)
- `VOD_UPSTREAM` — API VOD (padrão `http://127.0.0.1:8082`)
- `VOD_DIST` — diretório do build (padrão `client/dist`)

Na VPS, o `vod-web.service` roda `node server.js` atrás do nginx. O build `client/dist` não é versionado.

## VOD backend (`vod/`)

Sistema responsável por:

- importar fontes/playlists e cadastrar vídeos;
- baixar vídeos na VPS;
- processar/fatiar quando necessário;
- enviar partes para canais/storage do Telegram;
- servir API de catálogo, busca, auth, assinatura, tickets e streaming;
- gerar links fixos do Telegram em `/v/<slug>.mp4` e links protegidos do web em `/stream/...`.

Configuração por variáveis de ambiente. Use `vod/.env.example` como base e **nunca** versione `.env`.

Pontos importantes:

- `VOD_DOMAIN` — domínio usado pelos links fixos do Telegram (`/v/...`) e playlists.
- `WEB_DOMAIN` — domínio do sistema web (confirmação de e-mail, reset de senha, player `/stream`, webhooks/pagamentos). Se vazio, usa `VOD_DOMAIN`.

## Deploy / recuperação

A pasta `deploy/` contém cópias de referência de nginx e systemd usadas na VPS. Certificados, chaves, `.env`, sessões e backups não são versionados.

## Segurança

Nenhum `.env`, token, senha, sessão MTProto, backup ou artefato de runtime é versionado. A chave de deploy fica apenas na VPS em `/root/.ssh/id_ed25519_app_zuni`.
