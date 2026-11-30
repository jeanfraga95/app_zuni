-- Tabelas que existiam no banco de producao sem nunca terem sido versionadas.
-- Sem esta migration, uma instalacao nova (ou a restauracao de um backup em
-- outra VPS) sobe o servico e morre na primeira query com
-- "relation \"category_priority\" does not exist".
--
-- Tudo com IF NOT EXISTS para poder rodar tanto em banco vazio quanto no
-- banco de producao, sem alterar dados.

CREATE TABLE IF NOT EXISTS category_priority (
    category_id INTEGER NOT NULL,
    slug        TEXT NOT NULL,
    name        TEXT NOT NULL,
    criado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT category_priority_pkey PRIMARY KEY (category_id)
);

CREATE TABLE IF NOT EXISTS m3u_sources (
    id             BIGSERIAL PRIMARY KEY,
    url            TEXT NOT NULL UNIQUE,
    name           TEXT,
    added_by       BIGINT,
    status         TEXT NOT NULL DEFAULT 'IDLE',
    last_import_at TIMESTAMPTZ,
    error          TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS m3u_items (
    id         BIGSERIAL PRIMARY KEY,
    source_id  BIGINT NOT NULL,
    raw_name   TEXT NOT NULL,
    raw_group  TEXT,
    url        TEXT NOT NULL,
    video_id   BIGINT,
    item_hash  TEXT NOT NULL UNIQUE,
    status     TEXT NOT NULL DEFAULT 'NEW',
    error      TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_m3u_items_hash ON m3u_items (item_hash);
