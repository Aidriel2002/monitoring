-- Support both Ruijie and TP-Link Omada Open API credentials inside a single
-- project entry in `api_credentials`. Either API can be set alone or together.

ALTER TABLE api_credentials
  ALTER COLUMN app_id DROP NOT NULL;

ALTER TABLE api_credentials
  ALTER COLUMN secret DROP NOT NULL;

ALTER TABLE api_credentials
  ADD COLUMN IF NOT EXISTS omada_client_id TEXT,
  ADD COLUMN IF NOT EXISTS omada_client_secret TEXT,
  ADD COLUMN IF NOT EXISTS omada_base_url TEXT NOT NULL DEFAULT 'https://aps1-omada-northbound.tplinkcloud.com',
  ADD COLUMN IF NOT EXISTS omada_omadac_id TEXT,
  ADD COLUMN IF NOT EXISTS selected_omada_site_ids JSONB;
