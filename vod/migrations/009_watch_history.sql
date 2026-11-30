CREATE TABLE IF NOT EXISTS web_watch_history (
  user_id INTEGER NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,
  series_id BIGINT NOT NULL,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  watched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, series_id, season, episode)
);
CREATE INDEX IF NOT EXISTS idx_web_watch_history_recente
  ON web_watch_history (user_id, series_id, watched_at DESC);
