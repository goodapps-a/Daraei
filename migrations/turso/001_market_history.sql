-- Malet (Darayi) — Turso (libSQL) Market History Schema (001_market_history.sql)
-- Target Database: malet-market-history
--
-- Independent of Cloudflare D1 migrations (migrations/*.sql).
-- Exact 1:1 structural parity with the seven active D1 market history tables defined in:
--   schema.sql, migrations/004_schema_reconcile.sql, migrations/006_price_history_source.sql,
--   migrations/007_price_history_rollups.sql, migrations/008_rollup_timestamps.sql,
--   migrations/009_timeframe_buckets.sql, migrations/010_asset_catalog_and_sources.sql,
--   and src/worker/db/migrations.js (REQUIRED_SCHEMA_COLUMNS).
--
-- Safety rules:
--   - Completely non-destructive and idempotent (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only).
--   - Zero DROP, TRUNCATE, DELETE, or REPLACE statements.
--   - Standard rowid tables (no WITHOUT ROWID) for full compatibility with SQLite/D1/libSQL query plans.
--   - Decimal price precision preserved as SQLite/libSQL REAL (IEEE-754 64-bit float).
--
-- Note on legacy table `price_history` (asset_id, t, price):
--   Retained untouched in D1 for backward compatibility; zero active reads/writes exist in src/ or scripts/.
--   Excluded from the seven active Turso tables per Phase 1 specification.
--
-- Operational tables (users, sessions, alerts, assets, api_sources, import_jobs, import_progress,
-- sync_status, kv, rate_limits, etc.) remain exclusively in Cloudflare D1 (opsDb).

-- 1. Raw intraday ticks (price_history_v2)
-- Note: Composite PK is (asset_id, t) WITHOUT src, matching active D1 schema exactly.
CREATE TABLE IF NOT EXISTS price_history_v2 (
  asset_id TEXT NOT NULL,
  t INTEGER NOT NULL,
  price REAL NOT NULL,
  src TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (asset_id, t)
);
CREATE INDEX IF NOT EXISTS idx_ph2_t ON price_history_v2(t);

-- 2. Hourly OHLC rollups (price_history_hourly)
-- Note: Composite PK is (asset_id, bucket_ts, src), matching active D1 schema exactly.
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

-- 3. 4-hour timeframe buckets (price_history_4h)
-- Note: Composite PK is (asset_id, bucket_ts) WITHOUT src, matching active D1 schema exactly.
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

-- 4. 8-hour timeframe buckets (price_history_8h)
-- Note: Composite PK is (asset_id, bucket_ts) WITHOUT src, matching active D1 schema exactly.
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

-- 5. Daily OHLC rollups (price_history_daily)
-- Note: Composite PK is (asset_id, day_ts, src), matching active D1 schema exactly.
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

-- 6. 3-day timeframe buckets (price_history_3d)
-- Note: Composite PK is (asset_id, bucket_ts) WITHOUT src, matching active D1 schema exactly.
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

-- 7. Imported / multi-source daily OHLCV history (source_history_daily)
-- Note: volume and ticks are intentionally nullable; composite PK is (asset_id, day_ts, source).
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
