// Shared Bonbast domestic market provider (runtime-independent)
import { BONBAST_MAP, preservePricePrecision, parseUtcTimestamp } from '../market/index.js';

export function parseBonbastPayload(data, nowSec = Math.floor(Date.now() / 1000)) {
  if (!data || typeof data !== 'object' || data.reset) {
    return { dict: {}, ts: null };
  }
  const rawLastMod = typeof data.last_modified === 'string' ? data.last_modified.trim() : '';
  const ts = rawLastMod
    ? (parseUtcTimestamp(/\b(?:UTC|GMT|Z)\b/i.test(rawLastMod) ? rawLastMod : `${rawLastMod} UTC`, nowSec) || parseUtcTimestamp(rawLastMod, nowSec))
    : null;
  if (ts && (nowSec - ts) > 72 * 3600) {
    return { dict: {}, ts };
  }
  const dict = {};
  for (const [id, [key, scale]] of Object.entries(BONBAST_MAP)) {
    const raw = Number(String(data[key] ?? '').replace(/,/g, ''));
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const price = scale > 1 ? preservePricePrecision(raw / scale) : preservePricePrecision(raw);
    if (Number.isFinite(price) && price > 0) {
      dict[id] = { price, srcTs: ts };
    }
  }
  return { dict, ts };
}

export async function fetchBonbastData({
  fetchImpl = null,
  nowSec = Math.floor(Date.now() / 1000),
  timeoutMs = 5000
} = {}) {
  const fn = fetchImpl || globalThis.fetch;
  try {
    const pageRes = await fn('https://www.bonbast.com/', {
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!pageRes.ok) return { dict: {}, ts: null };
    const html = await pageRes.text();
    const paramMatch = /param\s*:\s*["']([^"']+)["']/.exec(html) || /param\s*=\s*["']([^"']+)["']/.exec(html);
    const param = paramMatch && paramMatch[1];
    if (!param) return { dict: {}, ts: null };

    const setCookies = typeof pageRes.headers.getSetCookie === 'function'
      ? pageRes.headers.getSetCookie()
      : (pageRes.headers.get('set-cookie') ? [pageRes.headers.get('set-cookie')] : []);
    const cookieHeader = setCookies
      .map((c) => String(c).split(';')[0].trim())
      .filter(Boolean)
      .join('; ');

    const postRes = await fn('https://www.bonbast.com/json', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        origin: 'https://www.bonbast.com',
        referer: 'https://www.bonbast.com/',
        'x-requested-with': 'XMLHttpRequest',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        ...(cookieHeader ? { cookie: cookieHeader } : {})
      },
      body: 'param=' + encodeURIComponent(param),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!postRes.ok) return { dict: {}, ts: null };
    const data = await postRes.json();
    return parseBonbastPayload(data, nowSec);
  } catch {
    return { dict: {}, ts: null };
  }
}
