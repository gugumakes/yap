import { t } from '../i18n';
/**
 * Pure BigInt ExactDecimal arithmetic for the frontend.
 *
 * Architectural Invariant (§1.1 & §3.1):
 * - ZERO JavaScript floating-point arithmetic (`parseFloat`, `Number` math) is ever
 *   performed on ledger amounts.
 * - Enforces exact Rust `ExactDecimal` signed 128-bit bounds:
 *   `mantissa ∈ [-2^127, 2^127 - 1]`, `scale ∈ 0..=18`, zero silent rounding.
 * - Ledger-layer operations are strictly limited to exact addition, subtraction,
 *   negation, zero check, and semantic numeric comparison.
 * - Display-only helpers (FX valuation, base-currency display rounding & read-only
 *   reference ratio) use scaled BigInt with banker's rounding (half-to-even).
 */

export type WireDecimal = string;

export interface ExactDecimal {
  readonly mantissa: bigint;
  readonly scale: number; // integer in 0..=18
}

export const MAX_SCALE = 18;
export const MAX_CURRENCY_CODE_LEN = 24;
export const I128_MIN: bigint = -(1n << 127n);
export const I128_MAX: bigint = (1n << 127n) - 1n;

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const CURRENCY_CODE_RE = /^[A-Z]{1,24}$/;

/**
 * Mirrors Rust `ledger_core::model::is_valid_currency_code`:
 * Currency codes must contain only uppercase ASCII English letters `[A-Z]` (1..=24 chars).
 */
export function isValidCurrencyCode(code: string): boolean {
  return CURRENCY_CODE_RE.test(code);
}
const POW10: readonly bigint[] = Array.from({ length: MAX_SCALE + 1 }, (_, i) => 10n ** BigInt(i));

export const ZERO_DECIMAL: ExactDecimal = Object.freeze({ mantissa: 0n, scale: 0 });

export class DecimalOverflowError extends Error {
  readonly code = 'ArithmeticOverflow' as const;

  constructor(message = 'ExactDecimal arithmetic overflow (exceeds signed 128-bit bounds)') {
    super(message);
    this.name = 'DecimalOverflowError';
  }
}

export type ParseDecimalResult =
  | { ok: true; value: ExactDecimal }
  | { ok: false; code: 'syntax' | 'scale' | 'overflow'; message: string };

export interface ParsedPostingAmount {
  readonly terms: readonly ExactDecimal[];
  readonly sum: ExactDecimal;
  readonly canonical: WireDecimal;
}

export type ParsePostingAmountResult =
  | { ok: true; value: ParsedPostingAmount }
  | { ok: false; code: 'syntax' | 'scale' | 'overflow'; message: string };

export function pow10(n: number): bigint {
  if (n >= 0 && n <= MAX_SCALE) {
    return POW10[n]!;
  }
  return 10n ** BigInt(n);
}

export function isWithinI128(mantissa: bigint): boolean {
  return mantissa >= I128_MIN && mantissa <= I128_MAX;
}

function assertI128(mantissa: bigint, context?: string): bigint {
  if (!isWithinI128(mantissa)) {
    throw new DecimalOverflowError(
      context
        ? `ArithmeticOverflow in ${context}: value exceeds signed 128-bit range`
        : 'ArithmeticOverflow: value exceeds signed 128-bit range',
    );
  }
  return mantissa;
}

/**
 * Parses a WireDecimal string with structured diagnostics (syntax / scale / overflow).
 */
export function parseExactDecimalResult(raw: string): ParseDecimalResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: 'syntax', message: t('Amount is empty.') };
  }
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) {
    return { ok: false, code: 'syntax', message: t('Invalid decimal syntax "{0}".', raw) };
  }

  const signStr = match[1] ?? '';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';

  if (fracPart.length > MAX_SCALE) {
    return {
      ok: false,
      code: 'scale',
      message: t(
        'Scale {0} exceeds maximum supported {1} decimal places.',
        fracPart.length,
        MAX_SCALE,
      ),
    };
  }

  const scale = fracPart.length;
  const digits = `${intPart}${fracPart}`;
  let mantissa = BigInt(digits);
  if (signStr === '-' && mantissa !== 0n) {
    mantissa = -mantissa;
  }

  if (!isWithinI128(mantissa)) {
    return {
      ok: false,
      code: 'overflow',
      message: t('ArithmeticOverflow: "{0}" exceeds signed 128-bit ExactDecimal bounds.', raw),
    };
  }

  return { ok: true, value: { mantissa, scale } };
}

/**
 * Parses a WireDecimal string into an ExactDecimal.
 * Returns null if invalid syntax, scale > 18, or outside signed 128-bit bounds.
 */
export function parseExactDecimal(raw: string): ExactDecimal | null {
  const res = parseExactDecimalResult(raw);
  return res.ok ? res.value : null;
}

function parseUnsignedDecimalWithSign(
  negative: boolean,
  unsigned: string,
  fullInput: string,
): ParseDecimalResult {
  if (!unsigned) {
    return {
      ok: false,
      code: 'syntax',
      message: t('Invalid posting amount syntax "{0}".', fullInput),
    };
  }

  let seenDot = false;
  let intDigits = '';
  let fracDigits = '';

  for (let i = 0; i < unsigned.length; i++) {
    const ch = unsigned[i]!;
    if (ch >= '0' && ch <= '9') {
      if (seenDot) {
        fracDigits += ch;
        if (fracDigits.length > MAX_SCALE) {
          return {
            ok: false,
            code: 'scale',
            message: t(
              'Scale {0} exceeds maximum supported {1} decimal places.',
              fracDigits.length,
              MAX_SCALE,
            ),
          };
        }
      } else {
        intDigits += ch;
      }
    } else if (ch === '.') {
      if (seenDot) {
        return {
          ok: false,
          code: 'syntax',
          message: t('Invalid posting amount syntax "{0}".', fullInput),
        };
      }
      seenDot = true;
    } else {
      return {
        ok: false,
        code: 'syntax',
        message: t('Invalid posting amount syntax "{0}".', fullInput),
      };
    }
  }

  if ((intDigits.length === 0 && fracDigits.length === 0) || (seenDot && fracDigits.length === 0)) {
    return {
      ok: false,
      code: 'syntax',
      message: t('Invalid posting amount syntax "{0}".', fullInput),
    };
  }

  const digits = `${intDigits || '0'}${fracDigits}`;
  let mantissa = BigInt(digits);
  if (negative && mantissa !== 0n) {
    mantissa = -mantissa;
  }

  if (!isWithinI128(mantissa)) {
    return {
      ok: false,
      code: 'overflow',
      message: t(
        'ArithmeticOverflow: "{0}" exceeds signed 128-bit ExactDecimal bounds.',
        fullInput,
      ),
    };
  }

  return { ok: true, value: { mantissa, scale: fracDigits.length } };
}

function formatUnsignedAbsExact(val: ExactDecimal): string {
  const abs = val.mantissa < 0n ? -val.mantissa : val.mantissa;
  if (val.scale === 0) {
    return abs.toString();
  }
  const raw = abs.toString().padStart(val.scale + 1, '0');
  const splitIdx = raw.length - val.scale;
  return `${raw.slice(0, splitIdx)}.${raw.slice(splitIdx)}`;
}

/**
 * Formats signed ExactDecimal posting terms to the exact canonical expression string
 * matching Rust `ledger_core::PostingAmount::Display` (e.g. `"22.3 + 22.4"`, `"100 - 12.50"`).
 */
export function formatPostingAmountTerms(terms: readonly ExactDecimal[]): WireDecimal {
  if (terms.length === 0) return '0';
  let out = formatExactDecimal(terms[0]!);
  for (let i = 1; i < terms.length; i++) {
    const term = terms[i]!;
    if (term.mantissa < 0n) {
      out += ` - ${formatUnsignedAbsExact(term)}`;
    } else {
      out += ` + ${formatExactDecimal(term)}`;
    }
  }
  return out;
}

/**
 * Parses a posting amount string (single exact decimal or `+` / `-` expression of exact decimals),
 * mirroring Rust `ledger_core::PostingAmount::parse` 1-to-1 with pure BigInt i128 bounds.
 */
export function parsePostingAmountResult(raw: string): ParsePostingAmountResult {
  const len = raw.length;
  let idx = 0;

  const skipHws = () => {
    while (idx < len && (raw[idx] === ' ' || raw[idx] === '\t')) {
      idx++;
    }
  };

  skipHws();
  if (idx >= len) {
    return { ok: false, code: 'syntax', message: t('Amount is empty.') };
  }

  const terms: ExactDecimal[] = [];

  while (idx < len) {
    let negative = false;
    if (terms.length === 0) {
      if (raw[idx] === '-') {
        negative = true;
        idx++;
        skipHws();
      } else if (raw[idx] === '+') {
        idx++;
        skipHws();
      }
    } else if (raw[idx] === '+') {
      idx++;
      skipHws();
    } else if (raw[idx] === '-') {
      negative = true;
      idx++;
      skipHws();
    } else {
      return { ok: false, code: 'syntax', message: t('Invalid posting amount syntax "{0}".', raw) };
    }

    if (idx >= len || !((raw[idx]! >= '0' && raw[idx]! <= '9') || raw[idx] === '.')) {
      return { ok: false, code: 'syntax', message: t('Invalid posting amount syntax "{0}".', raw) };
    }

    const start = idx;
    while (idx < len && ((raw[idx]! >= '0' && raw[idx]! <= '9') || raw[idx] === '.')) {
      idx++;
    }
    const token = raw.slice(start, idx);
    const termRes = parseUnsignedDecimalWithSign(negative, token, raw);
    if (!termRes.ok) {
      return termRes;
    }
    terms.push(termRes.value);

    skipHws();
  }

  if (terms.length === 0) {
    return { ok: false, code: 'syntax', message: t('Amount is empty.') };
  }

  let sum = terms[0]!;
  for (let i = 1; i < terms.length; i++) {
    try {
      sum = addExact(sum, terms[i]!);
    } catch (err) {
      if (err instanceof DecimalOverflowError) {
        return { ok: false, code: 'overflow', message: err.message };
      }
      throw err;
    }
  }

  return {
    ok: true,
    value: {
      terms,
      sum,
      canonical: formatPostingAmountTerms(terms),
    },
  };
}

/**
 * Parses a posting amount (single decimal or `+`/`-` expression). Returns null on error.
 */
export function parsePostingAmount(raw: string): ParsedPostingAmount | null {
  const res = parsePostingAmountResult(raw);
  return res.ok ? res.value : null;
}

/**
 * Formats an ExactDecimal back to canonical WireDecimal string (no thousand separators).
 * Preserves at least `minScale` fractional digits ONLY while the scaled mantissa stays within
 * signed 128-bit ExactDecimal bounds (preventing `.00` padding from producing un-parseable >i128 values).
 */
export function formatExactDecimal(val: ExactDecimal, minScale?: number): WireDecimal {
  const requestedScale = Math.min(MAX_SCALE, Math.max(val.scale, minScale ?? val.scale));
  let targetScale = val.scale;
  let scaled = val.mantissa;

  if (requestedScale > val.scale) {
    const candidate = val.mantissa * pow10(requestedScale - val.scale);
    if (isWithinI128(candidate)) {
      targetScale = requestedScale;
      scaled = candidate;
    }
  }

  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;

  if (targetScale === 0) {
    return `${neg ? '-' : ''}${abs.toString()}`;
  }

  const raw = abs.toString().padStart(targetScale + 1, '0');
  const splitIdx = raw.length - targetScale;
  const intStr = raw.slice(0, splitIdx);
  const fracStr = raw.slice(splitIdx);
  return `${neg ? '-' : ''}${intStr}.${fracStr}`;
}

function stripTrailingFracZeros(v: ExactDecimal): ExactDecimal {
  if (v.scale === 0) return v;
  if (v.mantissa === 0n) return ZERO_DECIMAL;
  let m = v.mantissa;
  let s = v.scale;
  while (s > 0 && m % 10n === 0n) {
    m /= 10n;
    s--;
  }
  return { mantissa: m, scale: s };
}

/**
 * Aligns two ExactDecimals to max(a.scale, b.scale) with zero rounding and strict i128 bounds.
 * If direct alignment exceeds i128 solely due to lossless trailing fractional zeros (e.g. `0.00`),
 * reduces trailing zeros before failing with DecimalOverflowError.
 */
function alignScalesChecked(a: ExactDecimal, b: ExactDecimal): [bigint, bigint, number] {
  const tryAlign = (x: ExactDecimal, y: ExactDecimal): [bigint, bigint, number] | null => {
    if (x.scale === y.scale) {
      return isWithinI128(x.mantissa) && isWithinI128(y.mantissa)
        ? [x.mantissa, y.mantissa, x.scale]
        : null;
    }
    if (x.scale > y.scale) {
      const my = y.mantissa * pow10(x.scale - y.scale);
      return isWithinI128(x.mantissa) && isWithinI128(my) ? [x.mantissa, my, x.scale] : null;
    }
    const mx = x.mantissa * pow10(y.scale - x.scale);
    return isWithinI128(mx) && isWithinI128(y.mantissa) ? [mx, y.mantissa, y.scale] : null;
  };

  const direct = tryAlign(a, b);
  if (direct) return direct;

  const trimmed = tryAlign(stripTrailingFracZeros(a), stripTrailingFracZeros(b));
  if (trimmed) return trimmed;

  throw new DecimalOverflowError(
    'ArithmeticOverflow in scale alignment: value exceeds signed 128-bit range',
  );
}

export function addExact(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  if (b.mantissa === 0n) return { mantissa: assertI128(a.mantissa, 'checked_add'), scale: a.scale };
  if (a.mantissa === 0n) return { mantissa: assertI128(b.mantissa, 'checked_add'), scale: b.scale };
  const [ma, mb, scale] = alignScalesChecked(a, b);
  return { mantissa: assertI128(ma + mb, 'checked_add'), scale };
}

export function subExact(a: ExactDecimal, b: ExactDecimal): ExactDecimal {
  if (b.mantissa === 0n) return { mantissa: assertI128(a.mantissa, 'checked_sub'), scale: a.scale };
  if (a.mantissa === 0n) return negExact(b);
  const [ma, mb, scale] = alignScalesChecked(a, b);
  return { mantissa: assertI128(ma - mb, 'checked_sub'), scale };
}

export function negExact(a: ExactDecimal): ExactDecimal {
  if (a.mantissa === 0n) return { mantissa: 0n, scale: a.scale };
  return { mantissa: assertI128(-a.mantissa, 'checked_neg'), scale: a.scale };
}

export function absExact(a: ExactDecimal): ExactDecimal {
  if (a.mantissa >= 0n) {
    return { mantissa: assertI128(a.mantissa, 'checked_abs'), scale: a.scale };
  }
  return { mantissa: assertI128(-a.mantissa, 'checked_abs'), scale: a.scale };
}

export function isZeroExact(a: ExactDecimal): boolean {
  return a.mantissa === 0n;
}

export function isNegativeExact(a: ExactDecimal): boolean {
  return a.mantissa < 0n;
}

export function isPositiveExact(a: ExactDecimal): boolean {
  return a.mantissa > 0n;
}

/**
 * Semantic numeric comparison: 100 == 100.00.
 * Pure mathematical comparison without mutating or overflowing i128.
 */
export function compareExact(a: ExactDecimal, b: ExactDecimal): -1 | 0 | 1 {
  const ma = a.scale < b.scale ? a.mantissa * pow10(b.scale - a.scale) : a.mantissa;
  const mb = b.scale < a.scale ? b.mantissa * pow10(a.scale - b.scale) : b.mantissa;
  if (ma < mb) return -1;
  if (ma > mb) return 1;
  return 0;
}

export function equalsExact(a: ExactDecimal, b: ExactDecimal): boolean {
  return compareExact(a, b) === 0;
}

function parseWireOrThrow(raw: WireDecimal): ExactDecimal {
  const parsed = parseExactDecimalResult(raw);
  if (!parsed.ok) {
    if (parsed.code === 'overflow') throw new DecimalOverflowError(parsed.message);
    throw new Error(parsed.message);
  }
  return parsed.value;
}

export function addWireDecimals(a: WireDecimal, b: WireDecimal): WireDecimal {
  return formatExactDecimal(addExact(parseWireOrThrow(a), parseWireOrThrow(b)));
}

export function subWireDecimals(a: WireDecimal, b: WireDecimal): WireDecimal {
  return formatExactDecimal(subExact(parseWireOrThrow(a), parseWireOrThrow(b)));
}

export function negWireDecimal(a: WireDecimal): WireDecimal {
  return formatExactDecimal(negExact(parseWireOrThrow(a)));
}

export function isZeroWire(a: WireDecimal): boolean {
  const pa = parseExactDecimal(a);
  return pa !== null && isZeroExact(pa);
}

export function isNegativeWire(a: WireDecimal): boolean {
  const text = a.trim();
  if (text[0] !== '-') return false;
  // Up to 38 digits always fit i128. Longer inputs may have leading zeros.
  if (text.length > 39) {
    const parsed = parseExactDecimal(text);
    return parsed !== null && isNegativeExact(parsed);
  }
  const dot = text.indexOf('.');
  return (
    (dot < 0 || text.length - dot - 1 <= MAX_SCALE) && DECIMAL_RE.test(text) && /[1-9]/.test(text)
  );
}

export function sumWireDecimals(values: readonly WireDecimal[]): WireDecimal {
  let acc: ExactDecimal = ZERO_DECIMAL;
  for (const v of values) {
    acc = addExact(acc, parseWireOrThrow(v));
  }
  return formatExactDecimal(acc);
}

const displayCache = new Map<string, string>();
const displayCacheLimit = 2000;

/**
 * Formats a WireDecimal string with thousands grouping purely via string manipulation.
 * Never touches IEEE-754 floats.
 */
export function formatAmountDisplay(
  raw: WireDecimal,
  options: { showPlus?: boolean; minDecimals?: number } = {},
): string {
  const min = options.minDecimals ?? 0;
  const key = (options.showPlus ? '+' : '') + min + ':' + raw;
  const cached = displayCache.get(key);
  if (cached !== undefined) return cached;

  const match = DECIMAL_RE.exec(raw.trim());
  if (!match) return raw;
  let intPart = match[2]!.replace(/^0+(?=\d)/, '');
  let fracPart = match[3] ?? '';
  if (fracPart.length > MAX_SCALE) return raw;
  const scale = Math.min(MAX_SCALE, Math.max(fracPart.length, min));
  // Keep the exact overflow and padding rules at the signed i128 boundary.
  if (intPart.length + scale > 38 || !Number.isInteger(scale)) {
    const parsed = parseExactDecimal(raw);
    if (!parsed) return raw;
    fracPart = formatExactDecimal(parsed, min).split('.')[1] ?? '';
  } else if (scale > fracPart.length) {
    fracPart = fracPart.padEnd(scale, '0');
  }

  const nonzero = intPart !== '0' || /[1-9]/.test(fracPart);
  const sign = !nonzero ? '' : match[1] === '-' ? '-' : options.showPlus ? '+' : '';
  if (intPart.length > 3) intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const result = sign + intPart + (fracPart ? '.' + fracPart : '');
  if (raw.length <= 64) {
    if (displayCache.size >= displayCacheLimit)
      displayCache.delete(displayCache.keys().next().value!);
    displayCache.set(key, result);
  }
  return result;
}

export function defaultDisplayDecimals(currency: string): number {
  switch (currency.toUpperCase()) {
    case 'JPY':
    case 'KRW':
    case 'VND':
      return 0;
    case 'BTC':
    case 'ETH':
      return 6;
    default:
      return 2;
  }
}

export function currencySymbol(currency: string): string {
  switch (currency.toUpperCase()) {
    case 'CNY':
      return '¥';
    case 'USD':
      return '$';
    case 'EUR':
      return '€';
    case 'GBP':
      return '£';
    case 'JPY':
      return 'JP¥';
    case 'HKD':
      return 'HK$';
    default:
      return `${currency} `;
  }
}

/**
 * Divides two BigInts with half-to-even (banker's) rounding.
 * Used ONLY in display-layer FX/display rounding and read-only reference exchange ratio.
 */
export function divRoundHalfToEven(numerator: bigint, denominator: bigint): bigint {
  const neg = numerator < 0n !== denominator < 0n;
  const num = numerator < 0n ? -numerator : numerator;
  const den = denominator < 0n ? -denominator : denominator;

  const q = num / den;
  const r = num % den;
  const twiceR = r * 2n;

  let rounded = q;
  if (twiceR > den) {
    rounded = q + 1n;
  } else if (twiceR === den && q % 2n !== 0n) {
    rounded = q + 1n;
  }

  return neg && rounded !== 0n ? -rounded : rounded;
}

/**
 * Display-only banker's rounding (half-to-even) to `targetScale`.
 * Used for consistent display totals (including base-currency values like 1.005 CNY -> 1.00 CNY).
 * Never written back to the ledger.
 */
export function roundDisplayDecimal(val: ExactDecimal, targetScale: number): ExactDecimal {
  if (val.scale === targetScale) {
    return val;
  }
  if (val.scale < targetScale) {
    const padded = val.mantissa * pow10(targetScale - val.scale);
    if (isWithinI128(padded)) {
      return { mantissa: padded, scale: targetScale };
    }
    return val;
  }
  const divisor = pow10(val.scale - targetScale);
  const rounded = divRoundHalfToEven(val.mantissa, divisor);
  return {
    mantissa: assertI128(rounded, 'display round'),
    scale: targetScale,
  };
}

/**
 * Display-only FX conversion: converts `amount` by `rate` (1 source = `rate` target)
 * and rounds to `targetScale` using banker's rounding (half-to-even).
 * Strictly display-only — never written back to the ledger.
 */
export function convertDisplayFx(
  amount: WireDecimal,
  rate: WireDecimal,
  targetScale: number,
): WireDecimal {
  const pa = parseExactDecimal(amount);
  const pr = parseExactDecimal(rate);
  if (!pa || !pr) {
    throw new Error(`Invalid WireDecimal for display FX conversion: "${amount}" * "${rate}"`);
  }

  const productMantissa = pa.mantissa * pr.mantissa;
  const productScale = pa.scale + pr.scale;

  let finalMantissa: bigint;
  if (productScale === targetScale) {
    finalMantissa = productMantissa;
  } else if (productScale < targetScale) {
    finalMantissa = productMantissa * pow10(targetScale - productScale);
  } else {
    const divisor = pow10(productScale - targetScale);
    finalMantissa = divRoundHalfToEven(productMantissa, divisor);
  }

  return formatExactDecimal(
    { mantissa: assertI128(finalMantissa, 'display FX conversion'), scale: targetScale },
    targetScale,
  );
}

/**
 * Computes a read-only reference ratio string (e.g., `7.2050`) for Exchange mode UI display:
 * `abs(quoteAmount) / abs(baseAmount)` rounded to `decimals` places via BigInt.
 * Never booked into the ledger.
 */
export function computeReadOnlyRatio(
  baseAmount: WireDecimal,
  quoteAmount: WireDecimal,
  decimals = 4,
): string | null {
  const pb = parseExactDecimal(baseAmount);
  const pq = parseExactDecimal(quoteAmount);
  if (!pb || !pq || isZeroExact(pb) || isZeroExact(pq)) {
    return null;
  }

  const absBase = pb.mantissa < 0n ? -pb.mantissa : pb.mantissa;
  const absQuote = pq.mantissa < 0n ? -pq.mantissa : pq.mantissa;

  // Ratio = (absQuote / 10^pq.scale) / (absBase / 10^pb.scale)
  // Scaled by 10^decimals = (absQuote * 10^(pb.scale + decimals)) / (absBase * 10^pq.scale)
  const num = absQuote * pow10(pb.scale + decimals);
  const den = absBase * pow10(pq.scale);
  const q = divRoundHalfToEven(num, den);

  return formatExactDecimal({ mantissa: q, scale: decimals }, decimals);
}
