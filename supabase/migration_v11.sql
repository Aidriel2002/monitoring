-- Durable outage-start tracker for sites (especially received/shared projects
-- whose Ruijie Open API endpoints deny per-device `lastOnline` history).
--
-- Stored independently of `dashboard_cache` so:
--   - Serverless cold starts (Netlify) never lose tracked offline start times.
--   - Closing the browser overnight / over a weekend (> 6h / > 24h) never
--     resets offline durations back to "Just now".
--   - Clearing `dashboard_cache` (toggling credentials, saving project
--     selections, webhook invalidations) never wipes active outage clocks.
--   - Background scheduled syncs can record when received projects go offline
--     or recover even while no browser is open.
CREATE TABLE IF NOT EXISTS outage_starts (
  user_id       TEXT NOT NULL,
  group_id      BIGINT NOT NULL,
  started_at    BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'observed',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, group_id)
);

CREATE INDEX IF NOT EXISTS idx_outage_starts_user_id ON outage_starts(user_id);
