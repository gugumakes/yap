/**
 * Shared Plotter Chart Formatting & Valuation Stamp Utilities.
 */

import type { ValuationStatus, ValuedTotalDto, WireDecimal } from '../../api/types';
import { formatAxisTick, niceCeiling } from '../chart';
import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../decimal';

export { formatAxisTick, niceCeiling };

export function parseWireNumber(wire: WireDecimal | null | undefined): number {
  if (!wire) return 0;
  const n = Number(wire);
  return Number.isFinite(n) ? n : 0;
}

export function formatValuedFull(
  total: ValuedTotalDto | null | undefined,
  options: { showPlus?: boolean } = {},
): string {
  if (!total) return '--';
  if (total.status === 'unvalued' || total.amount === null) {
    return 'Unvalued';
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
    return 'Unvalued';
  }
  const num = parseWireNumber(total.amount);
  const sym = currencySymbol(total.displayCurrency);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : options.showPlus && num > 0 ? '+' : '';
  if (abs >= 1_000_000) return `${sign}${sym}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${sign}${sym}${Math.round(abs / 1_000)}k`;
  if (abs >= 1_000) return `${sign}${sym}${(abs / 1_000).toFixed(1)}k`;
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
  label: 'STALE' | 'PARTIAL' | 'UNVALUED';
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
      label: 'STALE',
      detail:
        staleCurrencies.length > 0 ? `STALE FX: ${staleCurrencies.join(', ')}` : 'STALE FX QUOTE',
      tone: 'warning',
    };
  }
  if (status === 'partial') {
    return {
      label: 'PARTIAL',
      detail:
        missingCurrencies.length > 0
          ? `EXCLUDING: ${missingCurrencies.join(', ')}`
          : 'PARTIAL FX COVERAGE',
      tone: 'warning',
    };
  }
  return {
    label: 'UNVALUED',
    detail:
      missingCurrencies.length > 0
        ? `MISSING FX: ${missingCurrencies.join(', ')}`
        : 'NO FX QUOTE AVAILABLE',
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
