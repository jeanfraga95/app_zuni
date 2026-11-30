# Cine Zunivox

Repositório com dois sistemas separados:

- **Web (raiz)** — frontend React (Vite) + proxy Express.
- **VOD (`vod/`)** — backend/API que importa, baixa, processa e envia vídeos para o Telegram, além de servir streaming e APIs do sistema.

## Estrutura

```text
.
├── client/                 # Frontend React (WEB)
│   ├── src/App.jsx
│   ├── src/styles.css
│   └── ...
├── server.js               # Proxy/estáticos Express (WEB)
├── package.json            # Dependências do proxy web
├── deploy/                 # Nginx/systemd de referência para reinstalação
└── vod/                    # Backend VOD (WEB + TELEGRAM)
    ├── src/
    ├── migrations/
    ├── scripts/
    ├── docs/
    ├── package.json
    ├── tsconfig.json
    └── .env.example
```

## O que faz parte de cada sistema

### Sistema WEB (site para usuários)

- **Raiz / frontend e proxy**
  - `client/` — interface React: catálogo, busca, séries/temporadas/episódios, player, login/cadastro, recuperação de senha, assinatura PIX, tickets e painel Admin.
  - `server.js` — serve o build do React e faz proxy para a API VOD (`/api/*`, `/v/*`, `/stream/*`).
  - `package.json`, `package-lock.json` — dependências do proxy web.
- **Backend em `vod/` usado pelo web**
  - `vod/src/app.ts` — rotas HTTP da API web: auth, busca, catálogo, player, playback-token, assinatura, tickets, admin, watch-history, `/v/*` público e `/stream/*` protegido.
  - `vod/src/services/webAuth.ts` — cadastro/login, JWT, verificação de e-mail, reset de senha, token de playback.
  - `vod/src/services/syncPay.ts`, `vod/src/services/mercadoPago.ts` — pagamentos/webhooks.
  - `vod/src/services/settings.ts` — configurações do sistema.
  - `vod/src/services/playlists.ts` — listagem/busca usada pelo catálogo.
  - `vod/migrations/009_watch_history.sql` — histórico de episódios do web.
  - `deploy/nginx/vod-ts.conf` e `deploy/systemd/vod-web.service` — implantação do web.

### Sistema TELEGRAM/VOD (download, processamento e envio)

- **Entrada e automação**
  - `vod/src/bot.ts`, `vod/src/bot-only.ts` — bot/comandos Telegram, importação e operação.
  - `vod/src/services/canalTelegram.ts` — publicação/integração com canais.
  - `vod/src/services/importer.ts`, `vod/src/services/m3uParser.ts` — importação de fontes/M3U.
- **Pipeline de mídia**
  - `vod/src/workers/` — workers de download, processamento e upload.
  - `vod/src/services/mtprotoDownload.ts`, `vod/src/services/mtprotoStream.ts`, `vod/src/services/mtprotoSaude.ts` — MTProto/download/stream.
  - `vod/src/services/ffmpeg.ts` — processamento de mídia.
  - `vod/src/services/telegramApi.ts`, `vod/src/services/telegramTransporte.ts`, `vod/src/services/tgStream.ts` — envio/stream pelo Telegram.
  - `vod/src/services/fonteSaude.ts`, `vod/src/services/reparoIA.ts`, `vod/src/services/autocorrecao.ts`, `vod/src/services/dedup*.ts` — saúde, reparo, deduplicação e correções.
- **Infra do pipeline**
  - `vod/src/db/`, `vod/migrations/001_init.sql` até `008_*.sql` — banco e estrutura do VOD.
  - `vod/src/queue/` — filas.
  - `vod/scripts/` — diagnóstico, reparo, reprocessamento e manutenção.
  - `deploy/systemd/vod-api.service`, `vod-worker.service`, `vod-bot.service`, `telegram-bot-api.service` — serviços da VPS.

> Observação: `vod/src/app.ts`, `vod/src/config/`, `vod/src/db/` e partes de `vod/src/services/` são compartilhados; eles dão suporte tanto ao site web quanto ao pipeline Telegram.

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
