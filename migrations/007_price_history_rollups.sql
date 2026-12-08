-- دارایی من (Darayi) — Stage 3 Price History Rollups Migration (007_price_history_rollups.sql)
-- هدف: ایجاد جداول خلاصه ساعتی (نگهداری ۱ ساله) و خلاصه روزانه (نگهداری دائمی) بدون تغییر یا حذف هیچ داده خام موجود.
-- کاملاً Idempotent و غیرمخرب: قابل اجرای ایمن و تکراری روی دیتابیس تازه یا قدیمی.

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
  PRIMARY KEY (asset_id, day_ts, src)
);
CREATE INDEX IF NOT EXISTS idx_phd_day ON price_history_daily(day_ts);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'applied',
  details TEXT NOT NULL DEFAULT '{}'
);

INSERT INTO schema_migrations (version, name, applied_at, status, details)
VALUES (
  '007_price_history_rollups',
  'Add price_history_hourly (1-year) and price_history_daily (permanent) rollup tables and indexes',
  CAST(strftime('%s', 'now') AS INTEGER),
  'applied',
  '{"file":"007_price_history_rollups.sql","destructive":false}'
)
ON CONFLICT(version) DO UPDATE SET
  name = excluded.name,
  status = 'applied',
  applied_at = CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END;
