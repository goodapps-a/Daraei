-- دارایی من (Darayi) — Android Secure OAuth One-Time Exchange Codes Migration (005_android_app_auth.sql)
-- هدف: ایجاد جدول یک‌بارمصرف تبادل کد احراز هویت نسخه اندروید بدون تغییر یا حذف هیچ جدول یا رکورد موجود.
-- ویژگی‌ها:
--   ۱. کاملاً غیرمخرب (بدون DROP TABLE، بدون DROP COLUMN، بدون DELETE).
--   ۲. کاملاً تکرارپذیر (Idempotent): اجرای چندباره هیچ خطایی ایجاد نمی‌کند.
--   ۳. فقط هش SHA-256 کد ۲۵۶ بیتی یک‌بارمصرف در code_hash ذخیره می‌شود و توکن نشست فقط به شکل رمزنگاری‌شده کوتاه‌عمر (حداکثر ۶۰ ثانیه) نگهداری و پس از مصرف پاک می‌شود.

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

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'applied',
  details TEXT NOT NULL DEFAULT '{}'
);

INSERT INTO schema_migrations (version, name, applied_at, status, details)
VALUES (
  '005_android_app_auth',
  'Android OAuth one-time SHA-256 exchange codes table and indexes',
  CAST(strftime('%s', 'now') AS INTEGER),
  'applied',
  '{"file":"005_android_app_auth.sql","destructive":false}'
)
ON CONFLICT(version) DO UPDATE SET
  name = excluded.name,
  status = 'applied',
  applied_at = CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END;
