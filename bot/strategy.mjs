// Quiet Tide Equities — pure strategy math (no I/O, fully deterministic).
//
// Design rationale (scored by annualized MPPM with gamma = 10 over five
// NYSE trading-day splits): at gamma = 10 the variance penalty is roughly
// (gamma/2) * sigma^2, so a steady small gain beats a coin-flip large one.
// The strategy therefore keeps most equity in cash ("ballast"), only holds
// long positions in liquid ETFs whose medium-term trend is positive and
// which are not statistically overextended, sizes each name inversely to
// its recent volatility, caps single-name and gross exposure, and is flat
// before every close so overnight gaps never enter a daily split.

export const UNIVERSE = ['SPY', 'QQQ', 'IWM', 'DIA', 'XLK', 'XLF', 'GLD', 'TLT'];

// Defensive sleeves (gold / long Treasuries) share one combined cap so the
// book cannot quietly become a rates bet.
export const DEFENSIVE = new Set(['GLD', 'TLT']);

export const LIMITS = Object.freeze({
  maxGrossFrac: 0.45, // never more than 45% of equity invested
  maxNameFrac: 0.10, // never more than 10% of equity in one symbol
  maxDefensiveFrac: 0.12, // GLD + TLT combined
  minOrderUsd: 250,
  maxOrdersPerDay: 60,
  dayLossHaltFrac: -0.006, // flatten and stop for the day at -0.6% equity
  dayProfitTightenFrac: 0.006, // halve targets after +0.6% on the day
  nameStopFrac: -0.018, // exit a name down 1.8% from its average cost
  rebalanceBandFrac: 0.008, // ignore deltas below 0.8% of equity
});

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function sma(closes, n) {
  if (!Array.isArray(closes) || closes.length < n) return null;
  return mean(closes.slice(-n));
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

/** Daily log returns of a close series. */
export function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

/**
 * Score one symbol from its daily closes (oldest first, last = latest).
 * Returns { score, vol, trend, momentum, stretch } where score in [0, 1]
 * is the long-only conviction; 0 means "stay in cash for this name".
 *
 * - trend: last close vs 20-day SMA, scaled by volatility (a t-like stat).
 * - momentum: 5-day return, volatility-scaled.
 * - stretch: distance above the 5-day SMA in daily-vol units; beyond
 *   ~2.5 sigma the name is overextended and conviction is cut to zero
 *   (mean-reversion guard: do not chase vertical moves into a gamma=10
 *   variance penalty).
 */
export function scoreSymbol(closes) {
  const empty = { score: 0, vol: null, trend: 0, momentum: 0, stretch: 0 };
  if (!Array.isArray(closes) || closes.length < 25) return empty;
  const last = closes[closes.length - 1];
  // Volatility through yesterday: including today's move would let a
  // vertical spike inflate its own denominator and hide from the
  // overextension guard below.
  const rets = logReturns(closes.slice(-22, -1));
  const vol = stdev(rets);
  if (!(last > 0) || !(vol > 0)) return empty;

  const sma20 = sma(closes, 20);
  const sma5 = sma(closes, 5);
  const trend = Math.log(last / sma20) / (vol * Math.sqrt(20));
  const momentum = Math.log(last / closes[closes.length - 6]) / (vol * Math.sqrt(5));
  const stretch = Math.log(last / sma5) / (vol * Math.sqrt(5));

  if (trend <= 0) return { score: 0, vol, trend, momentum, stretch };
  if (stretch > 2.5) return { score: 0, vol, trend, momentum, stretch };

  // Blend trend and momentum, squash to [0,1]; penalise mild stretch.
  const raw = 0.65 * trend + 0.35 * momentum;
  let score = raw <= 0 ? 0 : raw / (raw + 0.8);
  if (stretch > 1.5) score *= 0.5;
  return { score, vol, trend, momentum, stretch };
}

/**
 * Turn per-symbol scores into target portfolio weights (fractions of
 * equity). Weight is proportional to score / volatility (equal risk
 * contribution), then caps are applied iteratively: single-name,
 * defensive-sleeve, and gross. `scale` lets the caller de-risk intraday
 * (e.g. 0.5 after a strong profit day). Deterministic: symbols are
 * processed in sorted order and no randomness is used anywhere.
 */
export function targetWeights(scored, scale = 1) {
  const names = Object.keys(scored).sort();
  const raw = new Map();
  let total = 0;
  for (const name of names) {
    const s = scored[name];
    const w = s && s.score > 0 && s.vol > 0 ? s.score / s.vol : 0;
    raw.set(name, w);
    total += w;
  }
  const weights = {};
  if (total <= 0) {
    for (const name of names) weights[name] = 0;
    return weights;
  }
  const grossTarget = LIMITS.maxGrossFrac * Math.min(1, Math.max(0, scale));
  for (const name of names) weights[name] = (raw.get(name) / total) * grossTarget;

  // Single-name cap; excess returns to cash (not redistributed, which
  // keeps the book calmer than a fully-invested renormalisation).
  for (const name of names) weights[name] = Math.min(weights[name], LIMITS.maxNameFrac);

  // Defensive sleeve cap, scaled down proportionally.
  const defTotal = names.filter((n) => DEFENSIVE.has(n)).reduce((a, n) => a + weights[n], 0);
  if (defTotal > LIMITS.maxDefensiveFrac) {
    const f = LIMITS.maxDefensiveFrac / defTotal;
    for (const name of names) if (DEFENSIVE.has(name)) weights[name] *= f;
  }

  // Final gross cap (defensive scaling only shrinks, but stay exact).
  const gross = names.reduce((a, n) => a + weights[n], 0);
  if (gross > grossTarget && gross > 0) {
    const f = grossTarget / gross;
    for (const name of names) weights[name] *= f;
  }
  return weights;
}

/**
 * Annualized MPPM (Goetzmann–Ingersoll–Spiegel–Welch) for daily excess
 * splits, matching the competition formula. Used for local reporting and
 * sanity checks only; official scoring is done by the organiser.
 */
export function mppmGamma10(dailyReturns, dailyRiskFree = 0) {
  const gamma = 10;
  const t = dailyReturns.length;
  if (t === 0) return 0;
  let sum = 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100;
    sum += ((1 + r) / (1 + dailyRiskFree)) ** (1 - gamma);
  }
  return (252 / (1 - gamma)) * Math.log(sum / t);
}

/** Decide the intraday phase from minutes since midnight in New York. */
export function sessionPhase(minutesEt, isWeekday) {
  if (!isWeekday) return 'closed';
  if (minutesEt < 9 * 60 + 30) return 'preopen';
  if (minutesEt < 9 * 60 + 45) return 'observe'; // let the opening auction settle
  if (minutesEt < 14 * 60 + 30) return 'trade';
  if (minutesEt < 15 * 60 + 45) return 'hold'; // no new entries late in the day
  if (minutesEt < 16 * 60) return 'flatten';
  return 'closed';
}
