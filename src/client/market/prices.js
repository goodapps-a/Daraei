// @module market/prices — Persian coin naming, price snapshot caching, /api/prices loading, live DOM price painting
let priceJob=null;
const FA_COIN={"BTC": "بیت‌کوین", "ETH": "اتریوم", "USDT": "تتر", "BNB": "بایننس‌کوین", "XRP": "ریپل", "SOL": "سولانا", "USDC": "یو اس دی سی", "ADA": "کاردانو", "DOGE": "دوج‌کوین", "TRX": "ترون", "DOT": "پولکادات", "LINK": "چین‌لینک", "SHIB": "شیبا اینو", "AVAX": "آوالانچ", "LTC": "لایت‌کوین", "BCH": "بیت‌کوین کش", "ETC": "اتریوم کلاسیک", "XLM": "استلار", "ATOM": "کازماس", "UNI": "یونی‌سواپ", "XMR": "مونرو", "FIL": "فایل‌کوین", "NEAR": "نیر پروتکل", "APT": "آپتوس", "ARB": "آربیتروم", "OP": "اپتیمیزم", "SUI": "سویی", "TON": "تون‌کوین", "PEPE": "پپه", "FLOKI": "فلوکی", "BONK": "بونک", "WIF": "داگ‌ویف‌هت", "INJ": "اینجکتیو", "AAVE": "آوه", "MKR": "میکر", "CRV": "کرو", "LDO": "لیدو", "SNX": "سینتتیکس", "COMP": "کامپاوند", "SUSHI": "سوشی‌سواپ", "1INCH": "وان اینچ", "GRT": "گراف", "SAND": "سندباکس", "MANA": "دیسنترالند", "AXS": "اکسی اینفینیتی", "GALA": "گالا", "CHZ": "چیلیز", "ENJ": "انجین", "APE": "ایپ‌کوین", "IMX": "ایمیوتبل ایکس", "RENDER": "رندر", "FET": "فچ‌ای‌آی", "TAO": "بیتنسور", "ICP": "اینترنت کامپیوتر", "ALGO": "الگورند", "VET": "وی‌چین", "HBAR": "هدرا", "EOS": "ای‌او‌اس", "XTZ": "تزوس", "NEO": "نئو", "DASH": "دش", "ZEC": "زی‌کش", "KAS": "کاسپا", "STX": "استکس", "RUNE": "تورچین", "THETA": "تتا", "FTM": "فانتوم", "S": "سونیک", "TIA": "سلستیا", "SEI": "سی", "JUP": "جوپیتر", "PYTH": "پایث", "ONDO": "اوندو", "ENA": "اتنا", "PENDLE": "پندل", "WLD": "ورلدکوین", "TRUMP": "ترامپ", "HYPE": "هایپرلیکوید", "PAXG": "پکس‌گلد", "XAUT": "تتر گلد", "WBTC": "رپد بیت‌کوین", "CAKE": "پنکیک‌سواپ", "GMX": "جی‌ام‌ایکس", "DYDX": "دی‌وای‌دی‌ایکس", "ZIL": "زیلیکا", "KAVA": "کاوا", "ROSE": "اواسیس", "ZRX": "زیرو‌ایکس", "BAT": "بیسیک اتنشن", "LRC": "لوپرینگ", "CELO": "سلو", "QNT": "کوانت", "EGLD": "مولتی‌ورس‌ایکس", "FLOW": "فلو", "MINA": "مینا", "OSMO": "اسموسیس", "KSM": "کوزاما", "WAVES": "ویوز", "ICX": "آیکان", "ONT": "آنتولوژی", "ZEN": "هوریزن", "IOTA": "آیوتا", "NEXO": "نکسو", "CRO": "کرونوس", "KCS": "کوکوین توکن", "TWT": "تراست والت", "ENS": "ای‌ان‌اس", "BLUR": "بلور", "MAGIC": "مجیک", "PEOPLE": "پیپل", "JASMY": "جاسمی", "MEW": "میو", "POPCAT": "پاپ‌کت", "BOME": "بوم", "NOT": "ناتکوین", "DOGS": "داگز", "HMSTR": "همستر کمبت", "PNUT": "پی‌نات", "MOODENG": "مودنگ", "GOAT": "گوت", "FARTCOIN": "فارت‌کوین", "VIRTUAL": "ویرچوال", "MORPHO": "مورفو", "ETHFI": "اترفای", "EIGEN": "ایگن‌لیر", "STRK": "استارک‌نت", "ZK": "زی‌کی‌سینک", "W": "وورمهول", "PENGU": "پنگو", "ASTER": "استر", "LUNA": "لونا", "LUNC": "لونا کلاسیک", "USTC": "ترا یو اس دی", "DAI": "دای", "TUSD": "تروآی یو اس دی", "FDUSD": "اف دی یو اس دی", "PYUSD": "پی‌پال یو اس دی", "USDD": "یو اس دی دی", "USDS": "یو اس دی اس", "USD1": "یو اس دی وان", "USDG": "یو اس دی جی", "CVX": "کانوکس", "YFI": "یرن فاینانس", "BAL": "بالانسر", "RSR": "ریزرو رایتس", "ANKR": "انکر", "OCEAN": "اوشن پروتکل", "STORJ": "استورج", "SKL": "اسکیل", "CFX": "کانفلاکس", "ARKM": "آرکهام", "AR": "آرویو", "XCH": "چیا", "BSV": "بیت‌کوین اس‌وی", "DCR": "دکرد", "RVN": "ریون‌کوین", "HNT": "هلیوم", "GAS": "گس", "LPT": "لایوپیر", "NMR": "نومرایر", "CHR": "کرومیا", "GLMR": "مون‌بیم", "MOVR": "مون‌ریور", "ROSE2": "اواسیس"};
const FA_LET={A:'ای',B:'بی',C:'سی',D:'دی',E:'ای',F:'اف',G:'جی',H:'اچ',I:'آی',J:'جی',K:'کی',L:'ال',M:'ام',N:'ان',O:'او',P:'پی',Q:'کیو',R:'آر',S:'اس',T:'تی',U:'یو',V:'وی',W:'دابلیو',X:'ایکس',Y:'وای',Z:'زد','0':'صفر','1':'یک','2':'دو','3':'سه','4':'چهار','5':'پنج','6':'شش','7':'هفت','8':'هشت','9':'نه'};
const faCoinName=(sym,en)=>{const s=String(sym||'').toUpperCase();return FA_COIN[s]||[...s].map(c=>FA_LET[c]||c).join(' ')};
let lastPriceSig=-1;
const PRICE_CACHE='darayi-prices-v4';
function softRender(){
  paintLivePrices();
}
function applyPrices(items){let n=0,added=0,sig=0;const now=Math.floor(Date.now()/1000);
  const incomingObj = items || {};
  const incomingEntries = Object.entries(incomingObj);
  const incomingCryptoCount = incomingEntries.filter(([, v]) => v && v.kind === 'crypto').length;
  for(const [id,i] of incomingEntries){
    if(!/^[a-z0-9_]{1,64}$/.test(id)||!(i.price>0))continue;
    const itemTs = Number(i.sourceTimestamp || i.updatedAt || i.receivedAt || 0);
    sig+=i.price+(itemTs||0);
    let a=assets.find(x=>x.id===id);
    const normCat = i.cat ? normalizeClientCategory(i.cat) : (i.kind === 'domestic' ? 'currency' : 'crypto');
    const isDom = i.kind === 'domestic' || (i.kind !== 'crypto' && id !== 'usdt' && normCat !== 'crypto');
    if(!a&&(i.kind==='crypto'||i.kind==='domestic'||normCat)){
      const sy=String(i.symbol||id),dom=isDom;
      const rawN=String(i.name||'').trim();
      const cleanN=cleanDisplayName(sy, rawN);
      const defIcon = normCat === 'gold_coin' || normCat === 'metal' ? '✦' : normCat === 'energy' ? '⛽' : normCat === 'index' ? '◈' : normCat === 'other' ? '•' : dom ? '¤' : sy[0];
      a={
        id,
        name:String(dom?(i.name||sy):(cleanN||sy)).slice(0,80),
        en:String(cleanN||sy).slice(0,80),
        symbol:String(sy).slice(0,24),
        cat:dom?normCat:'crypto',
        icon:String(i.icon||defIcon).slice(0,12),
        color:'#7357ff'
      };
      assets.push(a);
      added++;
    }
    if(a){
      const assetCat = normalizeClientCategory(a.cat);
      if (assetCat !== 'crypto' && a.id !== 'usdt' && (i.currency === 'USDT' || i.kind === 'crypto')) continue;
      if (assetCat === 'crypto') {
        const sy = String(a.symbol || a.id || id);
        a.name = cleanDisplayName(sy, a.name);
        a.en = cleanDisplayName(sy, a.en);
      } else if (i.cat) {
        a.cat = normCat;
      }
      const existingTs = a.sourceTimestamp || a.updatedAt || 0;
      if(assetCat==='crypto'&&a.id!=='usdt'&&(i.currency||'IRT')==='USDT'&&existingTs>itemTs&&itemTs>0)continue;
      const nextChange = (Number.isFinite(i.change) && (i.change !== 0 || a.price !== i.price || !Number.isFinite(a.change)))
        ? i.change
        : (Number.isFinite(a.change) ? a.change : i.change);
      Object.assign(a,{
        price:i.price,
        change:nextChange,
        currency:i.currency || a.currency || 'UNKNOWN',
        displayUnit:i.displayUnit || a.displayUnit || null,
        specUnitFa:i.specUnitFa || a.specUnitFa || null,
        unitSize:i.unitSize || a.unitSize || null,
        updatedAt:itemTs,
        sourceTimestamp:Number(i.sourceTimestamp)>0?Number(i.sourceTimestamp):null,
        receivedAt:Number(i.receivedAt)>0?Number(i.receivedAt):null,
        checkedAt:Number(i.checkedAt)>0?Number(i.checkedAt):now,
        priceType:i.priceType||'quoted',
        method:i.method||null,
        fallbackReason:i.fallbackReason||null,
        lastValidTablooAt:Number(i.lastValidTablooAt)>0?Number(i.lastValidTablooAt):null,
        lastSwitchAt:Number(i.lastSwitchAt)>0?Number(i.lastSwitchAt):null,
        switchReason:i.switchReason||null,
        stale:!!i.stale,
        vol:i.volume||0,
        pair:i.pair,
        source:i.source||'live',
        dayHigh:Number(i.dayHigh)>0?Number(i.dayHigh):(a.dayHigh||null),
        dayLow:Number(i.dayLow)>0?Number(i.dayLow):(a.dayLow||null),
        dayOpen:Number(i.dayOpen)>0?Number(i.dayOpen):(a.dayOpen||null),
        prevClose:Number(i.prevClose)>0?Number(i.prevClose):(a.prevClose||null),
        bubble:(i.bubble&&Number.isFinite(Number(i.bubble.value)))?i.bubble:(a.bubble||null)
      });
      a.stale = isStale(a);
      n++;
    }
  }
  if (incomingCryptoCount >= 15) {
    for (const a of assets) {
      if (a.cat === 'crypto' && a.id !== 'usdt' && !Object.prototype.hasOwnProperty.call(incomingObj, a.id)) {
        a.stale = true;
        if (!a.source || a.source === 'live') a.source = 'stale_snapshot';
      }
    }
  }
  if (added) {
    assets = sortAssetsStandard(assets);
    invalidateClientCryptoSymbolCounts();
  }
  return {n,added,sig};
}
function savePriceCache(items){
  try{
    const o = JSON.parse(localStorage.getItem(PRICE_CACHE) || '{}') || {};
    for(const [id,i] of Object.entries(items || {})){
      if (i && i.price > 0) {
        const prevArr = o[id];
        const chg = (Number.isFinite(i.change) && i.change !== 0)
          ? i.change
          : (Array.isArray(prevArr) && prevArr[0] === i.price && Number.isFinite(prevArr[1]) && prevArr[1] !== 0 ? prevArr[1] : i.change);
        const hasRealSrcTs = Number(i.sourceTimestamp) > 0;
        const ts = hasRealSrcTs ? Number(i.sourceTimestamp) : (Number(i.updatedAt || i.receivedAt) || 0);
        if (!(ts > 0)) continue;
        const extras = (i.bubble || i.dayHigh || i.dayLow || i.dayOpen || i.prevClose) ? {
          ...(i.dayHigh > 0 ? { dh: i.dayHigh } : {}),
          ...(i.dayLow > 0 ? { dl: i.dayLow } : {}),
          ...(i.dayOpen > 0 ? { do: i.dayOpen } : {}),
          ...(i.prevClose > 0 ? { pc: i.prevClose } : {}),
          ...(i.bubble ? { b: i.bubble } : {})
        } : null;
        o[id] = extras
          ? [i.price, chg, ts, i.currency, i.kind, i.name, i.symbol, i.cat, i.volume, i.pair, i.priceType || 'quoted', i.source || 'cache', hasRealSrcTs ? 1 : 0, extras]
          : [i.price, chg, ts, i.currency, i.kind, i.name, i.symbol, i.cat, i.volume, i.pair, i.priceType || 'quoted', i.source || 'cache', hasRealSrcTs ? 1 : 0];
      }
    }
    localStorage.setItem(PRICE_CACHE, JSON.stringify(o));
  }catch{}
}
function loadPriceCache(){
  try{
    const o3 = JSON.parse(localStorage.getItem('darayi-prices-v3') || '{}') || {};
    const o4 = JSON.parse(localStorage.getItem(PRICE_CACHE) || '{}') || {};
    const o = { ...o3, ...o4 };
    const items = {};
    for(const [id,v] of Object.entries(o)){
      if (Array.isArray(v) && v[0] > 0 && v[2] > 0) {
        const ext = (v[13] && typeof v[13] === 'object') ? v[13] : null;
        items[id] = {
          price:v[0],
          change:v[1],
          updatedAt:v[2],
          sourceTimestamp:v[12] === 0 ? null : v[2],
          currency:v[3],
          kind:v[4],
          name:v[5],
          symbol:v[6],
          cat:v[7],
          volume:v[8],
          pair:v[9],
          priceType:v[10]||'quoted',
          source:v[11]||'cache',
          ...(ext?.dh > 0 ? { dayHigh: ext.dh } : {}),
          ...(ext?.dl > 0 ? { dayLow: ext.dl } : {}),
          ...(ext?.do > 0 ? { dayOpen: ext.do } : {}),
          ...(ext?.pc > 0 ? { prevClose: ext.pc } : {}),
          ...(ext?.b ? { bubble: ext.b } : {})
        };
      }
    }
    if (!Object.keys(items).length) return null;
    return applyPrices(items);
  }catch{return null}
}
const PRICE_CRON_INTERVAL_S = 300;
const PRICE_POLL_JITTER_MIN_MS = 8000;
const PRICE_POLL_JITTER_MAX_MS = 24000;
const PRICE_POLL_MIN_DELAY_MS = 15000;
const PRICE_POLL_MAX_DELAY_MS = 330000;
const PRICE_STALE_BACKOFF_MS = [45000, 90000, 180000, 300000];
const PRICE_ERROR_BACKOFF_MS = [15000, 30000, 60000, 120000, 300000];
const PRICE_STALE_RESUME_MIN_GAP_MS = 45000;
const PRICE_ERROR_RESUME_MIN_GAP_MS = 10000;

let lastPriceFetchTime = 0, hasFreshPricesLoaded = false, serverConnected = null, lastServerReceiveTime = 0, consecutivePriceFails = 0;
let lastServerSnapshotId = null, lastServerSnapshotSeq = 0, serverSnapshotStatus = 'empty', serverSnapshotStale = false, serverSnapshotUpdatedAt = 0;
let serverSnapshotCheckedAt = 0, nextPriceDueAtMs = 0, stalePollAttempts = 0, pricePollTimer = 0;
let sparksJob = null, lastSparksSnapshotId = null, lastSparksLoadedAt = 0, serverSparksMap = null;
let serverSparksStatus = 'empty', serverSparksUnavailable = false, serverSparksStale = false, serverSparksIncomplete = false, serverSparksLoadedOnce = false;
let sparksRetryTimer = 0, sparksRetryCount = 0;

function computePollJitterMs(minMs, maxMs, randFn = Math.random) {
  const r = typeof randFn === 'function' ? Number(randFn()) : Math.random();
  const clamped = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.round(minMs + clamped * Math.max(0, maxMs - minMs));
}

function computeNextPricePollDelayMs({
  nowMs = Date.now(),
  checkedAtSec = 0,
  updatedAtSec = 0,
  ageSec = null,
  stale = false,
  unavailable = false,
  failed = false,
  hasFreshPrices = false,
  consecutiveFails = 0,
  staleAttempts = 0,
  manual = false,
  randFn = Math.random
} = {}) {
  if (failed) {
    const fails = Math.max(1, Math.floor(Number(consecutiveFails) || 1));
    if (!hasFreshPrices && fails === 1 && !manual) {
      return 3000;
    }
    const base = PRICE_ERROR_BACKOFF_MS[Math.min(fails - 1, PRICE_ERROR_BACKOFF_MS.length - 1)];
    return base + computePollJitterMs(3000, 11000, randFn);
  }

  const effectiveAgeSec = (ageSec !== null && ageSec !== undefined && Number.isFinite(Number(ageSec)) && Number(ageSec) >= 0)
    ? Number(ageSec)
    : (() => {
        const snapSec = Number(checkedAtSec) > 0 ? Number(checkedAtSec) : Number(updatedAtSec);
        if (!(snapSec > 0)) return null;
        return Math.max(0, Math.floor(nowMs / 1000) - snapSec);
      })();

  if (unavailable || stale || effectiveAgeSec === null || effectiveAgeSec >= PRICE_CRON_INTERVAL_S) {
    const step = Math.max(1, Math.floor(Number(staleAttempts) || 1));
    const base = PRICE_STALE_BACKOFF_MS[Math.min(step - 1, PRICE_STALE_BACKOFF_MS.length - 1)];
    return base + computePollJitterMs(3000, 11000, randFn);
  }

  const remainingMs = Math.max(0, (PRICE_CRON_INTERVAL_S - effectiveAgeSec) * 1000);
  const jitterMs = computePollJitterMs(PRICE_POLL_JITTER_MIN_MS, PRICE_POLL_JITTER_MAX_MS, randFn);
  return Math.min(PRICE_POLL_MAX_DELAY_MS, Math.max(PRICE_POLL_MIN_DELAY_MS, remainingMs + jitterMs));
}

function shouldFetchPricesOnResume({
  nowMs = Date.now(),
  nextDueAtMs = nextPriceDueAtMs,
  lastFetchAtMs = lastPriceFetchTime,
  hasFreshPrices = hasFreshPricesLoaded,
  connected = serverConnected,
  stale = serverSnapshotStale
} = {}) {
  const sinceLastFetch = lastFetchAtMs > 0 ? Math.max(0, nowMs - lastFetchAtMs) : Infinity;
  if (!hasFreshPrices || connected === false) {
    return sinceLastFetch >= PRICE_ERROR_RESUME_MIN_GAP_MS;
  }
  if (stale) {
    return sinceLastFetch >= PRICE_STALE_RESUME_MIN_GAP_MS;
  }
  if (nextDueAtMs > 0) {
    return nowMs >= nextDueAtMs;
  }
  return sinceLastFetch >= PRICE_CRON_INTERVAL_S * 1000;
}

function isClientActiveForNetwork() {
  if (typeof document !== 'undefined' && document.hidden) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return true;
}

function clearSparksRetryTimer() {
  if (sparksRetryTimer) {
    clearTimeout(sparksRetryTimer);
    sparksRetryTimer = 0;
  }
}

function clearPricePollTimer() {
  if (pricePollTimer) {
    clearTimeout(pricePollTimer);
    pricePollTimer = 0;
  }
}

function scheduleNextPricePoll(delayMs = null) {
  clearPricePollTimer();
  if (!isClientActiveForNetwork()) return 0;
  const nowMs = Date.now();
  let waitMs = Number(delayMs);
  if (!Number.isFinite(waitMs) || waitMs <= 0) {
    if (nextPriceDueAtMs > nowMs) {
      waitMs = nextPriceDueAtMs - nowMs;
    } else {
      waitMs = computeNextPricePollDelayMs({
        nowMs,
        checkedAtSec: serverSnapshotCheckedAt,
        updatedAtSec: serverSnapshotUpdatedAt,
        stale: serverSnapshotStale,
        unavailable: serverSnapshotStatus === 'empty',
        failed: consecutivePriceFails > 0,
        hasFreshPrices: hasFreshPricesLoaded,
        consecutiveFails: consecutivePriceFails,
        staleAttempts: Math.max(1, stalePollAttempts)
      });
    }
  }
  waitMs = Math.min(PRICE_POLL_MAX_DELAY_MS, Math.max(3000, Math.round(waitMs)));
  nextPriceDueAtMs = nowMs + waitMs;
  pricePollTimer = setTimeout(() => {
    pricePollTimer = 0;
    if (!isClientActiveForNetwork()) return;
    loadPrices(false);
  }, waitMs);
  return waitMs;
}

function onPriceFetchSuccess(j, snapshotChanged, fetchNowMs) {
  const checkedAtSec = Number(j?.checkedAt || j?.updatedAt || 0);
  const updatedAtSec = Number(j?.updatedAt || j?.checkedAt || 0);
  const hasExplicitAge = j && j.ageSec !== null && j.ageSec !== undefined && Number.isFinite(Number(j.ageSec)) && Number(j.ageSec) >= 0;
  const ageSec = hasExplicitAge ? Number(j.ageSec) : null;
  serverSnapshotCheckedAt = checkedAtSec;
  const isOverdue = Boolean(j?.unavailable || j?.stale || (ageSec !== null && ageSec >= PRICE_CRON_INTERVAL_S));
  if (!isOverdue) {
    stalePollAttempts = 0;
  } else if (snapshotChanged && !j?.unavailable && !j?.stale) {
    stalePollAttempts = 0;
  } else {
    stalePollAttempts = Math.min(stalePollAttempts + 1, PRICE_STALE_BACKOFF_MS.length);
  }
  const delayMs = computeNextPricePollDelayMs({
    nowMs: fetchNowMs,
    checkedAtSec,
    updatedAtSec,
    ageSec,
    stale: Boolean(j?.stale),
    unavailable: Boolean(j?.unavailable),
    failed: false,
    hasFreshPrices: hasFreshPricesLoaded,
    staleAttempts: stalePollAttempts
  });
  nextPriceDueAtMs = fetchNowMs + delayMs;
  scheduleNextPricePoll(delayMs);
}

function onPriceFetchFailure(manual = false) {
  if (!isClientActiveForNetwork()) {
    clearPricePollTimer();
    return;
  }
  const delayMs = computeNextPricePollDelayMs({
    nowMs: Date.now(),
    failed: true,
    hasFreshPrices: hasFreshPricesLoaded,
    consecutiveFails: consecutivePriceFails,
    manual
  });
  nextPriceDueAtMs = Date.now() + delayMs;
  scheduleNextPricePoll(delayMs);
}

function isConnectionFreshForSmartRefresh() {
  if (navigator.onLine === false || !hasFreshPricesLoaded || serverConnected === false) return false;
  const now = Date.now();
  return lastServerReceiveTime > 0 && (now - lastServerReceiveTime < 10000);
}
// کلاینت فقط نمایش‌دهنده است: همیشه صرفاً آخرین اسنپ‌شات مرکزی /api/prices را می‌خواند و هرگز درخواست به‌روزرسانی به صرافی‌ها ارسال نمی‌کند
async function loadPrices(manual=false){if(priceJob)return priceJob;priceJob=(async()=>{try{const j=await api('/api/prices',{cache:'no-cache',signal:AbortSignal.timeout(30000)});lastPriceFetchTime=Date.now();lastServerReceiveTime=Date.now();consecutivePriceFails=0;serverConnected=true;const prevSnapId=lastServerSnapshotId;const nextSnapId=j.snapshotId||null;const nextSparksSnapId=j.sparksSnapshotId||null;lastServerSnapshotId=nextSnapId;lastServerSnapshotSeq=Number(j.snapshotSeq)||0;serverSnapshotStatus=j.snapshotStatus||(j.unavailable?'empty':(j.stale?'stale':'fresh'));serverSnapshotStale=Boolean(j.stale);serverSnapshotUpdatedAt=Number(j.updatedAt||j.checkedAt||0);const r0=applyPrices(j.items||{});let n=r0.n,added=r0.added,sig=r0.sig;const snapshotChanged=Boolean(nextSnapId&&nextSnapId!==prevSnapId);const hasServerSparks=Boolean(serverSparksMap&&Object.keys(serverSparksMap).length>0);const prevFreshLoaded=hasFreshPricesLoaded;const needsSparkSync=added>0||snapshotChanged||sig!==lastPriceSig||manual||!prevFreshLoaded;if(n){savePriceCache(j.items);if(hasServerSparks&&needsSparkSync){applyServerSparks(serverSparksMap,{onlyMissing:false,skipHydrate:true});}hasFreshPricesLoaded=true;if(added)loadCryptoIconsOnce(false);}
const missingServerSparks=!hasServerSparks||serverSparksUnavailable||(typeof serverSparksIncomplete!=='undefined'&&serverSparksIncomplete);
const canSyncSparks=typeof isClientActiveForNetwork==='function'?isClientActiveForNetwork():((typeof document==='undefined'||!document.hidden)&&(typeof navigator==='undefined'||navigator.onLine!==false));
if(canSyncSparks&&((nextSparksSnapId&&nextSparksSnapId!==lastSparksSnapshotId)||(missingServerSparks&&!sparksJob))){loadSparks(true);}
state.lastSync=serverSnapshotUpdatedAt?new Date(serverSnapshotUpdatedAt*1000).toISOString():state.lastSync;window.feedStatus=j.feeds||{};evaluateAlerts();if(added){renderAll();}else if(snapshotChanged||sig!==lastPriceSig||manual){softRender();if($('#portfolio')?.classList.contains('active'))renderPortfolio();}lastPriceSig=sig;snapshot();updateTrust();if(!splashPending&&!statusIntroTriggered)triggerServerStatusIntro();hydrateSparks(needsSparkSync);if(typeof onPriceFetchSuccess==='function')onPriceFetchSuccess(j,snapshotChanged,lastPriceFetchTime);if(manual){if(j.unavailable||!n)toast('هنوز اسنپ‌شات قیمتی از سرور منتشر نشده است.');else if(j.stale)toast('آخرین قیمت‌های ذخیره‌شده سرور دریافت شدند (دادهٔ قدیمی).');else toast('آخرین قیمت‌های منتشرشده سرور دریافت شدند.');}return n>0}catch(e){consecutivePriceFails++;const recentHttp=Boolean(lastServerReceiveTime>0&&Date.now()-lastServerReceiveTime<45000);if(navigator.onLine===false){serverConnected=false;}else if(serverConnected===true){if(consecutivePriceFails>=3&&!recentHttp){serverConnected=false;}}else{if(consecutivePriceFails>=2||manual){serverConnected=false;}}if(typeof onPriceFetchFailure==='function'){onPriceFetchFailure(manual);}else if(navigator.onLine!==false&&!manual&&consecutivePriceFails===1){setTimeout(()=>{if(!document.hidden)loadPrices(false);},2500);}if($('#syncStatus'))$('#syncStatus').textContent='دریافت ناموفق؛ '+(e.message==='no_api'?'سایت باید روی Worker باز شود.':e.message);updateTrust();if(!splashPending&&!statusIntroTriggered&&serverConnected!==null)triggerServerStatusIntro();hydrateSparks();if(manual)toast('قیمت تازه دریافت نشد؛ آخرین داده با زمان خودش نمایش داده می‌شود.');return false}finally{priceJob=null}})();return priceJob;}
let syncCryptoActive = false;
async function syncCrypto(){
  const buttons=[$('#syncNow'),$('#refreshBtn')].filter(Boolean);
  const rBtn = $('#refreshBtn');
  syncCryptoActive = true;
  buttons.forEach(b=>b.disabled=true);
  if (rBtn) {
    rBtn.classList.remove('is-spinning');
    void rBtn.offsetWidth;
    rBtn.classList.add('is-spinning');
    rBtn.onanimationend = (e) => {
      if (e && e.animationName && e.animationName !== 'refreshMotionCycle') return;
      if (syncCryptoActive) {
        rBtn.classList.remove('is-spinning');
        void rBtn.offsetWidth;
        rBtn.classList.add('is-spinning');
      } else {
        rBtn.classList.remove('is-spinning');
      }
    };
  }
  const spinWait = new Promise(resolve => setTimeout(resolve, 1060));
  try{
    if (isConnectionFreshForSmartRefresh()) {
      await spinWait;
      serverConnected = true;
      softRender();
      updateTrust();
    } else {
      await Promise.all([loadPrices(true), spinWait]);
    }
  }finally{
    syncCryptoActive = false;
    buttons.forEach(b=>b.disabled=false);
  }
}
let lastDetailLiveSig = '';
function paintLivePrices(){
  const adm=isAdminUser();
  document.querySelectorAll('[data-detail]').forEach(el=>{
    const a=asset(el.dataset.detail),price=el.querySelector('.price,.ticker-price,.row-live-price');
    if(price)price.innerHTML=quote(a);
    const ch=el.querySelector('.change');
    if(ch){ch.textContent=fmtPctSignText(a.change);ch.classList.toggle('up',a.change>=0);ch.classList.toggle('down',a.change<0)}
    const label=el.querySelector('.source');
    if(label){if(adm){label.textContent=quality(a);}else{label.remove();}}
  });
  if(detailState&&$('#detailChart')&&$('#modalBackdrop').classList.contains('open')){
    const a=asset(detailState.id),box=$('#detailChart');
    const isScrubbing=box&&Number(box.dataset.activeUntil||0)>Date.now();
    const sig=`${a.id}|${a.price}|${a.updatedAt||0}`;
    if(!isScrubbing && sig !== lastDetailLiveSig){
      lastDetailLiveSig = sig;
      const price=$('.detail-price');
      if(price)price.innerHTML=quote(a);
      document.querySelectorAll('[data-detail-live]').forEach(el=>el.innerHTML=quote(a));
      if(box)drawDetail();
    }
  } else {
    lastDetailLiveSig = '';
  }
  updateSummary();
  updateTrust();
}
