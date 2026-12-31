import type { AccountRootType, RegisterAccountStatsDto } from '../api/types';
import * as accounts from './accountAnalysis';
import {
  addExact,
  defaultDisplayDecimals,
  computeReadOnlyRatio,
  formatAmountDisplay,
  formatExactDecimal,
  isZeroExact,
  parseExactDecimal,
  roundDisplayDecimal,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../lib/decimal';
import { formatCurrencyMap } from '../lib/ledger/currency';

function exactToChartNumber(val: ExactDecimal): number {
  const n = Number(formatExactDecimal(val));
  return Number.isFinite(n) ? n : 0;
}

/** Full-period facts are independent of the virtualized register window. */
export function computeAccountPeriodMetrics(
  stats: RegisterAccountStatsDto | undefined,
  rootType: AccountRootType,
  showRawSign: boolean,
  openingMap: Map<string, ExactDecimal>,
  includeOpening: boolean,
) {
  const currencies = stats?.currencies ?? [];
  // Rust supplies currencies in code order, the first wins equal counts.
  const primary = currencies.reduce<(typeof currencies)[number] | undefined>(
    (best, c) => (!best || c.postingCount > best.postingCount ? c : best),
    undefined,
  );
  const primaryCurrency = primary?.currency ?? null;
  const signed = (amount: string, opening = ZERO_DECIMAL) =>
    accounts.applyAccountSign(addExact(parseExactDecimal(amount)!, opening), rootType, showRawSign);
  const display = (value: ExactDecimal) =>
    formatAmountDisplay(formatExactDecimal(value), {
      minDecimals: primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
    });
  function amounts(field: 'net' | 'inflow' | 'outflow' | 'refund') {
    const map = new Map<string, ExactDecimal>();
    for (const c of currencies) {
      const value = signed(c[field]);
      if (field === 'net' ? c.postingCount > 0 : !isZeroExact(value)) map.set(c.currency, value);
    }
    return formatCurrencyMap(map);
  }

  const topPayees =
    primary?.topPayees.map(({ payee, amount, count }) => {
      const ratio = computeReadOnlyRatio(primary.inflow, amount, 2);
      return {
        payee,
        currency: primary.currency,
        count,
        amount: display(signed(amount)),
        sharePct: ratio ? Math.max(1, Math.round(Number(ratio) * 100)) : 0,
      };
    }) ?? [];

  // The ledger already resolved same-day order and assertion semantics.
  // Keep endpoints and every assertion when reducing the chart to screen size.
  const flow = accounts.isFlowAccount(rootType);
  const days = !flow && primary ? primary.eod : [];
  const stride = Math.ceil(days.length / 16);
  const stepPoints = days
    .filter(
      (day, i) =>
        days.length <= 18 ||
        i === days.length - 1 ||
        day.assertionPassed != null ||
        i % stride === 0,
    )
    .map((day) => {
      const opening =
        includeOpening && !day.assertionOnly && primary
          ? openingMap.get(primary.currency)
          : undefined;
      const value = signed(day.balance, opening);
      return {
        date: day.date,
        value: exactToChartNumber(value),
        formatted: display(value),
        assertion:
          day.assertionPassed == null
            ? null
            : day.assertionPassed
              ? ('pass' as const)
              : ('fail' as const),
      };
    });
  const monthlyBars =
    flow && primary
      ? primary.months.slice(-8).map(({ month, net }) => {
          const value = signed(net);
          return { month, value: exactToChartNumber(value), formatted: display(value) };
        })
      : [];
  // The eight visible bars are a presentation window, not the averaging period.
  const average = primary ? signed(primary.monthlyAverage) : ZERO_DECIMAL;
  // Keep the existing currency precision in the compact header, except
  // when rounding would hide a nonzero average.
  const label = roundDisplayDecimal(
    average,
    primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
  );
  return {
    primaryCurrency,
    postingCount: stats?.postingCount ?? 0,
    txCount: stats?.txCount ?? 0,
    inflowByCurrency: amounts('inflow'),
    outflowByCurrency: amounts('outflow'),
    netByCurrency: amounts('net'),
    refundByCurrency: amounts('refund'),
    topPayees,
    stepPoints,
    monthlyBars,
    monthlyAvg: exactToChartNumber(average),
    monthlyAvgFormatted: primary ? display(isZeroExact(label) ? average : label) : '—',
  };
}

export type AccountPeriodMetrics = ReturnType<typeof computeAccountPeriodMetrics>;
