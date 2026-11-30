# Decisões de infraestrutura (registradas em 28/09/2026)

> **Regra do usuário:** o nginx do sistema VOD NÃO pode usar nenhuma porta atualmente em uso na VPS.

## Portas em uso (não tocar)
- 22 (ssh), 25, 80, 111, 2052, 443 (xray), 5900, 6080, 8080, 8081 (tg-bot-api), 8443,
  8787 e 8788 (nginx do sistema VOD antigo em produção — em uso até a migração),
  7080, 7270
- loopback: 2223, 5252, 5300, 5353, 7100, 7200, 7300, 7400, 7500, 8790 (stream python),
  45319 (containerd), 5432, 6379 (postgres/redis novos deste projeto)

## Portas alocadas ao sistema VOD novo
| Serviço            | Porta | Bind       | Observação                              |
|--------------------|-------|------------|-----------------------------------------|
| app (Fastify)      | 8082  | 127.0.0.1  | somente loopback (nginx faz o proxy)    |
| nginx VOD (HTTP)   | 9090  | 0.0.0.0    | redirect → HTTPS                        |
| nginx VOD (HTTPS)  | 9443/2083 | 0.0.0.0 | streaming, playlist, painel, webhook (2083 e a porta publica via Cloudflare) |
| postgres           | 5432  | docker     | container `vod-postgres` (já criado)    |
| redis              | 6379  | docker     | container `vod-redis` (já criado)       |
| telegram-bot-api   | 8081  | docker     | container existente `tg-bot-api` (--local) |

## Estratégia de execução
- Docker Compose do spec fica documentado, mas a VPS opera com `docker run` avulso
  (compose não instalado): postgres/redis já criados; telegram-bot-api já existente.
- Projeto novo em `/root/vod`, paralelo ao sistema antigo que continua no ar até
  a migração estar completa.