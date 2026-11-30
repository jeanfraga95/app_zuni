-- ---- Suporte a deduplicação por conteúdo (chave canônica) ----

ALTER TABLE videos ADD COLUMN IF NOT EXISTS content_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_content_key ON videos(content_key)
  WHERE content_key IS NOT NULL;

-- sequence para queue_jobs.id (schema inicial usou BIGINT PRIMARY KEY sem serial)
CREATE SEQUENCE IF NOT EXISTS queue_jobs_id_seq OWNED BY queue_jobs.id;
ALTER TABLE queue_jobs ALTER COLUMN id SET DEFAULT nextval('queue_jobs_id_seq');

-- Aliases de título: normalized -> canônico (usado pelo search e pelo autofix de names)
-- (a tabela title_aliases já existe na 001; aqui só garante índices úteis)
CREATE INDEX IF NOT EXISTS idx_aliases_norm ON title_aliases(normalized);