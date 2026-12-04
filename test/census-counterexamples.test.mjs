// Why v0.5.0 removed the escrow extrapolation. These tests reproduce the independent review's two
// counterexamples against a frozen copy of the v0.4.1 estimator (it no longer ships), using the census
// walk that still ships. They document the failure; they do not test any shipped estimator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { enumerateFromOffset } from '../src/chain.mjs';

const TWO_128 = 1n << 128n;
const FLOP = 10n ** 18n;

// --- frozen v0.4.1 estimator (src/census-stats.mjs at tag v0.4.1), reduced to what the cases need ---
function isqrt(value) {
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  for (;;) { const y = (x + value / x) >> 1n; if (y >= x) return x; x = y; }
}
const divRound = (num, den) => (num + den / 2n) / den;
const scale = (value, [num, den]) => divRound(value * num, den);
function skewness(values) {
  const n = values.length;
  if (n < 3) return null;
  const max = values.reduce((a, b) => a > b ? a : b, 0n);
  if (max === 0n || values.every(value => value === values[0])) return 0;
  const xs = values.map(value => Number((value * 1_000_000_000_000n) / max) / 1e12);
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let m2 = 0; let m3 = 0;
  for (const x of xs) { const d = x - mean; m2 += d * d; m3 += d * d * d; }
  m2 /= n; m3 /= n;
  return m2 > 0 ? m3 / m2 ** 1.5 : 0;
}
function v041EstimateTotal(values, threshold) {
  const n = values.length;
  const observed = values.reduce((a, b) => a + b, 0n);
  const nonzero = values.filter(value => value !== 0n).length;
  const sumSq = values.reduce((a, b) => a + b * b, 0n);
  const estimate = divRound(observed * TWO_128, threshold);
  const standardError = isqrt(divRound(sumSq * TWO_128 * (TWO_128 - threshold), threshold * threshold));
  const atLeastObserved = value => value < observed ? observed : value;
  const lower95 = atLeastObserved(estimate - scale(standardError, [1645n, 1000n]));
  const g1 = skewness(values);
  let interval95 = null;
  if (nonzero >= 30 && g1 !== null && n > 25 * g1 * g1) {
    const half = scale(standardError, [196n, 100n]);
    interval95 = { low: atLeastObserved(estimate - half), high: estimate + half };
  }
  return { observed, estimate, lower95, interval95 };
}
// ------------------------------------------------------------------------------------------------------

test('review counterexample A: a rotated contiguous scan of a fixed population misses the nominal coverage', async () => {
  // 1,000 evenly spaced keys, 1 FLOP on indices 0-499, 100 adjacent records read from each gap midpoint.
  const N = 1000;
  const keyHash = i => (BigInt(i) * TWO_128) / BigInt(N);
  const prefix = '0x' + '0c'.repeat(32);
  const keys = Array.from({ length: N }, (_, i) => ({ i, key: prefix + keyHash(i).toString(16).padStart(32, '0') + 'ab' }));
  const page = async (start, size) => keys.filter(row => row.key > start).slice(0, size);
  const truth = 500n * FLOP;
  let lowerCovered = 0; let issued = 0; let covering = 0; let noPositive = 0;
  for (let j = 0; j < N; j++) {
    const offset = keyHash(j) + TWO_128 / BigInt(N) / 2n;
    const walk = await enumerateFromOffset({ page, prefixHex: prefix, offset, maxRecords: 100, pageSize: 250 });
    const values = walk.records.map(row => row.i < 500 ? FLOP : 0n);
    const e = v041EstimateTotal(values, walk.threshold);
    if (e.lower95 <= truth) lowerCovered += 1;
    if (e.interval95) { issued += 1; if (e.interval95.low <= truth && truth <= e.interval95.high) covering += 1; }
    if (!values.some(value => value > 0n)) noPositive += 1;
  }
  // Exactly the review's figures: 525/1,000 lower-bound coverage, 54/513 covering intervals, 401 empty scans.
  assert.deepEqual({ lowerCovered, issued, covering, noPositive }, { lowerCovered: 525, issued: 513, covering: 54, noPositive: 401 });
});

test('review counterexample B: the Cochran gate issues intervals exactly when the extreme value was missed', () => {
  // 999 records of 1 FLOP and one of 1,000,000 FLOP; 100 drawn by fresh ranks per trial (32-bit LCG, seed 98041).
  const N = 1000; const n = 100; const trials = 1000;
  const values = Array.from({ length: N }, (_, i) => i === N - 1 ? 1_000_000n * FLOP : FLOP);
  const truth = values.reduce((a, b) => a + b, 0n);
  let state = 98041;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  let issued = 0; let covering = 0; let lowerCovered = 0;
  for (let t = 0; t < trials; t++) {
    const ranked = values.map((v, i) => ({ v, r: (BigInt(next()) << 96n) + BigInt(i) }))
      .sort((a, b) => a.r < b.r ? -1 : a.r > b.r ? 1 : 0);
    const e = v041EstimateTotal(ranked.slice(0, n).map(x => x.v), ranked[n].r);
    if (e.lower95 <= truth) lowerCovered += 1;
    if (e.interval95) { issued += 1; if (e.interval95.low <= truth && truth <= e.interval95.high) covering += 1; }
  }
  // The review reports 899 issued; this rank mapping issues 897. Either way, none covers the total.
  assert.equal(issued, 897);
  assert.equal(covering, 0);
  assert.equal(lowerCovered, trials);
});
