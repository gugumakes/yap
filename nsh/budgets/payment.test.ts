import { expect, test } from 'nsh/test';
import type { ResolutionItem } from '../api/types';
import { excludedPart } from '../lib/ledger/budgetSettlement';
import { createMockLedgerApi } from '../testing/mockBridge';
import {
  isReceiptSplit,
  proportionalShares,
  exchangeRate,
  convertedTotal,
  paymentRates,
} from './payment';

function receipt(costs: string[], paid = '42', currency = 'AUD'): ResolutionItem {
  const payment = {
    index: 0,
    account: 'Assets:Everyday',
    currency,
    amount: '-' + paid,
    candidates: [],
    links: [],
  };
  const expenses = costs.map((amount, i) => ({
    index: i + 1,
    account: 'Expenses:Item' + i,
    currency: 'CNY',
    amount,
    candidates: [],
    links: [],
  }));
  return {
    transactionId: 1,
    date: '2026-01-03',
    sourceHash: 'test',
    payments: [payment],
    expenses,
    parts: expenses.map(({ index, currency, amount }) => ({
      ...excludedPart(payment, paid),
      kind: 'unbudgeted' as const,
      expenseIndex: index,
      expenseCurrency: currency,
      expenseAmount: amount,
    })),
    statuses: [],
    history: [],
    conflict: null,
    refunded: {},
  };
}

test('only comparable expenses get a proportional shortcut, and direct payments need no split', () => {
  const item = receipt(['140', '60']);
  expect(proportionalShares(item)).toEqual(['29.40', '12.60']);
  item.expenses[1]!.currency = 'EUR';
  expect(proportionalShares(item)).toBeNull();
  expect(isReceiptSplit(receipt(['30', '12'], '42', 'CNY'))).toBe(false);
  expect(isReceiptSplit(receipt(['200']))).toBe(false);
});

test('receipt rounding conserves exact units and does not suggest a zero share', () => {
  expect(proportionalShares(receipt(['1', '1.0', '1.00'], '10'))).toEqual(['3.34', '3.33', '3.33']);
  expect(proportionalShares(receipt(['1', '1'], '3', 'JPY'))).toEqual(['2', '1']);
  expect(proportionalShares(receipt(['1', '1'], '0.000000000000000003', 'TOKEN'))).toEqual([
    '0.000000000000000002',
    '0.000000000000000001',
  ]);
  expect(proportionalShares(receipt(['1', '1'], '0.01'))).toBeNull();
});

test('split ties follow the receipt, even with unsorted leg IDs and reordered editor rows', () => {
  const item = receipt(['1', '3', '5', '7'], '0.40');
  for (const [i, leg] of item.expenses.entries()) {
    leg.index = 10 - i;
    item.parts[i]!.expenseIndex = leg.index;
  }
  item.parts.reverse();
  item.parts[0]!.expenseAmount = '7.00';
  item.parts[1]!.paidAmount = '0.11';
  const original = JSON.stringify(item);
  expect(proportionalShares(item)).toEqual(['0.17', '0.12', '0.08', '0.03']);
  expect(JSON.stringify(item)).toBe(original);
});

test('incomplete or stale costs disable suggestions while leaving manual splits available', () => {
  const item = receipt(['1', '1']);
  const part = item.parts[0]!;
  for (const value of [null, '', 'invalid', '0', '-1', '1.0000000000000000000', '2']) {
    part.expenseAmount = value;
    expect(proportionalShares(item)).toBeNull();
    expect(isReceiptSplit(item)).toBe(true);
  }
  part.expenseAmount = '1';
  part.expenseCurrency = 'EUR';
  expect(proportionalShares(item)).toBeNull();
  part.expenseCurrency = 'CNY';
  item.payments[0]!.currency = '';
  expect(isReceiptSplit(item)).toBe(true);
  expect(proportionalShares(item)).toBeNull();
  item.payments[0]!.currency = 'AUD';
  item.expenses[0]!.index = item.expenses[1]!.index;
  part.expenseIndex = item.expenses[0]!.index;
  expect(isReceiptSplit(item)).toBe(true);
  expect(proportionalShares(item)).toBeNull();
});

test('the rate follows the entered total without changing the amount', () => {
  const part = receipt(['86'], '86', 'CNY').parts[0]!;
  part.targetAmount = '12.04';
  expect(exchangeRate(part)).toBe('0.14');
  part.targetAmount = '12.01';
  expect(exchangeRate(part)).toBe('0.13965116');
  expect(part.targetAmount).toBe('12.01');
  part.targetAmount = '-12.01';
  expect(exchangeRate(part)).toBeNull();
});

test('payment estimates round once in the envelope currency, including inverse and cross rates', () => {
  expect(convertedTotal('1.005', '1', '1', 'USD')).toBe('1.00');
  expect(convertedTotal('1.015', '1', '1', 'USD')).toBe('1.02');
  expect(convertedTotal('100.00', '7.2450', '1', 'CNY')).toBe('724.50');
  expect(convertedTotal('100.00', '1', '4.7300', 'AUD')).toBe('21.14');
  expect(convertedTotal('40', '7.245', '1', 'CNY')).toBe('289.80');
  expect(convertedTotal('100', '7.245', '4.73', 'AUD')).toBe('153.17');
  expect(convertedTotal('1', '102.50', '1', 'JPY')).toBe('102');
  expect(convertedTotal('9007199254740993.01', '1', '1', 'CNY')).toBe('9007199254740993.01');
  for (const invalid of ['0', '-1', '', 'invalid']) {
    expect(convertedTotal('1', invalid, '1', 'CNY')).toBeNull();
    expect(convertedTotal('1', '1', invalid, 'CNY')).toBeNull();
  }
  expect(convertedTotal('0.01', '0.01', '1', 'JPY')).toBeNull();
  expect(convertedTotal('10000000000000000000000000000000000000', '10', '1', 'AUD')).toBeNull();
});

test('payment rates use current local quotes even with a historical dashboard and flag stale legs', async () => {
  const api = createMockLedgerApi();
  const { overview: historical } = await api.readDashboard({ asOfDate: '2026-10-01' });
  const today = '2026-11-30';
  expect(await paymentRates(api, historical, 'USD', 'EUR', today)).toEqual({
    fromRate: '7.2450',
    toRate: '7.6820',
    date: '2026-11-05',
    stale: true,
  });
  expect(await paymentRates(api, historical, 'CNY', 'XYZ', today)).toBeNull();
});
