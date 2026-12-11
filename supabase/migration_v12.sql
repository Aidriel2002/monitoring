-- Scheduled toast notification alarms configured by the admin in Settings.
-- Supports multiple alarms per user, weekday schedules, preset funny sounds,
-- custom messages, and enable/disable toggles.
CREATE TABLE IF NOT EXISTS scheduled_alarms (
  id         UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id    UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  label      TEXT NOT NULL,
  alarm_time TEXT NOT NULL,
  days       JSONB NOT NULL DEFAULT '[0,1,2,3,4,5,6]'::jsonb,
  sound_id   TEXT NOT NULL DEFAULT 'rooster',
  message    TEXT NOT NULL DEFAULT '',
  enabled    BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scheduled_alarms_user_id
  ON scheduled_alarms(user_id);

ALTER TABLE scheduled_alarms ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own alarms" ON scheduled_alarms
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own alarms" ON scheduled_alarms
  FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own alarms" ON scheduled_alarms
  FOR UPDATE USING (auth.uid() = user_id);

CREATE POLICY "Users can delete own alarms" ON scheduled_alarms
  FOR DELETE USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage all alarms" ON scheduled_alarms
  USING (true);
