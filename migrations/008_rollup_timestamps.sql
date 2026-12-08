-- دارایی من (Darayi) — Fix D Rollup Chronological Timestamps Migration (008_rollup_timestamps.sql)
-- هدف: افزودن ستون‌های open_ts و close_ts به جداول خلاصه ساعتی و روزانه برای تشخیص دقیق ترتیب زمانی قیمت باز و بسته بدون حذف یا تغییر داده‌های موجود.
-- نکته: روی دیتابیس‌های تازه از schema.sql یا پس از اجرای خودکار ensureDatabaseMigrations این ستون‌ها از قبل موجود هستند.

ALTER TABLE price_history_hourly ADD COLUMN open_ts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE price_history_hourly ADD COLUMN close_ts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE price_history_daily ADD COLUMN open_ts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE price_history_daily ADD COLUMN close_ts INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'applied',
  details TEXT NOT NULL DEFAULT '{}'
);

INSERT INTO schema_migrations (version, name, applied_at, status, details)
VALUES (
  '008_rollup_timestamps',
  'Add open_ts and close_ts columns to price_history_hourly and price_history_daily for chronological OHLC merge accuracy',
  CAST(strftime('%s', 'now') AS INTEGER),
  'applied',
  '{"file":"008_rollup_timestamps.sql","destructive":false}'
)
ON CONFLICT(version) DO UPDATE SET
  name = excluded.name,
  status = 'applied',
  applied_at = CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END;
