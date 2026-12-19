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

CREATE TABLE IF NOT EXISTS asset_categories (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name_fa TEXT NOT NULL,
  name_en TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  name_en TEXT NOT NULL DEFAULT '',
  category_id TEXT NOT NULL,
  source_category TEXT NOT NULL DEFAULT '',
  base_currency TEXT NOT NULL DEFAULT 'IRT',
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_size REAL NOT NULL DEFAULT 1,
  price_status TEXT NOT NULL DEFAULT 'no_price',
  history_status TEXT NOT NULL DEFAULT 'no_history',
  is_active INTEGER NOT NULL DEFAULT 1,
  is_public INTEGER NOT NULL DEFAULT 0,
  icon TEXT NOT NULL DEFAULT '',
  needs_review INTEGER NOT NULL DEFAULT 0,
  primary_source_id TEXT NOT NULL DEFAULT '',
  last_price REAL,
  last_price_at INTEGER,
  last_sync_at INTEGER,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category_id);
CREATE INDEX IF NOT EXISTS idx_assets_external ON assets(external_id);
CREATE INDEX IF NOT EXISTS idx_assets_symbol ON assets(symbol);
CREATE INDEX IF NOT EXISTS idx_assets_visibility ON assets(is_active, is_public);

CREATE TABLE IF NOT EXISTS api_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'custom',
  adapter_key TEXT NOT NULL DEFAULT 'unsupported',
  base_url TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL DEFAULT '',
  http_method TEXT NOT NULL DEFAULT 'GET',
  auth_type TEXT NOT NULL DEFAULT 'none',
  auth_secret_name TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  priority INTEGER NOT NULL DEFAULT 100,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  supported INTEGER NOT NULL DEFAULT 1,
  status_reason TEXT NOT NULL DEFAULT '',
  is_custom INTEGER NOT NULL DEFAULT 0,
  last_request_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_error_at INTEGER,
  last_ping_ms INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_api_sources_priority ON api_sources(priority);

CREATE TABLE IF NOT EXISTS asset_api_mappings (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  api_source_id TEXT NOT NULL,
  external_symbol TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 1,
  is_primary INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  unit TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT '',
  unit_size REAL NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(asset_id, api_source_id)
);
CREATE INDEX IF NOT EXISTS idx_aam_asset ON asset_api_mappings(asset_id, priority);
CREATE INDEX IF NOT EXISTS idx_aam_source ON asset_api_mappings(api_source_id);

CREATE TABLE IF NOT EXISTS source_history_daily (
  asset_id TEXT NOT NULL,
  day_ts INTEGER NOT NULL,
  open_price REAL NOT NULL,
  high_price REAL NOT NULL,
  low_price REAL NOT NULL,
  close_price REAL NOT NULL,
  volume REAL,
  ticks INTEGER,
  source TEXT NOT NULL,
  upstream_source TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'IRT',
  unit TEXT NOT NULL DEFAULT 'unit',
  quality TEXT NOT NULL DEFAULT '',
  date_jalali TEXT NOT NULL DEFAULT '',
  imported_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, day_ts, source)
);
CREATE INDEX IF NOT EXISTS idx_shd_day ON source_history_daily(day_ts);
CREATE INDEX IF NOT EXISTS idx_shd_asset_src ON source_history_daily(asset_id, source, day_ts);

CREATE TABLE IF NOT EXISTS import_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  total_symbols INTEGER NOT NULL DEFAULT 0,
  completed_symbols INTEGER NOT NULL DEFAULT 0,
  failed_symbols INTEGER NOT NULL DEFAULT 0,
  skipped_symbols INTEGER NOT NULL DEFAULT 0,
  downloaded_rows INTEGER NOT NULL DEFAULT 0,
  saved_rows INTEGER NOT NULL DEFAULT 0,
  duplicate_rows INTEGER NOT NULL DEFAULT 0,
  batch_size INTEGER NOT NULL DEFAULT 250,
  daily_write_budget INTEGER NOT NULL DEFAULT 25000,
  writes_used_today INTEGER NOT NULL DEFAULT 0,
  budget_day TEXT NOT NULL DEFAULT '',
  current_symbol TEXT NOT NULL DEFAULT '',
  current_cursor TEXT NOT NULL DEFAULT '',
  error_summary TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_status ON import_jobs(status, updated_at);

CREATE TABLE IF NOT EXISTS import_progress (
  job_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  external_symbol TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  expected_rows INTEGER NOT NULL DEFAULT 0,
  downloaded_rows INTEGER NOT NULL DEFAULT 0,
  saved_rows INTEGER NOT NULL DEFAULT 0,
  duplicate_rows INTEGER NOT NULL DEFAULT 0,
  last_cursor TEXT NOT NULL DEFAULT '',
  last_ts INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_import_progress_status ON import_progress(job_id, status);

CREATE TABLE IF NOT EXISTS sync_status (
  source_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  last_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER NOT NULL DEFAULT 0,
  last_source_published_at TEXT NOT NULL DEFAULT '',
  last_etag TEXT NOT NULL DEFAULT '',
  records_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_id, scope)
);

