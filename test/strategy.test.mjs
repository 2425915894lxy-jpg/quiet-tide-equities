import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreSymbol, targetWeights, mppmGamma10, sessionPhase, LIMITS } from '../bot/strategy.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';

// Deterministic synthetic series: gentle uptrend with small oscillation.
function uptrend(n = 40, drift = 0.0015, amp = 0.004) {
  const out = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    p *= 1 + drift + amp * Math.sin(i * 1.7);
    out.push(p);
  }
  return out;
}

test('uptrend scores positive, downtrend scores zero', () => {
  assert.ok(scoreSymbol(uptrend()).score > 0);
  assert.equal(scoreSymbol(uptrend(40, -0.002)).score, 0);
});

test('vertical overextension is cut by the mean-reversion guard', () => {
  const calm = uptrend(39, 0.0005, 0.002);
  const spiked = [...calm, calm[calm.length - 1] * 1.09];
  assert.equal(scoreSymbol(spiked).score, 0);
});

test('short or flat series score zero', () => {
  assert.equal(scoreSymbol([100, 101]).score, 0);
  assert.equal(scoreSymbol(Array(40).fill(100)).score, 0);
});

test('weights respect name, defensive and gross caps', () => {
  const scored = {
    SPY: { score: 0.9, vol: 0.008 },
    QQQ: { score: 0.9, vol: 0.011 },
    GLD: { score: 0.9, vol: 0.007 },
    TLT: { score: 0.9, vol: 0.006 },
    IWM: { score: 0, vol: 0.012 },
  };
  const w = targetWeights(scored);
  for (const v of Object.values(w)) assert.ok(v <= LIMITS.maxNameFrac + 1e-12);
  assert.ok(w.GLD + w.TLT <= LIMITS.maxDefensiveFrac + 1e-12);
  assert.ok(Object.values(w).reduce((a, b) => a + b, 0) <= LIMITS.maxGrossFrac + 1e-12);
  assert.equal(w.IWM, 0);
});

test('all-zero scores keep the book in cash; scale de-risks', () => {
  const scored = { SPY: { score: 0, vol: 0.01 }, QQQ: { score: 0, vol: 0.01 } };
  assert.deepEqual(targetWeights(scored), { QQQ: 0, SPY: 0 });
  const hot = { SPY: { score: 0.8, vol: 0.01 }, QQQ: { score: 0.8, vol: 0.01 }, DIA: { score: 0.8, vol: 0.01 }, XLK: { score: 0.8, vol: 0.01 }, XLF: { score: 0.8, vol: 0.01 } };
  const full = Object.values(targetWeights(hot)).reduce((a, b) => a + b, 0);
  const half = Object.values(targetWeights(hot, 0.5)).reduce((a, b) => a + b, 0);
  assert.ok(half < full && half <= LIMITS.maxGrossFrac * 0.5 + 1e-12);
});

test('MPPM gamma=10: steady beats coin-flip at equal mean', () => {
  const steady = mppmGamma10([0.002, 0.002, 0.002, 0.002, 0.002]);
  const flip = mppmGamma10([0.022, -0.018, 0.022, -0.018, 0.002]);
  assert.ok(steady > 0);
  assert.ok(steady > flip);
  assert.equal(mppmGamma10([-1, 0, 0, 0, 0]), -100);
  assert.ok(Math.abs(mppmGamma10([0, 0, 0, 0, 0])) < 1e-9);
});

test('session phases follow New York market hours', () => {
  assert.equal(sessionPhase(9 * 60, true), 'preopen');
  assert.equal(sessionPhase(9 * 60 + 35, true), 'observe');
  assert.equal(sessionPhase(10 * 60, true), 'trade');
  assert.equal(sessionPhase(15 * 60, true), 'hold');
  assert.equal(sessionPhase(15 * 60 + 50, true), 'flatten');
  assert.equal(sessionPhase(17 * 60, true), 'closed');
  assert.equal(sessionPhase(10 * 60, false), 'closed');
});

test('bind nonce format and base32 are RFC 4648 lowercase', () => {
  // RFC 4648 test vector: "foobar" -> MZXW6YTBOI====== (unpadded, lower).
  assert.equal(toLowerBase32(Buffer.from('foobar')), 'mzxw6ytboi');
  const nonce = computeBindNonce('predicted-stocks-week-01', 'acct', 'agt_x');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-stocks-week-01', 'acct', 'agt_x'));
  assert.notEqual(nonce, computeBindNonce('predicted-stocks-week-01', 'acct', 'agt_y'));
});
