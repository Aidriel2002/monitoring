-- Cartrack Vehicle Groups & Branch User Access Control
-- Allows the admin to organize vehicles into groups and create/assign
-- branch user accounts that can only view their assigned Cartrack vehicles.

CREATE TABLE IF NOT EXISTS cartrack_vehicle_groups (
  id             UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  admin_user_id  UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  vehicle_keys   JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cartrack_vehicle_groups_admin
  ON cartrack_vehicle_groups(admin_user_id);

CREATE TABLE IF NOT EXISTS cartrack_branch_accounts (
  user_id           UUID REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  admin_user_id     UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  email             TEXT NOT NULL,
  branch_name       TEXT NOT NULL,
  group_ids         JSONB NOT NULL DEFAULT '[]'::jsonb,
  vehicle_keys      JSONB NOT NULL DEFAULT '[]'::jsonb,
  can_mark_serviced BOOLEAN NOT NULL DEFAULT false,
  can_edit_vehicles BOOLEAN NOT NULL DEFAULT false,
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE cartrack_branch_accounts
  ADD COLUMN IF NOT EXISTS can_edit_vehicles BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_cartrack_branch_accounts_admin
  ON cartrack_branch_accounts(admin_user_id);

ALTER TABLE cartrack_vehicle_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE cartrack_branch_accounts ENABLE ROW LEVEL SECURITY;

-- Vehicle groups: owned and managed by admin_user_id
CREATE POLICY "Admins can manage own vehicle groups" ON cartrack_vehicle_groups
  FOR ALL USING (auth.uid() = admin_user_id)
  WITH CHECK (auth.uid() = admin_user_id);

CREATE POLICY "Service role can manage all vehicle groups" ON cartrack_vehicle_groups
  USING (true);

-- Branch accounts: managed by admin_user_id; branch user can read own record
CREATE POLICY "Admins can manage own branch accounts" ON cartrack_branch_accounts
  FOR ALL USING (auth.uid() = admin_user_id)
  WITH CHECK (auth.uid() = admin_user_id);

CREATE POLICY "Branch users can view own access row" ON cartrack_branch_accounts
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Service role can manage all branch accounts" ON cartrack_branch_accounts
  USING (true);
