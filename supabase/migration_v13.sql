-- Durable Cartrack integration configuration (per user).
-- Only stores credentials, vehicle customizations/odometers, vehicle types,
-- and maintenance rules. Real-time GPS locations & telemetry stay in memory
-- from the Cartrack Fleet API so Supabase is never stressed by polling writes.
CREATE TABLE IF NOT EXISTS cartrack_settings (
  user_id    UUID REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  config     JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE cartrack_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own cartrack settings" ON cartrack_settings
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own cartrack settings" ON cartrack_settings
  FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own cartrack settings" ON cartrack_settings
  FOR UPDATE USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own cartrack settings" ON cartrack_settings
  FOR DELETE USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage all cartrack settings" ON cartrack_settings
  USING (true);
