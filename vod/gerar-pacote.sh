#!/usr/bin/env bash
# ============================================================================
#  Gera o pacote de distribuicao do sistema VOD Premium.
#
#  O pacote leva o codigo-fonte, as migrations, o instalador e o manual.
#  NAO leva .env, backups, banco de dados nem node_modules: um backup contem
#  os tokens dos bots em texto claro e nunca deve sair do servidor.
#
#  Uso:  bash gerar-pacote.sh [DIR_DE_SAIDA]
# ============================================================================
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SAIDA="${1:-/root/vod/releases}"
VERSAO="$(date +%Y.%m.%d)"
NOME="vod-premium-instalador-$VERSAO"
PALCO="$(mktemp -d)"
ALVO="$PALCO/$NOME"

echo "Montando $NOME…"
mkdir -p "$ALVO"

# --- 1) o que entra ---------------------------------------------------------
# migrations/ e obrigatorio: e onde vive o schema do banco.
for item in src migrations instalar.sh package.json package-lock.json tsconfig.json; do
  [ -e "$RAIZ/$item" ] || { echo "FALTA: $item" >&2; exit 1; }
  cp -a "$RAIZ/$item" "$ALVO/"
done

# docs/ e scripts/ sao uteis (manuais e ferramentas de operacao), mas opcionais.
[ -d "$RAIZ/docs" ]   && cp -a "$RAIZ/docs" "$ALVO/"
[ -d "$RAIZ/scripts" ] && cp -a "$RAIZ/scripts" "$ALVO/"

cat > "$ALVO/.env.example" <<'EOF'
# Preencha com os valores da sua maquina. O instalar.sh gera este arquivo
# sozinho; esta copia serve so de referencia.
VOD_DOMAIN=https://seu-dominio.com
BOT_TOKEN=
BOT_TOKEN2=
ADMIN_TG_ID=
BOT_API_URL=http://127.0.0.1:8081
TELEGRAM_API_ID=
TELEGRAM_API_HASH=
TG_STORAGE_CHAT_VIDEO=
TG_STORAGE_CHAT_SERIE=
BOT_API_DATA_HOST=/var/lib/vod-tgapi
DATABASE_URL=postgres://vod:SENHA@127.0.0.1:5432/vod
REDIS_URL=redis://127.0.0.1:6379
APP_PORT=8082
EOF

# --- 2) conferencia: nada de segredo pode entrar no pacote -------------------
# A checagem forte compara com os valores REAIS do .env desta maquina: padrao
# regex sozinho da falso positivo (o instalador tem "postgres://vod:SENHA@" e o
# codigo cita o caminho "/root/vod/.env", nenhum dos dois e segredo).
echo "Conferindo o pacote…"
FALHA=0
reprovar(){ echo "  FALHA: $1" >&2; FALHA=1; }

# arquivo .env de verdade (e nao a palavra ".env" citada dentro do codigo)
[ -f "$ALVO/.env" ] && reprovar "o arquivo .env entrou no pacote"
for dir in backups node_modules data .git; do
  [ -e "$ALVO/$dir" ] && reprovar "a pasta $dir/ entrou no pacote"
done
# dump de banco ou tar de backup
find "$ALVO" \( -name '*.dump' -o -name '*.tar.gz' -o -name '*.env' -o -name '*.pem' \) \
  -not -name 'node_modules' | grep -q . && reprovar "entrou dump/backup/certificado"

# formato de token de bot do Telegram
if grep -rlIE '[0-9]{9,10}:[A-Za-z0-9_-]{30,}' "$ALVO" >/dev/null 2>&1; then
  reprovar "formato de token de bot"
fi

# valores secretos reais desta maquina
if [ -f "$RAIZ/.env" ]; then
  while IFS= read -r chave; do
    valor="$(grep -oP "^${chave}=.*" "$RAIZ/.env" | head -1 | cut -d= -f2- | tr -d '\r"')"
    [ ${#valor} -lt 8 ] && continue          # curto demais = placeholder
    if grep -rqF "$valor" "$ALVO" 2>/dev/null; then
      reprovar "o valor de $chave (do .env desta maquina) esta no pacote"
    fi
  done <<'CHAVES'
BOT_TOKEN
BOT_TOKEN2
TELEGRAM_API_HASH
DATABASE_URL
PANEL_PASS
CHAVES
fi

[ "$FALHA" = "1" ] && { rm -rf "$PALCO"; echo "Pacote descartado por conter segredo." >&2; exit 1; }
echo "  nenhum segredo encontrado"

# --- 3) LEIA-ME -------------------------------------------------------------
N_ARQ="$(find "$ALVO/src" -type f | wc -l)"
N_MIG="$(ls "$ALVO"/migrations/*.sql 2>/dev/null | wc -l)"
cat > "$ALVO/LEIA-ME.md" <<EOF
# VOD Premium — instalador

Pacote gerado em $(date '+%d/%m/%Y as %H:%M').

Conteúdo: \`src/\` ($N_ARQ arquivos), \`migrations/\` ($N_MIG arquivos), \`instalar.sh\`
e as dependências em \`package.json\`.

## Requisitos

- Ubuntu 22.04 ou superior (Debian também funciona)
- root
- ~2 GB de disco livre
- um domínio apontando para a VPS, para o HTTPS

## O que você vai precisar ter em mãos

1. **ID do Telegram do admin** — o seu user id (o @BotFather mostra o do bot).
2. **Token do bot** — criado no @BotFather.
3. **ID do grupo/canal** onde os vídeos serão salvos e enviados. Adicione o bot
   como administrador com permissão de publicar.
4. **Domínio** para os links. Ex.: \`vods.exemplo.com\`.
5. **TELEGRAM_API_ID / TELEGRAM_API_HASH** — em <https://my.telegram.org>. É o
   que faz o player de vídeo funcionar. Sem isso o catálogo e o bot funcionam,
   mas não dá para reproduzir.

## Instalação

\`\`\`bash
tar xzf $NOME.tar.gz
cd $NOME
sudo bash instalar.sh
\`\`\`

O instalador pergunta os dados acima, instala tudo (Docker, PostgreSQL, Redis,
Local Bot API, Node, nginx, certificado) e imprime o link dos vídeos no fim.

Depois de instalar, copie o catálogo de outro servidor (se tiver):

\`\`\`bash
sudo bash instalar.sh --restaurar /caminho/do/backup.tar.gz
\`\`\`

## Como funciona

- O bot recebe o vídeo, corta em partes de 19 MB e envia para o canal.
- Cada link aponta para \`/v/<slug>\`, que serve o vídeo do Telegram por faixa de
  bytes (Range), então o player aceita pular cena sem baixar o arquivo todo.
- Filmes têm prioridade sobre séries; a prioridade da categoria é a que você
  escolhe no menu do bot.
- O banco é shrunk: um backup é o \`pg_dump\`, o \`.env\`, o código e o manifesto.

## Comandos úteis

\`\`\`bash
systemctl restart vod-api vod-worker   # reiniciar
journalctl -u vod-worker -f            # acompanhar uploads
journalctl -u vod-api -f               # logs do bot e da API
df -h /                                # espaço em disco
\`\`\`

## Segurança

- O \`.env\` tem \`chmod 600\` e guarda os tokens do bot.
- Um backup contém esses tokens em texto claro: **não compartilhe**.
- Um token por bot: o Telegram limita requisições por bot, não por servidor.
  Cada bot novo multiplica a vazão de upload.
- Manter a porta 80 livre é o que permite renovar o certificado sozinho.

## Problemas comuns

**"bot não subiu; a API continua no ar"** — token inválido ou já em uso em outro
processo. Confira com \`curl https://api.telegram.org/bot<TOKEN>/getMe\`.

**Player não reproduz** — o Local Bot API não subiu. Veja \`docker logs tg-bot-api\`.

**Certificado não saiu** — o domínio não aponta para esta VPS, ou a porta 80 está
ocupada. O instalador explica o caminho alternativo.
EOF

# --- 4) empacota ------------------------------------------------------------
mkdir -p "$SAIDA"
rm -f "$SAIDA/$NOME.tar.gz"
tar czf "$SAIDA/$NOME.tar.gz" -C "$PALCO" "$NOME"
rm -rf "$PALCO"

TAM="$(du -h "$SAIDA/$NOME.tar.gz" | cut -f1)"
SHA="$(sha256sum "$SAIDA/$NOME.tar.gz" | cut -d' ' -f1)"
echo "$SHA" > "$SAIDA/$NOME.tar.gz.sha256"

echo
echo "  pacote : $SAIDA/$NOME.tar.gz ($TAM)"
echo "  sha256 : $SHA"
echo "  arquivos: $(tar tzf "$SAIDA/$NOME.tar.gz" | grep -vc '/$')"
