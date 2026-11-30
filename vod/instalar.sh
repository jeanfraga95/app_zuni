#!/usr/bin/env bash
# ============================================================================
#  Instalador do sistema VOD Premium
# ----------------------------------------------------------------------------
#  Instala TUDO do zero: Docker (Postgres + Redis + Local Bot API), Node,
#  código-fonte, banco de dados, nginx com HTTPS e os serviços systemd.
#
#  Uso:
#      sudo bash instalar.sh
#      sudo bash instalar.sh --dominio vods.exemplo.com --restaurar /root/bkp.tar.gz
#
#  Se rodar sem argumentos, o script pergunta tudo interativamente.
# ============================================================================
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARQ_ENV_BACKUP=""
DIR_SISTEMA=/root/vod
BACKUP_DIR="${BACKUP_DIR:-$DIR_SISTEMA/backups}"
DIR_DADOS=/var/lib/vod-tgapi
PORTA_API=8082
ASSINAR_NOVO=0

# ---------- apresentacao ----------
c_ok(){ printf '\033[32m%s\033[0m\n' "$*"; }
c_av(){ printf '\033[33m%s\033[0m\n' "$*"; }
c_er(){ printf '\033[31m%s\033[0m\n' "$*" >&2; }
c_ti(){ printf '\033[36m%s\033[0m\n' "$*"; }
titulo(){ printf '\n\033[1;36m══ %s\033[0m\n' "$*"; }
passou(){ printf '  \033[32m✓\033[0m %s\n' "$*"; }
falhou(){ printf '  \033[31m✗ %s\033[0m\n' "$*"; }
aviso(){ printf '  \033[33m!\033[0m %s\n' "$*"; }

# Funcao que roda um passo e aborta se falhar, mostrando o motivo.
passo(){ local nome="$1"; shift; printf '  %s\n' "$nome";
  if ! "$@" >/tmp/vod-inst.log 2>&1; then
    c_er "FALHOU: $nome"; sed 's/^/      /' /tmp/vod-inst.log|tail -12; exit 1; fi; }

# ---------- pergunta ----------
# O prompt vai para stderr de proposito: assim $(perguntar ...) captura so a
# resposta, e o script funciona tanto no terminal quanto com entrada via pipe.
perguntar(){
  local rotulo="$1" padrao="$2" resposta=""
  {
    printf '  %s' "$rotulo"
    [ -n "$padrao" ] && printf ' [%s]' "$padrao"
    printf ': '
  } >&2
  IFS= read -r resposta || resposta=""
  [ -z "$resposta" ] && resposta="$padrao"
  printf '%s' "$resposta"
}

titulo "Instalador VOD Premium"
echo
c_av "Este script instala o sistema completo do zero."
c_av "Ele apaga containers e bancos existentes com o mesmo nome."
echo

# ============================================================================
# 1) COLETA DE DADOS
# ============================================================================
titulo "1/9  Configuração"

DOMINIO_ARG=""; RESTAURAR_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dominio)   DOMINIO_ARG="$2"; shift 2;;
    --restaurar) RESTAURAR_ARG="$2"; shift 2;;
    --senha)     SENHA_DB_ARG="$2"; shift 2;;
    *) c_er "Opção desconhecida: $1"; exit 1;;
  esac
done

ADMIN_ID="$(perguntar 'ID do Telegram do admin (seu user id, ex.: 123456789):' "${ADMIN_ID:-}")"
if ! printf '%s' "$ADMIN_ID"|grep -qE '^[0-9]+$'; then c_er "ID do admin inválido."; exit 1; fi

BOT_TOKEN="$(perguntar 'Token do bot (do @BotFather):' "${BOT_TOKEN:-}")"
case "$BOT_TOKEN" in
  *:*) ;;
  *) c_er "Token do bot inválido. Formato esperado: 123456789:AAExxxxxxxxxxxxxxxxxxxxxx"; exit 1;;
esac

CHAT_ID="$(perguntar 'ID do grupo/canal onde os vídeos serão enviados (ex.: -1001234567890):' "${CHAT_ID:-}")"
if ! printf '%s' "$CHAT_ID"|grep -qE '^-?[0-9]+$'; then c_er "ID do chat inválido."; exit 1; fi

DOMINIO="$(perguntar 'Domínio do VOD (ex.: vods.exemplo.com, sem https://):' "${DOMINIO_ARG:-${DOMINIO:-}}")"
DOMINIO="${DOMINIO#http://}"; DOMINIO="${DOMINIO#https://}"; DOMINIO="${DOMINIO%%/*}"
DOMINIO="${DOMINIO%%:*}"
if [ -z "$DOMINIO" ]; then c_er "Domínio é obrigatório."; exit 1; fi

# Um domínio sem ponto/porta é quase sempre erro de digitacao.
if ! printf '%s' "$DOMINIO"|grep -qE '\.[a-zA-Z]{2,}$'; then
  c_av "O domínio \"$DOMINIO\" não parece um domínio completo."
  confirmar="$(perguntar 'Usar assim mesmo? (sim/nao):' 'nao')"
  [ "$confirmar" = "sim" ] || { c_er "Cancelado."; exit 1; }
fi

API_HASH_ANTIGO="${TELEGRAM_API_HASH:-}"
API_ID_ANTIGO="${TELEGRAM_API_ID:-}"
API_HASH="$(perguntar 'TELEGRAM_API_HASH (de my.telegram.org; deixe vazio se nao souber):' "${API_HASH:-$API_HASH_ANTIGO}")"
API_ID="$(perguntar 'TELEGRAM_API_ID:' "${API_ID:-$API_ID_ANTIGO}")"

SENHA_DB="$(perguntar 'Senha do PostgreSQL:' "${SENHA_DB:-${SENHA_DB_ARG:-vodpass}}")"
USER_DB=vod
BANCO_DB=vod

BACKUP_ARQ="${RESTAURAR_ARG:-}"
if [ -z "$BACKUP_ARQ" ]; then
  tem_backup=0
  for f in "$BACKUP_DIR"/*.tar.gz "$RAIZ"/*.tar.gz; do [ -f "$f" ] && { tem_backup=1; break; }; done
  if [ "$tem_backup" = "1" ]; then
    resposta="$(perguntar 'Encontrado um backup. Restaurar em vez de começar do zero? (sim/nao):' 'nao')"
    [ "$resposta" = "sim" ] && BACKUP_ARQ="$(ls -t "$BACKUP_DIR"/*.tar.gz "$RAIZ"/*.tar.gz 2>/dev/null|head -1)"
  fi
fi

echo
c_ti "  Domínio ....... $DOMINIO"
c_ti "  Admin ......... $ADMIN_ID"
c_ti "  Chat .......... $CHAT_ID"
c_ti "  Bot ........... ${BOT_TOKEN:0:12}…"
c_ti "  HTTPS ......... $([ -n "$API_HASH" ] && echo configurado || echo 'será pedido no passo 8')"
[ -n "$BACKUP_ARQ" ] && c_ti "  Restaurar ..... $(basename "$BACKUP_ARQ")"
echo
confirmar="$(perguntar 'Confirma a instalação? (sim/nao):' 'sim')"
[ "$confirmar" = "sim" ] || { c_er "Cancelado pelo usuário."; exit 1; }

# ============================================================================
# 2) SISTEMA OPERACIONAL
# ============================================================================
titulo "2/9  Preparando o sistema operacional"
export DEBIAN_FRONTEND=noninteractive

passo "atualizando índices de pacotes" apt-get update -qq
passo "instalando dependências básicas" apt-get install -y -qq \
  ca-certificates curl gnupg lsb-release tar gzip openssl dnsutils

# Node 22+: o código roda TypeScript direto (--experimental-strip-types).
VERSAO_NODE=0
if [ -x /usr/bin/node ]; then VERSAO_NODE="$(/usr/bin/node -v | cut -d. -f1 | tr -dc 0-9)"; fi
if [ "$VERSAO_NODE" -lt 22 ]; then
  passo "instalando Node 22" bash -c '
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - &&
    apt-get install -y -qq nodejs'
fi
passou "Node $(/usr/bin/node -v)"

ARQ_APT="$(dpkg --print-architecture)"
CODENAME="$(. /etc/os-release && printf '%s' "$VERSION_CODENAME")"
passo "instalando Docker ($ARQ_APT/$CODENAME)" bash -c '
  set -e
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  printf "%s\n" "deb [arch='"$ARQ_APT"' signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu '"$CODENAME"' stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin'
passo "habilitando o serviço do Docker" systemctl enable --now docker
passo "$(docker --version)" true

# ============================================================================
# 3) INFRAESTRUTURA
# ============================================================================
titulo "3/9  PostgreSQL, Redis e Local Bot API"
mkdir -p "$DIR_DADOS" "$DIR_SISTEMA"

docker rm -f vod-postgres vod-redis tg-bot-api >/dev/null 2>&1
passo "subindo o PostgreSQL" docker run -d --name vod-postgres --restart unless-stopped \
  -e POSTGRES_USER="$USER_DB" -e POSTGRES_PASSWORD="$SENHA_DB" -e POSTGRES_DB="$BANCO_DB" \
  -p 5432:5432 -v /var/lib/vod-pg:/var/lib/postgresql/data postgres:16
passo "subindo o Redis" docker run -d --name vod-redis --restart unless-stopped \
  -p 6379:6379 redis:7

for i in $(seq 1 45); do
  docker exec vod-postgres pg_isready -U "$USER_DB" >/dev/null 2>&1 && break
  sleep 2
done
docker exec vod-postgres pg_isready -U "$USER_DB" >/dev/null 2>&1 && passou "PostgreSQL pronto" || { c_er "PostgreSQL não respondeu."; exit 1; }
docker exec vod-redis redis-cli ping 2>/dev/null|grep -q PONG && passou "Redis pronto"

# O Local Bot API é obrigatório: é ele que serve as partes do Telegram para o
# player. Só sobe se a pessoa informar o API_HASH (vem de my.telegram.org).
if [ -n "$API_HASH" ] && [ -n "$API_ID" ]; then
  passo "subindo o Local Bot API Server" docker run -d --name tg-bot-api --restart unless-stopped \
    -e TELEGRAM_API_ID="$API_ID" -e TELEGRAM_API_HASH="$API_HASH" \
    -e TELEGRAM_LOCAL=1 -e TELEGRAM_WORK_DIR=/data \
    -v "$DIR_DADOS":/data -p 8081:8081 aiogram/telegram-bot-api:latest
  # O container precisa baixar o executavel do Telegram na primeira execucao:
  # pode levar mais de 10s, entao we insistimos antes de desistir.
  bot_api_pronto=0
  for i in $(seq 1 30); do
    if curl -s -m 5 "http://127.0.0.1:8081/bot$BOT_TOKEN/getMe" | grep -q '"ok":true'; then
      bot_api_pronto=1; break
    fi
    sleep 4
  done
  if [ "$bot_api_pronto" = "1" ]; then
    passou "Local Bot API respondendo"
  elif curl -s -m 10 "https://api.telegram.org/bot$BOT_TOKEN/getMe" | grep -q '"ok":true'; then
    aviso "Local Bot API nao respondeu, mas o token e valido."
    aviso "O player de video vai depender disso: confira com docker logs tg-bot-api"
  else
    aviso "Local Bot API sem resposta e o token nao parece valido."
  fi
else
  aviso "SEM TELEGRAM_API_HASH/HASH: o player de vídeo NÃO vai funcionar."
  aviso "O catálogo e o bot funcionam, mas para reproduzir é preciso o Local Bot API."
  aviso "Pegue em https://my.telegram.org e rode o instalador de novo se quiser."
fi

# ============================================================================
# 4) CÓDIGO E BANCO
# ============================================================================
titulo "4/9  Código e banco de dados"

tem_fonte=0
[ -d "$DIR_SISTEMA/src" ] && [ -f "$DIR_SISTEMA/src/index.ts" ] && tem_fonte=1
if [ "$tem_fonte" = "1" ]; then
  passou "código encontrado em $DIR_SISTEMA/src"
else
  [ -f "$RAIZ/src/index.ts" ] || { c_er "Não achei o código-fonte nem em $RAIZ nem em $DIR_SISTEMA/src."; exit 1; }
  mkdir -p "$DIR_SISTEMA"
  passo "copiando o código" bash -c "cp -a '$RAIZ/src' '$DIR_SISTEMA/'"
  for f in package.json package-lock.json tsconfig.json; do
    [ -f "$RAIZ/$f" ] && cp -a "$RAIZ/$f" "$DIR_SISTEMA/"
  done
  passou "código copiado"
fi

# migrations/ fica FORA do src/ e e onde vive o schema do banco. Sem ela o
# servico sobe e morre na primeira query, entao ela vem sempre junto.
if [ -d "$RAIZ/migrations" ]; then
  passo "copiando as migrations" bash -c "rm -rf '$DIR_SISTEMA/migrations' && cp -a '$RAIZ/migrations' '$DIR_SISTEMA/'"
  passou "migrations copiadas ($(ls "$DIR_SISTEMA"/migrations/*.sql 2>/dev/null|wc -l) arquivos .sql)"
else
  c_er "ATENCAO: a pasta migrations/ nao foi encontrada em $RAIZ."
  c_er "Sem ela o banco nao tem as tabelas e o sistema nao sobe."
  exit 1
fi
[ -f "$DIR_SISTEMA/package.json" ] && passo "instalando dependências" bash -c "cd '$DIR_SISTEMA' && npm install --omit=dev --no-audit --no-fund"

# Restaura o banco: do arquivo de backup, ou cria vazio.
RESTAURADO=0
if [ -n "$BACKUP_ARQ" ] && [ -f "$BACKUP_ARQ" ]; then
  c_ti "  Restaurando de: $(basename "$BACKUP_ARQ")"
  TMP_BK=$(mktemp -d)
  passo "extraindo o backup" bash -c "tar xzf '$BACKUP_ARQ' -C '$TMP_BK'"
  DIRETORIO_BK="$(find "$TMP_BK" -maxdepth 2 -name MANIFESTO.txt -printf '%h\n' 2>/dev/null|head -1)"
  [ -n "$DIRETORIO_BK" ] || { c_er "Backup inválido (sem MANIFESTO.txt)."; exit 1; }

  passo "restaurando o banco" bash -c "
    docker cp '$DIRETORIO_BK/banco.dump' vod-postgres:/tmp/banco.dump &&
    docker exec vod-postgres pg_restore -U '$USER_DB' -d '$BANCO_DB' --clean --if-exists /tmp/banco.dump"
  RESTAURADO=1
  passou "banco restaurado"

  # O .env do backup tem os tokens da máquina antiga: só aproveitamos o que
  # ainda faz sentido e escrevemos os valores novos por cima.
  if [ -f "$DIRETORIO_BK/env.backup" ]; then
    ARQ_ENV_BACKUP="$DIRETORIO_BK/env.backup"
    passou ".env do backup sera mesclado no passo 5"
  fi
else
  aviso "Sem backup: começando com o banco vazio (catálogo será criado vazio)."
fi

# ============================================================================
# 5) CONFIGURACAO
# ============================================================================
titulo "5/9  Configurando o sistema"

# Portas do player. IPv6 escutando em "*:80" tambem conta como ocupada: o
# nginx escuta em [::] por padrao e falha no bind() mesmo parecendo livre.
porta_ocupada(){
  ss -lnt 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${1}$"
}
PORTA_80_LIVRE=1
PORTA_443_LIVRE=1
porta_ocupada 80   && PORTA_80_LIVRE=0
porta_ocupada 443 && PORTA_443_LIVRE=0

if [ "$PORTA_443_LIVRE" = "1" ]; then
  PORTA_HTTPS=443
  passou "Porta 443 livre: os links ficarao limpos (sem porta na URL)."
else
  PORTA_HTTPS=9443
  aviso "A porta 443 ja esta ocupada: o player usara a porta 9443 (link com :9443)."
fi
if [ "$PORTA_80_LIVRE" = "0" ]; then
  aviso "A porta 80 tambem esta ocupada. O Lets Encrypt so valida o certificado"
  aviso "pela porta 80, entao o HTTPS tera de ser emitido a mao (passo 7)."
fi
SUFIXO_PORTA=""; [ "$PORTA_HTTPS" != "443" ] && SUFIXO_PORTA=":$PORTA_HTTPS"

cat > "$DIR_SISTEMA/.env" <<EOF
VOD_DOMAIN=https://$DOMINIO$SUFIXO_PORTA
BOT_TOKEN=$BOT_TOKEN
ADMIN_TG_ID=$ADMIN_ID
BOT_API_URL=http://127.0.0.1:8081
TELEGRAM_API_ID=$API_ID
TELEGRAM_API_HASH=$API_HASH
TG_STORAGE_CHAT_VIDEO=$CHAT_ID
TG_STORAGE_CHAT_SERIE=$CHAT_ID
BOT_API_DATA_HOST=$DIR_DADOS
STORAGE_PARTS_DIR=$DIR_DADOS/parts
DATABASE_URL=postgres://$USER_DB:$SENHA_DB@127.0.0.1:5432/$BANCO_DB
REDIS_URL=redis://127.0.0.1:6379
DOWNLOAD_DIR=$DIR_SISTEMA/data/tmp
CACHE_DIR=$DIR_SISTEMA/data/cache
APP_PORT=$PORTA_API
WORKERS_DOWNLOAD=3
WORKERS_PROCESS=3
WORKERS_UPLOAD=4
MAX_PART_BYTES=19000000
MIN_FREE_GB=4
CACHE_TG_MAX_GB=3
MAX_IN_FLIGHT_VIDEOS=12
UPLOAD_STREAMS=4
MAX_WAITING_UPLOAD=10
MAX_UPLOAD_RETRIES=4
LARGE_PART_BYTES=20971520
UPLOAD_ATTEMPTS=15
CACHE_MAX_GB=10
CACHE_TTL_SEC=3600
WARM_STREAMING=0
FASE_UPLOAD=auto
DOWNLOAD_USER_AGENT=VLC/3.0.20 LibVLC/3.0.20
PANEL_USER=admin
PANEL_PASS=$(openssl rand -hex 16)
EOF
# O .env acima tem os valores desta maquina (token, dominio, banco). Qualquer
# outra variavel vinda do backup e preservada: escrever por cima perderia
# ajustes do servidor de origem que o instalador nao conhece.
if [ -n "${ARQ_ENV_BACKUP:-}" ] && [ -f "$ARQ_ENV_BACKUP" ]; then
  acrescentadas=0
  while IFS= read -r linha; do
    chave="${linha%%=*}"
    [ -z "$chave" ] && continue
    case "$chave" in \#*) continue;; esac
    if ! grep -q "^$chave=" "$DIR_SISTEMA/.env"; then
      printf '%s\n' "$linha" >> "$DIR_SISTEMA/.env"
      acrescentadas=$((acrescentadas + 1))
    fi
  done < "$ARQ_ENV_BACKUP"
  passou "$acrescentadas variavel(is) do .env do backup preservada(s)"
fi

chmod 600 "$DIR_SISTEMA/.env"
mkdir -p "$DIR_SISTEMA/data/tmp" "$DIR_SISTEMA/data/cache" "$DIR_DADOS/parts"
passou ".env escrito ($(grep -cE '^[A-Z]' "$DIR_SISTEMA/.env") variáveis)"

# ============================================================================
# 6) SCHEMA E SERVICES
# ============================================================================
titulo "6/9  Schema do banco e serviços"

# O schema e aplicado aqui, antes do systemd assumir: nos erros aparece na
# tela em vez de ficar escondido no journal.
passo "aplicando o schema do banco" bash -c "
  cd '$DIR_SISTEMA' && DATABASE_URL='postgres://$USER_DB:$SENHA_DB@127.0.0.1:5432/$BANCO_DB' \
    /usr/bin/node --experimental-strip-types src/db/cli-migrate.ts"
passou "schema aplicado"


for SVC in vod-api vod-worker; do
cat > "/etc/systemd/system/$SVC.service" <<EOF
[Unit]
Description=VOD Premium - $SVC
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=simple
WorkingDirectory=$DIR_SISTEMA
EnvironmentFile=$DIR_SISTEMA/.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --experimental-strip-types src/$([ "$SVC" = "vod-api" ] && echo index.ts || echo workers/index.ts)
Restart=always
RestartSec=10
TimeoutStopSec=30
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
done
passo "habilitando os serviços" systemctl daemon-reload
passo "iniciando vod-api" systemctl enable --now vod-api
passo "iniciando vod-worker" systemctl enable --now vod-worker

sleep 8
if systemctl is-active --quiet vod-api; then passou "vod-api no ar"; else c_er "vod-api não subiu:"; journalctl -u vod-api -n 15 --no-pager|sed 's/^/      /'; exit 1; fi
if systemctl is-active --quiet vod-worker; then passou "vod-worker no ar"; else aviso "vod-worker não subiu (veja: journalctl -u vod-worker)"; fi

# ============================================================================
# 7) HTTPS
# ============================================================================
titulo "7/9  HTTPS e proxy reverso"
passo "instalando o nginx" apt-get install -y -qq nginx
passo "instalando o certbot" apt-get install -y -qq certbot
rm -f /etc/nginx/sites-enabled/default

CERT_DIR="/etc/letsencrypt/live/$DOMINIO"
CERT_OK=0

if [ -f "$CERT_DIR/fullchain.pem" ] && [ -f "$CERT_DIR/privkey.pem" ]; then
  CERT_OK=1
  passou "certificado ja existente em $CERT_DIR"
elif [ "$PORTA_80_LIVRE" = "0" ]; then
  aviso "Nao da para emitir o certificado sozinho: a porta 80 esta ocupada."
  aviso "Opcoes: liberar a porta 80, ou pedir o certificado pelo DNS."
else
  # Vhost so do desafio ACME. O certificado e pedido por webroot e nao por
  # standalone: o standalone ocupa a porta durante a renovacao e falha assim
  # que o nginx sobe, deixando o certificado expirar em silencio.
  mkdir -p /var/www/html/.well-known/acme-challenge
  cat > /etc/nginx/conf.d/vod-acme.conf <<'ACME'
server {
    listen 80;
    server_name _;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 404; }
}
ACME
  passo "subindo o nginx para o desafio do certificado" bash -c "nginx -t && systemctl restart nginx"

  # So vale continuar se o DNS apontar para ESTA maquina.
  IP_SERVIDOR="$(curl -fsS -m 10 https://api.ipify.org 2>/dev/null)"
  IP_DNS="$(dig +short "$DOMINIO" A 2>/dev/null | tail -1)"
  if [ -n "$IP_DNS" ] && [ "$IP_DNS" != "$IP_SERVIDOR" ]; then
    aviso "O DNS de $DOMINIO aponta para $IP_DNS, mas esta VPS e $IP_SERVIDOR."
    aviso "O Lets Encrypt vai recusar: ajuste o registro A antes de tentar de novo."
  fi

  EMAIL_CERT="$(perguntar 'E-mail para o registro do certificado (Lets Encrypt):' "admin@$DOMINIO")"
  c_ti "  Pedindo o certificado para $DOMINIO…"
  if certbot certonly --non-interactive --agree-tos -n -m "$EMAIL_CERT" \
       --webroot -w /var/www/html -d "$DOMINIO" >/tmp/vod-cert.log 2>&1; then
    CERT_OK=1
    passou "certificado obtido"
  else
    c_er "LetsEncrypt nao emitiu o certificado. Ultimas linhas:"
    tail -6 /tmp/vod-cert.log|sed 's/^/      /'
    c_av "O sistema esta instalado e funcionando por HTTP."
  fi
fi

# --- Proxy do player -------------------------------------------------------
# O /v/ exige: sem buffer (o player faz seek por Range) e o cabecalho Range
# repassado, senao o video abre mas nao busca posicao.
BLOCO_TLS=""
if [ "$CERT_OK" = "1" ]; then
  BLOCO_TLS="
    ssl_certificate     $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;"
fi
cat > /etc/nginx/conf.d/vod.conf <<EOF
server {
    listen $PORTA_HTTPS$( [ "$CERT_OK" = "1" ] && echo " ssl" );
    server_name $DOMINIO;
    $BLOCO_TLS
    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:$PORTA_API;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto $( [ "$CERT_OK" = "1" ] && echo https || echo http );
        $( [ "$CERT_OK" = "1" ] && echo "proxy_set_header X-Forwarded-Port $PORTA_HTTPS;" )

        # Video por Range precisa fluir: buffering segura a resposta e trava.
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_set_header Range \$http_range;
        proxy_set_header If-Range \$http_if_range;
    }
}
EOF

# A porta 80 continua servindo o desafio do ACME e joga o resto para o HTTPS,
# para a renovacao automatica nunca ser quebrada pelo redirecionamento.
if [ "$PORTA_80_LIVRE" = "1" ]; then
  if [ "$CERT_OK" = "1" ]; then
    if [ "$PORTA_HTTPS" = "443" ]; then
      REDIR='    return 301 https://$host$request_uri;'
    else
      REDIR="    return 301 https://\$host:$PORTA_HTTPS\$request_uri;"
    fi
  else
    REDIR="    return 301 http://\$host:$PORTA_HTTPS\$request_uri;"
  fi
  cat > /etc/nginx/conf.d/vod-acme.conf <<EOF
server {
    listen 80;
    server_name $DOMINIO;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / {
$REDIR
    }
}
EOF
else
  rm -f /etc/nginx/conf.d/vod-acme.conf
fi

passo "validando a configuracao do nginx" nginx -t
passo "subindo o nginx" bash -c "systemctl enable nginx && (systemctl reload nginx 2>/dev/null || systemctl restart nginx)"

if [ "$CERT_OK" = "1" ]; then
  passo "ligando a renovacao automatica do certificado" bash -c '
    systemctl enable certbot.timer >/dev/null 2>&1
    systemctl start certbot.timer >/dev/null 2>&1 || true'
  if systemctl is-enabled --quiet certbot.timer; then
    passou "renovacao automatica ativa (certbot.timer)"
  else
    aviso "certbot.timer nao habilitou; renove manualmente com: certbot renew"
  fi
  passo "reiniciando a API" systemctl restart vod-api
else
  sed -i "s|^VOD_DOMAIN=.*|VOD_DOMAIN=http://$DOMINIO$SUFIXO_PORTA|" "$DIR_SISTEMA/.env"
  passo "reiniciando a API com o novo dominio" systemctl restart vod-api
  aviso "SEM HTTPS: rodando em http://$DOMINIO$SUFIXO_PORTA"
  if [ "$PORTA_80_LIVRE" = "0" ]; then
    c_av "Para terminar o HTTPS depois, libere a porta 80 e rode:"
    c_av "    certbot certonly --webroot -w /var/www/html -d $DOMINIO"
    c_av "Depois ajuste o nginx em /etc/nginx/conf.d/vod.conf e a linha"
    c_av "VOD_DOMAIN no /root/vod/.env para https, e rode o instalador de novo."
  else
    c_av "Para emitir o certificado: certbot certonly --webroot -w /var/www/html -d $DOMINIO"
  fi
fi

# ============================================================================
# 8) VERIFICACAO
# ============================================================================
titulo "8/9  Verificando a instalação"
FALHAS=0
# Insiste antes de reprovar: logo apos um "systemctl restart" o servico ainda
# precisa de um segundo para abrir a porta, e reprovar ai seria falso positivo.
verifica(){
  local nome="$1" cmd="$2" tent
  for tent in $(seq 1 12); do
    if eval "$cmd" >/dev/null 2>&1; then passou "$nome"; return; fi
    sleep 2
  done
  falhou "$nome"; FALHAS=$((FALHAS+1))
}

verifica "nginx está no ar" "systemctl is-active --quiet nginx"
verifica "API responde em /health" "curl -sf -m 10 http://127.0.0.1:$PORTA_API/health"
verifica "Postgres acessível" "docker exec vod-postgres pg_isready -U $USER_DB"
verifica "Redis acessível" "docker exec vod-redis redis-cli ping"
if docker ps --format '{{.Names}}' | grep -qx tg-bot-api; then
  verifica "bot reconhecido (Local Bot API)" "curl -sf -m 15 'http://127.0.0.1:8081/bot$BOT_TOKEN/getMe'"
else
  verifica "bot reconhecido (api.telegram.org)" "curl -sf -m 15 'https://api.telegram.org/bot$BOT_TOKEN/getMe'"
fi
if [ "$CERT_OK" = "1" ]; then
  verifica "HTTPS respondendo" "curl -sfk -m 20 'https://$DOMINIO$SUFIXO_PORTA/health'"
else
  verifica "player respondendo pelo proxy" "curl -sf -m 20 'http://127.0.0.1:$PORTA_HTTPS/health'"
fi
verifica "servicos ativos apos o nginx" "systemctl is-active --quiet vod-api && systemctl is-active --quiet vod-worker"
verifica "catálogo acessível" "curl -sf -m 15 'http://127.0.0.1:$PORTA_API/playlist/categorias'"

echo
if [ "$FALHAS" -eq 0 ]; then
  c_ok "  Instalação concluída com sucesso."
else
  c_er "  $FALHAS verificação(ões) falharam — veja acima."
fi

# ============================================================================
# 9) RESUMO
# ============================================================================
PAINEL_PASS_FINAL="$(grep '^PANEL_PASS=' "$DIR_SISTEMA/.env"|cut -d= -f2)"

cat <<EOF

$(printf '\033[1;36m')══════════════════════════════════════════════$(printf '\033[0m')
$(printf '\033[1;36m')  VOD Premium instalado$(printf '\033[0m')
$(printf '\033[1;36m')══════════════════════════════════════════════$(printf '\033[0m')

  Link dos vídeos : $([ "$CERT_OK" = "1" ] && echo "https://$DOMINIO$SUFIXO_PORTA/v/<slug>" || echo "http://$DOMINIO$SUFIXO_PORTA/v/<slug>")
  Catálogo        : http://127.0.0.1:$PORTA_API/playlist/categorias
  Admin ID        : $ADMIN_ID
  Canal de vídeos : $CHAT_ID
  painel (user)   : admin / $PAINEL_PASS_FINAL

  Backup          : $BACKUP_DIR
  Logs            : /tmp/api.log (via journal) — journalctl -u vod-api -f
  Reiniciar       : systemctl restart vod-api vod-worker

  Comandos úteis:
    journalctl -u vod-worker -f      acompanhar uploads
    systemctl status vod-api          ver o estado
    df -h /                            espaço em disco

$([ "$CERT_OK" = "1" ] && echo "  HTTPS ativo com renovação automática." || echo "  ATENÇÃO: HTTPS ainda não configurado (falta DNS apontando para esta VPS).")
$([ "$RESTAURADO" = "1" ] && echo "  Catálogo restaurado do backup.")
EOF

if [ "$FALHAS" -gt 0 ] || [ "$CERT_OK" = "0" ]; then
  c_av "Guarde estas informações antes de fechar a sessão — a senha do painel não é recuperável."
fi
exit 0
