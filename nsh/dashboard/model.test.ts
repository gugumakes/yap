import { expect, test } from 'nsh/test';
import { valued as total } from '../testing/fixture';
import type { DashboardMonthPointDto } from '../api/types';
import {
  divRoundHalfToEven,
  parseExactDecimal,
  formatExactDecimal,
  pow10,
} from '../../src/lib/decimal';
import { breakdownRows, chartLayout, savingsRate } from './model';

function mockSavingsRate(net: string | null, income: string | null) {
  const value = net !== null ? parseExactDecimal(net) : null;
  const base = income !== null ? parseExactDecimal(income) : null;
  if (!value || !base || base.mantissa <= 0n) return null;
  // A tenth of a percent is one thousandth of the unscaled ratio.
  const mantissa = divRoundHalfToEven(
    value.mantissa * pow10(base.scale + 3),
    base.mantissa * pow10(value.scale),
  );
  return formatExactDecimal({ mantissa, scale: 1 });
}

const month: DashboardMonthPointDto = {
  month: '2026-10',
  savingsRatePctExact: '65.0',
  income: total('100'),
  expenses: total('35'),
  netSavings: total('65'),
  netWorth: total('140'),
};

test('thermal bars use the displayed total and distinguish an unvalued category from zero', () => {
  const rows = breakdownRows(
    ['70', '28.7', '1.3', '0', null].map((value, i) => ({
      label: String(i),
      account: 'Assets:' + i,
      total: total(value),
    })),
  );
  expect(rows.map(({ pct, filled }) => [pct, filled])).toEqual([
    [70, 14],
    [29, 6],
    [1, 1],
    [0, 0],
    [null, 0],
  ]);
});

test('cashflow lays refunds below zero and marks missing or stale quotes without filling gaps', () => {
  const chart = chartLayout(
    [
      month,
      {
        ...month,
        month: '2026-11',
        savingsRatePctExact: null,
        income: total(null),
        expenses: total('-15'),
      },
      {
        ...month,
        month: '2026-12',
        income: { ...month.income, status: 'stale' },
        netSavings: total('-28'),
        savingsRatePctExact: '-28.0',
      },
    ],
    'cashflow',
    720,
    true,
  );
  const zero = chart.ticks.find((tick) => tick.value === 0)!.y;
  const [oct, nov, dec] = chart.columns;
  expect(oct!.income.top + oct!.income.height).toBe(zero);
  expect(nov!.expenses.top).toBe(zero);
  expect(nov!.expenses.height > 0).toBe(true);
  expect(nov!.income.missing).toBe(true);
  expect(nov!.rateY).toBe(null);
  expect(dec!.income.stale).toBe(true);
  expect(chart.rateTicks.map((tick) => tick.value)).toEqual([-40, 20, 80]);
});

test('net worth leaves an unpriced month blank and puts a single observation at the midpoint', () => {
  const chart = chartLayout(
    [month, { ...month, month: '2026-11', netWorth: total(null) }],
    'networth',
    720,
    true,
  );
  expect(chart.columns[1]!.worthY).toBe(null);
  expect(chart.rateTicks).toEqual([]);
  const only = chartLayout([month], 'networth', 720, false);
  expect(only.columns[0]!.x).toBe((only.width - only.right + only.left) / 2);
  expect(Number.isFinite(only.columns[0]!.worthY)).toBe(true);
});

test('T04 savings labels preserve exact rates and hide nonpositive incomes', () => {
  for (const [net, income, expected] of [
    ['1', '16', '6.2%'],
    ['9.05', '100', '9.0%'],
    ['-9.15', '100.0', '-9.2%'],
    ['9007199254740993.001', '9007199254740993.00', '100.0%'],
    ['0', '1', '0.0%'],
    ['1', null, null],
    ['1', '0', null],
    ['1', '-1', null],
  ] as const)
    expect(savingsRate(mockSavingsRate(net, income))).toBe(expected);
  expect(savingsRate('9007199254740993.1', true)).toBe('+9007199254740993.1%');
  expect(savingsRate('-9.2', true)).toBe('-9.2%');
  expect(savingsRate('0.0', true)).toBe('0.0%');
});
