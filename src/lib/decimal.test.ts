import { describe, expect, test } from 'bun:test';
import {
  addExact,
  addWireDecimals,
  compareExact,
  computeReadOnlyRatio,
  convertDisplayFx,
  DecimalOverflowError,
  equalsExact,
  formatAmountDisplay,
  formatExactDecimal,
  formatPostingAmountTerms,
  I128_MAX,
  I128_MIN,
  isValidCurrencyCode,
  negExact,
  parseExactDecimal,
  parseExactDecimalResult,
  parsePostingAmount,
  parsePostingAmountResult,
  roundDisplayDecimal,
  subExact,
  sumWireDecimals,
} from './decimal';

describe('ExactDecimal (pure BigInt, zero rounding, strict i128 bounds)', () => {
  test('0.1 + 0.2 === 0.3 exactly without float error', () => {
    expect(addWireDecimals('0.1', '0.2')).toBe('0.3');
    expect(sumWireDecimals(['0.1', '0.2', '-0.3'])).toBe('0.0');
  });

  test('8 + 10^-18 preserves full 18-digit precision with zero silent rounding', () => {
    const a = parseExactDecimal('8')!;
    const b = parseExactDecimal('0.000000000000000001')!;
    const sum = addExact(a, b);
    expect(formatExactDecimal(sum)).toBe('8.000000000000000001');
    expect(formatExactDecimal(subExact(sum, a))).toBe('0.000000000000000001');
  });

  test('P1.3: enforces signed 128-bit bounds on parse, add, sub, neg, and scale alignment', () => {
    // 2^127 overflows i128::MAX (2^127 - 1)
    const twoPow127 = (1n << 127n).toString();
    expect(parseExactDecimal(twoPow127)).toBeNull();
    const parseRes = parseExactDecimalResult(twoPow127);
    expect(parseRes.ok).toBe(false);
    if (!parseRes.ok) expect(parseRes.code).toBe('overflow');

    // i128::MAX and i128::MIN themselves parse cleanly
    const maxDec = parseExactDecimal(I128_MAX.toString());
    const minDec = parseExactDecimal(I128_MIN.toString());
    expect(maxDec).not.toBeNull();
    expect(minDec).not.toBeNull();

    // i128::MAX + 1 throws DecimalOverflowError
    expect(() => addExact(maxDec!, parseExactDecimal('1')!)).toThrow(DecimalOverflowError);

    // i128::MIN - 1 throws DecimalOverflowError
    expect(() => subExact(minDec!, parseExactDecimal('1')!)).toThrow(DecimalOverflowError);

    // neg(i128::MIN) throws DecimalOverflowError
    expect(() => negExact(minDec!)).toThrow(DecimalOverflowError);

    // Scale alignment overflow: 1.8e20 + 10^-18 -> mantissa 1.8e38 > i128::MAX (~1.701e38)
    const huge = parseExactDecimal('180000000000000000000')!;
    const tiny = parseExactDecimal('0.000000000000000001')!;
    expect(() => addExact(huge, tiny)).toThrow(DecimalOverflowError);
  });

  test('semantic equality & ordering: 100 == 100.00', () => {
    const a = parseExactDecimal('100')!;
    const b = parseExactDecimal('100.00')!;
    const c = parseExactDecimal('100.000000000000000001')!;
    expect(equalsExact(a, b)).toBe(true);
    expect(compareExact(a, b)).toBe(0);
    expect(compareExact(b, c)).toBe(-1);
    expect(compareExact(c, a)).toBe(1);
  });

  test('rejects scale > 18 and malformed strings', () => {
    expect(parseExactDecimal('0.0000000000000000001')).toBeNull();
    expect(parseExactDecimal('1e5')).toBeNull();
    expect(parseExactDecimal('NaN')).toBeNull();
    expect(parseExactDecimal('')).toBeNull();
  });

  test('negation & string-only display formatting with grouping', () => {
    const n = negExact(parseExactDecimal('1234567.89')!);
    expect(formatExactDecimal(n)).toBe('-1234567.89');
    expect(formatAmountDisplay('1234567.89', { showPlus: true })).toBe('+1,234,567.89');
    expect(formatAmountDisplay('-9876543.21')).toBe('-9,876,543.21');
    expect(formatAmountDisplay('0', { showPlus: true, minDecimals: 2 })).toBe('0.00');
  });

  test('display-only banker rounding (half-to-even) for base currency and FX', () => {
    expect(formatExactDecimal(roundDisplayDecimal(parseExactDecimal('1.005')!, 2), 2)).toBe('1.00');
    expect(formatExactDecimal(roundDisplayDecimal(parseExactDecimal('1.015')!, 2), 2)).toBe('1.02');
    expect(convertDisplayFx('1.005', '1', 2)).toBe('1.00');
    expect(convertDisplayFx('1.015', '1', 2)).toBe('1.02');
    expect(convertDisplayFx('100.00', '7.2450', 2)).toBe('724.50');
  });

  test('P1.4: formatExactDecimal and roundDisplayDecimal never overflow i128 on 10^37 balances', () => {
    const tenPow37 = parseExactDecimal('10000000000000000000000000000000000000')!;
    expect(tenPow37).not.toBeNull();
    // Padding with .00 would produce 10^39 > i128::MAX; must stay round-trippable at scale <= 1
    const formatted = formatExactDecimal(tenPow37, 2);
    expect(parseExactDecimal(formatted)).not.toBeNull();
    expect(equalsExact(parseExactDecimal(formatted)!, tenPow37)).toBe(true);

    const displayRounded = roundDisplayDecimal(tenPow37, 2);
    expect(equalsExact(displayRounded, tenPow37)).toBe(true);
  });

  test('read-only Exchange reference ratio uses BigInt division', () => {
    expect(computeReadOnlyRatio('-100.00', '720.50', 4)).toBe('7.2050');
    expect(computeReadOnlyRatio('0', '720.50', 4)).toBeNull();
  });

  test('isValidCurrencyCode enforces strict [A-Z]{1,24} grammar matching ledger-core', () => {
    for (const valid of ['A', 'CNY', 'USD', 'BTC', 'USDT', 'A'.repeat(24)]) {
      expect(isValidCurrencyCode(valid)).toBe(true);
    }
    for (const invalid of [
      '',
      'usd',
      'Usd',
      'USD1',
      'USD.ALT',
      'USD_HK',
      'USD-ALT',
      'USD:ALT',
      ' USD',
      'USD ',
      'A'.repeat(25),
    ]) {
      expect(isValidCurrencyCode(invalid)).toBe(false);
    }
  });

  test('Issue #7: parsePostingAmountResult supports exact +/- expressions, preserves terms, and rejects invalid ops/overflow', () => {
    const p1 = parsePostingAmount('22.3 + 22.4')!;
    expect(p1.terms.map((t) => formatExactDecimal(t))).toEqual(['22.3', '22.4']);
    expect(formatExactDecimal(p1.sum)).toBe('44.7');
    expect(p1.canonical).toBe('22.3 + 22.4');

    const p2 = parsePostingAmount('100 - 12.50 - 3.20')!;
    expect(p2.terms.map((t) => formatExactDecimal(t))).toEqual(['100', '-12.50', '-3.20']);
    expect(formatExactDecimal(p2.sum)).toBe('84.30');
    expect(p2.canonical).toBe('100 - 12.50 - 3.20');

    const p3 = parsePostingAmount('  +22.3+22.4  ')!;
    expect(p3.canonical).toBe('22.3 + 22.4');
    expect(formatExactDecimal(p3.sum)).toBe('44.7');

    // Negative first term and i128::MIN edge cases
    const pNeg = parsePostingAmount('-10.5 - 4.5 + 2.0')!;
    expect(pNeg.canonical).toBe('-10.5 - 4.5 + 2.0');
    expect(formatExactDecimal(pNeg.sum)).toBe('-13.0');

    const i128Min = I128_MIN.toString();
    const pMin = parsePostingAmount(`${i128Min} + 1`)!;
    expect(formatExactDecimal(pMin.sum)).toBe((I128_MIN + 1n).toString());
    expect(formatPostingAmountTerms(pMin.terms)).toBe(`${i128Min} + 1`);

    const pSubMin = parsePostingAmount(`0 - ${(-I128_MIN).toString()}`)!;
    expect(formatExactDecimal(pSubMin.sum)).toBe(i128Min);
    expect(pSubMin.canonical).toBe(`0 - ${(-I128_MIN).toString()}`);

    // Overflow in sum
    const ovRes = parsePostingAmountResult(`${I128_MAX.toString()} + 1`);
    expect(ovRes.ok).toBe(false);
    if (!ovRes.ok) expect(ovRes.code).toBe('overflow');

    // Scale > 18 rejected
    const scaleRes = parsePostingAmountResult('1 + 0.0000000000000000001');
    expect(scaleRes.ok).toBe(false);
    if (!scaleRes.ok) expect(scaleRes.code).toBe('scale');

    // Disallowed operators, newlines, trailing/double operators
    for (const bad of [
      '',
      '   ',
      '22.3 * 2',
      '22.3 / 2',
      '(22.3 + 1)',
      '22.3 +',
      '22.3 -',
      '22.3 ++ 1',
      '22.3 +- 1',
      '22.3\n+ 1',
      '22.3 + .',
      '22.3 + 5.',
    ]) {
      expect(parsePostingAmount(bad)).toBeNull();
    }
  });
});
