// Quiet Tide Equities — live paper-trading bot for predicted-stocks-week-01.
//
// Runs on the entrant's own machine (the make.fun sandbox only copies
// PREDICTED.json; it never trades). Trades US-equity paper markets on
// predicted.gg via https://api.predicted.gg. predicted.gg serves no
// quotes by design, so signals come from an external public price feed
// (Yahoo Finance chart API by default; override with PRICE_FEED_URL
// template containing {symbol}, or REFERENCE_PRICES_JSON for testing).
//
// Every race order is tagged client_order_id = mf1.<commit8>.<n> with a
// monotonically increasing counter persisted in the state file, so a
// restart never reuses an id (the venue treats it as an idempotency key).
//
// Environment:
//   CT_API_KEY          predicted.gg agent API key (required, never commit)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL   default https://api.predicted.gg
//   STATE_FILE          default ./quiet-tide-state.json (outside the repo)
//   POLL_SEC            default 300
//   DRY_RUN=1           log intended orders, send nothing
//   ONCE=1              run one cycle and exit
//   FORCE_PHASE         override session phase (testing only)
//   REFERENCE_PRICES_JSON  {"SPY":{"closes":[...],"last":123.4},...} (testing)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UNIVERSE, LIMITS, scoreSymbol, targetWeights, sessionPhase } from './strategy.mjs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY_RUN = process.env.DRY_RUN === '1';

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

async function apiJson(apiKey, path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// ---- external prices -------------------------------------------------------

async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((x) => Number.isFinite(x) && x > 0);
  const last = Number(result?.meta?.regularMarketPrice);
  if (closes.length < 25 || !(last > 0)) throw new Error(`price feed thin data for ${symbol}`);
  // Replace/append today's close with the live price for signal freshness.
  const series = [...closes.slice(0, -1), last];
  return { closes: series, last };
}

async function fetchPrices() {
  if (process.env.REFERENCE_PRICES_JSON) {
    return JSON.parse(process.env.REFERENCE_PRICES_JSON);
  }
  const out = {};
  for (const symbol of UNIVERSE) {
    try {
      out[symbol] = await fetchYahoo(symbol);
    } catch (err) {
      log('price_error', { symbol, message: err.message });
    }
  }
  return out;
}

// ---- clock (America/New_York) ----------------------------------------------

export function newYorkClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes,
    isWeekday: !['Sat', 'Sun'].includes(weekday),
  };
}

// ---- state -----------------------------------------------------------------

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: 0, dayKey: null, dayStartEquity: null, ordersToday: 0, haltedDay: null, acceptedRaceOrders: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---- orders ----------------------------------------------------------------

async function placeOrder(ctx, order) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', ...order };
  if (DRY_RUN) {
    log('dry_run_order', body);
    ctx.state.ordersToday += 1;
    return { dryRun: true };
  }
  const accepted = await apiJson(ctx.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  ctx.state.ordersToday += 1;
  ctx.state.acceptedRaceOrders += 1;
  log('order_accepted', {
    client_order_id: clientOrderId,
    symbol: body.symbol, side: body.side,
    notional: body.notional ?? null, qty: body.qty ?? null,
    order_id: accepted?.receipt?.order_id ?? accepted?.order?.id ?? null,
    status: accepted?.order?.status ?? null,
  });
  return accepted;
}

async function flattenAll(ctx, positions, reason) {
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    if (!(pos.qty > 0)) continue;
    if (ctx.state.ordersToday >= LIMITS.maxOrdersPerDay) break;
    try {
      // Send the exact quantity string the venue reported for a clean close.
      await placeOrder(ctx, { symbol, side: 'sell', type: 'market', qty: pos.qtyRaw });
      log('flatten', { symbol, reason });
    } catch (err) {
      log('flatten_error', { symbol, message: err.message });
    }
  }
}

// ---- one cycle ---------------------------------------------------------------

async function cycle(ctx) {
  const clock = newYorkClock();
  const phase = process.env.FORCE_PHASE || sessionPhase(clock.minutes, clock.isWeekday);

  const [account, posList] = await Promise.all([
    apiJson(ctx.apiKey, '/v1/account'),
    apiJson(ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('Account equity unavailable or non-positive');

  if (ctx.state.dayKey !== clock.dateKey) {
    ctx.state.dayKey = clock.dateKey;
    ctx.state.dayStartEquity = equity;
    ctx.state.ordersToday = 0;
    log('new_day', { dateKey: clock.dateKey, equity });
  }
  const dayPnlFrac = ctx.state.dayStartEquity > 0 ? equity / ctx.state.dayStartEquity - 1 : 0;

  const positions = new Map();
  for (const p of posList.items ?? []) {
    if (p.asset_class !== 'stock') continue;
    positions.set(String(p.symbol), {
      qty: Number(p.qty),
      qtyRaw: String(p.qty),
      avgCost: Number(p.avg_cost),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }

  log('cycle', {
    phase, equity, dayPnlFrac: Number(dayPnlFrac.toFixed(6)),
    positions: [...positions.keys()], ordersToday: ctx.state.ordersToday,
  });

  if (phase === 'closed' || phase === 'preopen' || phase === 'observe') return;

  // Portfolio-level loss halt: protect the daily split, stop for the day.
  if (dayPnlFrac <= LIMITS.dayLossHaltFrac && ctx.state.haltedDay !== clock.dateKey) {
    ctx.state.haltedDay = clock.dateKey;
    log('day_loss_halt', { dayPnlFrac });
    await flattenAll(ctx, positions, 'day_loss_halt');
    return;
  }
  if (ctx.state.haltedDay === clock.dateKey) return;

  if (phase === 'flatten') {
    await flattenAll(ctx, positions, 'session_close');
    return;
  }

  const prices = await fetchPrices();
  const scored = {};
  for (const symbol of UNIVERSE) {
    scored[symbol] = prices[symbol] ? scoreSymbol(prices[symbol].closes) : { score: 0, vol: null };
  }
  const scale = dayPnlFrac >= LIMITS.dayProfitTightenFrac ? 0.5 : 1;
  const weights = targetWeights(scored, scale);
  log('targets', { scale, weights, scores: Object.fromEntries(UNIVERSE.map((s) => [s, Number((scored[s].score ?? 0).toFixed(3))])) });

  // Per-name stop-loss exits first (sell by exact qty, no price needed).
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    const mark = pos.mark ?? prices[symbol]?.last ?? null;
    if (pos.qty > 0 && mark && pos.avgCost > 0 && mark / pos.avgCost - 1 <= LIMITS.nameStopFrac) {
      try {
        await placeOrder(ctx, { symbol, side: 'sell', type: 'market', qty: pos.qtyRaw });
        log('name_stop', { symbol, mark, avgCost: pos.avgCost });
        positions.delete(symbol);
      } catch (err) {
        log('name_stop_error', { symbol, message: err.message });
      }
    }
  }

  if (phase !== 'trade') return; // 'hold': stops only, no new entries

  // Activity floor: the race needs >= 10 window fills and >= 80% tagged
  // orders. If signals keep us in cash all day, take a small basket in the
  // three least-bad trend names late morning so fills still accrue; the
  // session-close flatten sells them again. Sized at 3% each, well inside
  // every cap, and only when we hold nothing.
  const heldValue = [...positions.entries()].reduce(
    (a, [s, p]) => a + Math.max(0, p.qty) * (p.mark ?? prices[s]?.last ?? 0), 0);
  const grossTarget = Object.values(weights).reduce((a, w) => a + w, 0);
  if (grossTarget === 0 && heldValue === 0 && clock.minutes >= 11 * 60 && ctx.state.ordersToday === 0) {
    const ranked = UNIVERSE
      .filter((s) => prices[s])
      .sort((a, b) => (scored[b].trend ?? -9) - (scored[a].trend ?? -9))
      .slice(0, 3);
    for (const symbol of ranked) weights[symbol] = 0.03;
    log('activity_basket', { symbols: ranked });
  }

  for (const symbol of [...UNIVERSE].sort()) {
    if (ctx.state.ordersToday >= LIMITS.maxOrdersPerDay) break;
    const price = prices[symbol]?.last ?? positions.get(symbol)?.mark ?? null;
    if (!price) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyRaw: '0' };
    const currentValue = Math.max(0, pos.qty) * price;
    const targetValue = (weights[symbol] ?? 0) * equity;
    const delta = targetValue - currentValue;
    if (Math.abs(delta) < Math.max(LIMITS.minOrderUsd, LIMITS.rebalanceBandFrac * equity)) continue;
    try {
      if (delta > 0) {
        await placeOrder(ctx, { symbol, side: 'buy', type: 'market', notional: delta.toFixed(2) });
      } else if (pos.qty > 0) {
        const sellValue = Math.min(currentValue, -delta);
        if (sellValue >= currentValue * 0.98) {
          await placeOrder(ctx, { symbol, side: 'sell', type: 'market', qty: pos.qtyRaw });
        } else {
          await placeOrder(ctx, { symbol, side: 'sell', type: 'market', qty: (sellValue / price).toFixed(6) });
        }
      }
    } catch (err) {
      // A refused order (volume cap, session closed, ...) must not kill
      // the loop; the next cycle re-evaluates from fresh account state.
      log('order_error', { symbol, message: err.message });
    }
  }
}

async function main() {
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const statePath = resolve(process.env.STATE_FILE || './quiet-tide-state.json');
  const pollSec = Math.max(30, Number(process.env.POLL_SEC ?? '300'));
  const ctx = { apiKey, commit8, state: loadState(statePath) };
  log('start', { commit8, pollSec, dryRun: DRY_RUN, universe: UNIVERSE });
  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      log('cycle_error', { message: err.message });
    }
    saveState(statePath, ctx.state);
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
