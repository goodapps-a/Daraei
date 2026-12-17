// هدرهای امنیتی و سیاست CSP مشترک بین Cloudflare Worker، سرور پیش‌نمایش و ابزار بیلد

export const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains'
};

export const PROD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

export function extractInlineScriptBodies(html) {
  const bodies = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(String(html || ''))) !== null) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const scriptType = String(typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? '') : '').trim().toLowerCase();
    if (scriptType && scriptType !== 'text/javascript' && scriptType !== 'application/javascript' && scriptType !== 'module') {
      continue;
    }
    bodies.push(match[2] || '');
  }
  return bodies;
}

export function buildHtmlCsp(allowPreviewFrame = false, scriptHashes = []) {
  const frameAncestors = typeof allowPreviewFrame === 'string'
    ? allowPreviewFrame
    : (allowPreviewFrame
        ? "'self' https://aistudio.google.com https://*.aistudio.google.com https://*.googleusercontent.com https://*.google.com"
        : "'self'");
  const hashes = Array.isArray(scriptHashes)
    ? scriptHashes.filter((h) => typeof h === 'string' && /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(h))
    : [];
  const scriptSrc = hashes.length
    ? `'self' ${hashes.map((h) => `'${h}'`).join(' ')}`
    : "'self' 'unsafe-inline'";
  return `default-src 'self'; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors ${frameAncestors}; base-uri 'self'; form-action 'self'`;
}
