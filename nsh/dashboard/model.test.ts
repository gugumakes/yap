import { expect, test } from 'nsh/test';
import type { PostingDto, RegisterPageResponse, TransactionDto } from '../../src/api/types';
import { recentAmounts, recentTransactions, savingsRate } from './model';

const receipt: TransactionDto = {
  id: 1,
  date: '2026-11-28',
  kind: 'standard',
  status: 'cleared',
  tags: [],
  memo: 'Split lunch',
  project: null,
  postings: [
    ['Assets:Bank', '-35', 'CNY'],
    ['Expenses:Meal', '29.9', 'CNY'],
    ['Expenses:Market', '5.1', 'CNY'],
    ['Assets:Cash', '2.15', 'USD'],
    ['Expenses:Tips', '-2.15', 'USD'],
  ].map(([account, amount, currency]): PostingDto => ({
    account,
    amount,
    currency,
    payee: null,
    tags: [],
    memo: null,
    autoTrading: false,
  })),
};

test('recent amounts sum all split postings per currency and keep the sign of a refund', () => {
  expect(recentAmounts(receipt).amounts).toEqual([
    { currency: 'CNY', amount: '-35.00' },
    { currency: 'USD', amount: '2.15' },
  ]);
  const transfer = recentAmounts({
    ...receipt,
    postings: receipt.postings.filter((posting) => posting.account.startsWith('Assets:')),
  });
  expect(transfer.transfer).toBe(true);
  expect(transfer.first?.account).toBe('Assets:Bank');
});

test('the dashboard can page past statement checks and rejects mixed snapshot versions', async () => {
  function page(offset: number): RegisterPageResponse {
    return {
      offset,
      snapshotVersion: 5,
      totalCount: 2,
      rows:
        offset === 0
          ? [{ kind: 'balance', balanceAssertion: null, transaction: null }]
          : [{ kind: 'transaction', balanceAssertion: null, transaction: receipt }],
    };
  }
  expect(
    await recentTransactions(
      async (offset) => page(offset),
      5,
      1,
      () => true,
    ),
  ).toEqual([receipt]);
  expect(
    await recentTransactions(
      async (offset) => ({ ...page(offset), snapshotVersion: 5 + offset }),
      5,
      1,
      () => true,
    ),
  ).toEqual([]);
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
