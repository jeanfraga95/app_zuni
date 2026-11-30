-- ============ SISTEMA VOD — Schema inicial (PostgreSQL 16) ============

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---- Gêneros / Categorias (árvore; kind: m = filme, s = série) ----
CREATE TABLE IF NOT EXISTS categories (
  id            BIGSERIAL PRIMARY KEY,
  slug          TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'm' CHECK (kind IN ('m', 's')),
  parent_id     BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (slug, kind)
);

-- ---- Usuários (administração e acesso) ----
CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  tg_id         BIGINT UNIQUE NOT NULL,
  username      TEXT,
  first_name    TEXT,
  is_admin      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- Vídeos físicos (unidade de armazenamento única) ----
CREATE TABLE IF NOT EXISTS videos (
  id                BIGSERIAL PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
  title             TEXT NOT NULL,
  title_normalized  TEXT NOT NULL,
  year              INT,
  quality           TEXT,
  duration_s        INT,
  size_bytes        BIGINT,
  container         TEXT,
  codec             TEXT,
  is_series         BOOLEAN NOT NULL DEFAULT FALSE,
  status            TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING','DOWNLOADING','PROCESSING','UPLOADING','COMPLETED','FAILED','RETRY')),
  source_url        TEXT,
  source_hash       TEXT,
  error             TEXT,
  attempts          INT NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_videos_status ON videos(status);
CREATE INDEX IF NOT EXISTS idx_videos_norm ON videos(title_normalized);
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_source_hash ON videos(source_hash) WHERE source_hash IS NOT NULL;

-- ---- Filmes (1:1 com videos) ----
CREATE TABLE IF NOT EXISTS movies (
  id            BIGINT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  video_id      BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE
);

-- ---- Séries / Temporadas / Episódios ----
CREATE TABLE IF NOT EXISTS series (
  id              BIGSERIAL PRIMARY KEY,
  title           TEXT NOT NULL,
  title_normalized TEXT NOT NULL,
  year            INT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (title_normalized, year)
);

CREATE TABLE IF NOT EXISTS seasons (
  id            BIGSERIAL PRIMARY KEY,
  series_id     BIGINT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  number        INT NOT NULL,
  title         TEXT,
  UNIQUE (series_id, number)
);

CREATE TABLE IF NOT EXISTS episodes (
  id            BIGSERIAL PRIMARY KEY,
  season_id     BIGINT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  number        INT NOT NULL,
  title         TEXT,
  video_id      BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  UNIQUE (season_id, number)
);

-- ---- Associações vídeo-categoria (um vídeo pode ter várias) ----
CREATE TABLE IF NOT EXISTS video_categories (
  video_id      BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  category_id   BIGINT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (video_id, category_id)
);

-- ---- Partes do arquivo no Telegram ----
CREATE TABLE IF NOT EXISTS telegram_files (
  id               BIGSERIAL PRIMARY KEY,
  video_id         BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  part_no          INT NOT NULL,
  chat_id          BIGINT NOT NULL,
  message_id       BIGINT,
  file_id          TEXT,
  file_unique_id   TEXT,
  size_bytes       BIGINT NOT NULL,
  offset_in_video  BIGINT NOT NULL,
  is_last          BOOLEAN NOT NULL DEFAULT FALSE,
  status           TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','UPLOADED','FAILED')),
  uploaded_at      TIMESTAMPTZ,
  UNIQUE (video_id, part_no)
);

-- ---- Fontes M3U / importação ----
CREATE TABLE IF NOT EXISTS m3u_sources (
  id              BIGSERIAL PRIMARY KEY,
  url             TEXT NOT NULL UNIQUE,
  name            TEXT,
  added_by        BIGINT,
  status          TEXT NOT NULL DEFAULT 'IDLE'
                  CHECK (status IN ('IDLE','IMPORTING','IMPORTED','ERROR')),
  last_import_at  TIMESTAMPTZ,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS m3u_items (
  id              BIGSERIAL PRIMARY KEY,
  source_id       BIGINT NOT NULL REFERENCES m3u_sources(id) ON DELETE CASCADE,
  raw_name        TEXT NOT NULL,
  raw_group       TEXT,
  url             TEXT NOT NULL,
  video_id        BIGINT REFERENCES videos(id) ON DELETE SET NULL,
  item_hash       TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','QUEUED','DONE','DUP','ERROR')),
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_m3u_items_hash ON m3u_items(item_hash);

-- ---- Jobs de importação ----
CREATE TABLE IF NOT EXISTS import_jobs (
  id            BIGSERIAL PRIMARY KEY,
  source_id     BIGINT NOT NULL REFERENCES m3u_sources(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'RUNNING'
                CHECK (status IN ('RUNNING','COMPLETED','FAILED','CANCELLED')),
  total         INT NOT NULL DEFAULT 0,
  done          INT NOT NULL DEFAULT 0,
  added         INT NOT NULL DEFAULT 0,
  dup           INT NOT NULL DEFAULT 0,
  failed        INT NOT NULL DEFAULT 0,
  error         TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at      TIMESTAMPTZ
);

-- ---- Fila (BullMQ consumida pelos workers; espelha estado) ----
CREATE TABLE IF NOT EXISTS queue_jobs (
  id              BIGINT PRIMARY KEY,
  job_type        TEXT NOT NULL CHECK (job_type IN ('DOWNLOAD','PROCESS','UPLOAD')),
  video_id        BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED','RETRY')),
  attempts        INT NOT NULL DEFAULT 0,
  error           TEXT,
  progress        NUMERIC(5,2),
  speed_bps       BIGINT,
  worker_id       TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_queue_video ON queue_jobs(video_id, job_type);
CREATE INDEX IF NOT EXISTS idx_queue_status ON queue_jobs(status);

-- ---- Workers (heartbeat) ----
CREATE TABLE IF NOT EXISTS workers (
  id              TEXT PRIMARY KEY,
  name            TEXT,
  status          TEXT NOT NULL DEFAULT 'IDLE' CHECK (status IN ('IDLE','BUSY')),
  current_job_id  BIGINT,
  last_heartbeat  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- Playlists (M3U persistidas) ----
CREATE TABLE IF NOT EXISTS playlists (
  id            BIGSERIAL PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  category_kind TEXT CHECK (category_kind IN ('m','s')),
  category_slug TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- Logs de acesso ao streaming ----
CREATE TABLE IF NOT EXISTS access_logs (
  id            BIGSERIAL PRIMARY KEY,
  video_id      BIGINT REFERENCES videos(id) ON DELETE SET NULL,
  ip            TEXT,
  range_header  TEXT,
  bytes         BIGINT,
  status_code   INT,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_access_video ON access_logs(video_id, ts);

-- ---- Configuração chave-valor (domain custom, aliases...) ----
CREATE TABLE IF NOT EXISTS title_aliases (
  id            BIGSERIAL PRIMARY KEY,
  normalized    TEXT NOT NULL UNIQUE,
  canonical     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);