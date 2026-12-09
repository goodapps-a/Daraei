// User portfolio data persistence, optimistic revision control, asset transfer, and account deletion
import { cleanEmail, isEmail, cleanData, validateTransactions } from '../../shared/security/index.js';
import { nowS, rand, randInt, HttpError } from '../http.js';
import { ensureLegacyAlertSchema } from '../db/migrations.js';
import { hasPricesKv, invalidateAdminStatsCache, setActiveAlertsHint, recordKvPut } from './settings.js';
import {
  canInheritLegacyAdminRoot,
  getResolvedPrimaryAdminEmail,
  invalidateAdminRoleCache,
  revokeUserSessions,
  getSuspendedUsers,
  updateSuspendedUsersCache
} from '../auth/session.js';

const userDataCache = new Map();

export function evictUserDataCache(uid) {
  if (uid) userDataCache.delete(uid);
}

export function resetUserDataState() {
  userDataCache.clear();
}

export function ageUserDataCacheForTests(secondsAgo = 10) {
  const shift = Math.max(0, Number(secondsAgo) || 0);
  for (const entry of userDataCache.values()) {
    entry.revCheckedAt = (entry.revCheckedAt || nowS()) - shift;
  }
}

export async function loadData(env, uid, forceDb = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس موقتاً در دسترس نیست؛ همگام‌سازی متوقف شد.');
  }
  const now = nowS();
  const cached = userDataCache.get(uid);
  if (!forceDb && cached && now < cached.exp) {
    // در پنجره بسیار کوتاه ۵ ثانیه‌ای از کش حافظه بخوان؛ پس از آن فقط با ۱ خواندن PK روی updated_at تغییرات دستگاه‌های دیگر را بررسی کن
    if (now - (cached.revCheckedAt || 0) < 5) {
      return cached.val;
    }
    let revRow;
    try {
      revRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind(uid).first();
      let resolvedTargetUid = uid;
      if (!revRow && (await canInheritLegacyAdminRoot(env, uid))) {
        revRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
        if (revRow) resolvedTargetUid = 'admin_root';
      }
      cached.targetUid = resolvedTargetUid;
    } catch (err) {
      console.error('loadData revision check D1 error:', err?.message);
      throw new HttpError(503, 'خطا در بررسی نسخه اطلاعات حساب در دیتابیس.');
    }
    const dbExists = Boolean(revRow);
    const dbRev = revRow ? Number(revRow.updated_at) || 0 : 0;
    const cachedRev = Number(cached.val?.updatedAt) || 0;
    // اگر از آخرین بررسی تغییر نکرده باشد و وضعیت وجودی یکسان باشد، بدون خواندن ستون‌های بزرگ و هشدارها پاسخ را برگردان
    if (dbExists === Boolean(cached.val?.exists) && dbRev === cachedRev) {
      cached.revCheckedAt = now;
      cached.exp = now + 900;
      return cached.val;
    }
    // در غیر این صورت (تغییر در Isolate یا دستگاه دیگر) بلافاصله کش بی‌اعتبار می‌شود
    userDataCache.delete(uid);
  }

  let usedAdminRoot = false;
  let d = null;
  try {
    d = await env.DB.prepare('SELECT holdings,watch,featured,settings,updated_at FROM user_data WHERE user_id=?').bind(uid).first();
    if (!d && (await canInheritLegacyAdminRoot(env, uid))) {
      d = await env.DB.prepare('SELECT holdings,watch,featured,settings,updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
      if (d) usedAdminRoot = true;
    }
  } catch (err) {
    console.error('loadData user_data D1 error:', err?.message);
    throw new HttpError(503, 'خطا در دریافت اطلاعات حساب از دیتابیس.');
  }

  const loadAlertRowsFor = async (targetUid) => {
    try {
      const al = await env.DB
        .prepare("SELECT a.id,asset_id,direction,price,triggered_at,a.attempts,COALESCE(c.currency,'IRT') AS currency FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id WHERE user_id=? ORDER BY created_at,a.id")
        .bind(targetUid)
        .all();
      return al.results || [];
    } catch (err) {
      const msg = String(err?.message || '');
      // فقط در صورت نبود جدول یا ستون اختیاری قدیمی به کوئری ساده برگرد؛ خطای واقعی دیتابیس نباید سایلنت شود
      if (/no such table:\s*alert_units|no such column/i.test(msg)) {
        try {
          const al2 = await env.DB
            .prepare('SELECT id,asset_id,direction,price,triggered_at FROM alerts WHERE user_id=? ORDER BY created_at,id')
            .bind(targetUid)
            .all();
          return (al2.results || []).map((r) => ({ ...r, attempts: 0, currency: 'IRT' }));
        } catch (err2) {
          console.error('loadData alerts fallback D1 error:', err2?.message);
          throw new HttpError(503, 'خطا در دریافت هشدارهای حساب از دیتابیس.');
        }
      }
      console.error('loadData alerts D1 error:', err?.message);
      throw new HttpError(503, 'خطا در دریافت هشدارهای حساب از دیتابیس.');
    }
  };
  let alertRows = await loadAlertRowsFor(uid);
  let alertPrefix = uid + ':';
  if (!alertRows.length && usedAdminRoot) {
    alertRows = await loadAlertRowsFor('admin_root');
    alertPrefix = 'admin_root:';
  }
  const alerts = alertRows.map((a) => ({
    id: String(a.id || '').startsWith(alertPrefix) ? a.id.slice(alertPrefix.length) : String(a.id || ''),
    assetId: a.asset_id,
    direction: a.direction,
    price: a.price,
    currency: a.currency || 'IRT',
    attempts: a.attempts || 0,
    triggeredAt: a.triggered_at ? a.triggered_at * 1000 : null
  }));
  const safeParse = (str, def) => {
    try {
      return JSON.parse(str || '') || def;
    } catch {
      return def;
    }
  };
  const exists = Boolean(d) || alerts.length > 0;
  const res = !d
    ? {
        ok: true,
        status: exists ? 'loaded' : 'empty',
        exists,
        updatedAt: 0,
        data: { holdings: [], watch: [], featured: [], alerts, settings: {} }
      }
    : {
        ok: true,
        status: 'loaded',
        exists: true,
        updatedAt: Number(d.updated_at) || 0,
        data: {
          holdings: safeParse(d.holdings, []),
          watch: safeParse(d.watch, []),
          featured: safeParse(d.featured, []),
          alerts,
          settings: safeParse(d.settings, {})
        }
      };
  userDataCache.set(uid, { val: res, exp: now + 900, revCheckedAt: now, targetUid: usedAdminRoot ? 'admin_root' : uid });
  return res;
}

export async function saveData(env, uid, body) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const c = cleanData(body);
  try {
    validateTransactions(c.holdings);
  } catch (e) {
    throw new HttpError(400, e?.message || 'معامله معتبر نیست.');
  }
  if (c.holdings.length !== (body.holdings || []).length || c.alerts.length !== (body.alerts || []).length) {
    throw new HttpError(400, 'بعضی رکوردها معتبر نیستند؛ داده ذخیره نشد.');
  }
  if (new Set(c.holdings.map((x) => x.id)).size !== c.holdings.length || new Set(c.alerts.map((x) => x.id)).size !== c.alerts.length) {
    throw new HttpError(400, 'شناسه تکراری است.');
  }

  const hasBaseRev = body.baseRevision !== undefined && body.baseRevision !== null;
  const baseRev = hasBaseRev ? Number(body.baseRevision) : null;
  const cachedEntry = userDataCache.get(uid);
  const hasWarmCache = Boolean(cachedEntry && nowS() < cachedEntry.exp);
  let prev = hasWarmCache ? cachedEntry.val : null;
  let ownRev = 0;
  let expectedRev = 0;

  if (hasBaseRev || hasWarmCache) {
    let curRow;
    try {
      curRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind(uid).first();
      ownRev = curRow ? Number(curRow.updated_at) || 0 : 0;
      expectedRev = ownRev;
      if (!curRow && (await canInheritLegacyAdminRoot(env, uid))) {
        const admRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
        expectedRev = admRow ? Number(admRow.updated_at) || 0 : 0;
      }
    } catch (err) {
      console.error('saveData revision check D1 error:', err?.message);
      throw new HttpError(503, 'خطا در بررسی نسخه اطلاعات در دیتابیس.');
    }
  } else {
    prev = await loadData(env, uid, true);
    const loadedTargetUid = userDataCache.get(uid)?.targetUid || uid;
    expectedRev = Number(prev.updatedAt) || 0;
    ownRev = loadedTargetUid === uid ? expectedRev : 0;
  }

  if (hasBaseRev && (!Number.isFinite(baseRev) || baseRev !== expectedRev)) {
    const latest = await loadData(env, uid, true);
    throw new HttpError(409, 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.', {
      exists: Boolean(latest.exists),
      data: latest.data,
      updatedAt: latest.updatedAt
    });
  }

  const t = Math.max(Date.now() * 1000 + randInt(1000), expectedRev + 1);
  if (!prev || (hasWarmCache && Number(prev.updatedAt || 0) !== expectedRev)) {
    prev = await loadData(env, uid, true);
  }

  const prevAlertsSig = JSON.stringify((prev.data?.alerts || []).map((a) => [a.id, a.assetId, a.direction, a.price, a.currency, Boolean(a.triggeredAt)]));
  const newAlertsSig = JSON.stringify(c.alerts.map((a) => [a.id, a.assetId, a.direction, a.price, a.currency, Boolean(a.triggeredAt)]));
  const alertsChanged = prevAlertsSig !== newAlertsSig;

  const hJson = JSON.stringify(c.holdings);
  const wJson = JSON.stringify(c.watch);
  const fJson = JSON.stringify(c.featured);
  const sJson = JSON.stringify(c.settings);

  const alertStmts = [];
  const alertUnitStmts = [];
  if (alertsChanged) {
    const ids = c.alerts.map((a) => uid + ':' + a.id);
    alertStmts.push(
      env.DB
        .prepare(`DELETE FROM alerts WHERE user_id=?${ids.length ? ' AND id NOT IN (' + ids.map(() => '?').join(',') + ')' : ''}`)
        .bind(uid, ...ids)
    );
    for (const a of c.alerts) {
      const aid = uid + ':' + a.id;
      const trigSec = a.triggeredAt ? (a.triggeredAt > 2000000000 ? Math.floor(a.triggeredAt / 1000) : Math.floor(a.triggeredAt)) : null;
      const same = 'alerts.asset_id=excluded.asset_id AND alerts.direction=excluded.direction AND alerts.price=excluded.price';
      alertStmts.push(
        env.DB
          .prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,triggered_at,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET triggered_at=CASE WHEN ${same} THEN COALESCE(alerts.triggered_at,excluded.triggered_at) ELSE excluded.triggered_at END,attempts=CASE WHEN ${same} THEN alerts.attempts ELSE 0 END,asset_id=excluded.asset_id,direction=excluded.direction,price=excluded.price WHERE alerts.user_id=excluded.user_id`)
          .bind(aid, uid, a.assetId, a.direction, a.price, trigSec, nowS())
      );
      alertUnitStmts.push(
        env.DB
          .prepare('INSERT INTO alert_units(alert_id,currency) VALUES(?,?) ON CONFLICT(alert_id) DO UPDATE SET currency=excluded.currency')
          .bind(aid, a.currency)
      );
    }
  }

  if (hasBaseRev) {
    const wr =
      ownRev === 0
        ? await env.DB
            .prepare('INSERT OR IGNORE INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?)')
            .bind(uid, hJson, wJson, fJson, sJson, t)
            .run()
        : await env.DB
            .prepare('UPDATE user_data SET holdings=?,watch=?,featured=?,settings=?,updated_at=? WHERE user_id=? AND updated_at=?')
            .bind(hJson, wJson, fJson, sJson, t, uid, ownRev)
            .run();
    if (!wr || !wr.meta || wr.meta.changes !== 1) {
      const latest = await loadData(env, uid, true);
      throw new HttpError(409, 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.', {
        exists: Boolean(latest.exists),
        data: latest.data,
        updatedAt: latest.updatedAt
      });
    }
    if (alertStmts.length) {
      try {
        await env.DB.batch([...alertStmts, ...alertUnitStmts]);
      } catch {
        try {
          await ensureLegacyAlertSchema(env);
          await env.DB.batch([...alertStmts, ...alertUnitStmts]);
        } catch {
          try {
            await env.DB.batch(alertStmts);
          } catch {}
        }
      }
    }
  } else {
    const stmts = [
      env.DB
        .prepare('INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET holdings=excluded.holdings,watch=excluded.watch,featured=excluded.featured,settings=excluded.settings,updated_at=excluded.updated_at')
        .bind(uid, hJson, wJson, fJson, sJson, t),
      ...alertStmts
    ];
    try {
      await env.DB.batch([...stmts, ...alertUnitStmts]);
    } catch {
      try {
        await ensureLegacyAlertSchema(env);
        await env.DB.batch([...stmts, ...alertUnitStmts]);
      } catch {
        await env.DB.batch(stmts);
      }
    }
  }

  if (alertsChanged) {
    setActiveAlertsHint(c.alerts.some((a) => !a.triggeredAt) ? true : null, nowS());
  }

  const prevAlertsMap = new Map((prev.data?.alerts || []).map((a) => [a.id, a]));
  const mergedAlerts = c.alerts.map((a) => {
    const old = prevAlertsMap.get(a.id);
    const same = old && old.assetId === a.assetId && old.direction === a.direction && old.price === a.price;
    const trigMs = a.triggeredAt ? (a.triggeredAt > 2000000000 ? a.triggeredAt : a.triggeredAt * 1000) : null;
    return {
      ...a,
      attempts: same ? old.attempts || 0 : 0,
      triggeredAt: same ? old.triggeredAt || trigMs || null : trigMs || null
    };
  });
  const updatedVal = {
    ok: true,
    status: 'loaded',
    exists: true,
    updatedAt: t,
    data: { holdings: c.holdings, watch: c.watch, featured: c.featured, alerts: mergedAlerts, settings: c.settings }
  };
  userDataCache.set(uid, { val: updatedVal, exp: nowS() + 900, revCheckedAt: nowS(), targetUid: uid });
  return updatedVal;
}

export async function transferUserAssetsSafely(env, opts = {}) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const rawSource = String(opts.source || '').trim();
  const rawTarget = String(opts.target || '').trim();
  const dryRun = Boolean(opts.dryRun);
  if (!rawSource || !rawTarget) {
    throw new HttpError(400, 'شناسه یا ایمیل حساب مبدا و حساب مقصد الزامی است.');
  }

  const resolveAccountRef = async (rawRef, roleLabel) => {
    const cleanRef = String(rawRef).trim();
    const lowerRef = cleanRef.toLowerCase();
    let userRow = null;
    try {
      userRow = await env.DB
        .prepare('SELECT id, email, name FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1')
        .bind(lowerRef, lowerRef)
        .first();
    } catch (err) {
      console.error(`transferUserAssetsSafely lookup (${roleLabel}) D1 err:`, err?.message);
      throw new HttpError(503, 'خطا در بررسی اطلاعات حساب در دیتابیس.');
    }
    if (userRow && userRow.id) {
      return { userId: String(userRow.id), email: cleanEmail(userRow.email || ''), name: userRow.name || '' };
    }
    let udCheck = null;
    try {
      udCheck = await env.DB.prepare('SELECT user_id FROM user_data WHERE LOWER(user_id)=? LIMIT 1').bind(lowerRef).first();
    } catch {}
    if (udCheck && udCheck.user_id) {
      return { userId: String(udCheck.user_id), email: isEmail(lowerRef) ? lowerRef : '', name: '' };
    }
    let alCheck = null;
    try {
      alCheck = await env.DB.prepare('SELECT user_id FROM alerts WHERE LOWER(user_id)=? LIMIT 1').bind(lowerRef).first();
    } catch {}
    if (alCheck && alCheck.user_id) {
      return { userId: String(alCheck.user_id), email: isEmail(lowerRef) ? lowerRef : '', name: '' };
    }
    throw new HttpError(404, roleLabel === 'source' ? 'حساب مبدا یافت نشد.' : 'حساب مقصد یافت نشد.');
  };

  const srcAcct = await resolveAccountRef(rawSource, 'source');
  const tgtAcct = await resolveAccountRef(rawTarget, 'target');
  if (srcAcct.userId.toLowerCase() === tgtAcct.userId.toLowerCase()) {
    throw new HttpError(400, 'حساب مبدا و مقصد نمی‌توانند یکسان باشند.');
  }

  const readUserSnapshot = async (uid) => {
    const udRow = await env.DB
      .prepare('SELECT holdings, watch, featured, settings, updated_at FROM user_data WHERE user_id=?')
      .bind(uid)
      .first();
    let alertRows = [];
    try {
      const al = await env.DB
        .prepare("SELECT a.id, a.asset_id, a.direction, a.price, a.triggered_at, a.attempts, a.created_at, COALESCE(c.currency,'IRT') AS currency FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id WHERE a.user_id=? ORDER BY a.created_at, a.id")
        .bind(uid)
        .all();
      alertRows = al?.results || [];
    } catch {
      try {
        const al2 = await env.DB
          .prepare('SELECT id, asset_id, direction, price, triggered_at, attempts, created_at FROM alerts WHERE user_id=? ORDER BY created_at, id')
          .bind(uid)
          .all();
        alertRows = (al2?.results || []).map((r) => ({ ...r, currency: 'IRT' }));
      } catch {
        alertRows = [];
      }
    }
    const safeArr = (raw) => {
      try {
        const p = JSON.parse(raw || '[]');
        return Array.isArray(p) ? p : [];
      } catch {
        return [];
      }
    };
    const safeObj = (raw) => {
      try {
        const p = JSON.parse(raw || '{}');
        return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
      } catch {
        return {};
      }
    };
    return {
      existsInUserData: Boolean(udRow),
      updatedAt: Number(udRow?.updated_at || 0),
      holdings: safeArr(udRow?.holdings),
      watch: safeArr(udRow?.watch),
      featured: safeArr(udRow?.featured),
      settings: safeObj(udRow?.settings),
      alerts: alertRows,
      rawRow: udRow || null
    };
  };

  const srcSnap = await readUserSnapshot(srcAcct.userId);
  const tgtSnap = await readUserSnapshot(tgtAcct.userId);

  const holdingSig = (h) =>
    [
      String(h?.assetId || '').trim().toLowerCase(),
      String(h?.side || 'buy').trim().toLowerCase(),
      Number(h?.qty) || 0,
      Number(h?.buyPrice) || 0,
      String(h?.wallet || '').trim(),
      String(h?.date || '').trim(),
      Number(h?.fee) || 0,
      String(h?.note || '').trim()
    ].join('|');

  const seenHoldingIds = new Set(tgtSnap.holdings.map((h) => String(h?.id || '').trim()).filter(Boolean));
  const seenHoldingSigs = new Set(tgtSnap.holdings.map(holdingSig));
  const mergedHoldings = [...tgtSnap.holdings];
  let addedHoldings = 0;
  let skippedDuplicateHoldings = 0;

  for (const h of srcSnap.holdings) {
    if (!h || typeof h !== 'object') continue;
    const hId = String(h.id || '').trim();
    const sig = holdingSig(h);
    if ((hId && seenHoldingIds.has(hId)) || seenHoldingSigs.has(sig)) {
      skippedDuplicateHoldings++;
      continue;
    }
    const finalId = hId || 'tr_' + rand(8);
    seenHoldingIds.add(finalId);
    seenHoldingSigs.add(sig);
    mergedHoldings.push({ ...h, id: finalId });
    addedHoldings++;
  }

  const seenWatch = new Set(tgtSnap.watch.map((w) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const mergedWatch = [...tgtSnap.watch];
  let addedWatch = 0;
  for (const w of srcSnap.watch) {
    const cleanW = String(w || '').trim();
    const lw = cleanW.toLowerCase();
    if (!cleanW || seenWatch.has(lw)) continue;
    seenWatch.add(lw);
    mergedWatch.push(cleanW);
    addedWatch++;
  }

  const adoptedFeatured = tgtSnap.featured.length === 0 && srcSnap.featured.length > 0;
  const mergedFeatured = adoptedFeatured ? [...srcSnap.featured] : [...tgtSnap.featured];

  const mergedSettings = { ...tgtSnap.settings };
  let mergedSettingsKeys = 0;
  for (const [k, v] of Object.entries(srcSnap.settings)) {
    if (!Object.hasOwn(mergedSettings, k)) {
      mergedSettings[k] = v;
      mergedSettingsKeys++;
    }
  }

  const alertSig = (a) =>
    [
      String(a.asset_id || '').trim().toLowerCase(),
      String(a.direction || '').trim().toLowerCase(),
      Number(a.price) || 0,
      String(a.currency || 'IRT').trim().toUpperCase()
    ].join('|');
  const seenAlertSigs = new Set(tgtSnap.alerts.map(alertSig));
  const seenTargetAlertIds = new Set(tgtSnap.alerts.map((a) => String(a.id || '')));
  const alertsToInsert = [];
  let skippedDuplicateAlerts = 0;

  for (const a of srcSnap.alerts) {
    const sig = alertSig(a);
    if (seenAlertSigs.has(sig)) {
      skippedDuplicateAlerts++;
      continue;
    }
    const srcPrefix = srcAcct.userId + ':';
    const rawLocal = String(a.id || '').startsWith(srcPrefix)
      ? String(a.id).slice(srcPrefix.length)
      : String(a.id || rand(8));
    let localId = rawLocal.replace(/[^A-Za-z0-9_-]/g, '_') || rand(8);
    let targetAlertId = `${tgtAcct.userId}:${localId}`;
    while (seenTargetAlertIds.has(targetAlertId)) {
      localId = `${localId.slice(0, 24)}_${rand(4)}`;
      targetAlertId = `${tgtAcct.userId}:${localId}`;
    }
    seenTargetAlertIds.add(targetAlertId);
    seenAlertSigs.add(sig);
    alertsToInsert.push({
      id: targetAlertId,
      userId: tgtAcct.userId,
      assetId: String(a.asset_id || ''),
      direction: String(a.direction || 'above'),
      price: Number(a.price) || 0,
      triggeredAt: a.triggered_at ?? null,
      attempts: Number(a.attempts || 0),
      createdAt: Number(a.created_at || nowS()),
      currency: String(a.currency || 'IRT').toUpperCase()
    });
  }

  const wouldChange = Boolean(
    addedHoldings > 0 || addedWatch > 0 || adoptedFeatured || mergedSettingsKeys > 0 || alertsToInsert.length > 0
  );

  const summary = {
    sourceHoldings: srcSnap.holdings.length,
    targetHoldingsBefore: tgtSnap.holdings.length,
    targetHoldingsAfter: mergedHoldings.length,
    addedHoldings,
    skippedDuplicateHoldings,
    addedWatch,
    adoptedFeatured,
    mergedSettingsKeys,
    sourceAlerts: srcSnap.alerts.length,
    addedAlerts: alertsToInsert.length,
    skippedDuplicateAlerts,
    wouldChange
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      backupKey: null,
      source: srcAcct,
      target: tgtAcct,
      summary
    };
  }

  const now = nowS();
  const backupKey = `backup:asset_transfer:${tgtAcct.userId}:${now}:${rand(4)}`;
  const backupPayload = {
    createdAt: now,
    actorEmail: cleanEmail(opts.actorEmail || ''),
    source: srcAcct,
    target: tgtAcct,
    summary,
    sourceSnapshot: {
      userData: srcSnap.rawRow,
      alerts: srcSnap.alerts
    },
    targetSnapshotBefore: {
      userData: tgtSnap.rawRow,
      alerts: tgtSnap.alerts
    }
  };
  const backupJson = JSON.stringify(backupPayload);

  // پشتیبان‌گیری اجباری پیش از هرگونه تغییر در حساب مقصد
  try {
    await env.DB
      .prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at')
      .bind(backupKey, backupJson, now)
      .run();
  } catch (err) {
    console.error('transferUserAssetsSafely D1 backup failed:', err?.message);
    throw new HttpError(500, 'ایجاد نسخه پشتیبان پیش از انتقال ناموفق بود؛ هیچ داده‌ای تغییر نکرد.');
  }
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(backupKey, backupJson, { expirationTtl: 60 * 60 * 24 * 30 });
      recordKvPut('backup');
    } catch {}
  }

  if (wouldChange) {
    const revBump = Math.max(Date.now() * 1000 + randInt(1000), tgtSnap.updatedAt + 1);
    const stmts = [];
    if (tgtSnap.existsInUserData) {
      stmts.push(
        env.DB
          .prepare('UPDATE user_data SET holdings=?, watch=?, featured=?, settings=?, updated_at=? WHERE user_id=?')
          .bind(
            JSON.stringify(mergedHoldings),
            JSON.stringify(mergedWatch),
            JSON.stringify(mergedFeatured),
            JSON.stringify(mergedSettings),
            revBump,
            tgtAcct.userId
          )
      );
    } else {
      stmts.push(
        env.DB
          .prepare('INSERT INTO user_data(user_id, holdings, watch, featured, settings, updated_at) VALUES(?,?,?,?,?,?)')
          .bind(
            tgtAcct.userId,
            JSON.stringify(mergedHoldings),
            JSON.stringify(mergedWatch),
            JSON.stringify(mergedFeatured),
            JSON.stringify(mergedSettings),
            revBump
          )
      );
    }

    const unitStmts = [];
    for (const al of alertsToInsert) {
      stmts.push(
        env.DB
          .prepare('INSERT OR IGNORE INTO alerts(id, user_id, asset_id, direction, price, triggered_at, attempts, created_at) VALUES(?,?,?,?,?,?,?,?)')
          .bind(al.id, al.userId, al.assetId, al.direction, al.price, al.triggeredAt, al.attempts, al.createdAt)
      );
      unitStmts.push(
        env.DB.prepare('INSERT OR IGNORE INTO alert_units(alert_id, currency) VALUES(?,?)').bind(al.id, al.currency)
      );
    }

    try {
      await env.DB.batch([...stmts, ...unitStmts]);
    } catch {
      await env.DB.batch(stmts);
    }
  }

  userDataCache.delete(tgtAcct.userId);
  userDataCache.delete(srcAcct.userId);
  invalidateAdminStatsCache();

  return {
    ok: true,
    dryRun: false,
    backupKey,
    source: srcAcct,
    target: tgtAcct,
    summary
  };
}

export async function deleteAccount(env, user) {
  const emailLower = cleanEmail(user?.email || '');
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
  if (
    user &&
    (user.isPrimaryAdmin || (primaryAdm && emailLower === primaryAdm) || String(user.id || '').toLowerCase() === 'admin_root')
  ) {
    throw new HttpError(403, 'حساب مدیر اصلی سیستم قابل حذف نیست.');
  }
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  userDataCache.delete(user.id);
  const uidLower = String(user.id || '').toLowerCase();
  revokeUserSessions([user.id], emailLower);
  invalidateAdminStatsCache();
  setActiveAlertsHint(null, 0);
  invalidateAdminRoleCache();
  for (const auxSql of [
    'DELETE FROM alert_units WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)',
    'DELETE FROM alert_state WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)',
    'DELETE FROM alert_delivery WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)'
  ]) {
    try {
      await env.DB.prepare(auxSql).bind(user.id).run();
    } catch {}
  }
  try {
    await env.DB.prepare('DELETE FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=?').bind(uidLower, emailLower).run();
  } catch {}
  try {
    const susp = await getSuspendedUsers(env, true);
    if (susp.delete(uidLower) || (emailLower && susp.delete(emailLower))) {
      if (emailLower) susp.delete(emailLower);
      updateSuspendedUsersCache(susp, nowS());
      await env.DB
        .prepare("INSERT INTO kv(k,v,updated_at) VALUES('suspended_users',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
        .bind(JSON.stringify([...susp]), nowS())
        .run();
    }
  } catch {}
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM user_data WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM alerts WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM otp_codes WHERE email=?').bind(emailLower || user.email),
    env.DB.prepare('DELETE FROM users WHERE id=?').bind(user.id)
  ]);
}
