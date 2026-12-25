// اتصال واقعی WebSocket داخلی نوبیتکس برای نرخ تتر به تومان (USDT/IRT -> IRT)
// پشتیبانی از دو حالت:
// 1. مانیتور دائمی با Reconnect/Backoff و تشخیص قطع/کهنگی داده (برای سرور Node/Preview)
// 2. دریافت کوتاه‌عمر Snapshot WebSocket (برای Cloudflare Worker بدون مصرف ۲۴/۷ سهمیه Durable Object)

export const NOBITEX_WS_URL = 'wss://ws.nobitex.ir/connection/websocket';
export const NOBITEX_WS_SOURCE_ID = 'f_nobitex_ws';
export const NOBITEX_WS_CHANNELS = Object.freeze([
  'public:trades-USDTIRT',
  'public:orderbook-USDTIRT'
]);
export const TETHER_WS_STALE_AFTER_SEC = 180;
export const TETHER_WS_MIN_TOMAN = 10000;
export const TETHER_WS_MAX_TOMAN = 5000000;

function toPositiveNumber(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  const cleaned = String(val)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[,\s٬،]/g, '')
    .trim();
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function normalizeNobitexTomanPrice(rawPrice, { channel = '', unit = '' } = {}) {
  const n = toPositiveNumber(rawPrice);
  if (!(n > 0)) return 0;
  const ch = String(channel || '').toUpperCase();
  const u = String(unit || '').toUpperCase();
  const isExplicitToman = u === 'IRT' || u === 'TMN' || u === 'TOMAN' || ch.includes('TMN');
  const isNobitexRial = u === 'IRR' || u === 'RLS' || ch.includes('USDTIRT') || ch.includes('RLS');
  let toman = n;
  if (!isExplicitToman && (isNobitexRial || n >= 250000)) {
    // بازارهای *IRT نوبیتکس بر حسب ریال ارسال می‌شوند -> تبدیل دقیق به تومان
    toman = n / 10;
  }
  const rounded = toman < 1000 ? Number(toman.toFixed(4)) : Number(toman.toFixed(2));
  if (!(rounded >= TETHER_WS_MIN_TOMAN && rounded <= TETHER_WS_MAX_TOMAN)) {
    return 0;
  }
  return rounded;
}

function parseTimestampSec(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const sec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return sec > 1500000000 ? sec : null;
  }
  const num = Number(raw);
  if (Number.isFinite(num) && num > 1500000000) {
    return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  }
  const parsedMs = Date.parse(String(raw));
  return Number.isFinite(parsedMs) && parsedMs > 1500000000000 ? Math.floor(parsedMs / 1000) : null;
}

function extractPriceFromDataPayload(data, channel = '') {
  if (!data) return null;

  // فرمت آرایه معاملات نوبیتکس: [{ price, time, ... }] یا [[price, amount, ...]]
  if (Array.isArray(data) && data.length > 0) {
    const first = data[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const p = normalizeNobitexTomanPrice(first.price ?? first.p ?? first.latest, { channel, unit: first.unit });
      if (p > 0) {
        return {
          price: p,
          priceType: 'last',
          change: Number.isFinite(Number(first.dayChange ?? first.change)) ? Number(first.dayChange ?? first.change) : null,
          sourceTimestamp: parseTimestampSec(first.time ?? first.timestamp ?? first.t)
        };
      }
    }
    return null;
  }

  if (typeof data !== 'object') return null;

  // فرمت رشته JSON تو در تو (برخی کانال‌های نوبیتکس payload را به‌صورت string داخل data می‌فرستند)
  if (typeof data.data === 'string' && data.data.trim().startsWith('{')) {
    try {
      const nested = JSON.parse(data.data);
      const res = extractPriceFromDataPayload(nested, channel);
      if (res) return res;
    } catch {}
  }

  // آخرین معامله واقعی (اولویت اول نسبت به اردربوک)
  const directLast = data.latest ?? data.lastTradePrice ?? data.lastPrice ?? data.price ?? data.p;
  if (directLast !== undefined) {
    const p = normalizeNobitexTomanPrice(directLast, { channel, unit: data.unit || data.currency });
    if (p > 0) {
      const chgRaw = data.dayChange ?? data.change ?? data.change_pct;
      return {
        price: p,
        priceType: 'last',
        change: Number.isFinite(Number(chgRaw)) ? Number(chgRaw) : null,
        sourceTimestamp: parseTimestampSec(data.timestamp ?? data.time ?? data.lastUpdate ?? data.t)
      };
    }
  }

  // اگر آرایه trades وجود داشت
  if (Array.isArray(data.trades) && data.trades.length > 0) {
    const tr = extractPriceFromDataPayload(data.trades, channel);
    if (tr) return tr;
  }

  // فرمت اردربوک نوبیتکس: { bids: [[price, qty], ...], asks: [[price, qty], ...], lastTradePrice }
  const bids = Array.isArray(data.bids) ? data.bids : (Array.isArray(data.bid) ? data.bid : []);
  const asks = Array.isArray(data.asks) ? data.asks : (Array.isArray(data.ask) ? data.ask : []);
  const bestBidRaw = bids.length ? (Array.isArray(bids[0]) ? bids[0][0] : bids[0]?.price) : 0;
  const bestAskRaw = asks.length ? (Array.isArray(asks[0]) ? asks[0][0] : asks[0]?.price) : 0;
  const bestBid = normalizeNobitexTomanPrice(bestBidRaw, { channel, unit: data.unit });
  const bestAsk = normalizeNobitexTomanPrice(bestAskRaw, { channel, unit: data.unit });
  if (bestBid > 0 || bestAsk > 0) {
    const mid = bestBid > 0 && bestAsk > 0
      ? Number(((bestBid + bestAsk) / 2).toFixed(2))
      : (bestBid || bestAsk);
    if (mid >= TETHER_WS_MIN_TOMAN && mid <= TETHER_WS_MAX_TOMAN) {
      return {
        price: mid,
        priceType: 'mid',
        change: Number.isFinite(Number(data.dayChange)) ? Number(data.dayChange) : null,
        sourceTimestamp: parseTimestampSec(data.lastUpdate ?? data.timestamp ?? data.time)
      };
    }
  }

  return null;
}

export function parseNobitexWsMessage(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return [];
  // Centrifugo ممکن است چند فریم JSON را با \n در یک پیام بفرستد
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const events = [];
  for (const line of lines) {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;
    // Ping خالی Centrifugo
    if (Object.keys(msg).length === 0) {
      events.push({ type: 'ping' });
      continue;
    }
    if (msg.connect) {
      events.push({ type: 'connected', clientId: String(msg.connect.client || '') });
      continue;
    }
    if (msg.subscribe) {
      events.push({ type: 'subscribed', id: Number(msg.id) || 0 });
      continue;
    }
    if (msg.error) {
      events.push({ type: 'error', error: String(msg.error.message || msg.error.code || 'ws_error') });
      continue;
    }
    // فریم Push Centrifugo v4/v5: { push: { channel, pub: { data } } }
    if (msg.push && msg.push.pub) {
      const channel = String(msg.push.channel || '');
      const extracted = extractPriceFromDataPayload(msg.push.pub.data, channel);
      if (extracted) {
        events.push({ type: 'price', channel, ...extracted });
      }
      continue;
    }
    // فریم Legacy Centrifugo / result.channel
    if (msg.result && msg.result.data && msg.result.data.data) {
      const channel = String(msg.result.channel || '');
      const extracted = extractPriceFromDataPayload(msg.result.data.data, channel);
      if (extracted) {
        events.push({ type: 'price', channel, ...extracted });
      }
      continue;
    }
    // پیام مستقیم ساده (برای سازگاری با تست و سرورهای سازگار)
    const directChannel = String(msg.channel || msg.symbol || '');
    const extracted = extractPriceFromDataPayload(msg.data ?? msg, directChannel);
    if (extracted) {
      events.push({ type: 'price', channel: directChannel, ...extracted });
    }
  }
  return events;
}

export function buildNobitexSubscribeFrames(channels = NOBITEX_WS_CHANNELS) {
  const frames = [JSON.stringify({ connect: {}, id: 1 })];
  channels.forEach((channel, idx) => {
    frames.push(JSON.stringify({ subscribe: { channel }, id: idx + 2 }));
  });
  return frames;
}

function resolveWebSocketConstructor(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  return null;
}

function safeDecodeWsPayload(evData) {
  if (typeof evData === 'string') return evData;
  if (evData instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(evData));
  }
  if (ArrayBuffer.isView(evData)) {
    return new TextDecoder().decode(evData);
  }
  return '';
}

/**
 * دریافت کوتاه‌عمر Snapshot از WebSocket نوبیتکس برای محیط Cloudflare Worker (بدون بازماندن ۲۴/۷ DO)
 */
export async function fetchNobitexWsSnapshot({
  url = NOBITEX_WS_URL,
  channels = NOBITEX_WS_CHANNELS,
  timeoutMs = 3500,
  WebSocketImpl = null
} = {}) {
  const WS = resolveWebSocketConstructor(WebSocketImpl);
  if (!WS) {
    return { ok: false, error: 'websocket_runtime_unavailable', price: 0 };
  }

  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;
    let bestMid = null;
    const startMs = Date.now();

    const finish = (out) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (ws && ws.readyState < 2) ws.close(1000, 'snapshot_done');
      } catch {}
      resolve({ ...out, pingMs: Date.now() - startMs });
    };

    timer = setTimeout(() => {
      if (bestMid) {
        finish({ ok: true, source: 'nobitex_ws', mode: 'snapshot', ...bestMid });
      } else {
        finish({ ok: false, error: 'nobitex_ws_timeout', price: 0 });
      }
    }, Math.max(800, Math.min(8000, Number(timeoutMs) || 3500)));

    try {
      ws = new WS(url);
    } catch (e) {
      finish({ ok: false, error: e?.message || 'nobitex_ws_open_failed', price: 0 });
      return;
    }

    const onOpen = () => {
      try {
        for (const frame of buildNobitexSubscribeFrames(channels)) {
          ws.send(frame);
        }
      } catch (e) {
        finish({ ok: false, error: e?.message || 'nobitex_ws_send_failed', price: 0 });
      }
    };

    const onMessage = (ev) => {
      const text = safeDecodeWsPayload(ev?.data);
      const events = parseNobitexWsMessage(text);
      for (const item of events) {
        if (item.type === 'ping') {
          try { ws.send('{}'); } catch {}
          continue;
        }
        if (item.type === 'price' && item.price > 0) {
          if (item.priceType === 'last') {
            finish({
              ok: true,
              source: 'nobitex_ws',
              mode: 'snapshot',
              price: item.price,
              priceType: 'last',
              change: item.change,
              sourceTimestamp: item.sourceTimestamp,
              channel: item.channel
            });
            return;
          }
          bestMid = {
            price: item.price,
            priceType: 'mid',
            change: item.change,
            sourceTimestamp: item.sourceTimestamp,
            channel: item.channel
          };
        }
      }
    };

    const onError = () => {
      if (bestMid) {
        finish({ ok: true, source: 'nobitex_ws', mode: 'snapshot', ...bestMid });
      } else {
        finish({ ok: false, error: 'nobitex_ws_connection_error', price: 0 });
      }
    };

    const onClose = () => {
      if (bestMid) {
        finish({ ok: true, source: 'nobitex_ws', mode: 'snapshot', ...bestMid });
      } else {
        finish({ ok: false, error: 'nobitex_ws_closed_before_price', price: 0 });
      }
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
    }
  });
}

/**
 * مانیتور دائمی WebSocket تتر برای سرور Node/Preview با مدیریت Reconnect/Backoff و تشخیص قطع/کهنگی داده
 */
export function createTetherWsMonitor({
  url = NOBITEX_WS_URL,
  channels = NOBITEX_WS_CHANNELS,
  staleAfterSec = TETHER_WS_STALE_AFTER_SEC,
  WebSocketImpl = null,
  onPrice = null,
  onStatus = null
} = {}) {
  const WS = resolveWebSocketConstructor(WebSocketImpl);
  const backoffStepsMs = [1000, 2000, 5000, 15000, 30000];
  let ws = null;
  let running = false;
  let reconnectTimer = null;
  let attempt = 0;

  const status = {
    sourceId: NOBITEX_WS_SOURCE_ID,
    url,
    mode: 'persistent',
    state: 'disconnected',
    connected: false,
    lastPrice: 0,
    lastPriceType: 'last',
    lastChange: null,
    lastValidAt: 0,
    lastSourceTimestamp: null,
    lastMessageAt: 0,
    lastConnectedAt: 0,
    lastDisconnectedAt: 0,
    lastError: '',
    reconnectCount: 0,
    messagesCount: 0,
    effectiveSource: null,
    fallbackReason: null
  };

  const emitStatus = () => {
    if (typeof onStatus === 'function') {
      try { onStatus(getStatus()); } catch {}
    }
  };

  const scheduleReconnect = (reason) => {
    if (!running) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    status.connected = false;
    status.state = 'reconnecting';
    status.lastDisconnectedAt = Math.floor(Date.now() / 1000);
    if (reason) status.lastError = String(reason);
    const delay = backoffStepsMs[Math.min(attempt, backoffStepsMs.length - 1)];
    attempt += 1;
    status.reconnectCount += 1;
    emitStatus();
    reconnectTimer = setTimeout(connect, delay);
    if (reconnectTimer && typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref();
    }
  };

  const connect = () => {
    if (!running) return;
    if (!WS) {
      status.state = 'unavailable';
      status.lastError = 'websocket_runtime_unavailable';
      emitStatus();
      return;
    }
    status.state = attempt > 0 ? 'reconnecting' : 'connecting';
    emitStatus();
    try {
      ws = new WS(url);
    } catch (e) {
      scheduleReconnect(e?.message || 'open_failed');
      return;
    }

    const onOpen = () => {
      attempt = 0;
      status.connected = true;
      status.state = 'connected';
      status.lastConnectedAt = Math.floor(Date.now() / 1000);
      status.lastError = '';
      emitStatus();
      try {
        for (const frame of buildNobitexSubscribeFrames(channels)) {
          ws.send(frame);
        }
      } catch (e) {
        scheduleReconnect(e?.message || 'send_failed');
      }
    };

    const onMessage = (ev) => {
      const nowSec = Math.floor(Date.now() / 1000);
      status.lastMessageAt = nowSec;
      status.messagesCount += 1;
      const text = safeDecodeWsPayload(ev?.data);
      const events = parseNobitexWsMessage(text);
      for (const item of events) {
        if (item.type === 'ping') {
          try { ws.send('{}'); } catch {}
          continue;
        }
        if (item.type === 'error') {
          status.lastError = item.error || 'ws_error';
          continue;
        }
        if (item.type === 'price' && item.price > 0) {
          status.lastPrice = item.price;
          status.lastPriceType = item.priceType || 'last';
          status.lastChange = item.change ?? status.lastChange;
          status.lastValidAt = nowSec;
          status.lastSourceTimestamp = item.sourceTimestamp || null;
          status.effectiveSource = 'nobitex_ws';
          status.fallbackReason = null;
          if (typeof onPrice === 'function') {
            try {
              onPrice({
                id: 'usdt',
                price: item.price,
                change: item.change,
                src: 'nobitex_ws',
                priceType: item.priceType || 'last',
                sourceTimestamp: item.sourceTimestamp || null,
                receivedAt: nowSec,
                unit: 'IRT'
              });
            } catch {}
          }
        }
      }
    };

    const onError = () => {
      status.lastError = 'ws_error';
    };

    const onClose = () => {
      ws = null;
      scheduleReconnect('connection_closed');
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
    }
  };

  const getFreshTick = (nowSec = Math.floor(Date.now() / 1000)) => {
    if (status.lastPrice > 0 && status.lastValidAt > 0 && (nowSec - status.lastValidAt) <= staleAfterSec) {
      return {
        ok: true,
        source: 'nobitex_ws',
        price: status.lastPrice,
        change: status.lastChange,
        priceType: status.lastPriceType || 'last',
        sourceTimestamp: status.lastSourceTimestamp || null,
        receivedAt: status.lastValidAt,
        mode: 'persistent'
      };
    }
    return null;
  };

  const getStatus = (nowSec = Math.floor(Date.now() / 1000)) => {
    const stale = !(status.lastValidAt > 0 && (nowSec - status.lastValidAt) <= staleAfterSec);
    return {
      ...status,
      stale,
      staleAfterSec,
      ageSec: status.lastValidAt > 0 ? Math.max(0, nowSec - status.lastValidAt) : null
    };
  };

  return {
    start() {
      if (running) return;
      running = true;
      connect();
    },
    stop() {
      running = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (ws) {
        try { ws.close(1000, 'monitor_stopped'); } catch {}
        ws = null;
      }
      status.connected = false;
      status.state = 'disconnected';
      emitStatus();
    },
    getFreshTick,
    getStatus,
    setFallbackInfo(effectiveSource, reason) {
      status.effectiveSource = effectiveSource || null;
      status.fallbackReason = reason || null;
    }
  };
}
