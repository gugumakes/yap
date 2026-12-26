import type {
  DashboardCategoryItemDto,
  DashboardMonthPointDto,
  ValuedTotalDto,
} from '../../src/api/types';
import { niceCeiling } from '../../src/lib/chart';
import {
  parseExactDecimal,
  pow10,
  divRoundHalfToEven,
  formatExactDecimal,
} from '../../src/lib/decimal';

export type ChartMode = 'cashflow' | 'networth';
export type BreakdownMode = 'expenses' | 'assets';

export function savingsRate(net: string | null, income: string | null) {
  const value = net !== null ? parseExactDecimal(net) : null;
  const base = income !== null ? parseExactDecimal(income) : null;
  if (!value || !base || base.mantissa <= 0n) return null;
  // A tenth of a percent is one thousandth of the unscaled ratio.
  const mantissa = divRoundHalfToEven(
    value.mantissa * pow10(base.scale + 3),
    base.mantissa * pow10(value.scale),
  );
  return formatExactDecimal({ mantissa, scale: 1 }) + '%';
}

// Only geometry uses floating point. Labels always use the original decimal.
function coordinate(total: ValuedTotalDto): number | null {
  if (total.amount === null || total.status === 'unvalued') return null;
  const n = Number(total.amount);
  return Number.isFinite(n) ? n : null;
}

export function breakdownRows(items: DashboardCategoryItemDto[]) {
  const weights = items.map((item) => Math.max(0, coordinate(item.total) ?? 0));
  const sum = weights.reduce((a, b) => a + b, 0);
  return items.map((item, i) => {
    const pct =
      sum && coordinate(item.total) !== null ? Math.round((100 * weights[i]!) / sum) : null;
    const filled = pct ? Math.max(1, Math.round(pct / 5)) : 0;
    return { ...item, pct, filled };
  });
}

export function chartLayout(
  points: DashboardMonthPointDto[],
  mode: ChartMode,
  width: number,
  showRate: boolean,
) {
  const worth = mode === 'networth';
  const left = width < 400 ? 40 : 52;
  const right = worth ? 16 : showRate ? 44 : 14;
  const top = 14;
  const bottom = worth ? 142 : 140;
  const span = Math.max(1, width - left - right);
  const amount = points
    .flatMap((p) =>
      worth ? [coordinate(p.netWorth)] : [coordinate(p.income), coordinate(p.expenses)],
    )
    .filter((v): v is number => v !== null);
  const min = amount.length ? Math.min(...amount) : 0;
  const max = amount.length ? Math.max(...amount) : 0;
  const margin = Math.max(max - min, Math.abs(max) * 0.1, 100);
  const lo = worth ? min - margin * 0.18 : min < 0 ? -niceCeiling(-min) : 0;
  const hi = worth ? max + margin * 0.14 : niceCeiling(Math.max(max, 10));
  const y = (n: number) => top + ((hi - n) / (hi - lo)) * (bottom - top);
  const ticks = [lo, lo < 0 && !worth ? 0 : (hi + lo) / 2, hi].map((value) => ({
    value,
    y: y(value),
  }));
  const rates = points.map((p) => {
    if (!showRate || worth) return null;
    const rounded = savingsRate(p.netSavings.amount, p.income.amount);
    return rounded ? Number.parseFloat(rounded) : null;
  });
  const known = rates.filter((v): v is number => v !== null);
  const lower = Math.min(0, Math.floor(Math.min(...known, 0) / 20) * 20);
  const upper = known.length ? Math.max(80, Math.ceil(Math.max(...known) / 20) * 20) : 100;
  const rateY = (n: number) => top + ((upper - n) / (upper - lower)) * (bottom - top);
  const rateTicks =
    showRate && !worth
      ? [lower, (lower + upper) / 2, upper].map((value) => ({ value, y: rateY(value) }))
      : [];
  const count = points.length;
  const step = span / Math.max(1, worth ? count - 1 : count);
  const stride = Math.max(1, Math.ceil(36 / step));
  const band = step * 0.72;
  const gap = Math.min(1.5, band / 8);
  const barWidth = Math.min(24, Math.max(0.5, (band - 2 * gap) / 2));
  const zero = y(0);
  const bar = (total: ValuedTotalDto) => {
    const n = coordinate(total);
    return n === null
      ? { top: zero - 12, height: 12, missing: true, stale: false }
      : {
          top: Math.min(y(n), zero),
          height: Math.abs(zero - y(n)),
          missing: false,
          stale: total.status === 'stale',
        };
  };
  const columns = points.map((point, i) => {
    const x = left + (count === 1 ? span / 2 : step * (worth ? i : i + 0.5));
    const value = coordinate(point.netWorth);
    const rate = rates[i];
    return {
      point,
      x,
      left: Math.max(left, x - step / 2),
      right: Math.min(width - right, x + step / 2),
      label: i === 0 || i === count - 1 || (i % stride === 0 && count - 1 - i >= stride),
      income: bar(point.income),
      expenses: bar(point.expenses),
      worthY: value === null ? null : y(value),
      rateY: rate == null ? null : rateY(rate),
    };
  });
  return { width, left, right, barWidth, gap, ticks, rateTicks, columns, worth };
}
