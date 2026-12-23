// Shared SSR SEO metadata, JSON-LD structured data, and dynamic sitemap.xml helpers (runtime-independent)
import { DOMESTIC_META, ALL_DOMESTIC_IDS, isValidAssetId } from './market/index.js';

function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function formatSeoPrice(val, currency) {
  const n = Number(val);
  if (!(n > 0) || !Number.isFinite(n)) return '';
  if (currency === 'IRT' || n >= 1000) {
    return `${Math.round(n).toLocaleString('en-US')} ${currency === 'USDT' ? 'USDT' : 'تومان'}`;
  }
  const formatted = n >= 1 ? n.toFixed(2) : Number(n.toPrecision(4)).toString();
  return `${formatted} ${currency === 'USDT' ? 'USDT' : 'تومان'}`;
}

export function resolveAssetSeoMeta(assetId, item = null, origin = 'https://malet.ir') {
  const id = String(assetId || '').trim().toLowerCase();
  const baseOrigin = String(origin || 'https://malet.ir').replace(/\/+$/, '');
  const meta = DOMESTIC_META[id] || null;
  const displayName = String(item?.name || meta?.name || id.toUpperCase()).trim();
  const symbol = String(item?.symbol || meta?.symbol || id.toUpperCase()).trim();
  const currency = String(item?.currency || (id === 'usdt' || meta ? 'IRT' : 'USDT')).toUpperCase();
  const priceNum = Number(item?.price || 0);
  const priceLabel = formatSeoPrice(priceNum, currency);
  const canonicalUrl = `${baseOrigin}/price/${encodeURIComponent(id)}`;
  const title = priceLabel
    ? `قیمت ${displayName} امروز | ${priceLabel} — مالِت`
    : `قیمت لحظه‌ای ${displayName} — مالِت`;
  const description = priceLabel
    ? `مشاهده قیمت لحظه‌ای ${displayName} (${symbol}) برابر با ${priceLabel}، نمودار تاریخی (روزانه تا کل دوره)، کمترین و بیشترین نرخ و تحلیل بازار در مالِت.`
    : `مشاهده قیمت لحظه‌ای، نمودار تاریخی، کمترین و بیشترین نرخ و تغییرات ${displayName} (${symbol}) در مالِت (Malet).`;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FinancialProduct',
    name: `${displayName} (${symbol})`,
    description,
    url: canonicalUrl,
    provider: {
      '@type': 'Organization',
      name: 'مالِت (Malet)',
      url: `${baseOrigin}/`
    },
    ...(priceNum > 0
      ? {
          offers: {
            '@type': 'Offer',
            price: String(priceNum),
            priceCurrency: currency === 'IRT' ? 'IRR' : 'USD',
            availability: 'https://schema.org/InStock',
            url: canonicalUrl
          }
        }
      : {})
  };

  return { id, displayName, symbol, currency, priceLabel, canonicalUrl, title, description, jsonLd };
}

export function renderAssetSeoHtml(baseHtml, assetId, item = null, origin = 'https://malet.ir') {
  if (typeof baseHtml !== 'string' || !baseHtml) return '';
  if (!isValidAssetId(String(assetId || '').toLowerCase())) return baseHtml;
  const seo = resolveAssetSeoMeta(assetId, item, origin);
  let out = baseHtml;

  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(seo.title)}</title>`);

  const upsertMeta = (attrName, attrVal, contentVal) => {
    const safeContent = escapeHtmlAttr(contentVal);
    const re = new RegExp(`<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${attrVal}["'][^>]*>`, 'i');
    const tag = `<meta ${attrName}="${attrVal}" content="${safeContent}">`;
    if (re.test(out)) {
      out = out.replace(re, tag);
    } else {
      out = out.replace(/<\/head>/i, `  ${tag}\n</head>`);
    }
  };

  upsertMeta('name', 'description', seo.description);
  upsertMeta('property', 'og:title', seo.title);
  upsertMeta('property', 'og:description', seo.description);
  upsertMeta('property', 'og:url', seo.canonicalUrl);
  upsertMeta('property', 'og:type', 'website');
  upsertMeta('name', 'twitter:card', 'summary_large_image');
  upsertMeta('name', 'twitter:url', seo.canonicalUrl);
  upsertMeta('name', 'twitter:title', seo.title);
  upsertMeta('name', 'twitter:description', seo.description);

  const canonicalTag = `<link rel="canonical" href="${escapeHtmlAttr(seo.canonicalUrl)}">`;
  if (/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i.test(out)) {
    out = out.replace(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i, canonicalTag);
  } else {
    out = out.replace(/<\/head>/i, `  ${canonicalTag}\n</head>`);
  }

  const ldTag = `<script type="application/ld+json">${safeJsonLd(seo.jsonLd)}</script>`;
  if (/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i.test(out)) {
    out = out.replace(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i, ldTag);
  } else {
    out = out.replace(/<\/head>/i, `  ${ldTag}\n</head>`);
  }
  return out;
}

export function resolveCalculatorSeoMeta(origin = 'https://malet.ir') {
  const baseOrigin = String(origin || 'https://malet.ir').replace(/\/+$/, '');
  const canonicalUrl = `${baseOrigin}/calculator`;
  const title = 'ماشین حساب تبدیل ارز، طلا، سکه و رمزارز — مالِت';
  const description = 'تبدیل آنلاین و لحظه‌ای دلار، یورو، تتر، بیت‌کوین، طلای ۱۸ عیار، سکه امامی، نفت و فلزات جهانی به یکدیگر با نرخ واقعی بازار در ماشین حساب مالِت (Malet).';
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: title,
    alternateName: 'Malet Currency & Gold Calculator',
    url: canonicalUrl,
    inLanguage: 'fa-IR',
    applicationCategory: 'FinanceApplication',
    operatingSystem: 'Web',
    description,
    provider: {
      '@type': 'Organization',
      name: 'مالِت (Malet)',
      url: `${baseOrigin}/`
    }
  };
  return { canonicalUrl, title, description, jsonLd };
}

export function renderCalculatorSeoHtml(baseHtml, origin = 'https://malet.ir') {
  if (typeof baseHtml !== 'string' || !baseHtml) return '';
  const seo = resolveCalculatorSeoMeta(origin);
  let out = baseHtml;
  out = out.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(seo.title)}</title>`);
  const upsertMeta = (attrName, attrVal, contentVal) => {
    const safeContent = escapeHtmlAttr(contentVal);
    const re = new RegExp(`<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${attrVal}["'][^>]*>`, 'i');
    const tag = `<meta ${attrName}="${attrVal}" content="${safeContent}">`;
    if (re.test(out)) {
      out = out.replace(re, tag);
    } else {
      out = out.replace(/<\/head>/i, `  ${tag}\n</head>`);
    }
  };
  upsertMeta('name', 'description', seo.description);
  upsertMeta('property', 'og:title', seo.title);
  upsertMeta('property', 'og:description', seo.description);
  upsertMeta('property', 'og:url', seo.canonicalUrl);
  upsertMeta('property', 'og:type', 'website');
  upsertMeta('name', 'twitter:card', 'summary_large_image');
  upsertMeta('name', 'twitter:url', seo.canonicalUrl);
  upsertMeta('name', 'twitter:title', seo.title);
  upsertMeta('name', 'twitter:description', seo.description);
  const canonicalTag = `<link rel="canonical" href="${escapeHtmlAttr(seo.canonicalUrl)}">`;
  if (/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i.test(out)) {
    out = out.replace(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i, canonicalTag);
  } else {
    out = out.replace(/<\/head>/i, `  ${canonicalTag}\n</head>`);
  }
  const ldTag = `<script type="application/ld+json">${safeJsonLd(seo.jsonLd)}</script>`;
  if (/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i.test(out)) {
    out = out.replace(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/i, ldTag);
  } else {
    out = out.replace(/<\/head>/i, `  ${ldTag}\n</head>`);
  }
  return out;
}

export function buildSitemapXml(origin = 'https://malet.ir', items = []) {
  const baseOrigin = String(origin || 'https://malet.ir').replace(/\/+$/, '');
  const nowDate = new Date().toISOString().slice(0, 10);
  const seen = new Set();
  const urls = [
    { loc: `${baseOrigin}/`, changefreq: 'hourly', priority: '1.0', lastmod: nowDate },
    { loc: `${baseOrigin}/?view=market`, changefreq: 'hourly', priority: '0.9', lastmod: nowDate },
    { loc: `${baseOrigin}/calculator`, changefreq: 'daily', priority: '0.9', lastmod: nowDate }
  ];

  const pushAsset = (rawId, prio = '0.8') => {
    const id = String(rawId || '').trim().toLowerCase();
    if (!isValidAssetId(id) || seen.has(id)) return;
    seen.add(id);
    urls.push({
      loc: `${baseOrigin}/price/${encodeURIComponent(id)}`,
      changefreq: 'hourly',
      priority: prio,
      lastmod: nowDate
    });
  };

  for (const id of ['usd', 'eur', 'gbp', 'aed', 'try', 'usdt', 'gold18', 'gold24', 'coin', 'bahar', 'halfcoin', 'quartercoin', 'gramcoin', 'gram', 'btc', 'eth', 'sol', 'bnb', 'xrp', 'ton']) {
    pushAsset(id, '0.9');
  }
  for (const id of ALL_DOMESTIC_IDS) {
    pushAsset(id, '0.8');
  }
  if (Array.isArray(items)) {
    for (const it of items) {
      if (it && it.id && Number(it.price) > 0) {
        pushAsset(it.id, '0.7');
      }
      if (seen.size >= 500) break;
    }
  } else if (items && typeof items === 'object') {
    for (const [id, it] of Object.entries(items)) {
      if (id && it && Number(it.price) > 0) {
        pushAsset(id, '0.7');
      }
      if (seen.size >= 500) break;
    }
  }

  const body = urls
    .map(
      (u) =>
        `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n    <lastmod>${u.lastmod}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
}
