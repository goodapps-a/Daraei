// @module core/dom-utils — HTML escaping, badge colors, DOM query helpers, Persian normalization, asset sorting, seed catalog
function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
window.escapeHtml=escapeHtml;

function getBadgeColors(text){
  const colors=[
    ['#3b82f6','#1d4ed8'],
    ['#8b5cf6','#6d28d9'],
    ['#ec4899','#be185d'],
    ['#10b981','#047857'],
    ['#f59e0b','#b45309'],
    ['#06b6d4','#0e7490'],
    ['#6366f1','#4338ca'],
    ['#14b8a6','#0f766e'],
    ['#f97316','#c2410c']
  ];
  let hash=0;
  for(let i=0;i<text.length;i++)hash=text.charCodeAt(i)+((hash<<5)-hash);
  return colors[Math.abs(hash)%colors.length];
}

const REAL_X_CRYPTOS_CLIENT = new Set(['xrp','xlm','xmr','xdc','xtz','xch','xaut','xai','xem','xvg','xno','xec','xpl','xvs']);

window.handleCryptoImgError=function(img,fallbackText,c1,c2){
  const fbText = String(fallbackText ?? img.dataset.fb ?? '?');
  const bg1 = /^#[0-9a-f]{3,8}$/i.test(String(c1 || img.dataset.c1 || '')) ? String(c1 || img.dataset.c1) : '#3b82f6';
  const bg2 = /^#[0-9a-f]{3,8}$/i.test(String(c2 || img.dataset.c2 || '')) ? String(c2 || img.dataset.c2) : '#1d4ed8';
  const rawSym = String(img.dataset.sym || '').toLowerCase().trim();
  const stripped = rawSym.replace(/^(1000+|1m)/, '');
  const sym = (stripped && stripped !== rawSym) ? stripped : (rawSym.startsWith('ok') && rawSym.length > 3 ? rawSym.slice(2) : rawSym);
  const step = Number(img.dataset.step || '0');
  const xm = !REAL_X_CRYPTOS_CLIENT.has(rawSym) ? /^x([a-z]{1,6})$/.exec(rawSym) : null;

  if (step === 0 && rawSym) {
    const apiUrl = safeImgUrl(window.cryptoIcons && (window.cryptoIcons[rawSym] || window.cryptoIcons[sym]));
    const curSrcAttr = img.getAttribute('src') || '';
    if (apiUrl && curSrcAttr !== apiUrl && img.src !== apiUrl) {
      img.dataset.step = '0.5';
      img.src = apiUrl;
      return;
    }
  }
  if (xm) {
    if (step < 1) {
      img.dataset.step = '1';
      img.src = `https://assets.parqet.com/logos/symbol/${encodeURIComponent(xm[1].toUpperCase())}?format=png`;
      return;
    }
    img.onerror=null;
    const parent=img.parentElement;
    if(!parent)return;
    parent.className='asset-icon asset-icon-badge';
    parent.style.background=`linear-gradient(135deg, ${bg1}, ${bg2})`;
    parent.style.color='#ffffff';
    parent.style.fontSize=(fbText&&fbText.length>2)?'9.5px':'11px';
    parent.style.fontWeight='900';
    parent.textContent=fbText||'?';
    return;
  }
  if (step < 1 && sym) {
    img.dataset.step = '1';
    img.src = `https://bin.bnbstatic.com/static/assets/logos/${encodeURIComponent(sym.toUpperCase())}.png`;
    return;
  }
  if (step === 1 && sym) {
    img.dataset.step = '2';
    img.src = `https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/128/color/${encodeURIComponent(sym)}.png`;
    return;
  }
  if (step === 2 && sym) {
    img.dataset.step = '3';
    const slug = (typeof CRYPTO_SLUGS !== 'undefined' && CRYPTO_SLUGS[sym]) ? CRYPTO_SLUGS[sym] : sym;
    img.src = `https://cdn.arz.digital/cr-odin/img/assets/${encodeURIComponent(slug)}/64x64.png`;
    return;
  }
  if (step === 3 && sym) {
    img.dataset.step = '4';
    img.src = `https://cdn.jsdelivr.net/npm/cryptocurrency-icons@0.18.1/128/color/${encodeURIComponent(sym)}.png`;
    return;
  }
  if (step === 4 && sym) {
    img.dataset.step = '5';
    const slug = (typeof CRYPTO_SLUGS !== 'undefined' && CRYPTO_SLUGS[sym]) ? CRYPTO_SLUGS[sym] : sym;
    img.src = `https://static.coinpaprika.com/coin/${encodeURIComponent(sym)}-${encodeURIComponent(slug)}/logo.png`;
    return;
  }
  if (step === 5 && sym) {
    img.dataset.step = '6';
    img.src = `https://static.coinpaprika.com/coin/${encodeURIComponent(sym)}-${encodeURIComponent(sym)}/logo.png`;
    return;
  }
  if (step === 6 && sym) {
    img.dataset.step = '7';
    img.src = `https://assets.coincap.io/assets/icons/${encodeURIComponent(sym)}@2x.png`;
    return;
  }
  
  img.onerror=null;
  const parent=img.parentElement;
  if(!parent)return;
  parent.className='asset-icon asset-icon-badge';
  if(sym)parent.dataset.iconSym=sym;
  if(fbText)parent.dataset.fb=fbText;
  parent.dataset.c1=bg1;
  parent.dataset.c2=bg2;
  parent.style.background=`linear-gradient(135deg, ${bg1}, ${bg2})`;
  parent.style.color='#ffffff';
  parent.style.fontSize=(fbText&&fbText.length>2)?'9.5px':'11px';
  parent.style.fontWeight='900';
  parent.textContent=fbText||'?';
};

window.handleFlagImgError=function(img,fallbackText){
  if (!img) return;
  const srcAttr = String(img.getAttribute('src') || '');
  const codeMatch = /\/logos\/flags\/([a-z]{2,4})\.svg(?:$|[?#])/i.exec(srcAttr);
  const flagCode = String((img.dataset && img.dataset.flag) || (codeMatch && codeMatch[1]) || '').toLowerCase().trim();
  if (flagCode && (!img.dataset || img.dataset.localFallbackTried !== '1')) {
    let localSvg = (typeof LOCAL_FLAG_SVGS === 'object' && LOCAL_FLAG_SVGS && Object.prototype.hasOwnProperty.call(LOCAL_FLAG_SVGS, flagCode)) ? LOCAL_FLAG_SVGS[flagCode] : '';
    if (!localSvg && flagCode === 'eu' && typeof euFlagSvg === 'function') {
      localSvg = euFlagSvg();
    }
    if (localSvg) {
      if (img.dataset) img.dataset.localFallbackTried = '1';
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(localSvg);
      return;
    }
  }
  img.onerror=null;
  const fbText = String(fallbackText ?? (img.dataset && img.dataset.fb) ?? '¤').trim() || '¤';
  const shortFb = fbText.length > 4 ? fbText.slice(0, 3) : fbText;
  const parent=img.parentElement;
  if(!parent)return;
  parent.className='asset-icon asset-icon-badge';
  parent.style.background='var(--bg, #f1f5f9)';
  parent.style.color='var(--ink, #1e293b)';
  parent.style.fontSize=shortFb.length > 2 ? '9.5px' : '12px';
  parent.style.fontWeight='900';
  parent.textContent=shortFb;
};
document.addEventListener('error', (e) => {
  const t = e.target;
  if (!(t instanceof HTMLImageElement)) return;
  if (t.classList.contains('country-flag-img')) window.handleFlagImgError(t);
  else if (t.classList.contains('crypto-logo-img')) window.handleCryptoImgError(t);
}, true);

const SUN_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
const MOON_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];const qtyFmt=new Intl.NumberFormat('en-US',{maximumFractionDigits:12});const fmt=new Intl.NumberFormat('en-US',{maximumFractionDigits:2});const enFmt=new Intl.NumberFormat('en-US',{maximumFractionDigits:2});const rialOn=()=>state.unit==='rial';const smartFmt=new Intl.NumberFormat('en-US',{maximumSignificantDigits:4});const fmtP=v=>Math.abs(v)>=1000?fmt.format(Math.round(v)):smartFmt.format(v);/* money helper */ const priceNum=n=>fmtP((Number(n)||0)*(rialOn()?10:1));const pct=new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});const num=n=>enFmt.format(Number(n)||0);const uid=()=>crypto.randomUUID();
function normFa(s) {
  return String(s || '')
    .replace(/[آاأإء]/g, 'ا')
    .replace(/[يی]/g, 'ی')
    .replace(/[كک]/g, 'ک')
    .replace(/[ةه]/g, 'ه')
    .replace(/[‌\s]/g, '')
    .toLowerCase();
}
const TOP_CURRENCIES_ORDER = ['usd', 'usdt', 'gold18', 'btc', 'eur', 'gbp', 'try', 'cad', 'coin'];

function getAssetSortPriority(a) {
  if (!a) return 999999;
  const id = String(a.id || '').toLowerCase();
  const topIdx = TOP_CURRENCIES_ORDER.indexOf(id);
  if (topIdx !== -1) return topIdx;
  if (id === 'toman') return -2;
  if (id === 'rial') return -1;
  if (a.cat === 'currency') return 100;
  if (a.cat === 'gold_coin' || a.cat === 'gold') return 200;
  if (a.cat === 'metal') return 300;
  if (a.cat === 'energy') return 400;
  if (a.cat === 'index' || a.cat === 'global') return 500;
  if (a.cat === 'other') return 600;
  return 1000;
}

function sortAssetsStandard(arr) {
  return arr.slice().sort((a, b) => {
    const prioA = getAssetSortPriority(a);
    const prioB = getAssetSortPriority(b);
    if (prioA !== prioB) return prioA - prioB;
    if (prioA === 1000) {
      return (b.vol || 0) - (a.vol || 0);
    }
    return (a.name || '').localeCompare(b.name || '', 'fa');
  });
}

const seed=[
{id:'usd',name:'دلار آمریکا',en:'US Dollar',symbol:'USD',cat:'currency',icon:'$',price:59800,change:-0.42,color:'#55a8e8',source:'نمونه'},
{id:'usdt',name:'تتر',symbol:'USDT',cat:'currency',icon:'₮',price:60100,change:.06,color:'#26a17b',cg:'tether'},
{id:'gold18',name:'طلای ۱۸ عیار',symbol:'۱۸ عیار',cat:'gold_coin',icon:'✦',price:4250000,change:.72,color:'#e2a92d'},
{id:'btc',name:'بیت‌کوین',symbol:'BTC',cat:'crypto',icon:'₿',price:4210000000,change:2.8,color:'#f7931a',cg:'bitcoin'},
{id:'eur',name:'یورو',en:'Euro',symbol:'EUR',cat:'currency',icon:'€',price:67200,change:.31,color:'#7357ff',source:'نمونه'},
{id:'gbp',name:'پوند انگلیس',symbol:'GBP',cat:'currency',icon:'£',price:78600,change:.18,color:'#d16d9e',source:'نمونه'},
{id:'try',name:'لیر ترکیه',symbol:'TRY',cat:'currency',icon:'₺',price:1450,change:-.65,color:'#ef6464',source:'نمونه'},
{id:'cad',name:'دلار کانادا',symbol:'CAD',cat:'currency',icon:'C$',price:192150,change:.15,color:'#e8505b'},
{id:'coin',name:'سکه امامی',symbol:'سکه',cat:'gold_coin',icon:'◉',price:51200000,change:-.34,color:'#d98e29'},
{id:'halfcoin',name:'نیم‌سکه',symbol:'نیم',cat:'gold_coin',icon:'◐',price:27300000,change:.22,color:'#e5b83e'},
{id:'gram',name:'طلای آب‌شده',symbol:'مثقال',cat:'gold_coin',icon:'✦',price:18400000,change:-.21,color:'#bb8b24'},
{id:'gold24',name:'طلای ۲۴ عیار',symbol:'۲۴ عیار',cat:'gold_coin',icon:'✧',price:5665000,change:.68,color:'#d8a329'},
{id:'aed',name:'درهم امارات',symbol:'AED',cat:'currency',icon:'د.إ',price:16300,change:.12,color:'#20a77a',source:'نمونه'},
{id:'chf',name:'فرانک سوئیس',symbol:'CHF',cat:'currency',icon:'CHF',price:335000,change:.1,color:'#e11d48',source:'نمونه'},
{id:'cny',name:'یوان چین',symbol:'CNY',cat:'currency',icon:'¥',price:43200,change:.08,color:'#dc2626',source:'نمونه'},
{id:'aud',name:'دلار استرالیا',symbol:'AUD',cat:'currency',icon:'A$',price:188500,change:.14,color:'#0284c7',source:'نمونه'},
{id:'sar',name:'ریال عربستان',symbol:'SAR',cat:'currency',icon:'SAR',price:77300,change:.09,color:'#16a34a',source:'نمونه'},
{id:'kwd',name:'دینار کویت',symbol:'KWD',cat:'currency',icon:'KD',price:930000,change:.1,color:'#0f766e',source:'نمونه'},
{id:'bahar',name:'سکه بهار آزادی',symbol:'BAHAR',cat:'gold_coin',icon:'◉',price:49500000,change:.15,color:'#d98e29'},
{id:'eth',name:'اتریوم',symbol:'ETH',cat:'crypto',icon:'◆',price:225000000,change:1.32,color:'#627eea',cg:'ethereum'},
{id:'sol',name:'سولانا',symbol:'SOL',cat:'crypto',icon:'S',price:8200000,change:4.1,color:'#8d68ff',cg:'solana'},
{id:'bnb',name:'بایننس کوین',symbol:'BNB',cat:'crypto',icon:'◆',price:38500000,change:-1.1,color:'#f3ba2f',cg:'binancecoin'},
{id:'xrp',name:'ریپل',symbol:'XRP',cat:'crypto',icon:'✕',price:33000,change:-.8,color:'#5a6b80',cg:'ripple'},
{id:'sp500',name:'شاخص S&P 500',symbol:'SPX',cat:'index',icon:'SPX',price:5800,change:.28,color:'#398a65'}
];
