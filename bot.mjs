// Naiwa Stocks — cross-sectional momentum rotation for the predicted.gg
// US equities race. Every cycle it ranks SPY/QQQ/AAPL/NVDA by blended
// momentum (1-day and 3-day return from Yahoo 5-minute closes, seeded so
// there is no warmup gap), holds only the two strongest names at equal
// weight inside a 28% total cap, and rotates out of a name the moment it
// falls out of the top two. Entries are split into three tranches twenty
// minutes apart, which both averages the entry price and keeps the fill
// count healthy across the three remaining sessions. Long/flat only, no
// shorting, no leverage. UTC-day kill switches: halve at -0.5%, flat at
// -0.8%, halt at -2% from peak; per-name -3% hard stop. Orders carry
// client_order_id "mf1.<commit8>.<n>" from a persistent counter; the API
// key comes from CT_API_KEY in the environment only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const LIVE = process.env.DRY_RUN === '0';
const SINGLE = process.env.ONCE === '1';
const HOST = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_PATH = process.env.STATE_FILE || join(ROOT, '.state.json');
const CADENCE_MS = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || CFG.poll_sec || 300) * 1000;

const note = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts);
const todayUtc = () => new Date().toISOString().slice(0, 10);

function freshState() {
  return { seq: 0, entryAt: {}, bannedDay: {}, editsToday: {}, tranches: {},
           dayKey: null, dayOpenEquity: null, peakEquity: null, halted: false };
}
function readState() {
  if (!existsSync(STATE_PATH)) return freshState();
  try { return { ...freshState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return freshState(); }
}
const persist = state => writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

async function getJson(url, init = {}, budgetMs = 20000) {
  const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(budgetMs),
    headers: { accept: 'application/json', 'content-type': 'application/json',
               'user-agent': 'Mozilla/5.0', ...(init.headers || {}) } });
  const body = await reply.text();
  if (!reply.ok) throw new Error(`HTTP ${reply.status} from ${new URL(url).host}: ${body.slice(0, 180)}`);
  return JSON.parse(body);
}
function authed(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is not set');
  return getJson(HOST + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);
}

// Yahoo 5-minute closes for the last five sessions: momentum needs history
// on the first cycle of the day, not after hours of sampling.
async function priceSeries(symbols) {
  const out = new Map();
  for (const sym of symbols) {
    const doc = await getJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=5m&range=5d`);
    const result = doc?.chart?.result?.[0];
    const closes = (result?.indicators?.quote?.[0]?.close || []).filter(p => p > 0);
    const last = Number(result?.meta?.regularMarketPrice);
    if (last > 0 && closes[closes.length - 1] !== last) closes.push(last);
    if (closes.length >= 30) out.set(sym, closes);
  }
  return out;
}

// Blended momentum: 78 bars is one regular session, 234 is three. The
// short leg gets double weight so rotation reacts within the week.
export function momentumScore(closes) {
  if (!closes || closes.length < 30) return null;
  const last = closes[closes.length - 1];
  const ret = bars => last / closes[Math.max(0, closes.length - 1 - bars)] - 1;
  return 2 * ret(78) + ret(234);
}
export function rankNames(series) {
  return [...series.entries()]
    .map(([sym, closes]) => ({ sym, score: momentumScore(closes), price: closes[closes.length - 1] }))
    .filter(r => r.score !== null)
    .sort((a, b) => b.score - a.score);
}

function nyseOpenNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value;
  if (['Sat', 'Sun'].includes(get('weekday'))) return false;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  return mins >= 570 && mins < 960;
}

async function placeOrder(state, order) {
  state.seq += 1;
  const commit8 = (process.env.RACE_COMMIT8 || 'dryrun00').toLowerCase();
  const body = { client_order_id: `mf1.${commit8}.${state.seq}`,
                 asset_class: CFG.asset_class, time_in_force: CFG.time_in_force, ...order };
  if (!LIVE) { note('DRY-RUN order', JSON.stringify(body)); return { dry: true }; }
  const res = await authed('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  note('order', body.side, body.symbol, body.notional || body.qty,
       'id=' + body.client_order_id, 'status=' + (res.order?.status || 'accepted'));
  return res;
}

async function step(state) {
  const today = todayUtc();
  if (!nyseOpenNow()) { note('NYSE closed, skip'); return; }
  const [account, posList] = await Promise.all([authed('/v1/account'), authed('/v1/positions')]);
  const equity = Number(account.equity ?? account.equity_usd ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (state.dayKey !== today) {
    state.dayKey = today; state.dayOpenEquity = equity; state.editsToday = {};
  }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayDd = equity / state.dayOpenEquity - 1;
  const totalDd = equity / state.peakEquity - 1;
  if (totalDd <= -0.02) state.halted = true;
  const flattenAll = state.halted || dayDd <= -0.008;
  const halve = !flattenAll && dayDd <= -0.005;
  if (flattenAll) note(`kill switch dayDd=${(dayDd * 100).toFixed(2)}% totalDd=${(totalDd * 100).toFixed(2)}%`);

  const positions = new Map((posList.items || []).map(p =>
    [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]));
  const series = await priceSeries(CFG.symbols);
  const ranked = rankNames(series);
  if (!ranked.length) { note('no momentum data, skip'); return; }
  note('momentum rank:', ranked.map(r => `${r.sym} ${(r.score * 100).toFixed(2)}%`).join(' > '));

  // Hold the top two with positive momentum, equal weight, inside the cap.
  const holdCount = CFG.hold_count || 2;
  const winners = flattenAll ? [] :
    ranked.slice(0, holdCount).filter(r => r.score > 0 && state.bannedDay[r.sym] !== today);
  const perName = equity * CFG.total_frac / holdCount * (halve ? 0.5 : 1);
  const targets = new Map(winners.map(r => [r.sym, perName]));
  state.cycle = (state.cycle || 0) + 1;

  for (const { sym, price } of ranked) {
    const pos = positions.get(sym) || { qty: 0, qtyText: '0' };
    const curValue = pos.qty * price;
    let target = targets.get(sym) || 0;
    const entry = state.entryAt[sym];
    if (pos.qty > 0 && entry && price / entry - 1 <= -0.03) {
      target = 0; state.bannedDay[sym] = today; note(sym, 'hard stop -3%');
    }
    // Tranche entries: a fresh winner is bought in thirds, one tranche
    // per four cycles, so a single bad print cannot set the whole entry.
    const tranche = state.tranches[sym] || { done: 0, lastCycle: -99 };
    if (target > curValue && tranche.done < 3 && state.cycle - tranche.lastCycle >= 4)
      target = Math.min(target, curValue + perName / 3);
    else if (target > curValue && tranche.done < 3)
      target = curValue; // wait for the next tranche window
    const delta = target - curValue;
    if (Math.abs(delta) < equity * 0.005) continue;
    if ((state.editsToday[sym] || 0) >= (CFG.max_changes_per_day || 6) && target > 0) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol: sym, side: 'buy', type: 'market', notional: delta.toFixed(2) });
        if (!entry) state.entryAt[sym] = price;
        state.tranches[sym] = { done: Math.min(3, tranche.done + 1), lastCycle: state.cycle };
      } else {
        const sellQty = target === 0 ? pos.qtyText
          : (Math.floor(Math.min(pos.qty, Math.abs(delta) / price) * 100) / 100).toFixed(2);
        if (!(Number(sellQty) > 0)) continue;
        await placeOrder(state, { symbol: sym, side: 'sell', type: 'market', qty: sellQty });
        if (target === 0) { delete state.entryAt[sym]; delete state.tranches[sym]; }
      }
      state.editsToday[sym] = (state.editsToday[sym] || 0) + 1;
    } catch (e) { note(sym, 'order refused:', e.message); }
  }
  persist(state);
}

async function main() {
  if (LIVE && !/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || ''))
    throw new Error('live mode requires RACE_COMMIT8 (8 hex chars of submitted commit)');
  note(`Naiwa Stocks momentum rotation asset=${CFG.asset_class} live=${LIVE} poll=${CADENCE_MS / 1000}s`);
  const state = readState();
  while (true) {
    try { await step(state); } catch (e) { note('cycle error:', e.message); }
    persist(state);
    if (SINGLE) break;
    await new Promise(r => setTimeout(r, CADENCE_MS));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(e => { console.error(e.message); process.exit(1); });
export { nyseOpenNow };
