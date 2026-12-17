-- 009: جداول کندل‌های هم‌تراز با بازه‌های نمودار (۴ ساعته، ۸ ساعته و ۳ روزه) برای پلن رایگان Cloudflare D1
-- مهاجرت کاملاً غیرمخرب و idempotent (بدون هرگونه حذف یا تغییر جداول تاریخی قبلی)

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
