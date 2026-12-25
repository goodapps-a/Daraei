// Price alert evaluation, idempotent delivery leasing, and email notification dispatch
import { CORE_ASSETS, isPriceItemStale } from '../../shared/market/index.js';
import { sha256 } from '../../shared/security/index.js';
import { nowS, randInt, esc } from '../http.js';
import { ensureLegacyAlertSchema } from '../db/migrations.js';
import { sendMail, mailShell, mailBtn } from './mail.js';
import { getActiveAlertsHint, setActiveAlertsHint } from './settings.js';
import { evictUserDataCache } from './user-data.js';

let lastAlertCheckTime = 0;

export function resetAlertsState() {
  lastAlertCheckTime = 0;
}

export async function checkAlerts(env, items) {
  if (!env.DB) return 0;
  const t = nowS();
  if (t - lastAlertCheckTime < 60) return 0;
  lastAlertCheckTime = t;

  const hint = getActiveAlertsHint();
  if (hint.value === false && t - hint.updatedAt < 1800) {
    return 0;
  }

  try {
    const alertExists = await env.DB.prepare('SELECT 1 FROM alerts WHERE triggered_at IS NULL LIMIT 1').first();
    if (!alertExists) {
      setActiveAlertsHint(false, t);
      return 0;
    }
    setActiveAlertsHint(true, t);
  } catch {
    return 0;
  }

  const canSendMail = Boolean((env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET) || env.RESEND_API_KEY || env.EMAIL);
  let sent = 0;
  const alertQuery =
    "SELECT a.id,a.user_id,a.asset_id,a.direction,a.price,a.attempts,COALESCE(c.currency,'IRT') AS currency,COALESCE(g.version,'legacy') AS version,u.email,u.name FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id LEFT JOIN alert_state g ON g.alert_id=a.id JOIN users u ON u.id=a.user_id LEFT JOIN alert_delivery d ON d.alert_id=a.id WHERE a.triggered_at IS NULL AND a.attempts<12 AND COALESCE(d.retry_at,0)<=? AND COALESCE(d.lease_until,0)<=?";
  let rows;
  try {
    rows = (await env.DB.prepare(alertQuery).bind(t, t).all()).results;
  } catch (err) {
    if (!/no such (column|table)/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyAlertSchema(env);
    rows = (await env.DB.prepare(alertQuery).bind(t, t).all()).results;
  }
  for (const a of rows) {
    let cur = items[a.asset_id];
    if (!cur || (cur.crypto && a.asset_id !== 'usdt' && cur.unit !== 'USDT') || isPriceItemStale(cur, a.asset_id, t)) {
      continue;
    }
    if (a.currency === 'IRT' && cur.crypto && a.asset_id !== 'usdt') {
      const fx = items.usdt;
      if (!fx || isPriceItemStale(fx, 'usdt', t)) continue;
      cur = { ...cur, price: cur.price * fx.price, crypto: false, unit: 'IRT' };
    }
    if (!(a.direction === 'above' ? cur.price >= a.price : cur.price <= a.price)) continue;

    const bumpAlertRev = async (uidTarget) => {
      if (!uidTarget) return;
      evictUserDataCache(uidTarget);
      const revTs = Date.now() * 1000 + randInt(1000);
      try {
        await env.DB
          .prepare('UPDATE user_data SET updated_at=CASE WHEN updated_at>=? THEN updated_at+1 ELSE ? END WHERE user_id=?')
          .bind(revTs, revTs, uidTarget)
          .run();
      } catch {}
    };

    if (!canSendMail) {
      await env.DB.prepare('UPDATE alerts SET triggered_at=? WHERE id=? AND triggered_at IS NULL').bind(t, a.id).run();
      await bumpAlertRev(a.user_id);
      sent++;
      continue;
    }

    const claim = await env.DB
      .prepare('INSERT INTO alert_delivery(alert_id,lease_until,retry_at) VALUES(?,?,0) ON CONFLICT(alert_id) DO UPDATE SET lease_until=excluded.lease_until WHERE alert_delivery.lease_until<? AND alert_delivery.retry_at<=?')
      .bind(a.id, t + 120, t, t)
      .run();
    if (claim.meta.changes !== 1) continue;
    const unit = a.currency === 'USDT' ? 'USDT' : a.currency === 'USD' ? 'دلار' : 'تومان';
    const name = items[a.asset_id]?.name || CORE_ASSETS[a.asset_id] || a.asset_id.toUpperCase();
    const fa = (n) => Number(n).toLocaleString('fa-IR', { maximumSignificantDigits: 8 });
    const dir = a.direction === 'above' ? 'بالاتر از' : 'پایین‌تر از';
    let webAppUrl = 'https://malet.ir';
    if (env && typeof env.WEB_APP_URL === 'string' && env.WEB_APP_URL.trim()) {
      try {
        const parsedWebUrl = new URL(env.WEB_APP_URL.trim());
        if (parsedWebUrl.protocol === 'https:' || parsedWebUrl.protocol === 'http:') {
          webAppUrl = `${parsedWebUrl.origin}${parsedWebUrl.pathname.replace(/\/+$/, '')}`;
        }
      } catch {}
    }
    try {
      await sendMail(env, {
        deliveryId: 'alert-' + (await sha256(a.id + ':' + a.price + ':' + a.direction + ':' + a.currency + ':' + a.version)),
        to: a.email,
        subject: `هشدار قیمت: ${name}`,
        text: `${name} به ${dir} ${fa(a.price)} ${unit} رسید. قیمت فعلی: ${fa(cur.price)} ${unit}.`,
        html: mailShell(
          `هشدار قیمت ${name}`,
          `<p style="color:#444;line-height:1.9">${esc(name)} <b>${dir} ${fa(a.price)} ${unit}</b> رسید.</p><p style="font-size:22px;font-weight:800;color:#17231e;margin:6px 0">${fa(cur.price)} <span style="font-size:13px">${unit}</span></p><p style="font-size:12px;color:#8a8f88">این هشدار فقط یک بار ارسال می‌شود. برای فعال‌سازی دوباره، آن را در برنامه ویرایش کن.</p>${mailBtn(webAppUrl, 'باز کردن مالت')}`
        ),
        isAlert: true
      });
      await env.DB
        .prepare("UPDATE alerts SET triggered_at=? WHERE id=? AND triggered_at IS NULL AND asset_id=? AND price=? AND direction=? AND COALESCE((SELECT version FROM alert_state WHERE alert_id=alerts.id),'legacy')=?")
        .bind(t, a.id, a.asset_id, a.price, a.direction, a.version)
        .run();
      await bumpAlertRev(a.user_id);
      sent++;
    } catch (e) {
      console.error('alert mail failed', e?.message);
      const isQuotaErr = Boolean(e && (e.code === 'MAIL_QUOTA_EXCEEDED' || e.status === 429));
      const retryDelaySec = isQuotaErr
        ? Math.min(21600, Math.max(900, Number(e.retryAfterSec) || 3600))
        : Math.min(21600, 60 * 2 ** Math.min(Number(a.attempts) || 0, 8));
      // Never mark triggered_at on a delivery failure so undelivered alerts are not silently dropped
      const ops = [
        env.DB
          .prepare('UPDATE alert_delivery SET lease_until=0,retry_at=? WHERE alert_id=?')
          .bind(t + retryDelaySec, a.id)
      ];
      if (!isQuotaErr) {
        ops.unshift(
          env.DB
            .prepare('UPDATE alerts SET attempts=attempts+1 WHERE id=? AND triggered_at IS NULL')
            .bind(a.id)
        );
      }
      await env.DB.batch(ops);
      await bumpAlertRev(a.user_id);
    }
  }
  return sent;
}
