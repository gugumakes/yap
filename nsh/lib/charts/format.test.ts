import { test, expect } from 'nsh/test';
import type { ValuedTotalDto } from '../../api/types';
import {
  formatNativeBreakdownLines,
  formatPct,
  formatSignedPct,
  formatValuedCompact,
  formatValuedFull,
  parseWireNumber,
  valuationStampInfo,
} from './format';
function valued(
  amount: string | null,
  status: ValuedTotalDto['status'] = 'complete',
  displayCurrency = 'CNY',
  extras?: Partial<ValuedTotalDto>,
): ValuedTotalDto {
  return {
    amount,
    displayCurrency,
    oldestQuoteDate: null,
    status,
    nativeBreakdown:
      extras?.nativeBreakdown ??
      (amount !== null
        ? [{ currency: displayCurrency, amount }]
        : [{ currency: 'XYZ', amount: '50.00' }]),
    missingCurrencies: extras?.missingCurrencies ?? (status === 'unvalued' ? ['XYZ'] : []),
    staleCurrencies: extras?.staleCurrencies ?? (status === 'stale' ? ['USD'] : []),
  };
}

test('formats valued amounts, percentages, and STALE/PARTIAL/UNVALUED audit stamps cleanly', () => {
  expect(parseWireNumber('1234.56')).toBeCloseTo(1234.56);
  expect(parseWireNumber(null)).toBe(0);

  expect(formatValuedFull(valued('1250.50'))).toBe('¥1,250.50');
  expect(formatValuedFull(valued('1250.50'), { showPlus: true })).toBe('+¥1,250.50');
  expect(formatValuedFull(valued('-42.00'))).toBe('-¥42.00');
  expect(formatValuedFull(valued(null, 'unvalued'))).toBe('Unvalued');
  expect(formatValuedFull(null)).toBe('--');

  expect(formatValuedCompact(valued('2500000'))).toBe('¥2.5M');
  expect(formatValuedCompact(valued('48000'))).toBe('¥48k');
  expect(formatValuedCompact(valued('1500'))).toBe('¥1.5k');
  expect(formatValuedCompact(valued('88.50'))).toBe('¥88.50');
  expect(formatValuedCompact(valued(null, 'unvalued'))).toBe('Unvalued');

  const lines = formatNativeBreakdownLines(
    valued('1000.00', 'complete', 'CNY', {
      nativeBreakdown: [
        { currency: 'CNY', amount: '280.00' },
        { currency: 'USD', amount: '100.00' },
      ],
    }),
  );
  expect(lines).toEqual([
    { currency: 'CNY', formatted: '280.00' },
    { currency: 'USD', formatted: '100.00' },
  ]);

  expect(valuationStampInfo('complete')).toBeNull();
  expect(valuationStampInfo('stale', [], ['USD'])).toEqual({
    label: 'STALE',
    detail: 'STALE FX: USD',
    tone: 'warning',
  });
  expect(valuationStampInfo('partial', ['ARS'], [])).toEqual({
    label: 'PARTIAL',
    detail: 'EXCLUDING: ARS',
    tone: 'warning',
  });
  expect(valuationStampInfo('unvalued', ['XYZ'], [])).toEqual({
    label: 'UNVALUED',
    detail: 'MISSING FX: XYZ',
    tone: 'negative',
  });

  expect(formatPct(34.56)).toBe('34.6%');
  expect(formatPct(null)).toBe('--');
  expect(formatSignedPct(12.34)).toBe('+12.3%');
  expect(formatSignedPct(-4.2)).toBe('-4.2%');
});
