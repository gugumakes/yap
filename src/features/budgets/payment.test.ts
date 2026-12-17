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
