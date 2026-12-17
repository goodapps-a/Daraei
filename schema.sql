-- دارایی من (Darayi) — Cloudflare D1 Schema
-- Execute in Cloudflare Dashboard: Workers & Pages > D1 > your-db > Console
-- Or via CLI: npx wrangler d1 execute darayi-db --file=schema.sql

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  google_sub TEXT UNIQUE,
  password_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS otp_codes (
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  payload TEXT,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, purpose)
);
CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS user_data (
  user_id TEXT PRIMARY KEY,
  holdings TEXT NOT NULL DEFAULT '[]',
  watch TEXT NOT NULL DEFAULT '[]',
  featured TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  price REAL NOT NULL,
  triggered_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id);
CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(triggered_at);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS price_history (
  asset_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  price REAL NOT NULL,
  PRIMARY KEY (asset_id, t)
);

CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS rate_limits (
  k TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS alert_delivery (
  alert_id TEXT PRIMARY KEY,
  lease_until INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mail_deliveries (
  delivery_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert_units (
  alert_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'IRT' CHECK(currency IN ('IRT','USD','USDT'))
);

CREATE TABLE IF NOT EXISTS alert_state (
  alert_id TEXT PRIMARY KEY,
  version TEXT NOT NULL DEFAULT 'legacy'
);

CREATE TABLE IF NOT EXISTS price_history_v2 (
  asset_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  price REAL NOT NULL,
  src TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (asset_id, t)
);
CREATE INDEX IF NOT EXISTS idx_ph2_t ON price_history_v2(t);

CREATE TABLE IF NOT EXISTS admin_roles (
  user_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'secondary_admin',
  granted_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_admin_roles_email ON admin_roles(email);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'applied',
  details TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS app_auth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id_hash TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_app_auth_codes_expires ON app_auth_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_app_auth_codes_user ON app_auth_codes(user_id);

CREATE TABLE IF NOT EXISTS price_history_hourly (
  asset_id TEXT NOT NULL,
  bucket_ts INTEGER NOT NULL,
  price REAL NOT NULL,
  open_price REAL NOT NULL DEFAULT 0,
  high_price REAL NOT NULL DEFAULT 0,
  low_price REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 1,
  src TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  open_ts INTEGER NOT NULL DEFAULT 0,
  close_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, bucket_ts, src)
);
CREATE INDEX IF NOT EXISTS idx_phh_bucket ON price_history_hourly(bucket_ts);

CREATE TABLE IF NOT EXISTS price_history_daily (
  asset_id TEXT NOT NULL,
  day_ts INTEGER NOT NULL,
  price REAL NOT NULL,
  open_price REAL NOT NULL DEFAULT 0,
  high_price REAL NOT NULL DEFAULT 0,
  low_price REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 1,
  src TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  open_ts INTEGER NOT NULL DEFAULT 0,
  close_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, day_ts, src)
);
CREATE INDEX IF NOT EXISTS idx_phd_day ON price_history_daily(day_ts);

CREATE TABLE IF NOT EXISTS price_history_4h (
  asset_id TEXT NOT NULL,
  bucket_ts INTEGER NOT NULL,
  price REAL NOT NULL,
  open_price REAL NOT NULL DEFAULT 0,
  high_price REAL NOT NULL DEFAULT 0,
  low_price REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 1,
  src TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  open_ts INTEGER NOT NULL DEFAULT 0,
  close_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, bucket_ts)
);
CREATE INDEX IF NOT EXISTS idx_ph4h_bucket ON price_history_4h(bucket_ts);

CREATE TABLE IF NOT EXISTS price_history_8h (
  asset_id TEXT NOT NULL,
  bucket_ts INTEGER NOT NULL,
  price REAL NOT NULL,
  open_price REAL NOT NULL DEFAULT 0,
  high_price REAL NOT NULL DEFAULT 0,
  low_price REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 1,
  src TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  open_ts INTEGER NOT NULL DEFAULT 0,
  close_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, bucket_ts)
);
CREATE INDEX IF NOT EXISTS idx_ph8h_bucket ON price_history_8h(bucket_ts);

CREATE TABLE IF NOT EXISTS price_history_3d (
  asset_id TEXT NOT NULL,
  bucket_ts INTEGER NOT NULL,
  price REAL NOT NULL,
  open_price REAL NOT NULL DEFAULT 0,
  high_price REAL NOT NULL DEFAULT 0,
  low_price REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 1,
  src TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  open_ts INTEGER NOT NULL DEFAULT 0,
  close_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, bucket_ts)
);
CREATE INDEX IF NOT EXISTS idx_ph3d_bucket ON price_history_3d(bucket_ts);
