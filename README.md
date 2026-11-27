# Cine Zunivox — frontend + proxy

Site VOD em React (Vite) com servidor Express que entrega o build e faz proxy da API e dos vídeos.

## Estrutura

- `client/src/App.jsx` — app React: catálogo, busca, séries/temporadas/episódios, player, auth, assinatura, tickets, painel Admin e histórico de episódios.
- `client/src/styles.css` — estilos do app.
- `server.js` — estáticos do build + proxy `/api/*` e `/v/*` para a API VOD.

## Rodando

```bash
npm ci
cd client
npm ci
npm run build
cd ..
npm start
```

Variáveis opcionais:

- `PORT` — porta do Express (padrão `3001`)
- `VOD_UPSTREAM` — API VOD (padrão `http://127.0.0.1:8082`)
- `VOD_DIST` — diretório do build (padrão `client/dist`)

## Produção

Na VPS o serviço `vod-web.service` roda `node server.js` em `/root/vod-web`, atrás do nginx nas portas `2083`/`9443`. O build em `client/dist` é gerado por `npm run build` (não é versionado).

## Histórico de episódios

O histórico é salvo no `localStorage` e, quando o usuário está logado, sincronizado com `GET/POST /api/watch-history` da API VOD (tabela `web_watch_history`). Sem essas rotas, o site continua funcionando com histórico apenas no navegador.

## Segurança

Nenhum `.env`, token, senha ou sessão é versionado. A chave de deploy fica apenas na VPS em `/root/.ssh/id_ed25519_app_zuni`.
