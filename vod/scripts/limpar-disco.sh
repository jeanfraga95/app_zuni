#!/bin/bash
# limpar-disco.sh — vigia o disco (limiar padrão 80%) E o bot-api local.
#
#   limpar-disco.sh [limiar%]        padrão 80 (ou LIMIAR_DISCO)
#
# Roda por timer a cada 5 min, sempre nesta ordem:
#
#   A) SAÚDE DO BOT-API (a cada tick, independente do disco)
#      O upload inteiro depende de http://127.0.0.1:8081 (container tg-bot-api).
#      Se ele cair, TODOS os uploads falham com "fetch failed" e ninguém percebe
#      — foi exatamente isso que aconteceu quando o disco encheu e o processo
#      abortou com "No space left on device". Aqui detectamos e reiniciamos,
#      com cooldown para não ficar reiniciando em loop se a causa continuar.
#
#   B) DISCO — só se >= limiar, limpa em ordem de segurança até ficar abaixo:
#      1. Resíduo de vídeos JÁ ENVIADOS (COMPLETED) em parts/ e tmp/
#         -> seguros: a fonte da verdade é o Telegram, não o disco da VPS.
#      2. tmp/ de downloads ESTAGNADOS (sem escrita há 3h) ou órfãos
#         -> um download normal leva < 3h; parado é resto de worker morto.
#      3. Logs velhos / journal
#      4. EMERGÊNCIA: tmp/ fora do pipeline (nunca o download em andamento) + journal
#         -> download é idempotente, refaz do zero quando houver espaço.
#
#   C) ALERTA NO TELEGRAM (admin) — quando o disco passa o limiar, o aviso vai
#      para o PV do admin. Enviamos pela API OFICIAL (api.telegram.org), NÃO pelo
#      bot-api local: é justamente esse container que morre quando o disco enche.
#      Cooldown de 6h por chave (relembra enquanto durar; avisa 1x ao recuperar).
#
# Nunca apaga parts/ de vídeos no pipeline (PROCESSED/UPLOADING): são a
# matéria-prima do upload e apagá-los obrigaria a rebaixar o vídeo inteiro.
set -u

LIMIAR="${1:-${LIMIAR_DISCO:-80}}"
PARTS_DIR="/var/lib/vod-tgapi/parts"
TMP_DIR="/root/vod/data/tmp"
TGAPI_DIR="/var/lib/vod-tgapi"
IDADE_TMP_MIN="${IDADE_TMP_MIN:-180}"   # 3h

# --- bot-api local -----------------------------------------------------------
BOTAPI_CTR="${BOTAPI_CTR:-tg-bot-api}"
BOTAPI_URL="${BOT_API_URL:-http://127.0.0.1:8081}"
BOTAPI_COOLDOWN_S="${BOTAPI_COOLDOWN_S:-300}"   # no máximo 1 restart / 5 min
BOTAPI_STATE="/run/limpar-disco-botapi"

# --- alerta no Telegram ------------------------------------------------------
# O .env NÃO pode ser sourceado (valores com espaços quebram o shell), então
# só lemos os dois valores que precisamos com grep.
TG_OFICIAL="${TG_OFICIAL:-https://api.telegram.org}"
AVISO_STATE="/run/limpar-disco-aviso"
AVISO_COOLDOWN_S="${AVISO_COOLDOWN_S:-21600}"   # 6h por chave
if [ -z "${ADMIN_TG_ID:-}" ]; then
  ADMIN_TG_ID=$(grep -E '^ADMIN_TG_ID=' /root/vod/.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'\')
fi
if [ -z "${TG_TOKEN:-}" ]; then
  TG_TOKEN=$(grep -E '^BOT_TOKEN=' /root/vod/.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'\')
fi

psql() { docker exec vod-postgres psql -U vod -d vod -tAc "$1" 2>/dev/null; }
# ATENÇÃO: retorna o % USADO (coluna Use% do df). 100-usado seria o livre.
usado_pct() { df -Pk / | awk 'NR==2 {gsub(/%/,"",$5); printf "%d", $5}'; }
livre_gb()  { df -Pk / | awk 'NR==2 {printf "%.1f", $4/1048576}'; }
log() { logger -t limpar-disco -- "$*" 2>/dev/null; echo "$(date -Is) $*"; }

# Envia mensagem para o PV do admin pela API OFICIAL da Telegram (não local).
# $1 = texto. Silencioso: alerta nunca pode quebrar a limpeza do disco.
avisar() {
  [ -n "${ADMIN_TG_ID:-}" ] && [ -n "${TG_TOKEN:-}" ] || return 0
  local cod
  cod=$(curl -s -m 10 -o /dev/null -w '%{http_code}' \
    "$TG_OFICIAL/bot${TG_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${ADMIN_TG_ID}" \
    --data-urlencode "text=$1" 2>/dev/null || echo 000)
  log "alerta telegram http=$cod"
  [ "$cod" = "200" ]
}

# $1 = chave (ex.: disco)   $2 = texto. Cooldown por chave em AVISO_STATE.
avisar_com_cooldown() {
  local chave="$1" texto="$2" agora ultima
  agora=$(date +%s)
  ultima=$(cat "$AVISO_STATE/$chave" 2>/dev/null || echo 0)
  [ $((agora - ultima)) -lt "$AVISO_COOLDOWN_S" ] && return 0
  mkdir -p "$AVISO_STATE"
  date +%s > "$AVISO_STATE/$chave"
  avisar "$texto" || true
}

# Responde HTTP em <= 5s? Qualquer código (200/404) já prova que está vivo.
botapi_responde() {
  curl -s -m 5 -o /dev/null "$BOTAPI_URL/" 2>/dev/null
  [ $? -eq 0 ]
}

# (A) Detecta bot-api morto/sem-resposta e reinicia o container, com cooldown.
checar_botapi() {  local status ultima agora
  status=$(docker inspect -f '{{.State.Status}}' "$BOTAPI_CTR" 2>/dev/null || echo "ausente")

  # Saudável: container rodando E respondendo HTTP. Não faz nada.
  if [ "$status" = "running" ] && botapi_responde; then
    [ -f "$BOTAPI_STATE/reiniciou" ] && rm -rf "$BOTAPI_STATE/reiniciou"
    return 0
  fi

  # Cooldown: se reiniciamos há pouco e ainda está ruim, não insiste
  # (provável causa de fundo, ex.: disco de novo). Só avisa.
  agora=$(date +%s)
  ultima=$(cat "$BOTAPI_STATE/ultima" 2>/dev/null || echo 0)
  if [ $((agora - ultima)) -lt "$BOTAPI_COOLDOWN_S" ]; then
    log "bot-api ainda fora do ar (status=$status), cooldown ativo — não reinicio de novo"
    return 1
  fi

  log "bot-api FORA DO AR (status=$status, $BOTAPI_URL sem resposta) — reiniciando container"
  mkdir -p "$BOTAPI_STATE"
  date +%s > "$BOTAPI_STATE/ultima"
  touch "$BOTAPI_STATE/reiniciou"

  docker restart "$BOTAPI_CTR" >/dev/null 2>&1 || log "docker restart falhou"

  # Espera o processo subir e começar a escutar.
  local i
  for i in $(seq 1 30); do
    if botapi_responde; then
      log "bot-api voltou em ~$((i * 2))s"
      return 0
    fi
    sleep 2
  done
  log "bot-api NÃO voltou após 60s — verifique manualmente: docker logs --tail 50 $BOTAPI_CTR"
  return 1
}


# Apaga só slugs que o banco diz estar no status pedido (nunca apaga cego).
# $1 = parts|tmp   $2 = status SQL   $3 = nome do nivel
apagar_status() {
  local onde="$1" status="$2" nivel="$3"
  local alvos slugs d f n=0 mb=0

  if [ "$onde" = tmp ]; then
    alvos=$(ls -1 "$TMP_DIR"/*.mp4 2>/dev/null | xargs -r -n1 basename | sed 's/\.mp4$//')
  else
    alvos=$(ls -1d "$PARTS_DIR"/*/ 2>/dev/null | xargs -r -n1 basename)
  fi
  [ -z "$alvos" ] && return 0
  slugs=$(printf '%s\n' "$alvos" | paste -sd, -)

  mapfile -t alvo < <(psql "SELECT slug FROM videos WHERE status = $status
        AND slug = ANY(string_to_array('$slugs', ','))")
  [ "${#alvo[@]}" -eq 0 ] && return 0

  for s in "${alvo[@]}"; do
    [ -z "$s" ] && continue
    if [ "$onde" = tmp ]; then
      f="$TMP_DIR/$s.mp4"; [ -f "$f" ] || continue
      mb=$((mb + $(stat -c%s "$f") / 1048576)); rm -f "$f" && n=$((n+1))
    else
      d="$PARTS_DIR/$s"; [ -d "$d" ] || continue
      mb=$((mb + $(du -xsm "$d" 2>/dev/null | cut -f1 || echo 0))); rm -rf "$d" && n=$((n+1))
    fi
  done
  [ "$n" -gt 0 ] && log "nivel=$nivel limpeza $onde status=$status: $n alvos, ~${mb} MB"
}

limpar() {
  # 1) vídeos já enviados — residuo é cache puro
  apagar_status parts "'COMPLETED'" 1
  apagar_status tmp   "'COMPLETED'" 1

  # 2) downloads estagnados: sem escrita há mais de IDADE_TMP_MIN minutos
  local n=0 mb=0 f
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    mb=$((mb + $(stat -c%s "$f" 2>/dev/null || echo 0) / 1048576))
    rm -f "$f"; n=$((n+1))
  done < <(find "$TMP_DIR" -name '*.mp4' -mmin +${IDADE_TMP_MIN} 2>/dev/null)
  [ "$n" -gt 0 ] && log "nivel=2 tmp estagnado (>${IDADE_TMP_MIN}min): $n arquivos, ~${mb} MB"

  # 2b) tmp de vídeos que nem estão no pipeline (worker morreu no meio)
  #     (loop em bash porque psql é função shell, não é chamável pelo xargs)
  local n2=0 s st
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    s=$(basename "$f" .mp4)
    st=$(psql "SELECT status FROM videos WHERE slug = '$s'")
    case "$st" in
      DOWNLOADING|DOWNLOADED|PROCESSING|PROCESSED|UPLOADING) continue ;;  # em uso, mantém
      *) rm -f "$f" && n2=$((n2+1)) ;;   # COMPLETED/PENDING/FAILED/desconhecido: resto
    esac
  done < <(find "$TMP_DIR" -name '*.mp4' 2>/dev/null)
  [ "$n2" -gt 0 ] && log "nivel=2b tmp fora do pipeline: $n2 arquivos"

  # 3) logs e journal
  find /var/log -name '*.gz' -mtime +7 -delete 2>/dev/null
  journalctl --vacuum-size=150M >/dev/null 2>&1 || true
}

# (C) Avisa o admin com o resultado REAL da limpeza (já executada).
avisar_disco() {
  local antes="$1" depois="$2" total fila_baixando fila_envio
  total=$(df -Pk / | awk 'NR==2 {printf "%.0f", $2/1048576}')
  fila_envio=$(psql "SELECT count(*) FROM videos WHERE status IN ('PROCESSED','UPLOADING')")
  fila_baixando=$(psql "SELECT count(*) FROM videos WHERE status IN ('DOWNLOADING','PROCESSING')")
  fila_envio=${fila_envio:-?}
  fila_baixando=${fila_baixando:-?}

  if [ "$depois" -lt "$LIMIAR" ]; then
    rm -f "$AVISO_STATE/ativo"
    avisar_com_cooldown "recuperado" "✅ Disco normal de novo: ${antes}% → ${depois}% após a limpeza do watchdog ($(livre_gb) GB livres de ${total} GB)."
  else
    touch "$AVISO_STATE/ativo"
    avisar_com_cooldown "disco" "⚠️ DISCO EM ${depois}% ($(livre_gb) GB livres de ${total} GB)
A limpeza segura do watchdog não bastou (${antes}% → ${depois}%) — sigo no nível de emergência: apago tmp/ de downloads parados (eles refazem sozinhos).
Fila: ${fila_envio} aguardando envio, ${fila_baixando} baixando.
Se persistir, te aviso de novo em até 6h."
  fi
}

# (A) Bot-api primeiro e em TODO tick: sem ele nenhum upload anda.
checar_botapi || true

# (B) Disco — abaixo do limiar só checa se é hora de avisar que recuperou.
inicio=$(usado_pct)
if [ "$inicio" -lt "$LIMIAR" ]; then
  if [ -f "$AVISO_STATE/ativo" ]; then
    total=$(df -Pk / | awk 'NR==2 {printf "%.0f", $2/1048576}')
    rm -f "$AVISO_STATE/ativo"
    avisar_com_cooldown "recuperado" "✅ Disco normal de novo: ${inicio}% usado ($(livre_gb) GB livres de ${total} GB)."
  fi
  exit 0
fi

log "ACIMA DO LIMIAR: ${inicio}% usado (limiar ${LIMIAR}%), livre $(livre_gb) GB — limpando"
limpar
depois=$(usado_pct)
log "após limpeza: ${inicio}% -> ${depois}% (livre $(livre_gb) GB)"

# Ainda no limiar? Emergência: o tmp/ é a maior fatia, mas NUNCA apagamos um
# download/processamento EM ANDAMENTO — era exatamente isso que apagava o .mp4
# recém-baixado e derrubava o vídeo num ciclo de re-download (2 filmes do canal
# Mazzaropi se perderam assim). Removemos só o tmp fora do pipeline (PENDING/
# FAILED/COMPLETED/...) e downloads estagnados (>30min), que refazem sozinhos.
if [ "$depois" -ge "$LIMIAR" ]; then
  antes_mb=$(du -xsm "$TMP_DIR" 2>/dev/null | cut -f1)
  log "nivel=4 EMERGENCIA: limpando tmp/ fora do pipeline (${antes_mb} MB no total)"
  n4=0; f=""
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    s=$(basename "$f" .mp4)
    st=$(psql "SELECT status FROM videos WHERE slug = '$s'")
    case "$st" in
      DOWNLOADING|DOWNLOADED|PROCESSING)
        if [ -n "$(find "$f" -mmin +30 2>/dev/null)" ]; then rm -f "$f" && n4=$((n4+1)); fi ;;
      *) rm -f "$f" && n4=$((n4+1)) ;;
    esac
  done < <(find "$TMP_DIR" -name '*.mp4' 2>/dev/null)
  log "nivel=4 tmp removido (fora do pipeline/estagnado): $n4 arquivos"
  journalctl --vacuum-size=50M >/dev/null 2>&1 || true
  depois=$(usado_pct)
  log "final: ${depois}% usado (livre $(livre_gb) GB)"
fi

# (C) Alerta ao admin — DEPOIS de tentar limpar, com o resultado em mãos.
avisar_disco "$inicio" "$depois"
