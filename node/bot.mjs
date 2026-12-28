// Steady Perp Momentum: live bot for predicted-perps-week-01.
//
// Runs on the entrant's own machine against https://api.predicted.gg paper
// perpetuals (BTC/ETH/SOL-PERP.HYPERLIQUID). Prices come from Hyperliquid's
// public API (predicted.gg serves no quotes).
//
// Strategy, shaped for MPPM(gamma=10), which punishes variance hard:
//   * Signal per symbol from hourly candles: 24h and 72h log returns,
//     normalised by realised daily volatility, squashed with tanh.
//   * Target position is at most 10% of equity per symbol (30% gross),
//     long or short following the signal; weak signals stay flat.
//   * Rebalance slowly: at most one trade per symbol every 3 hours, and
//     only when the gap to target exceeds 1.5% of equity. First entries
//     go in two half tranches so a single print never sets the whole size.
//   * A daily activity check tops up order count with small target
//     adjustments if fills are running below the race minimum pace.
//   * Every race order is tagged mf1.<commit8>.<n>; the counter and
//     last-trade times persist in STATE_FILE across restarts.
//
// Environment (never commit the key):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL optional, defaults to https://api.predicted.gg
//   STATE_FILE        optional, defaults to ./bot-state.json
//   POLL_INTERVAL_SEC optional, defaults to 300
//   ONCE=1            run a single cycle and exit
//   DRY_RUN=1         print intended orders instead of sending them

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SYMBOLS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', coin: 'BTC', qtyDecimals: 5 },
  { symbol: 'ETH-PERP.HYPERLIQUID', coin: 'ETH', qtyDecimals: 4 },
  { symbol: 'SOL-PERP.HYPERLIQUID', coin: 'SOL', qtyDecimals: 2 },
];
const MAX_FRAC_PER_SYMBOL = 0.10;
const WEAK_SIGNAL = 0.15;
const MIN_TRADE_FRAC = 0.015;
const MIN_TRADE_GAP_MS = 3 * 60 * 60 * 1000;
const RACE_END_MS = Date.parse('2027-01-02T23:48:00Z');

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}`, ...(init.headers ?? {}) },
  });
}

function loadState(path) {
  if (existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved && typeof saved === 'object') return saved;
    } catch {
      log(`state file unreadable, starting fresh: ${path}`);
    }
  }
  return { seq: Math.floor(Date.now() / 1000), lastTradeAt: {}, entries: {}, ordersSent: 0 };
}

function saveState(state) {
  writeFileSync(state.stateFile, `${JSON.stringify(state.saved, null, 2)}\n`, 'utf8');
}

/** Hourly closes for the last 10 days from Hyperliquid's public candle API. */
async function hourlyCloses(coin) {
  const end = Date.now();
  const start = end - 10 * 24 * 60 * 60 * 1000;
  const candles = await fetchJson('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: start, endTime: end },
    }),
  });
  if (!Array.isArray(candles)) throw new Error(`no candles for ${coin}`);
  return candles.map((c) => Number(c.c)).filter((n) => Number.isFinite(n) && n > 0);
}

function logReturn(closes, hoursBack) {
  if (closes.length <= hoursBack) return 0;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - hoursBack]);
}

function dailyVolatility(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 168); i < closes.length; i += 1) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.005, Math.sqrt(variance) * Math.sqrt(24));
}

/** Trend strength in [-1, 1]: vol-normalised 24h/72h momentum, tanh-squashed. */
export function signalFor(closes) {
  const vol = dailyVolatility(closes);
  const z = (0.6 * logReturn(closes, 24) + 0.4 * (logReturn(closes, 72) / Math.sqrt(3))) / vol;
  return Math.tanh(z);
}

/** Target signed fraction of equity for a signal; weak signals stay flat. */
export function targetFrac(signal) {
  if (Math.abs(signal) < WEAK_SIGNAL) return 0;
  return MAX_FRAC_PER_SYMBOL * signal;
}

function roundQty(qty, decimals) {
  const scale = 10 ** decimals;
  return Math.floor(Math.abs(qty) * scale) / scale;
}

async function placeOrder(state, spec, deltaNotional, price, why) {
  const qty = roundQty(deltaNotional / price, spec.qtyDecimals);
  if (!(qty > 0)) return false;
  state.saved.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.saved.seq}`;
  const request = {
    client_order_id: clientOrderId,
    symbol: spec.symbol,
    asset_class: 'crypto',
    side: deltaNotional > 0 ? 'buy' : 'sell',
    type: 'market',
    qty: qty.toFixed(spec.qtyDecimals),
    time_in_force: 'gtc',
  };
  if (state.dryRun) {
    log(`DRY ${request.side} ${request.qty} ${spec.symbol} (${why}) id=${clientOrderId}`);
    return true;
  }
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(request) });
  state.saved.ordersSent += 1;
  state.saved.lastTradeAt[spec.symbol] = Date.now();
  saveState(state);
  log(`${request.side} ${request.qty} ${spec.symbol} (${why}) id=${clientOrderId} ` +
    `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? '?'} status=${accepted.order?.status ?? '?'}`);
  return true;
}

async function cycle(state) {
  const [account, positionList] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (positionList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );
  log(`equity=${equity.toFixed(2)} ordersSent=${state.saved.ordersSent}`);

  for (const spec of SYMBOLS) {
    let closes;
    try {
      closes = await hourlyCloses(spec.coin);
    } catch (err) {
      log(`${spec.symbol} price fetch failed, skipped: ${err.message}`);
      continue;
    }
    if (closes.length < 80) {
      log(`${spec.symbol} only ${closes.length} hourly closes, skipped`);
      continue;
    }
    const price = closes[closes.length - 1];
    const signal = signalFor(closes);
    const target = targetFrac(signal) * equity;
    const held = (positions.get(spec.symbol) ?? 0) * price;
    let delta = target - held;
    log(`${spec.symbol} price=${price} signal=${signal.toFixed(3)} ` +
      `target=${target.toFixed(0)} held=${held.toFixed(0)} delta=${delta.toFixed(0)}`);

    const lastTrade = state.saved.lastTradeAt[spec.symbol] ?? 0;
    const sinceLast = Date.now() - lastTrade;
    const isFirstEntry = held === 0 && target !== 0 && !state.saved.entries[spec.symbol];

    if (Math.abs(delta) < MIN_TRADE_FRAC * equity) {
      // Activity floor: late in the race, nudge toward target in small
      // steps so the entry clears the minimum-fills gate with real trades.
      const daysLeft = (RACE_END_MS - Date.now()) / 86_400_000;
      const paceNeeded = state.saved.ordersSent < 12 && daysLeft < 2.5;
      if (!paceNeeded || Math.abs(delta) < 0.002 * equity || sinceLast < MIN_TRADE_GAP_MS) continue;
      delta = Math.sign(delta) * Math.min(Math.abs(delta), 0.01 * equity);
      await placeOrder(state, spec, delta, price, 'activity pace');
      continue;
    }
    if (!isFirstEntry && sinceLast < MIN_TRADE_GAP_MS) continue;

    // First entry in two half tranches: send half now, the rest next cycle
    // after the gap, by which time the signal is re-read anyway.
    if (isFirstEntry) delta /= 2;
    // One order may open or add at most 25% of equity; we stay far under.
    delta = Math.max(-0.2 * equity, Math.min(0.2 * equity, delta));
    try {
      const sent = await placeOrder(state, spec, delta, price, isFirstEntry ? 'first tranche' : 'rebalance');
      if (sent && isFirstEntry && !state.dryRun) {
        state.saved.entries[spec.symbol] = Date.now();
        saveState(state);
      }
    } catch (err) {
      log(`${spec.symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = {
    base: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: need('CT_API_KEY'),
    commit8,
    stateFile: process.env.STATE_FILE || './bot-state.json',
    dryRun: process.env.DRY_RUN === '1',
    saved: null,
  };
  state.saved = loadState(state.stateFile);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300);
  log(`steady-perp-momentum bot start commit8=${commit8} poll=${pollSec}s dry=${state.dryRun}`);

  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
