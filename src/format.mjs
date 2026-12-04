// Formatting, Planck conversions, untrusted text sanitization, and deterministic canonical JSON.

export const PLANCK = 10n ** 18n;

/** Convert a decimal FLOP string or number to raw planck BigInt. */
export function toPlanck(decimal) {
  const text = String(decimal).trim();
  const match = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text);
  if (!match || match[1].length > 21) {
    throw new Error('Invalid FLOP decimal amount');
  }
  return BigInt(match[1]) * PLANCK + BigInt((match[2] ?? '').padEnd(18, '0'));
}

/** Format raw planck BigInt as a fixed-digit FLOP decimal string. */
export function formatFlop(planck, digits = 4) {
  const value = BigInt(planck);
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  if (digits === 0) return `${sign}${abs / PLANCK}`;
  const frac = (abs % PLANCK).toString().padStart(18, '0').slice(0, digits);
  return `${sign}${abs / PLANCK}.${frac}`;
}

/** Format a FixedU128 fee multiplier (10^18 = 1.0x) to a human multiplier string. */
export function formatMultiplier(fixedU128, digits = 2) {
  return formatFlop(BigInt(fixedU128), digits);
}

/** Strip ANSI escape sequences and control characters from untrusted external text. */
export function sanitizeText(value, maxLen = 240) {
  if (value === null || value === undefined) return '';
  const text = String(value)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
}

/** Recursively sort object keys and encode BigInts as strings for deterministic output. */
export function canonicalize(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (item !== undefined) {
      out[key] = canonicalize(item);
    }
  }
  return out;
}

/** Serialize any diagnostic payload deterministically. */
export function canonicalJson(value, pretty = true) {
  const normalized = canonicalize(value);
  return pretty ? JSON.stringify(normalized, null, 2) : JSON.stringify(normalized);
}
