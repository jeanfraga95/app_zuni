-- ============================================================================
-- 008: cache do documento MTProto por parte
-- ------------------------------------------------------------------------------
--  O player reproduz via MTProto (upload.GetFile com offset). O documento do
--  Telegram (id, access_hash, file_reference) e obtido por getMessages, que custa
--  2-4 s na primeira chamada. Sem cache persistente, cada restart perde o cache
--  em memoria e a primeira reproducao de cada video fica lenta.
-- 
--  Esta migration adiciona colunas para guardar o documento resolvido, de modo
--  que o player use o caminho direto (upload.GetFile) sem getMessages.
-- 
--  A VPS continua sendo apenas a ponte: nao guarda video, so o caminho.
-- ============================================================================

ALTER TABLE telegram_files
  ADD COLUMN IF NOT EXISTS mtproto_id BIGINT,
  ADD COLUMN IF NOT EXISTS mtproto_access_hash BIGINT,
  ADD COLUMN IF NOT EXISTS mtproto_file_ref TEXT;

-- Indice para busca rapida por (chat_id, message_id) - usado pelo warmMtproto
CREATE INDEX IF NOT EXISTS idx_telegram_files_mtproto_doc
  ON telegram_files (chat_id, message_id)
  WHERE mtproto_id IS NOT NULL;
