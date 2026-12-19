import { expect, test } from 'bun:test';
import type { TransactionDto } from '../../api/types';
import { resolveItems } from '../../lib/ledger/budgetSettlement';
import { isReceiptSplit, proportionalShares, exchangeRate } from './payment';

function receipt(costs: string[], paid = '42', currency = 'AUD') {
  const tx: TransactionDto = {
    id: 1,
    date: '2026-01-03',
    kind: currency === 'CNY' ? 'standard' : 'exchange',
    project: null,
    tags: [],
    memo: 'Supermarket',
    status: 'cleared',
    postings: [
      { account: 'Assets:Everyday', currency, amount: '-' + paid },
      ...costs.map((amount, i) => ({ account: 'Expenses:Item' + i, currency: 'CNY', amount })),
    ].map((p) => ({ ...p, payee: null, memo: null, tags: [], autoTrading: false })),
  };
  return resolveItems(
    [tx],
    new Set(['Assets:Everyday']),
    [],
    tx.date,
    null,
    [],
    new Map(),
    () => [],
  ).items[0]!;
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
  const original = structuredClone(item);
  expect(proportionalShares(item)).toEqual(['0.17', '0.12', '0.08', '0.03']);
  expect(item).toEqual(original);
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
