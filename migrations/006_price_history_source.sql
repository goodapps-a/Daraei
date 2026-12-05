-- دارایی من (Darayi) — Price History Source Continuity Migration (006_price_history_source.sql)
-- هدف: افزودن ستون src به جدول price_history_v2 بدون تغییر یا حذف هیچ رکورد تاریخی موجود.
-- نکته SQLite/D1: در صورت وجود قبلی ستون src (مثلاً از طریق ensureDatabaseMigrations)، نیازی به اجرای مجدد ALTER TABLE نیست.
-- برای بررسی قبلی ستون: PRAGMA table_info(price_history_v2);

ALTER TABLE price_history_v2 ADD COLUMN src TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'applied',
  details TEXT NOT NULL DEFAULT '{}'
);

INSERT INTO schema_migrations (version, name, applied_at, status, details)
VALUES (
  '006_price_history_source',
  'Add source (src) column to price_history_v2 for domestic chart source continuity',
  CAST(strftime('%s', 'now') AS INTEGER),
  'applied',
  '{"file":"006_price_history_source.sql","destructive":false}'
)
ON CONFLICT(version) DO UPDATE SET
  name = excluded.name,
  status = 'applied',
  applied_at = CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END;
