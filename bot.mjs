// Naiwa conservative paper-trading bot for predicted.gg races (Node 22+, stdlib only).
// Long/flat only, no shorting, no leverage. Dry-run by default: set DRY_RUN=0 to trade.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a persistent counter.
// Keys come only from the environment (CT_API_KEY); never commit them.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const DRY_RUN = process.env.DRY_RUN !== '0';
const ONCE = process.env.ONCE === '1';
const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_FILE = process.env.STATE_FILE || join(HERE, '.state.json');
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || CFG.poll_sec || 300);

function log(...a) { console.log(`[${new Date().toISOString()}]`, ...a); }
function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch {} }
  return { seq: 0, history: {}, entryPrice: {}, stoppedDay: {}, dayStartEquity: null, dayKey: null,
           peakEquity: null, halted: false, fillsSeen: 0, picks: null, picksDay: null, changesToday: {} };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}
async function api(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY env required');
  return fetchJson(API + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);
}

// ---- price sources (public, no key) ----
async function pricesStocks(symbols) {
  const out = new Map();
  for (const sym of symbols) {
    const doc = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=5m&range=1d`,
      { headers: { 'user-agent': 'Mozilla/5.0' } });
    const p = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
    if (p > 0) out.set(sym, p);
  }
  return out;
}
async function pricesPerps(symbols) {
  // Hyperliquid public mids first; Coinbase spot proxy as fallback (basis is tiny for signal use).
  try {
    const mids = await fetchJson('https://api.hyperliquid.xyz/info',
      { method: 'POST', body: JSON.stringify({ type: 'allMids' }) }, 6000);
    const out = new Map();
    for (const sym of symbols) {
      const coin = sym.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
      const p = Number(mids[coin]);
      if (p > 0) out.set(sym, p);
    }
    if (out.size) return out;
    throw new Error('no mids');
  } catch {
    const out = new Map();
    for (const sym of symbols) {
      const coin = sym.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
      const doc = await fetchJson(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`);
      const p = Number(doc?.price);
      if (p > 0) out.set(sym, p);
    }
    return out;
  }
}
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}
async function gammaContracts(wanted) {
  const found = new Map();
  const list = v => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) found.set(symbol, { symbol, token: tokens[i],
          volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}
async function fetchBooks(tokens) {
  const out = new Map();
  if (!tokens.length) return out;
  const docs = [];
  for (let i = 0; i < tokens.length; i += 40)
    docs.push(...await fetchJson('https://clob.polymarket.com/books',
      { method: 'POST', body: JSON.stringify(tokens.slice(i, i + 40).map(t => ({ token_id: t }))) }));
  for (const doc of (Array.isArray(docs) ? docs : [])) {
    const bid = Math.max(...(doc.bids || []).map(l => Number(l.price)));
    const ask = Math.min(...(doc.asks || []).map(l => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > bid)
      out.set(String(doc.asset_id), { bid, ask, mid: (bid + ask) / 2 });
  }
  return out;
}
async function pickPredictionContracts(state) {
  const today = new Date().toISOString().slice(0, 10);
  if (state.picks?.length && state.picksDay === today) return state.picks;
  // Start from Polymarket's most-traded markets, then verify each candidate is
  // tradable on predicted.gg (asset-class purity) before picking it.
  const list = v => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  const candidates = [];
  for (let offset = 0; offset < 200; offset += 100) {
    const markets = await fetchJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`, {}, 30000);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      if (!(Date.parse(m.endDate) > Date.now() + 8 * 86400e3)) continue;
      for (const [i, side] of ['YES', 'NO'].entries())
        candidates.push({ symbol: contractSymbol(m.slug, side, tokens[i]), token: tokens[i],
                          volume: Number(m.volume24hr) || 0 });
    }
    if (markets.length < 100) break;
  }
  candidates.sort((x, y) => y.volume - x.volume);
  const books = await fetchBooks(candidates.slice(0, 200).map(c => c.token));
  const picks = [], themes = new Set();
  for (const c of candidates.slice(0, 200)) {
    if (picks.length >= (CFG.max_contracts || 8)) break;
    const book = books.get(String(c.token));
    if (!book || book.mid < 0.20 || book.mid > 0.85) continue;
    if (book.ask - book.bid > (CFG.max_spread || 0.02) || (book.ask - book.bid) / book.mid > 0.04) continue;
    const theme = c.symbol.split('_').slice(0, 2).join('_');
    if (themes.has(theme)) continue;
    try {
      const inst = await api(`/v1/instruments/${encodeURIComponent(c.symbol)}`);
      if (!inst.tradable || inst.close_only || inst.asset_class !== 'prediction') continue;
    } catch { continue; }
    themes.add(theme); picks.push({ symbol: c.symbol, token: c.token });
  }
  state.picks = picks; state.picksDay = today;
  log('prediction picks:', picks.map(p => p.symbol).join(', ') || '(none)');
  return picks;
}
async function pricesPredictions(state, symbols) {
  const picks = (state.picks || []).filter(p => symbols.includes(p.symbol));
  const books = await fetchBooks(picks.map(p => p.token));
  const out = new Map();
  for (const p of picks) {
    const b = books.get(String(p.token));
    if (b && b.ask - b.bid <= (CFG.max_spread || 0.02)) out.set(p.symbol, b.mid);
  }
  return out;
}

// ---- strategy ----
function signal(prices) {
  const { fast, slow, threshold } = CFG.ma;
  if (prices.length < slow) return null;
  const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
  const f = mean(prices.slice(-fast)), s = mean(prices.slice(-slow));
  const diff = (f - s) / s;
  if (diff > threshold) return 1;
  if (diff < -threshold) return -1;
  return 0;
}
function nyseOpenNow(now = new Date()) {
  // Regular session 09:30-16:00 America/New_York, Mon-Fri. No holiday table (order refusals are handled).
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short',
    hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value;
  if (['Sat', 'Sun'].includes(get('weekday'))) return false;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  return mins >= 570 && mins < 960;
}
function minutesToClose(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value;
  return 960 - (Number(get('hour')) * 60 + Number(get('minute')));
}

async function placeOrder(state, order) {
  state.seq += 1;
  const commit8 = (process.env.RACE_COMMIT8 || 'dryrun00').toLowerCase();
  const body = { client_order_id: `mf1.${commit8}.${state.seq}`, asset_class: CFG.asset_class,
                 time_in_force: CFG.time_in_force, ...order };
  if (DRY_RUN) { log('DRY-RUN order', JSON.stringify(body)); return { dry: true }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log('order', body.side, body.symbol, body.notional || body.qty, 'id=' + body.client_order_id,
      'status=' + (res.order?.status || 'accepted'));
  return res;
}

async function step(state) {
  const today = new Date().toISOString().slice(0, 10);
  if (CFG.asset_class === 'stock' && !nyseOpenNow()) { log('NYSE closed, skip'); return; }
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? account.equity_usd ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (state.dayKey !== today) { state.dayKey = today; state.dayStartEquity = equity; state.changesToday = {}; }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayDd = equity / state.dayStartEquity - 1;
  const totalDd = equity / state.peakEquity - 1;
  if (totalDd <= -0.02) state.halted = true;
  const flattenAll = state.halted || dayDd <= -0.008;
  const halve = !flattenAll && dayDd <= -0.005;
  if (flattenAll) log(`kill switch: dayDd=${(dayDd*100).toFixed(2)}% totalDd=${(totalDd*100).toFixed(2)}% halted=${state.halted}`);

  const positions = new Map((posList.items || []).map(p =>
    [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]));

  let symbols = CFG.symbols;
  if (CFG.asset_class === 'prediction') symbols = (await pickPredictionContracts(state)).map(p => p.symbol);
  let prices;
  if (CFG.asset_class === 'stock') prices = await pricesStocks(symbols);
  else if (CFG.asset_class === 'crypto') prices = await pricesPerps(symbols);
  else prices = await pricesPredictions(state, symbols);

  // current exposure for total cap
  let exposure = 0;
  for (const [sym, pos] of positions) { const p = prices.get(sym); if (p) exposure += Math.abs(pos.qty * p); }

  for (const sym of symbols) {
    const price = prices.get(sym);
    if (!price) { log(sym, 'no price, skip'); continue; }
    if (CFG.asset_class === 'prediction' && (price < 0.25 || price > 0.80)) {
      // out of band: only exit if held
      if (!(positions.get(sym)?.qty > 0)) continue;
    }
    const hist = state.history[sym] || [];
    hist.push(price); if (hist.length > 96) hist.shift();
    state.history[sym] = hist;
    const pos = positions.get(sym) || { qty: 0, qtyText: '0' };
    const curValue = pos.qty * price;
    const sig = signal(hist);
    let target = 0;
    const wantLong = CFG.asset_class === 'prediction' ? (sig === null || sig >= 0) : sig === 1;
    if (!flattenAll && wantLong && state.stoppedDay[sym] !== today) {
      const capFrac = typeof CFG.per_symbol_frac === 'object'
        ? (CFG.per_symbol_frac[sym] ?? CFG.per_symbol_frac.default ?? 0.02) : CFG.per_symbol_frac;
      target = equity * capFrac * (halve ? 0.5 : 1);
      if (CFG.asset_class === 'prediction') target = equity * Math.min(0.025, 0.015 * Math.sqrt(price / (1 - price))) * (halve ? 0.5 : 1);
      if (CFG.asset_class === 'stock' && minutesToClose() <= 30) target = Math.min(target, equity * 0.10 / symbols.length);
      if (exposure - curValue + target > equity * CFG.total_frac) {
        target = Math.max(curValue, equity * CFG.total_frac - (exposure - curValue));
        if (target <= curValue) target = curValue; // cap reached: hold, don't add
      }
    }
    // per-symbol hard stop
    const entry = state.entryPrice[sym];
    if (pos.qty > 0 && entry && price / entry - 1 <= -0.03) {
      target = 0; state.stoppedDay[sym] = today; log(sym, 'hard stop -3%');
    }
    if (sig === null && !flattenAll && CFG.asset_class !== 'prediction') continue; // warming up: hold
    const delta = target - curValue;
    if (Math.abs(delta) < equity * 0.01) continue;
    if ((state.changesToday[sym] || 0) >= (CFG.max_changes_per_day || 4) && target > 0) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol: sym, side: 'buy', type: 'market', notional: delta.toFixed(2) });
        state.entryPrice[sym] = price;
      } else {
        const sellQty = target === 0 ? pos.qtyText
          : (Math.floor(Math.min(pos.qty, Math.abs(delta) / price) * 100) / 100).toFixed(2);
        if (!(Number(sellQty) > 0)) continue;
        await placeOrder(state, { symbol: sym, side: 'sell', type: 'market', qty: sellQty });
        if (target === 0) delete state.entryPrice[sym];
      }
      state.changesToday[sym] = (state.changesToday[sym] || 0) + 1;
      exposure += delta;
    } catch (e) { log(sym, 'order refused:', e.message); }
  }
  saveState(state);
}

async function main() {
  if (!DRY_RUN && !/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || ''))
    throw new Error('live mode requires RACE_COMMIT8 (8 hex chars of submitted commit)');
  log(`Naiwa bot ${CFG.slug} asset=${CFG.asset_class} dry=${DRY_RUN} poll=${POLL_SEC}s`);
  const state = loadState();
  while (true) {
    try { await step(state); } catch (e) { log('cycle error:', e.message); }
    saveState(state);
    if (ONCE) break;
    await new Promise(r => setTimeout(r, POLL_SEC * 1000));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(e => { console.error(e.message); process.exit(1); });
export { signal, nyseOpenNow };
