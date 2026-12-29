import { currentLocale, t } from '../../i18n';
import type { ValuationStatus, ValuedTotalDto, WireDecimal } from '../../api/types';
import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../decimal';

export function niceCeiling(rawMax: number): number {
  if (rawMax <= 0) return 1000;
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const norm = rawMax / mag;
  const step = [1.2, 2, 3, 4, 5, 6, 8].find((value) => value >= norm) ?? 10;
  return step * mag;
}

const chineseCompact = new Intl.NumberFormat('zh-CN', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

// Only for chart labels. The ledger retains exact decimal amounts.
function formatCompactMagnitude(abs: number): string | null {
  if (abs < 1_000) return null;
  if (currentLocale() === 'zh-CN') return chineseCompact.format(abs);
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${Math.round(abs / 1_000)}k`;
  return `${(abs / 1_000).toFixed(1)}k`;
}

export function formatAxisTick(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  return sign + (formatCompactMagnitude(abs) ?? Math.round(abs));
}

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

export function formatPct(pct: number | null | undefined, decimals = 1, signed = false): string {
  if (pct == null || !Number.isFinite(pct)) return '--';
  const prefix = signed && pct > 0 ? '+' : '';
  return prefix + pct.toFixed(decimals) + '%';
}

export function formatSignedPct(pct: number | null | undefined, decimals = 1): string {
  return formatPct(pct, decimals, true);
}
