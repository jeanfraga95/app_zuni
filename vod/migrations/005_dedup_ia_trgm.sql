-- Acelera a busca por título SEMELHANTE (pg_trgm), usada pela deduplicação
-- assistida por IA na importação de canal e pela manutenção do catálogo.
-- Sem este índice, a comparação `title_normalized % $1` varre a tabela inteira
-- (o catálogo já tem ~200 mil linhas). A extensão pg_trgm já vem da 001.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_videos_norm_trgm
  ON videos USING gin (title_normalized gin_trgm_ops);
