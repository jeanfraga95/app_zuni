#!/usr/bin/env bash
# ============================================================================
#  Publica o pacote de distribuicao e cria o link de download.
#
#  Uso:
#     bash publicar-pacote.sh              # publica (ou republica) o pacote
#     bash publicar-pacote.sh --revogar    # remove o link e o arquivo
#     bash publicar-pacote.sh --status     # mostra o estado atual
#
#  O caminho do link tem um token aleatorio de 128 bits: nao e adivinhavel,
#  mas quem tiver o link tem acesso. Para revogar, e so rodar --revogar.
# ============================================================================
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASES="$RAIZ/releases"
PUBLICO="/var/www/releases"
MARCADOR="$PUBLICO/.link-atual"
NGINX="/etc/nginx/conf.d/vod-ts.conf"
DOMINIO="$(grep -oP '(?<=^VOD_DOMAIN=)https://\K[^:/]+' "$RAIZ/.env" 2>/dev/null || echo 'vods.cloudjf.com.br')"
PORTA="$(grep -oP '(?<=^VOD_DOMAIN=)https://[^:]+:\K[0-9]+' "$RAIZ/.env" 2>/dev/null || echo 9443)"

c_ok(){ printf '\033[32m%s\033[0m\n' "$*"; }
c_er(){ printf '\033[31m%s\033[0m\n' "$*" >&2; }
c_av(){ printf '\033[33m%s\033[0m\n' "$*"; }

bloco_nginx(){
cat <<EOF
    # --- link de download do instalador (removido por publicar-pacote.sh --revogar) ---
    # As aspas na regex sao obrigatorias: sem elas o nginx le o "{32}" como
    # abertura de bloco e a configuracao inteira e rejeitada.
    location ~ "^/dl-[0-9a-f]{32}/" {
        # root (e nao alias) porque o caminho completo ja inclui o token.
        root $PUBLICO;
        autoindex off;
        default_type application/gzip;
        add_header Content-Disposition "attachment";
        add_header X-Content-Type-Options nosniff always;
    }
EOF
}

revogar(){
  local ok=1
  if [ -f "$MARCADOR" ]; then
    local alvo; alvo="$(cat "$MARCADOR")"
    [ -d "$alvo" ] && rm -rf "$alvo"
    rm -f "$MARCADOR"
    c_ok "arquivo removido: $alvo"
  else
    c_av "nenhum link publicado"
  fi
  # Remove o bloco do nginx. Contando a profundidade das chaves em vez de
  # "sed N linhas": um sed mal contado ja deixou a configuracao invalida e
  # derrubou o vhost do player inteiro.
  if grep -q 'link de download do instalador' "$NGINX" 2>/dev/null; then
    cp "$NGINX" "$NGINX.bak"
    NGINX="$NGINX" python3 - <<'PYEOF'
import os
p = os.environ["NGINX"]
linhas = open(p).read().splitlines(keepends=True)
marcador = "# --- link de download do instalador"
i = next((n for n, l in enumerate(linhas) if marcador in l), None)
if i is not None:
    # pula o comentario e consome ate a chave que fecha o location
    prof = 0
    abertos = False
    fim = i
    for n in range(i + 1, len(linhas)):
        prof += linhas[n].count("{") - linhas[n].count("}")
        if "{" in linhas[n]:
            abertos = True
        if abertos and prof <= 0:
            fim = n
            break
    del linhas[i:fim + 1]
    open(p, "w").write("".join(linhas))
PYEOF
    if nginx -t 2>/dev/null && systemctl reload nginx; then
      c_ok "nginx recarregado sem o link"
    else
      c_er "nginx recusou a configuracao; restaurando a anterior"
      [ -f "$NGINX.bak" ] && cp "$NGINX.bak" "$NGINX" && systemctl reload nginx 2>/dev/null
    fi
  fi
  [ -d "$PUBLICO" ] && rmdir "$PUBLICO" 2>/dev/null
  return 0
}

status(){
  if [ -f "$MARCADOR" ]; then
    local alvo link; alvo="$(cat "$MARCADOR")"
    link="https://$DOMINIO:$PORTA/$(basename "$alvo")/$(basename "$alvo"/ | tr -d /)"
    c_ok "link ativo:"
    echo "  https://$DOMINIO:$PORTA/$(basename "$alvo")/$(ls "$alvo"/*.tar.gz 2>/dev/null | xargs -r basename)"
    echo "  arquivo: $alvo ($(du -sh "$alvo" 2>/dev/null | cut -f1))"
  else
    c_av "nenhum link publicado"
  fi
}

case "${1:-}" in
  --revogar) revogar ;;
  --status)  status ;;
  "")
    PACOTE="$(ls -t "$RELEASES"/*.tar.gz 2>/dev/null | head -1)"
    [ -n "$PACOTE" ] || { c_er "Rode antes: bash gerar-pacote.sh"; exit 1; }
    revogar >/dev/null 2>&1          # limpa o link anterior antes de recriar

    TOKEN="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    DESTINO="$PUBLICO/dl-$TOKEN"
    mkdir -p "$DESTINO"
    cp "$PACOTE" "$DESTINO/"
    [ -f "$PACOTE.sha256" ] && cp "$PACOTE.sha256" "$DESTINO/"
    echo "$DESTINO" > "$MARCADOR"
    chmod 755 "$PUBLICO" "$DESTINO"
    chmod 644 "$DESTINO"/*

    # O bloco precisa entrar no vhost que serve o player (o ultimo da lista,
    # nao o primeiro: o vhost da porta 9090 so redireciona) e antes do
    # "location /" que manda tudo para a API.
    if ! grep -q 'link de download do instalador' "$NGINX" 2>/dev/null; then
      cp "$NGINX" "$NGINX.bak"
      BLOCO="$(bloco_nginx)"
      export BLOCO NGINX="$NGINX"
      python3 - <<'PYEOF'
import os
nginx = os.environ["NGINX"]
linhas = open(nginx).read().splitlines(keepends=True)
# ultimo "location / {" = o vhost do player; o primeiro e so um redirect
alvos = [i for i, l in enumerate(linhas) if l.rstrip() == "    location / {"]
if not alvos:
    raise SystemExit("padrao 'location / {' nao encontrado em " + nginx)
linhas.insert(alvos[-1], os.environ["BLOCO"])
open(nginx, "w").write("".join(linhas))
PYEOF
    fi

    if nginx -t 2>/dev/null && systemctl reload nginx; then
      c_ok "nginx recarregado"
    else
      c_er "nginx recusou a configuracao; restaurando a anterior"
      [ -f "$NGINX.bak" ] && cp "$NGINX.bak" "$NGINX"
      systemctl reload nginx 2>/dev/null
      rm -f "$MARCADOR"; rm -rf "$DESTINO"
      exit 1
    fi

    NOME="$(basename "$PACOTE")"
    LINK="https://$DOMINIO:$PORTA/dl-$TOKEN/$NOME"
    echo
    c_ok "link de download:"
    echo; echo "  $LINK"; echo
    echo "  sha256: $(sha256sum "$PACOTE" | cut -d' ' -f1)"
    echo
    c_av "O caminho tem um token aleatorio de 128 bits: nao da para adivinhar,"
    c_av "mas quem tiver o link baixa o pacote. Para revogar:"
    c_av "    bash publicar-pacote.sh --revogar"
    ;;
  *) c_er "opcao invalida: $1"; exit 1;;
esac
