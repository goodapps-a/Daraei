// Static PWA manifest, service worker script, embedded icons, flag SVGs, and main HTML response
import { SEC_HEADERS, PROD_CSP, buildHtmlCsp } from '../../shared/security/index.js';
import { renderAssetSeoHtml, renderCalculatorSeoHtml } from '../../shared/seo.js';
import { ICON192, ICON512, ICONM, ICON180 } from '../static/pwa-icons.js';

export const MANIFEST = {
  id: '/',
  name: 'Malet',
  short_name: 'Malet',
  description: 'مالِت (malet.ir) — پیگیری قیمت طلا، ارز و رمزارز و مدیریت سبد سرمایه‌گذاری',
  lang: 'fa',
  dir: 'rtl',
  start_url: '/?source=pwa',
  scope: '/',
  display: 'standalone',
  background_color: '#0B0E11',
  theme_color: '#0B0E11',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
  ]
};

export const SW_JS = `const V='darayi-shell-v18';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(V).then(c=>c.addAll(['/','/manifest.webmanifest','/icons/icon-192.png','/icons/icon-512.png','/coin-face.png','/coin-splash.js'])).catch(()=>{}))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('message',e=>{if(e.data&&(e.data.type==='SKIP_WAITING'||e.data==='skipWaiting')){self.skipWaiting()}else if(e.data&&e.data.type==='CLEAR_RUNTIME_CACHE'){e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('darayi-shell-')).map(x=>caches.delete(x)))).catch(()=>{}))}});
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/')||u.pathname.startsWith('/v1/')||u.pathname.startsWith('/auth/')||u.pathname.startsWith('/.well-known/'))return;
  if(r.mode==='navigate'||u.pathname==='/'||u.pathname.endsWith('.html')){
    e.respondWith(fetch(r).then(res=>{if(res&&res.status===200){const c=res.clone();caches.open(V).then(x=>x.put('/',c))}return res}).catch(()=>caches.match('/').then(m=>m||caches.match(r)).then(m=>m||new Response('Offline',{status:503,headers:{'content-type':'text/plain; charset=utf-8'}}))));
    return;
  }
  e.respondWith(caches.match(r).then(cached=>{const fp=fetch(r).then(res=>{const ct=(res&&res.headers&&res.headers.get('content-type'))||'';if(res&&res.status===200&&!ct.toLowerCase().includes('text/html')){const c=res.clone();caches.open(V).then(x=>x.put(r,c))}return res}).catch(()=>cached||new Response('',{status:503}));return cached||fp;}));
});`;

const b64bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function staticResponse(path, bundleAssets = {}) {
  const { coinSplashJs: COIN_SPLASH_JS, coinFacePng: COIN_FACE_PNG, flagSvgs: FLAG_SVGS } = bundleAssets || {};
  if (path === '/manifest.webmanifest') {
    return new Response(JSON.stringify(MANIFEST), {
      headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' }
    });
  }
  if (path === '/sw.js') {
    return new Response(SW_JS, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' }
    });
  }
  if (path === '/coin-splash.js' && typeof COIN_SPLASH_JS === 'string') {
    return new Response(COIN_SPLASH_JS, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=604800, immutable' }
    });
  }
  if (path.startsWith('/logos/flags/') && path.endsWith('.svg') && typeof FLAG_SVGS === 'object' && FLAG_SVGS) {
    const code = path.slice('/logos/flags/'.length, -4).toLowerCase();
    if (/^[a-z]{2,4}$/.test(code) && Object.prototype.hasOwnProperty.call(FLAG_SVGS, code)) {
      return new Response(FLAG_SVGS[code], {
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=604800, immutable',
          'x-content-type-options': 'nosniff'
        }
      });
    }
  }
  const iconMap = {
    '/icons/icon-192.png': ICON192,
    '/icons/icon-512.png': ICON512,
    '/icons/icon-maskable-512.png': ICONM,
    '/icons/maskable-512.png': ICONM,
    '/apple-touch-icon.png': ICON180,
    '/favicon.ico': ICON192,
    '/coin-face.png': typeof COIN_FACE_PNG === 'string' ? COIN_FACE_PNG : null
  };
  const icon = iconMap[path];
  return icon
    ? new Response(b64bytes(icon), {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800, immutable' }
      })
    : null;
}

export function htmlResponse(bundleAssets = {}, seoOpts = null) {
  const { appHtml: APP_HTML, appScriptHashes: APP_SCRIPT_HASHES } = bundleAssets || {};
  if (typeof APP_HTML === 'string') {
    const outHtml = (seoOpts && seoOpts.page === 'calculator')
      ? renderCalculatorSeoHtml(APP_HTML, seoOpts.origin || 'https://malet.ir')
      : (seoOpts && seoOpts.assetId)
        ? renderAssetSeoHtml(APP_HTML, seoOpts.assetId, seoOpts.item || null, seoOpts.origin || 'https://malet.ir')
        : APP_HTML;
    const cspHeader =
      typeof APP_SCRIPT_HASHES !== 'undefined' ? buildHtmlCsp(false, APP_SCRIPT_HASHES) : PROD_CSP;
    return new Response(outHtml, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate, max-age=0',
        pragma: 'no-cache',
        expires: '0',
        ...SEC_HEADERS,
        'content-security-policy': cspHeader
      }
    });
  }
  return new Response('سایت بارگذاری نشد. فایل worker.js ساخته‌شده را استفاده کنید.', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  });
}
