import { t } from '#yap-i18n';
/**
 * Shared Plotter Chart Formatting & Valuation Stamp Utilities.
 */

import type { ValuationStatus, ValuedTotalDto, WireDecimal } from '../../api/types';
import { formatAxisTick, formatCompactMagnitude, niceCeiling } from '../chart';
import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../decimal';

export { formatAxisTick, niceCeiling };

export function parseWireNumber(wire: WireDecimal | null | undefined): number {
  if (!wire) return 0;
  const n = Number(wire);
  return Number.isFinite(n) ? n : 0;
}

export function formatValuedFull(
  total: Pick<ValuedTotalDto, 'amount' | 'status' | 'displayCurrency'> | null | undefined,
  options: { showPlus?: boolean } = {},
): string {
  if (!total) return '--';
  if (total.status === 'unvalued' || total.amount === null) {
    return t('Unvalued');
  }
  const sym = currencySymbol(total.displayCurrency);
  const dec = defaultDisplayDecimals(total.displayCurrency);
  const formatted = formatAmountDisplay(total.amount, {
    showPlus: options.showPlus,
    minDecimals: dec,
  });
  if (formatted.startsWith('-')) return `-${sym}${formatted.slice(1)}`;
  if (formatted.startsWith('+')) return `+${sym}${formatted.slice(1)}`;
  return `${sym}${formatted}`;
}

export function formatValuedCompact(
  total: ValuedTotalDto | null | undefined,
  options: { showPlus?: boolean } = {},
): string {
  if (!total) return '--';
  if (total.status === 'unvalued' || total.amount === null) {
    return t('Unvalued');
  }
  const num = parseWireNumber(total.amount);
  const sym = currencySymbol(total.displayCurrency);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : options.showPlus && num > 0 ? '+' : '';
  const compact = formatCompactMagnitude(abs);
  if (compact !== null) return sign + sym + compact;
  const dec = defaultDisplayDecimals(total.displayCurrency);
  const formatted = formatAmountDisplay(total.amount, { minDecimals: dec });
  const unsigned = formatted.startsWith('-') ? formatted.slice(1) : formatted;
  return `${sign}${sym}${unsigned}`;
}

export interface NativeBreakdownLine {
  currency: string;
  formatted: string;
}

export function formatNativeBreakdownLines(
  total: ValuedTotalDto | null | undefined,
): NativeBreakdownLine[] {
  if (!total || total.nativeBreakdown.length === 0) return [];
  return total.nativeBreakdown.map((entry) => ({
    currency: entry.currency,
    formatted: formatAmountDisplay(entry.amount, {
      minDecimals: defaultDisplayDecimals(entry.currency),
    }),
  }));
}

export interface ValuationStampDescriptor {
  label: string;
  detail: string | null;
  tone: 'warning' | 'negative';
}

export function valuationStampInfo(
  status: ValuationStatus | null | undefined,
  missingCurrencies: readonly string[] = [],
  staleCurrencies: readonly string[] = [],
): ValuationStampDescriptor | null {
  if (!status || status === 'complete') return null;
  if (status === 'stale') {
    return {
      label: t('STALE'),
      detail:
        staleCurrencies.length > 0
          ? t('STALE FX: {0}', staleCurrencies.join(', '))
          : t('STALE FX QUOTE'),
      tone: 'warning',
    };
  }
  if (status === 'partial') {
    return {
      label: t('PARTIAL'),
      detail:
        missingCurrencies.length > 0
          ? t('EXCLUDING: {0}', missingCurrencies.join(', '))
          : t('PARTIAL FX COVERAGE'),
      tone: 'warning',
    };
  }
  return {
    label: t('UNVALUED'),
    detail:
      missingCurrencies.length > 0
        ? t('MISSING FX: {0}', missingCurrencies.join(', '))
        : t('NO FX QUOTE AVAILABLE'),
    tone: 'negative',
  };
}

export function formatPct(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '--';
  return `${pct.toFixed(decimals)}%`;
}

export function formatSignedPct(pct: number | null | undefined, decimals = 1): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '--';
  const prefix = pct > 0 ? '+' : '';
  return `${prefix}${pct.toFixed(decimals)}%`;
}
