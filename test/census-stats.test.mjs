import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTotal, isqrt, displayFlop, roundToError, TWO_128, presentEstimate } from '../src/census-stats.mjs';

// mulberry32: a small seeded generator, so the simulations are reproducible.
function generator(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const FLOP = 10n ** 18n;
const toRank = u => BigInt(Math.floor(u * 2 ** 52)) << 76n;

/** Draw a population, then repeatedly take a bottom-n sample by fresh uniform ranks. */
function simulate({ N, n, reps, draw, seed }) {
  const rnd = generator(seed);
  const population = Array.from({ length: N }, () => draw(rnd));
  const total = population.reduce((a, b) => a + b, 0n);
  const out = { total, rc: [], naiveCount: [], variance: [], lowerCovered: 0, intervals: 0, intervalCovered: 0 };
  for (let r = 0; r < reps; r++) {
    const ranked = population.map(value => [toRank(rnd()), value]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const sample = ranked.slice(0, n).map(row => row[1]);
    const result = estimateTotal(sample, ranked[n][0]);
    out.rc.push(result.estimate);
    out.variance.push(result.standardError * result.standardError);
    out.naiveCount.push(Number(BigInt(n) * TWO_128 / ranked[n - 1][0]));
    if (result.lower95 <= total) out.lowerCovered += 1;
    if (result.interval95) {
      out.intervals += 1;
      if (result.interval95.low <= total && total <= result.interval95.high) out.intervalCovered += 1;
    }
  }
  return out;
}
const mean = values => values.reduce((a, b) => a + Number(b), 0) / values.length;
const pareto = alpha => rnd => BigInt(Math.floor(Number(FLOP) * Math.pow(1 - rnd(), -1 / alpha)));

test('the rank-conditioning estimator is unbiased; dividing by the n-th rank overstates by n/(n-1)', () => {
  const N = 1500;
  const n = 20;
  const sim = simulate({ N, n, reps: 6000, seed: 7, draw: () => 1n });
  assert.ok(Math.abs(mean(sim.rc) / N - 1) < 0.01, `rank-conditioning bias ${mean(sim.rc) / N - 1}`);
  const naiveBias = mean(sim.naiveCount) / N - 1;
  assert.ok(Math.abs(naiveBias - 1 / (n - 1)) < 0.012, `naive bias ${naiveBias}`);
});

test('the variance estimate matches the empirical variance of the estimator', () => {
  const sim = simulate({ N: 1500, n: 150, reps: 3000, seed: 11, draw: pareto(3) });
  const m = mean(sim.rc);
  const empirical = sim.rc.reduce((a, b) => a + (Number(b) - m) ** 2, 0) / sim.rc.length;
  const ratio = mean(sim.variance) / empirical;
  assert.ok(ratio > 0.85 && ratio < 1.15, `variance ratio ${ratio}`);
  assert.ok(Math.abs(m / Number(sim.total) - 1) < 0.02);
});

test('the one-sided lower bound holds for heavy tails; two-sided intervals are withheld there', () => {
  for (const [alpha, seed] of [[1.1, 3], [1.5, 5], [3, 9]]) {
    const sim = simulate({ N: 1500, n: 150, reps: 1500, seed, draw: pareto(alpha) });
    const coverage = sim.lowerCovered / 1500;
    assert.ok(coverage >= 0.93, `alpha ${alpha}: lower-bound coverage ${coverage}`);
    if (alpha < 2) assert.ok(sim.intervals / 1500 < 0.1, `alpha ${alpha}: intervals shown ${sim.intervals}`);
    if (sim.intervals > 200) assert.ok(sim.intervalCovered / sim.intervals > 0.9, `alpha ${alpha}: interval coverage`);
  }
});

test('complete censuses are exact and zero observations give only a count bound', () => {
  const exact = estimateTotal([3n, 0n, 5n], null);
  assert.deepEqual([exact.estimate, exact.standardError, exact.basis], [8n, 0n, 'complete_census']);
  const none = estimateTotal(Array(100).fill(0n), TWO_128 / 4n);
  assert.deepEqual([none.estimate, none.standardError, none.lower95, none.interval95], [0n, 0n, 0n, null]);
  assert.equal(none.intervalBasis, 'no_nonzero_observation');
  // (1 - 1/4)^k < 0.05 first holds at k = 11.
  assert.equal(none.zeroObservationUpper95Count, 11);
  assert.throws(() => estimateTotal([1n], 0n));
});

test('integer arithmetic is exact and displays carry no spurious precision', () => {
  assert.equal(isqrt(10n ** 40n), 10n ** 20n);
  assert.equal(isqrt(10n ** 40n - 1n), 10n ** 20n - 1n);
  assert.equal(isqrt(2n), 1n);
  // A sum beyond 2^53 planck keeps every digit.
  const big = 123_456_789_012_345_678_901n;
  assert.equal(estimateTotal([big], TWO_128 / 2n).estimate, 2n * big);
  assert.equal(roundToError(1_234_567n, 4_321n), 1_234_600n);
  assert.equal(displayFlop(12_345_678n * 10n ** 13n, 2_300n * 10n ** 15n), '123.5');
  assert.equal(displayFlop(5n * FLOP), '5');
  const shown = presentEstimate(estimateTotal(Array(400).fill(1n), TWO_128 / 10n), { unit: 'count' });
  assert.equal(shown.estimateRaw, '4000');
  assert.equal(shown.display.estimate, 4000);
  assert.equal(shown.display.standardError, 190);
  assert.equal(shown.diagnostics.skewness, 0);
  // Skewness is scale-free: planck-sized and FLOP-sized values give the same diagnostic.
  const tiny = estimateTotal([1n, 1n, 1n, 9n, 1n, 1n], TWO_128 / 2n).diagnostics.skewness;
  const large = estimateTotal([1n, 1n, 1n, 9n, 1n, 1n].map(v => v * FLOP), TWO_128 / 2n).diagnostics.skewness;
  assert.equal(tiny, large);
  assert.ok(tiny > 1.5);
});
