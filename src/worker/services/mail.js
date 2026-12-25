// Worker email delivery (Mail Webhook / Resend / Cloudflare Email) with daily quota caps
import { isSafePublicUrl } from '../../shared/security/index.js';
import { esc, HttpError } from '../http.js';
import { rateLimit } from '../db/rate-limit.js';

export const DAILY_REGISTER_EMAIL_CAP = 50; // سقف روزانه ایمیل‌های ثبت‌نام تا ثبت‌نام جعلی نتواند سهمیه بازیابی رمز یا هشدار قیمت‌ها را مصرف کند
export const DAILY_AUTH_EMAIL_CAP = 75; // سقف روزانه کل ایمیل‌های احراز هویت (ثبت‌نام + بازیابی رمز) برای حفظ حداقل ۲۳ سهمیه جهت هشدار قیمت‌ها
export const DAILY_TOTAL_EMAIL_CAP = 98;

function makeMailQuotaError(bucket, retryAfterSec = 3600) {
  const err = new HttpError(429, 'سهمیه روزانه ارسال ایمیل موقتاً تکمیل شده است؛ لطفاً کمی بعد دوباره تلاش کنید.');
  err.code = 'MAIL_QUOTA_EXCEEDED';
  err.bucket = bucket;
  err.retryAfterSec = retryAfterSec;
  return err;
}

export async function consumeDailyEmailQuota(env, isAlert = false, category = '') {
  const dayKey = new Date().toISOString().slice(0, 10);
  const resolvedCategory = category || (isAlert ? 'alert' : 'auth');
  const nextUtcMidnightSec = Math.max(60, Math.ceil((Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1) - Date.now()) / 1000));
  if (resolvedCategory === 'register') {
    try {
      await rateLimit(env, `email_register_daily:${dayKey}`, DAILY_REGISTER_EMAIL_CAP, 86400, true);
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) throw makeMailQuotaError('register_daily', nextUtcMidnightSec);
      throw e;
    }
  }
  if (resolvedCategory !== 'alert') {
    try {
      await rateLimit(env, `email_auth_daily:${dayKey}`, DAILY_AUTH_EMAIL_CAP, 86400, true);
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) throw makeMailQuotaError('auth_daily', nextUtcMidnightSec);
      throw e;
    }
  }
  try {
    await rateLimit(env, `email_total_daily:${dayKey}`, DAILY_TOTAL_EMAIL_CAP, 86400, true);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) throw makeMailQuotaError('total_daily', nextUtcMidnightSec);
    throw e;
  }
}

export async function sendMail(env, { to, subject, html, text, deliveryId, isAlert = false, category = '' }) {
  await consumeDailyEmailQuota(env, isAlert, category);
  const fromAddress = env.MAIL_FROM || 'مالت <onboarding@resend.dev>';
  if (env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET) {
    if (!isSafePublicUrl(env.MAIL_WEBHOOK_URL)) throw new Error('unsafe_webhook_url');
    const r = await fetch(env.MAIL_WEBHOOK_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ secret: env.MAIL_WEBHOOK_SECRET, to, subject, html, text, deliveryId })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error('webhook_' + r.status + '_' + (j.error || ''));
    return;
  }
  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
        ...(deliveryId ? { 'Idempotency-Key': deliveryId } : {})
      },
      body: JSON.stringify({ from: fromAddress, to: [to], subject, html, text })
    });
    if (!r.ok) {
      console.error('resend send failed:', r.status);
      throw new Error('resend_' + r.status);
    }
    return;
  }
  if (env.EMAIL) {
    await env.EMAIL.send({ from: fromAddress, to, subject, html, text });
    return;
  }
  throw new Error('email_not_configured');
}

export const mailShell = (title, body) =>
  `<!doctype html><html lang="fa" dir="rtl"><body style="margin:0;background:#f5f5f0;font-family:Tahoma,Arial,sans-serif"><div style="max-width:480px;margin:0 auto;padding:24px"><div style="background:#fff;border-radius:18px;padding:24px;border:1px solid #e4e4dc"><div style="font-size:13px;color:#7357ff;font-weight:700">مالت</div><h1 style="font-size:19px;margin:8px 0 14px;color:#17231e">${esc(title)}</h1>${body}</div><p style="font-size:11px;color:#8a8f88;text-align:center">اگر این ایمیل را تو درخواست نکرده‌ای، نادیده‌اش بگیر.</p></div></body></html>`;

export const mailBtn = (href, label) =>
  `<p style="margin:20px 0"><a href="${esc(href)}" style="background:#d7ff61;color:#17231e;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;display:inline-block">${esc(label)}</a></p>`;

export const codeMail = (title, intro, code) =>
  mailShell(
    title,
    `<p style="color:#444;line-height:1.9">${esc(intro)}</p><p style="font-size:30px;letter-spacing:8px;font-weight:800;direction:ltr;text-align:center;background:#f5f5f0;border-radius:12px;padding:14px;margin:16px 0">${esc(code)}</p><p style="font-size:12px;color:#8a8f88">این کد ۱۰ دقیقه معتبر است. آن را با کسی به اشتراک نگذار.</p>`
  );

export const mailCode = (env, to, subject, intro, code, category = 'auth') =>
  sendMail(env, {
    to,
    subject,
    text: `${intro}\n\n${code}\n\n(۱۰ دقیقه معتبر است)`,
    html: codeMail(subject, intro, code),
    isAlert: false,
    category
  });

export const mailFailed = (e) => {
  if (e instanceof HttpError) return e;
  console.error('mail failed', e?.message);
  if (e && e.message === 'email_not_configured') {
    return new HttpError(503, 'کلید ارسال ایمیل (RESEND_API_KEY) در تنظیمات کلادفلر ثبت نشده است. لطفاً متغیر مورد نظر را در کلادفلر اضافه کنید.');
  }
  return new HttpError(503, 'ارسال ایمیل فعال نیست یا سرویس پاسخ نداده است؛ تنظیمات ایمیل سرور را بررسی کن.');
};
