// Preview user portfolio sanitization, ledger validation, and safe cross-account asset transfer
import crypto from 'node:crypto';
import { saveAuthSessionToDisk } from '../storage/local-store.ts';
import type { PreviewContext } from '../types.ts';

export function cleanUserData(raw: any, prevAlerts: any[] = []) {
  const prevMap = new Map(Array.isArray(prevAlerts) ? prevAlerts.map((a: any) => [a.id, a]) : []);
  const holdings = Array.isArray(raw?.holdings)
    ? raw.holdings
        .filter(
          (x: any) =>
            x &&
            /^[a-z0-9_]{1,64}$/.test(String(x.assetId || '')) &&
            Number(x.qty) > 0 &&
            Number.isFinite(Number(x.qty)) &&
            Number(x.buyPrice) >= 0 &&
            Number.isFinite(Number(x.buyPrice))
        )
        .slice(0, 500)
        .map((x: any) => {
          const side = x.side === 'sell' ? 'sell' : x.side === 'transfer' ? 'transfer' : 'buy';
          return {
            id: String(x.id || crypto.randomBytes(6).toString('hex')).slice(0, 40),
            assetId: String(x.assetId),
            side,
            qty: Number(x.qty),
            buyPrice: side === 'transfer' ? 0 : Number(x.buyPrice),
            fee: Math.max(0, Number(x.fee) || 0),
            wallet: String(x.wallet || 'کیف پول اصلی').slice(0, 40),
            toWallet: side === 'transfer' ? String(x.toWallet || '').slice(0, 40) : '',
            date: String(x.date || '').slice(0, 24),
            note: String(x.note || '').slice(0, 140),
            createdAt: Number(x.createdAt) > 0 ? Number(x.createdAt) : 0
          };
        })
    : [];
  const watch = Array.isArray(raw?.watch)
    ? [...new Set(raw.watch.map((x: any) => String(x)).filter((x: string) => /^[a-z0-9_]{1,64}$/.test(x)))].slice(
        0,
        200
      )
    : [];
  const featured = Array.isArray(raw?.featured)
    ? [...new Set(raw.featured.map((x: any) => String(x)).filter((x: string) => /^[a-z0-9_]{1,64}$/.test(x)))].slice(
        0,
        24
      )
    : ['usd', 'usdt', 'gold18', 'btc', 'eur', 'gbp', 'try', 'cad', 'coin'];
  const alerts = Array.isArray(raw?.alerts)
    ? raw.alerts
        .filter(
          (x: any) =>
            x &&
            /^[a-z0-9_]{1,64}$/.test(String(x.assetId || '')) &&
            (x.direction === 'above' || x.direction === 'below') &&
            Number(x.price) > 0 &&
            Number.isFinite(Number(x.price))
        )
        .slice(0, 100)
        .map((x: any) => {
          const id = String(x.id || crypto.randomBytes(6).toString('hex')).slice(0, 40);
          const prev: any = prevMap.get(id);
          const sameRule =
            prev &&
            prev.assetId === x.assetId &&
            prev.direction === x.direction &&
            Number(prev.price) === Number(x.price) &&
            (prev.currency || 'IRT') === (x.currency || 'IRT');
          return {
            id,
            assetId: String(x.assetId),
            direction: x.direction,
            price: Number(x.price),
            currency: ['USD', 'USDT'].includes(x.currency) ? x.currency : 'IRT',
            triggeredAt: sameRule ? prev.triggeredAt || x.triggeredAt || null : x.triggeredAt || null,
            attempts: sameRule ? prev.attempts || 0 : 0
          };
        })
    : [];
  const s = raw?.settings || {};
  const rawFilter = s.filter === 'gold' ? 'gold_coin' : s.filter === 'global' ? 'index' : s.filter;
  const settings: Record<string, any> = {
    theme: s.theme === 'light' ? 'light' : 'dark',
    unit: s.unit === 'rial' ? 'rial' : 'toman',
    privacy: Boolean(s.privacy),
    filter: ['all', 'currency', 'crypto', 'gold_coin', 'metal', 'energy', 'index', 'other', 'watch'].includes(rawFilter)
      ? rawFilter
      : 'all'
  };
  if (s.homeView === 'grid' || s.homeView === 'list') {
    settings.homeView = s.homeView;
  }
  if (typeof s.portfolioUnit === 'string' && /^[a-z0-9_]{1,64}$/.test(s.portfolioUnit)) {
    settings.portfolioUnit = s.portfolioUnit;
  }
  return { holdings, watch, featured, alerts, settings };
}

export function validateHoldingsLedger(holdings: any[]): string | null {
  const sorted = [...holdings].sort((a, b) => {
    const da = String(a.date || ''),
      db = String(b.date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
  });
  const wallets = new Map<string, number>();
  for (const tx of sorted) {
    const w = tx.wallet || 'کیف پول اصلی';
    const key = `${tx.assetId}::${w}`;
    const cur = wallets.get(key) || 0;
    if (tx.side === 'buy') {
      wallets.set(key, cur + tx.qty);
    } else if (tx.side === 'sell') {
      if (tx.qty > cur + 1e-9) {
        return `موجودی کیف پول «${w}» برای فروش دارایی ${tx.assetId} کافی نیست.`;
      }
      wallets.set(key, Math.max(0, cur - tx.qty));
    } else if (tx.side === 'transfer') {
      if (!tx.toWallet || tx.toWallet === w) {
        return 'کیف پول مقصد در انتقال باید متفاوت از کیف پول مبدأ باشد.';
      }
      if (tx.qty > cur + 1e-9) {
        return `موجودی کیف پول «${w}» برای انتقال دارایی ${tx.assetId} کافی نیست.`;
      }
      wallets.set(key, Math.max(0, cur - tx.qty));
      const toKey = `${tx.assetId}::${tx.toWallet}`;
      wallets.set(toKey, (wallets.get(toKey) || 0) + tx.qty);
    }
  }
  return null;
}

export function transferPreviewUserAssets(
  ctx: PreviewContext,
  rawSource: string,
  rawTarget: string,
  dryRun: boolean
): { status: number; body: any } {
  const resolvePreviewAccount = (rawRef: string, roleLabel: 'source' | 'target') => {
    const cleanRef = rawRef.trim();
    const lowerRef = cleanRef.toLowerCase();
    const matchedUser = ctx.systemUsers.find(
      (u) => u.id.toLowerCase() === lowerRef || u.email.toLowerCase() === lowerRef
    );
    if (matchedUser) {
      return {
        userId: matchedUser.id,
        storeKey: matchedUser.email.toLowerCase(),
        email: matchedUser.email.toLowerCase(),
        name: matchedUser.name || ''
      };
    }
    if (ctx.userStore[lowerRef]) {
      return {
        userId: cleanRef,
        storeKey: lowerRef,
        email: lowerRef.includes('@') ? lowerRef : '',
        name: ''
      };
    }
    return {
      error: roleLabel === 'source' ? 'حساب مبدا یافت نشد.' : 'حساب مقصد یافت نشد.'
    };
  };

  const srcAcct = resolvePreviewAccount(rawSource, 'source');
  if ('error' in srcAcct) return { status: 404, body: { error: srcAcct.error } };
  const tgtAcct = resolvePreviewAccount(rawTarget, 'target');
  if ('error' in tgtAcct) return { status: 404, body: { error: tgtAcct.error } };
  if (srcAcct.storeKey === tgtAcct.storeKey) {
    return { status: 400, body: { error: 'حساب مبدا و مقصد نمی‌توانند یکسان باشند.' } };
  }

  const srcRec = ctx.userStore[srcAcct.storeKey]?.data || {
    holdings: [],
    watch: [],
    featured: [],
    alerts: [],
    settings: {}
  };
  const tgtRec = ctx.userStore[tgtAcct.storeKey]?.data || {
    holdings: [],
    watch: [],
    featured: [],
    alerts: [],
    settings: {}
  };

  const holdingSig = (h: any) =>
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

  const srcHoldings = Array.isArray(srcRec.holdings) ? srcRec.holdings : [];
  const tgtHoldings = Array.isArray(tgtRec.holdings) ? tgtRec.holdings : [];
  const seenIds = new Set(tgtHoldings.map((h: any) => String(h?.id || '').trim()).filter(Boolean));
  const seenSigs = new Set(tgtHoldings.map(holdingSig));
  const mergedHoldings = [...tgtHoldings];
  let addedHoldings = 0;
  let skippedDuplicateHoldings = 0;

  for (const h of srcHoldings) {
    if (!h || typeof h !== 'object') continue;
    const hId = String(h.id || '').trim();
    const sig = holdingSig(h);
    if ((hId && seenIds.has(hId)) || seenSigs.has(sig)) {
      skippedDuplicateHoldings++;
      continue;
    }
    const finalId = hId || `tr_${crypto.randomBytes(4).toString('hex')}`;
    seenIds.add(finalId);
    seenSigs.add(sig);
    mergedHoldings.push({ ...h, id: finalId });
    addedHoldings++;
  }

  const srcWatch = Array.isArray(srcRec.watch) ? srcRec.watch : [];
  const tgtWatch = Array.isArray(tgtRec.watch) ? tgtRec.watch : [];
  const seenWatch = new Set(tgtWatch.map((w: any) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const mergedWatch = [...tgtWatch];
  let addedWatch = 0;
  for (const w of srcWatch) {
    const cw = String(w || '').trim();
    if (!cw || seenWatch.has(cw.toLowerCase())) continue;
    seenWatch.add(cw.toLowerCase());
    mergedWatch.push(cw);
    addedWatch++;
  }

  const srcFeatured = Array.isArray(srcRec.featured) ? srcRec.featured : [];
  const tgtFeatured = Array.isArray(tgtRec.featured) ? tgtRec.featured : [];
  const adoptedFeatured = tgtFeatured.length === 0 && srcFeatured.length > 0;
  const mergedFeatured = adoptedFeatured ? [...srcFeatured] : [...tgtFeatured];

  const srcSettings = srcRec.settings && typeof srcRec.settings === 'object' ? srcRec.settings : {};
  const tgtSettings = tgtRec.settings && typeof tgtRec.settings === 'object' ? tgtRec.settings : {};
  const mergedSettings = { ...tgtSettings };
  let mergedSettingsKeys = 0;
  for (const [k, v] of Object.entries(srcSettings)) {
    if (!Object.hasOwn(mergedSettings, k)) {
      mergedSettings[k] = v;
      mergedSettingsKeys++;
    }
  }

  const srcAlerts = Array.isArray(srcRec.alerts) ? srcRec.alerts : [];
  const tgtAlerts = Array.isArray(tgtRec.alerts) ? tgtRec.alerts : [];
  const alertSig = (a: any) =>
    [
      String(a?.assetId || '').trim().toLowerCase(),
      String(a?.direction || '').trim().toLowerCase(),
      Number(a?.price) || 0,
      String(a?.currency || 'IRT').trim().toUpperCase()
    ].join('|');
  const seenAlertSigs = new Set(tgtAlerts.map(alertSig));
  const mergedAlerts = [...tgtAlerts];
  let addedAlerts = 0;
  let skippedDuplicateAlerts = 0;
  for (const a of srcAlerts) {
    if (!a || typeof a !== 'object') continue;
    const sig = alertSig(a);
    if (seenAlertSigs.has(sig)) {
      skippedDuplicateAlerts++;
      continue;
    }
    seenAlertSigs.add(sig);
    mergedAlerts.push({ ...a, id: `tr_${String(a.id || crypto.randomBytes(4).toString('hex'))}` });
    addedAlerts++;
  }

  const wouldChange = Boolean(
    addedHoldings > 0 || addedWatch > 0 || adoptedFeatured || mergedSettingsKeys > 0 || addedAlerts > 0
  );

  const summary = {
    sourceHoldings: srcHoldings.length,
    targetHoldingsBefore: tgtHoldings.length,
    targetHoldingsAfter: mergedHoldings.length,
    addedHoldings,
    skippedDuplicateHoldings,
    addedWatch,
    adoptedFeatured,
    mergedSettingsKeys,
    sourceAlerts: srcAlerts.length,
    addedAlerts,
    skippedDuplicateAlerts,
    wouldChange
  };

  if (dryRun) {
    return {
      status: 200,
      body: {
        ok: true,
        dryRun: true,
        backupKey: null,
        source: { userId: srcAcct.userId, email: srcAcct.email, name: srcAcct.name },
        target: { userId: tgtAcct.userId, email: tgtAcct.email, name: tgtAcct.name },
        summary
      }
    };
  }

  const now = Math.floor(Date.now() / 1000);
  const backupKey = `backup:asset_transfer:${tgtAcct.userId}:${now}:${crypto.randomBytes(2).toString('hex')}`;
  ctx.previewTransferBackups[backupKey] = {
    createdAt: now,
    source: srcAcct,
    target: tgtAcct,
    sourceSnapshot: srcRec,
    targetSnapshotBefore: tgtRec
  };

  if (wouldChange) {
    const prevObj = ctx.userStore[tgtAcct.storeKey];
    const currentRev = Number(prevObj?.updatedAt) || 0;
    const nextRev = (Number(prevObj?.revision) || 0) + 1;
    ctx.userStore[tgtAcct.storeKey] = {
      ok: true,
      status: 'loaded',
      exists: true,
      revision: nextRev,
      updatedAt: Math.max(Date.now() * 1000, currentRev + 1),
      data: {
        holdings: mergedHoldings,
        watch: mergedWatch,
        featured: mergedFeatured,
        alerts: mergedAlerts,
        settings: mergedSettings
      }
    };
    const usr = ctx.systemUsers.find((x) => x.email.toLowerCase() === tgtAcct.storeKey);
    if (usr) {
      usr.holdingsCount = mergedHoldings.length;
      usr.alertsCount = mergedAlerts.length;
    }
    saveAuthSessionToDisk(ctx);
  }

  ctx.systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `انتقال امن دارایی از ${srcAcct.email || srcAcct.userId} به ${tgtAcct.email || tgtAcct.userId} (${addedHoldings} رکورد جدید، پشتیبان ${backupKey})`
  });

  return {
    status: 200,
    body: {
      ok: true,
      dryRun: false,
      backupKey,
      source: { userId: srcAcct.userId, email: srcAcct.email, name: srcAcct.name },
      target: { userId: tgtAcct.userId, email: tgtAcct.email, name: tgtAcct.name },
      summary
    }
  };
}
