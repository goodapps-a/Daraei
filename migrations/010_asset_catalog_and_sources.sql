-- 010: ساختار مرکزی کاتالوگ دارایی‌ها، هفت دسته‌بندی اصلی، مدیریت APIها، نگاشت چندبه‌چند، تاریخچه روزانه با منشأ مستقل و صف Import قابل ادامه
-- مهاجرت کاملاً افزایشی، غیرمخرب و idempotent (بدون هرگونه حذف یا تغییر جداول و داده‌های قبلی)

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
