-- Controle de playlists importadas:
--  * active=false  -> a lista deixa de ser usada pelo alimentador (soft-disable,
--    sem apagar videos nem itens; os ja concluidos continuam no player).
--  * source_priority -> UMA playlist priorizada por vez (linha unica).
--  * m3u_items deixa de ser unico por item_hash no banco inteiro e passa a ser
--    unico por (source_id, item_hash). Assim a MESMA URL pode pertencer a mais
--    de uma playlist, e o alimentador consegue escolher a URL da lista
--    priorizada (ex.: zjo.lat) em vez da lista antiga (aranha.vip).
--
-- Tudo idempotente para rodar em banco novo e em producao.

ALTER TABLE m3u_sources
  ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS source_priority (
  id         BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  source_id  BIGINT NOT NULL REFERENCES m3u_sources(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE m3u_items
  DROP CONSTRAINT IF EXISTS m3u_items_item_hash_key;

DROP INDEX IF EXISTS m3u_items_item_hash_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_m3u_items_source_hash
  ON m3u_items (source_id, item_hash);

CREATE INDEX IF NOT EXISTS idx_m3u_items_source
  ON m3u_items (source_id);

CREATE INDEX IF NOT EXISTS idx_m3u_items_source_video
  ON m3u_items (source_id, video_id);
