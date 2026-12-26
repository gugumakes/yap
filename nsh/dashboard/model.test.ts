import { expect, test } from 'nsh/test';
import type { DashboardMonthPointDto, ValuedTotalDto } from '../../src/api/types';
import { breakdownRows, chartLayout, savingsRate } from './model';

function total(amount: string | null): ValuedTotalDto {
  return {
    displayCurrency: 'CNY',
    amount,
    status: amount === null ? 'unvalued' : 'complete',
    nativeBreakdown: [],
    oldestQuoteDate: null,
    staleCurrencies: [],
    missingCurrencies: [],
  };
}

const month: DashboardMonthPointDto = {
  month: '2026-10',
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
      { ...month, month: '2026-11', income: total(null), expenses: total('-15') },
      {
        ...month,
        month: '2026-12',
        income: { ...month.income, status: 'stale' },
        netSavings: total('-28'),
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

test('savings rate rounds once and suppresses an unvalued or nonpositive base', () => {
  expect(savingsRate('9.05', '100')).toBe('9.0%');
  expect(savingsRate('-9.15', '100.0')).toBe('-9.2%');
  expect(savingsRate('9007199254740993.001', '9007199254740993.00')).toBe('100.0%');
  expect(savingsRate('0', '1')).toBe('0.0%');
  expect(savingsRate('1', null)).toBe(null);
  expect(savingsRate('1', '0')).toBe(null);
  expect(savingsRate('1', '-1')).toBe(null);
});
