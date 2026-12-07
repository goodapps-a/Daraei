// اعتبارسنجی ورودی‌ها، محدودکننده نرخ حافظه‌ای، حفاظت SSRF، لینک‌های اندروید و پاک‌سازی داده سبد

export function isValidAndroidPackageName(pkg) {
  return typeof pkg === 'string' && pkg.length >= 3 && pkg.length <= 255 && /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(pkg.trim());
}

export function parseAndroidCertFingerprints(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const token = part.trim().toUpperCase();
    if (!token) continue;
    let normalized = '';
    if (/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(token)) {
      normalized = token;
    } else if (/^[0-9A-F]{64}$/.test(token)) {
      normalized = token.match(/.{2}/g).join(':');
    } else {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function buildAndroidAssetLinks(env) {
  const pkg = typeof env?.ANDROID_PACKAGE_NAME === 'string' ? env.ANDROID_PACKAGE_NAME.trim() : '';
  const rawFps = typeof env?.ANDROID_SHA256_CERT_FINGERPRINTS === 'string' && env.ANDROID_SHA256_CERT_FINGERPRINTS.trim()
    ? env.ANDROID_SHA256_CERT_FINGERPRINTS
    : (typeof env?.ANDROID_SHA256_CERT_FINGERPRINT === 'string' ? env.ANDROID_SHA256_CERT_FINGERPRINT : '');
  const fingerprints = parseAndroidCertFingerprints(rawFps);
  if (!isValidAndroidPackageName(pkg) || fingerprints.length === 0) {
    return { configured: false, packageName: '', fingerprints: [], statements: [] };
  }
  return {
    configured: true,
    packageName: pkg,
    fingerprints,
    statements: [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: pkg,
          sha256_cert_fingerprints: fingerprints
        }
      }
    ]
  };
}

export function createMemoryRateLimiter(maxBuckets = 2000) {
  const buckets = new Map();
  const prune = (now) => {
    if (buckets.size <= maxBuckets) return;
    for (const [k, v] of buckets) {
      if (now >= v.resetAt) buckets.delete(k);
    }
  };
  return {
    check(key, limit, windowS, now = Math.floor(Date.now() / 1000)) {
      prune(now);
      const cur = buckets.get(key);
      if (!cur || now >= cur.resetAt) {
        const entry = { count: 1, resetAt: now + windowS };
        buckets.set(key, entry);
        return { allowed: true, count: 1, resetAt: entry.resetAt };
      }
      cur.count += 1;
      return { allowed: cur.count <= limit, count: cur.count, resetAt: cur.resetAt };
    },
    sync(key, count, resetAt) {
      buckets.set(key, { count: Number(count) || 1, resetAt: Number(resetAt) || 0 });
    },
    clear() {
      buckets.clear();
    }
  };
}

export const cleanEmail = (e) => String(e || '').trim().toLowerCase();
export const isEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
export const okPass = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 128;
export const normCode = (c) => String(c ?? '').replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\D/g, '');

export function getPrimaryAdminEmail(env) {
  if (!env || typeof env !== 'object') return '';
  const candidates = [];
  if (typeof env.ADMIN_EMAIL === 'string' && env.ADMIN_EMAIL.trim()) {
    candidates.push(...env.ADMIN_EMAIL.split(/[\s,;]+/));
  }
  if (typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.trim()) {
    const secretAsEmail = cleanEmail(env.ADMIN_SECRET);
    if (isEmail(secretAsEmail)) candidates.push(secretAsEmail);
  }
  if (typeof env.ADMIN_EMAILS === 'string' && env.ADMIN_EMAILS.trim()) {
    candidates.push(...env.ADMIN_EMAILS.split(/[\s,;]+/));
  }
  for (const part of candidates) {
    const em = cleanEmail(part);
    if (em && isEmail(em)) return em;
  }
  return '';
}

export function getAdminEmails(env) {
  const primary = getPrimaryAdminEmail(env);
  return primary ? [primary] : [];
}

export function isEmailAdmin(env, email) {
  const em = cleanEmail(email);
  if (!em) return false;
  const primary = getPrimaryAdminEmail(env);
  return Boolean(primary && em === primary);
}

export function getConfiguredAdminPassword(env) {
  if (!env || typeof env !== 'object') return null;
  if (typeof env.ADMIN_PASSWORD === 'string') {
    const p = env.ADMIN_PASSWORD.trim();
    if (p.length >= 8 && !isEmail(cleanEmail(p))) return p;
  }
  return null;
}

export function getAdminSecret(env) {
  if (!env || typeof env !== 'object') return null;
  const raw = typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.trim()
    ? env.ADMIN_SECRET.trim()
    : (typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD.trim() : '');
  if (!raw || raw.length < 8) return null;
  if (isEmail(cleanEmail(raw))) return null;
  return raw;
}

const WILDCARD_DNS_SUFFIXES = [
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
  'traefik.me'
];

export function isNumericOrReservedHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h.startsWith('[') || h.endsWith(']') || h.includes(':')) return true;
  // مسدودسازی کامل هرگونه IP عددی (دهدهی، هگزادسیمال، اکتال، IPv4 نقطه‌دار یا عدد صحیح)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || /^0[0-7]+$/.test(h)) return true;
  const parts = h.split('.');
  if (parts.every((p) => /^\d+$/.test(p) || /^0x[0-9a-f]+$/i.test(p) || /^0[0-7]+$/.test(p))) {
    return true;
  }
  if (/^[0-9.]+$/.test(h)) return true;
  return false;
}

export function isSafePublicUrl(rawUrl) {
  try {
    const str = String(rawUrl || '').trim();
    if (!str || str.length > 512) return false;
    // بررسی خام رشته قبل از نرمال‌سازی URL برای تشخیص مبهم‌سازی هگز/اکتال/عدد صحیح در بخش host
    const rawHostMatch = /^[a-zA-Z]+:\/\/([^/?#]+)/.exec(str);
    if (rawHostMatch) {
      const rawHost = rawHostMatch[1].replace(/:\d+$/, '').toLowerCase().replace(/\.$/, '');
      if (isNumericOrReservedHost(rawHost)) return false;
    }
    const u = new URL(str);
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    const h = u.hostname.toLowerCase().replace(/\.$/, '');
    if (
      !h ||
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h.endsWith('.arpa') ||
      h === 'metadata.google.internal' ||
      h === 'metadata' ||
      h === 'instance-data'
    ) {
      return false;
    }
    if (isNumericOrReservedHost(h)) return false;
    for (const suffix of WILDCARD_DNS_SUFFIXES) {
      if (h === suffix || h.endsWith('.' + suffix)) return false;
    }
    if (!h.includes('.')) return false;
    const tld = h.split('.').pop() || '';
    if (!/^[a-z]{2,24}$/.test(tld)) return false;
    return true;
  } catch {
    return false;
  }
}

const num = (v) => (typeof v === 'number' || typeof v === 'string') && v !== '' ? Number(v) : NaN;
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

const PORTFOLIO_UNIT_IDS_ALLOWLIST = ['toman', 'rial', 'usd', 'eur', 'gbp', 'aed', 'try', 'cny', 'cad', 'aud', 'chf', 'sar', 'qar', 'kwd', 'omr', 'iqd', 'afn', 'rub', 'inr', 'usdt', 'btc', 'eth', 'sol', 'gold18', 'gold24', 'gram', 'coin', 'bahar', 'halfcoin', 'quartercoin', 'gramcoin', 'silver999'];

export function cleanData(b) {
  const raw = b && typeof b === 'object' ? b : {};
  const known = (id) => typeof id === 'string' && /^[a-z0-9]{1,20}$/.test(id);
  const holdings = (Array.isArray(raw.holdings) ? raw.holdings : [])
    .slice(0, 500)
    .map((h) => {
      if (!h || typeof h !== 'object') return null;
      const side = ['buy', 'sell', 'transfer'].includes(h.side) ? h.side : 'buy';
      const bp = num(h.buyPrice);
      return {
        id: /^[A-Za-z0-9_-]{1,40}$/.test(h.id) ? h.id : '',
        assetId: h.assetId,
        qty: num(h.qty),
        buyPrice: side === 'transfer' && (bp === 0 || Number.isNaN(bp)) ? 0 : bp,
        fee: num(h.fee ?? 0),
        side,
        wallet: str(h.wallet, 60),
        toWallet: str(h.toWallet, 60),
        createdAt: num(h.createdAt) || 0,
        date: str(h.date, 10),
        note: str(h.note, 200)
      };
    })
    .filter((h) => {
      if (!h || !h.id || !known(h.assetId) || !(h.qty > 0) || !(h.fee >= 0)) return false;
      const priceOk = h.side === 'transfer' ? h.buyPrice >= 0 : h.buyPrice > 0;
      return priceOk && Number.isFinite(h.qty + h.buyPrice + h.fee);
    });
  const watch = [...new Set(Array.isArray(raw.watch) ? raw.watch : [])].filter(known).slice(0, 50);
  const featured = [...new Set(Array.isArray(raw.featured) ? raw.featured : [])].filter(known).slice(0, 24);
  const alerts = (Array.isArray(raw.alerts) ? raw.alerts : [])
    .slice(0, 50)
    .map((a) => a && ({
      id: /^[A-Za-z0-9_-]{1,40}$/.test(a.id) ? a.id : '',
      assetId: a.assetId,
      direction: a.direction,
      price: num(a.price),
      currency: ['USDT', 'USD', 'IRT'].includes(a.currency) ? a.currency : 'IRT',
      triggeredAt: num(a.triggeredAt) > 0 ? Math.floor(num(a.triggeredAt)) : null
    }))
    .filter((a) => a && a.id && known(a.assetId) && (a.direction === 'above' || a.direction === 'below') && a.price > 0 && Number.isFinite(a.price));
  const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const settings = {
    theme: s.theme === 'dark' ? 'dark' : 'light',
    unit: s.unit === 'rial' ? 'rial' : 'toman',
    privacy: !!s.privacy,
    filter: ['all', 'currency', 'gold', 'crypto', 'global', 'watch'].includes(s.filter) ? s.filter : 'all'
  };
  if (s.homeView === 'grid' || s.homeView === 'list') {
    settings.homeView = s.homeView;
  }
  if (typeof s.portfolioUnit === 'string' && PORTFOLIO_UNIT_IDS_ALLOWLIST.includes(s.portfolioUnit)) {
    settings.portfolioUnit = s.portfolioUnit;
  }
  return { holdings, watch, featured, alerts, settings };
}

export function validateTransactions(records) {
  const balances = new Map();
  const list = Array.isArray(records) ? records : [];
  for (const h of list.map((x, i) => ({ ...x, _i: i })).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || (a.createdAt || a._i) - (b.createdAt || b._i))) {
    const walletName = h.wallet || 'اصلی';
    const key = h.assetId + ':' + walletName;
    const balance = balances.get(key) || 0;
    if (h.side === 'buy') {
      balances.set(key, balance + h.qty);
    } else {
      if (balance + 1e-10 < h.qty) {
        const err = new Error('موجودی کیف پول برای این معامله کافی نیست.');
        err.status = 400;
        throw err;
      }
      balances.set(key, balance - h.qty);
      if (h.side === 'transfer') {
        if (!h.toWallet || h.toWallet === walletName) {
          const err = new Error('کیف پول مقصد معتبر نیست.');
          err.status = 400;
          throw err;
        }
        const to = h.assetId + ':' + h.toWallet;
        balances.set(to, (balances.get(to) || 0) + h.qty);
      }
    }
  }
}
