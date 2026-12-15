-- Monitoring Tab Shared Project Access Control
-- Allows the admin to create Monitoring viewer accounts and choose the exact
-- Ruijie Monitoring projects (owned or shared/received) each account can view.

CREATE TABLE IF NOT EXISTS monitoring_access_accounts (
  user_id       UUID REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  admin_user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  email         TEXT NOT NULL,
  account_name  TEXT NOT NULL,
  project_ids   JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_monitoring_access_accounts_admin
  ON monitoring_access_accounts(admin_user_id);

ALTER TABLE monitoring_access_accounts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins can manage own monitoring accounts" ON monitoring_access_accounts
  FOR ALL USING (auth.uid() = admin_user_id)
  WITH CHECK (auth.uid() = admin_user_id);

CREATE POLICY "Monitoring users can view own access row" ON monitoring_access_accounts
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage all monitoring accounts" ON monitoring_access_accounts
  USING (true);
