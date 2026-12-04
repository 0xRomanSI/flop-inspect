// Estimators for a partial ComputeChannel census read in hashed-key order.
//
// Sampling design. Records are visited in order of rank r = (H - s) mod 2^128, where H is the
// Blake2_128 hash in each storage key and s is an offset derived from the census block hash. The
// census reads the n records of smallest rank and then the (n+1)-th key. Its rank, as a fraction
// tau = r_(n+1) / 2^128 of the key space, is the threshold of a bottom-k sample with k = n + 1.
//
// Estimator. Conditioned on every other record's rank, a record is in the sample exactly when its own
// rank falls below tau, so its inclusion probability is tau (rank conditioning; Cohen and Kaplan,
// "Summarizing data using bottom-k sketches", PODC 2007). The Horvitz-Thompson total sum(y) / tau is
// unbiased for any fixed population, and sum(y^2) (1 - tau) / tau^2 is an unbiased estimate of its
// variance (the rank-conditioned adjusted weights have zero covariance). The v0.4.0 estimator divided
// by the rank of the n-th record instead, which overstates counts by the factor n / (n - 1).
//
// Intervals. Escrow values are heavy-tailed, so a normal two-sided interval can undercover badly.
// The one-sided lower bound max(observed, estimate - 1.645 SE) is reported for every quantity; a
// two-sided 95% interval only when Cochran's rule (n > 25 G1^2, G1 the sample skewness of the
// zero-filled variable) holds and at least MIN_NONZERO sampled records contribute. Simulations in
// test/census-stats.test.mjs check these properties. No interval protects against a large mass in
// records the sample never saw.
//
// Integer precision. Totals, estimates and standard errors are exact BigInt planck values. Only the
// skewness and the diagnostic shares use floating point.

export const TWO_128 = 1n << 128n;
const Z_ONE_SIDED_95 = [1645n, 1000n];
const Z_TWO_SIDED_95 = [196n, 100n];
export const MIN_NONZERO = 30;

/** Floor of the square root of a non-negative BigInt. */
export function isqrt(value) {
  if (value < 0n) throw new RangeError('isqrt of a negative value');
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  for (;;) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

const divRound = (num, den) => (num + den / 2n) / den;
const scale = (value, [num, den]) => divRound(value * num, den);

/** Fraction of the key space a threshold rank covers, for display only. */
export function keySpaceFraction(threshold) {
  return threshold === null ? 1 : Number((threshold * 1_000_000_000_000n) / TWO_128) / 1e12;
}

function skewness(values) {
  const n = values.length;
  if (n < 3) return null;
  // Scale to the largest value so tiny planck magnitudes cannot underflow the moments.
  const max = values.reduce((a, b) => a > b ? a : b, 0n);
  if (max === 0n || values.every(value => value === values[0])) return 0;
  const xs = values.map(value => Number((value * 1_000_000_000_000n) / max) / 1e12);
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let m2 = 0;
  let m3 = 0;
  for (const x of xs) { const d = x - mean; m2 += d * d; m3 += d * d * d; }
  m2 /= n; m3 /= n;
  return m2 > 0 ? m3 / m2 ** 1.5 : 0;
}

/**
 * Estimate a population total from one value per sampled record (zero for records outside the
 * quantity). `threshold` is the rank of the (n+1)-th key, or null for a complete census.
 */
export function estimateTotal(values, threshold) {
  const n = values.length;
  const observed = values.reduce((a, b) => a + b, 0n);
  const nonzero = values.filter(value => value !== 0n).length;
  if (threshold === null) {
    return { basis: 'complete_census', observed, estimate: observed, standardError: 0n, lower95: observed,
      interval95: { low: observed, high: observed }, intervalBasis: 'exact', nonzero, sampleSize: n };
  }
  if (threshold <= 0n || threshold > TWO_128) throw new RangeError('Census threshold outside the key space');
  const sumSq = values.reduce((a, b) => a + b * b, 0n);
  const estimate = divRound(observed * TWO_128, threshold);
  const variance = divRound(sumSq * TWO_128 * (TWO_128 - threshold), threshold * threshold);
  const standardError = isqrt(variance);
  const atLeastObserved = value => value < observed ? observed : value;
  const lower95 = atLeastObserved(estimate - scale(standardError, Z_ONE_SIDED_95));
  const g1 = skewness(values);
  const cochranRequired = g1 === null ? null : 25 * g1 * g1;
  const cochranAdequate = cochranRequired !== null && n > cochranRequired;
  let interval95 = null;
  let intervalBasis = 'normal_approximation';
  if (!nonzero) intervalBasis = 'no_nonzero_observation';
  else if (nonzero < MIN_NONZERO) intervalBasis = 'too_few_nonzero_observations';
  else if (!cochranAdequate) intervalBasis = 'heavy_tail_cochran_rule';
  else {
    const half = scale(standardError, Z_TWO_SIDED_95);
    interval95 = { low: atLeastObserved(estimate - half), high: estimate + half };
  }
  const largest = values.reduce((a, b) => a > b ? a : b, 0n);
  return {
    basis: 'bottom_k_rank_conditioning', observed, estimate, standardError, lower95, interval95, intervalBasis,
    nonzero, sampleSize: n,
    diagnostics: {
      skewness: g1 === null ? null : Number(g1.toPrecision(4)),
      cochranRequiredSampleSize: cochranRequired === null ? null : Math.ceil(cochranRequired),
      effectiveSampleSize: sumSq === 0n ? 0 : Number(((observed * observed * 1000n) / sumSq)) / 1000,
      largestValueShare: observed === 0n ? null : Number((largest * 1_000_000n) / observed) / 1e6,
    },
    // With no sampled record in the class, a count above this would leave all of them unsampled with
    // probability below 5% (each record is included with probability tau).
    zeroObservationUpper95Count: nonzero ? null
      : Math.ceil(Math.log(0.05) / Math.log1p(-keySpaceFraction(threshold))),
  };
}

/** Round a raw value to the second significant digit of its standard error. */
export function roundToError(value, standardError) {
  if (standardError === 0n) return value;
  const digits = standardError.toString().length;
  const unit = 10n ** BigInt(Math.max(0, digits - 2));
  return divRound(value, unit) * unit;
}

/** FLOP decimal without trailing zeros, rounded to the precision the standard error supports. */
export function displayFlop(value, standardError = 0n, maxDigits = 6) {
  const rounded = roundToError(value, standardError);
  const PLANCK = 10n ** 18n;
  const whole = rounded / PLANCK;
  const frac = (rounded % PLANCK).toString().padStart(18, '0').slice(0, maxDigits).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Shape one estimate for a report: raw strings plus a display rounded to its precision. */
export function presentEstimate(result, { unit = 'planck' } = {}) {
  const raw = value => value === null ? null : value.toString();
  const show = value => unit === 'count' ? Number(roundToError(value, result.standardError))
    : displayFlop(value, result.standardError);
  return {
    basis: result.basis, sampledNonzero: result.nonzero, sampleSize: result.sampleSize,
    observedRaw: raw(result.observed), estimateRaw: raw(result.estimate), standardErrorRaw: raw(result.standardError),
    lower95OneSidedRaw: raw(result.lower95),
    interval95Raw: result.interval95 ? { low: raw(result.interval95.low), high: raw(result.interval95.high) } : null,
    intervalBasis: result.intervalBasis,
    display: {
      estimate: show(result.estimate),
      standardError: unit === 'count' ? Number(roundToError(result.standardError, result.standardError))
        : displayFlop(result.standardError, result.standardError),
      lower95OneSided: show(result.lower95),
      interval95: result.interval95 ? [show(result.interval95.low), show(result.interval95.high)] : null,
    },
    ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
    ...(result.zeroObservationUpper95Count !== undefined && result.zeroObservationUpper95Count !== null
      ? { zeroObservationUpper95Count: result.zeroObservationUpper95Count } : {}),
  };
}
