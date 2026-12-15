// توابع رمزنگاری مستقل از محیط (مبتنی بر استاندارد Web Crypto API)

export const enc = new TextEncoder();

export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64uDec = (s) => Uint8Array.from(atob(String(s || '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const teq = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

export async function sha256(s) {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode(String(s ?? ''))));
}

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(String(s ?? '')));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacB64u(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(String(msg ?? ''))));
}

export async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const buf = await crypto.subtle.sign('HMAC', k, enc.encode(String(msg ?? '')));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function isValidAppExchangeCode(code) {
  return typeof code === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(code);
}

export async function createSignedOAuthState(secret, flow = 'web', ttlSec = 600, nowSec = Math.floor(Date.now() / 1000)) {
  const normalizedFlow = flow === 'android' ? 'android' : 'web';
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(24)));
  const safeTtl = Math.max(60, Math.min(900, Math.floor(Number(ttlSec) || 600)));
  const payload = {
    v: 1,
    n: nonce,
    f: normalizedFlow,
    iat: nowSec,
    exp: nowSec + safeTtl
  };
  const payloadB64 = b64u(enc.encode(JSON.stringify(payload)));
  const sig = await hmacB64u(secret, `oauth_state_v1.${payloadB64}`);
  return `${payloadB64}.${sig}`;
}

export async function verifySignedOAuthState(secret, rawState, nowSec = Math.floor(Date.now() / 1000), opts = null) {
  if (typeof rawState !== 'string' || rawState.length < 32 || rawState.length > 512) return null;
  const parts = rawState.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;
  let expected;
  try {
    expected = await hmacB64u(secret, `oauth_state_v1.${payloadB64}`);
  } catch {
    return null;
  }
  if (!teq(sig, expected)) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(b64uDec(payloadB64)));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.v !== 1) return null;
    if (typeof parsed.n !== 'string' || parsed.n.length < 16) return null;
    if (parsed.f !== 'web' && parsed.f !== 'android') return null;
    if (!Number.isFinite(parsed.exp)) return null;
    const isExpired = parsed.exp <= nowSec;
    if (isExpired && !opts?.allowExpired) return null;
    return {
      flow: parsed.f,
      nonce: parsed.n,
      iat: Number(parsed.iat) || 0,
      exp: Number(parsed.exp),
      ...(isExpired ? { expired: true } : {})
    };
  } catch {
    return null;
  }
}

async function deriveAppExchangeAesKey(secret, rawCode, usages) {
  const keyMaterial = await crypto.subtle.digest('SHA-256', enc.encode(`${String(secret)}:app_auth_code_v1:${String(rawCode)}`));
  return crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, usages);
}

export async function encryptAppExchangeToken(secret, rawCode, codeHash, plaintextToken) {
  const key = await deriveAppExchangeAesKey(secret, rawCode, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(String(codeHash)) },
    key,
    enc.encode(String(plaintextToken))
  );
  return `${b64u(iv)}.${b64u(cipherBuf)}`;
}

export async function decryptAppExchangeToken(secret, rawCode, codeHash, ciphertext) {
  if (typeof ciphertext !== 'string' || !ciphertext.includes('.')) return null;
  const parts = ciphertext.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const iv = b64uDec(parts[0]);
    const cipherBytes = b64uDec(parts[1]);
    if (iv.byteLength !== 12 || cipherBytes.byteLength < 16) return null;
    const key = await deriveAppExchangeAesKey(secret, rawCode, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(codeHash)) },
      key,
      cipherBytes
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return null;
  }
}

async function deriveOAuthCallbackAesKey(secret, rawState, rawCode, usages) {
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    enc.encode(JSON.stringify([String(secret), 'oauth_cb_v1', String(rawState), String(rawCode)]))
  );
  return crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, usages);
}

export async function encryptOAuthCallbackPayload(secret, rawState, rawCode, stateHash, plaintext) {
  const key = await deriveOAuthCallbackAesKey(secret, rawState, rawCode, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(String(stateHash)) },
    key,
    enc.encode(String(plaintext))
  );
  return `${b64u(iv)}.${b64u(cipherBuf)}`;
}

export async function decryptOAuthCallbackPayload(secret, rawState, rawCode, stateHash, ciphertext) {
  if (typeof ciphertext !== 'string' || !ciphertext.includes('.')) return null;
  const parts = ciphertext.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const iv = b64uDec(parts[0]);
    const cipherBytes = b64uDec(parts[1]);
    if (iv.byteLength !== 12 || cipherBytes.byteLength < 16) return null;
    const key = await deriveOAuthCallbackAesKey(secret, rawState, rawCode, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(stateHash)) },
      key,
      cipherBytes
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return null;
  }
}

// افزایش پله‌پلهٔ iteration پس از بنچمارک واقعی (~2.6ms در 10k و ~5.3ms در 25k؛ مجموع تأیید+ارتقا در ورود ~8ms و ایمن زیر سقف ۱۰ms)
// گام بعدی پس از پایش متریک پروداکشن قابل افزایش با env.PBKDF2_ITER به 50000 و سپس 100000 است
export const PBKDF2_DEFAULT = 25000;
export const iterOf = (env) => Math.min(100000, Math.max(1000, Number(env && env.PBKDF2_ITER) || PBKDF2_DEFAULT));

export async function pbkdf2(pw, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(pw)), 'PBKDF2', false, ['deriveBits']);
  return b64u(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
}

export function parsePbkdf2Hash(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return null;
  const iter = Number(parts[1]);
  if (!Number.isFinite(iter) || iter < 1000 || iter > 1000000) return null;
  return { iter: Math.floor(iter), saltB64: parts[2], hashB64: parts[3] };
}

export async function hashPassword(pw, env) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const it = iterOf(env);
  return `pbkdf2$${it}$${b64u(salt)}$${await pbkdf2(pw, salt, it)}`;
}

export async function verifyPassword(pw, stored, env) {
  const parsed = parsePbkdf2Hash(stored);
  const targetIter = iterOf(env);
  if (!parsed) {
    // اجرای محاسبه ساختگی برای جلوگیری از نشت زمانی (Timing Side-Channel)
    await pbkdf2(String(pw || ''), new Uint8Array(16), targetIter);
    return false;
  }
  let saltBytes;
  try {
    saltBytes = b64uDec(parsed.saltB64);
  } catch {
    return false;
  }
  const got = await pbkdf2(String(pw || ''), saltBytes, parsed.iter);
  return teq(got, parsed.hashB64);
}
