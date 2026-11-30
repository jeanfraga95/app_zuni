-- statuses adicionais usados pelo fluxo (DOWNLOADED = baixado/aguardando processar,
-- PROCESSED = dividido em partes/aguardando upload)
ALTER TABLE videos DROP CONSTRAINT IF EXISTS videos_status_check;
ALTER TABLE videos ADD CONSTRAINT videos_status_check CHECK (
  status IN ('PENDING','DOWNLOADING','DOWNLOADED','PROCESSING','PROCESSED','UPLOADING','COMPLETED','FAILED','RETRY')
);