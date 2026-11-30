-- Afinidade de VPS: qual máquina baixou/processou o vídeo.
--
-- data/tmp e parts/ são discos LOCAIS de cada VPS: o PROCESS e o UPLOAD do mesmo
-- vídeo precisam rodar na MESMA máquina que baixou. Sem isso o job cai na outra
-- VPS, não acha a origem/partes e re-baixa tudo — e os vídeos ficavam presos em
-- PROCESSED com gigabytes parados no disco que a outra VPS não conseguia enviar.
--
-- Fica NULL para vídeos antigos (a recuperação cai no re-download, que é seguro).
ALTER TABLE videos ADD COLUMN IF NOT EXISTS worker_host TEXT;
