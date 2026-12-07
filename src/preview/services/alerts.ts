// Preview price alert evaluation service
import { saveAuthSessionToDisk } from '../storage/local-store.ts';
import type { PreviewContext } from '../types.ts';

export function evaluateAlertsForRecord(ctx: PreviewContext, alerts: any[], ownerEmail?: string): boolean {
  if (!Array.isArray(alerts) || !ctx.cachedPrices.items) return false;
  let changed = false;
  const usdtIrt = Number(ctx.cachedPrices.items.usdt?.price) || 0;
  for (const al of alerts) {
    if (!al || !al.assetId || !(al.price > 0) || al.triggeredAt) continue;
    const item = ctx.cachedPrices.items[al.assetId];
    if (!item || !(item.price > 0)) continue;
    let cur = Number(item.price);
    const itemCur = item.unit || 'IRT';
    const targetCur = al.currency || 'IRT';
    if (targetCur === 'IRT' && itemCur === 'USDT') {
      if (!(usdtIrt > 0)) continue;
      cur = cur * usdtIrt;
    } else if (targetCur === 'USD' && itemCur === 'IRT') {
      if (!(usdtIrt > 0)) continue;
      cur = cur / usdtIrt;
    }
    const hit =
      (al.direction === 'above' && cur >= al.price) || (al.direction === 'below' && cur <= al.price);
    if (hit) {
      al.triggeredAt = Date.now();
      changed = true;
      ctx.systemAuditLogs.unshift({
        id: Date.now(),
        time: 'هم‌اکنون',
        type: 'system',
        msg: `هدف قیمتی دارایی ${al.assetId} محقق شد؛ اعلان هشدار به ${ownerEmail || 'کاربر'} ارسال گردید.`
      });
      if (ctx.systemAuditLogs.length > 40) ctx.systemAuditLogs.pop();
    }
  }
  return changed;
}

export function evaluateAllStoredAlerts(ctx: PreviewContext) {
  let anyChanged = false;
  for (const [email, rec] of Object.entries(ctx.userStore)) {
    if (rec?.data?.alerts && evaluateAlertsForRecord(ctx, rec.data.alerts, email)) {
      rec.updatedAt = Math.max(Date.now() * 1000, (Number(rec.updatedAt) || 0) + 1);
      rec.revision = (Number(rec.revision) || 1) + 1;
      anyChanged = true;
    }
  }
  if (anyChanged) saveAuthSessionToDisk(ctx);
}
