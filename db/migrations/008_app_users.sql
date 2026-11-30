-- In-app user accounts, one-time invite/reset links, and access-request review.
-- Bootstrap accounts from APP_AUTH_EMAIL / APP_AUTH_USERS keep working and are
-- never stored here.

CREATE TABLE IF NOT EXISTS app_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'accountant', 'viewer')),
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  session_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ,
  CHECK (status <> 'active' OR password_hash IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS app_users_email_uq ON app_users (LOWER(email));

-- Only a SHA-256 digest of each link token is stored; the token itself is shown once.
CREATE TABLE IF NOT EXISTS app_user_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('invite', 'reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS app_user_tokens_user_idx ON app_user_tokens (user_id);

ALTER TABLE access_requests ADD COLUMN IF NOT EXISTS reviewed_by TEXT;

-- Admin review of access requests happens through authorized API routes.
DROP POLICY IF EXISTS access_requests_select_policy ON access_requests;
CREATE POLICY access_requests_select_policy ON access_requests FOR SELECT USING (TRUE);
DROP POLICY IF EXISTS access_requests_update_policy ON access_requests;
CREATE POLICY access_requests_update_policy ON access_requests
  FOR UPDATE USING (TRUE) WITH CHECK (TRUE);
