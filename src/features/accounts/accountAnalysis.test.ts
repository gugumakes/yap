import { describe, expect, test } from 'bun:test';
import type { AccountTreeNodeDto, RegisterRowDto, TransactionDto } from '../../api/types';
import { EMPTY_REGISTER_FILTER } from '../../api/types';
import {
  analyzeTransactionForAccount,
  canComputeExactOpeningBalance,
  computeAccountPeriodMetrics,
  computeOpeningBalanceMap,
  computeRowDisplayRunningBalance,
  isFlowAccount,
} from './accountAnalysis';

describe('accountAnalysis — Stock vs Flow & 1:1 / 1:N / M:N topology', () => {
  test('classifies 1:1, multi-self 2:1, star 1:N, and pool M:N transactions honestly', () => {
    const mnTx: TransactionDto = {
      id: 2026050500000001,
      date: '2026-05-05',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: '买菜合并记账',
      postings: [
        {
          account: 'Assets:Family:Bank:3985',
          amount: '-55',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Gugucool:Bank:Wechat',
          amount: '-23',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Family:Food:Raw',
          amount: '64',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Family:Food:早中晚餐及夜宵',
          amount: '14',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    };

    // Bank:3985 perspective: exact own leg -55.00, 1 co-payer (Wechat), 2 allocations
    const fromBank = analyzeTransactionForAccount(mnTx, 'Assets:Family:Bank:3985');
    expect(fromBank.topology).toBe('pool-m-n');
    expect(fromBank.selfNetByCurrency).toEqual([{ currency: 'CNY', amount: '-55.00' }]);
    expect(fromBank.coSideCount).toBe(1);
    expect(fromBank.oppositeCount).toBe(2);
    expect(fromBank.sourceTotalsByCurrency).toEqual([{ currency: 'CNY', amount: '-78.00' }]);
    expect(fromBank.allocationTotalsByCurrency).toEqual([{ currency: 'CNY', amount: '78.00' }]);

    // Food:Raw perspective: exact own leg +64.00, 1 co-leg (早中晚餐), 2 funding sources
    const fromFood = analyzeTransactionForAccount(mnTx, 'Expenses:Family:Food:Raw');
    expect(fromFood.topology).toBe('pool-m-n');
    expect(fromFood.selfNetByCurrency).toEqual([{ currency: 'CNY', amount: '64.00' }]);
    expect(fromFood.coSideCount).toBe(1);
    expect(fromFood.oppositeCount).toBe(2);

    // Same-account 2 postings funded by 1 bank (Coles 53.93 + Maita 32.50 = 86.43)
    const multiSelfTx: TransactionDto = {
      id: 2026111400000001,
      date: '2026-11-14',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: '',
      postings: [
        {
          account: 'Expenses:Family:Food:Raw',
          amount: '53.93',
          currency: 'AUD',
          payee: 'Coles',
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Assets:Bohan:Bank:Commonwealth',
          amount: '-86.43',
          currency: 'AUD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Family:Food:Raw',
          amount: '32.5',
          currency: 'AUD',
          payee: 'Maita',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    };

    const foodMulti = analyzeTransactionForAccount(multiSelfTx, 'Expenses:Family:Food:Raw');
    expect(foodMulti.topology).toBe('multi-self-1-other');
    expect(foodMulti.selfPostings).toHaveLength(2);
    expect(foodMulti.selfNetByCurrency).toEqual([{ currency: 'AUD', amount: '86.43' }]);

    const bankStar = analyzeTransactionForAccount(multiSelfTx, 'Assets:Bohan:Bank:Commonwealth');
    expect(bankStar.topology).toBe('star-1-n');
    expect(bankStar.coSideCount).toBe(0);
    expect(bankStar.oppositeCount).toBe(2);
  });

  test('computes exact BigInt opening balance = rollup - periodFinal and true running balance', () => {
    const node: AccountTreeNodeDto = {
      name: 'Assets:Bohan:Bank:Commonwealth',
      segment: 'Commonwealth',
      rootType: 'assets',
      isVirtual: false,
      isClosed: false,
      openDate: '2001-01-01',
      closeDate: null,
      allowedCurrencies: ['AUD'],
      onBudget: false,
      directBalances: [{ currency: 'AUD', amount: '14820.45' }],
      rollupBalances: [{ currency: 'AUD', amount: '14820.45' }],
      displayRollupBalances: [{ currency: 'AUD', amount: '14820.45' }],
      latestAssertion: null,
      children: [],
    };

    const allowed = canComputeExactOpeningBalance(
      { ...EMPTY_REGISTER_FILTER, accountPrefix: node.name, dateFrom: '2026-11-01' },
      '2026-12-07',
      node,
    );
    expect(allowed).toBe(true);

    const opening = computeOpeningBalanceMap(
      node,
      [{ currency: 'AUD', amount: '2626.78' }],
      allowed,
    );
    const running = computeRowDisplayRunningBalance(
      [{ currency: 'AUD', amount: '-108.14' }],
      opening,
      true,
      'assets',
      false,
    );
    // 14820.45 - 2626.78 = 12193.67; 12193.67 - 108.14 = 12085.53
    expect(running).toEqual([{ currency: 'AUD', amount: '12085.53' }]);

    // Disallows exact opening when a payee/tag/link filter is active
    expect(
      canComputeExactOpeningBalance(
        { ...EMPTY_REGISTER_FILTER, accountPrefix: node.name, payee: 'Coles' },
        '2026-12-07',
        node,
      ),
    ).toBe(false);
    expect(
      canComputeExactOpeningBalance(
        { ...EMPTY_REGISTER_FILTER, accountPrefix: node.name, link: 'rf-2026111400000001' },
        '2026-12-07',
        node,
      ),
    ).toBe(false);
  });

  test('computes Flow account monthly bars, refunds, and top payees accurately', () => {
    expect(isFlowAccount('expenses')).toBe(true);
    expect(isFlowAccount('income')).toBe(true);
    expect(isFlowAccount('assets')).toBe(false);

    const rows: RegisterRowDto[] = [
      {
        kind: 'transaction',
        balanceAssertion: null,
        transaction: {
          id: 1,
          date: '2026-11-10',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: '',
          postings: [
            {
              account: 'Expenses:Family:Food:Raw',
              amount: '100',
              currency: 'AUD',
              payee: 'Coles',
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Bohan:Bank:Commonwealth',
              amount: '-100',
              currency: 'AUD',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        runningBalance: [{ currency: 'AUD', amount: '100' }],
      },
      {
        kind: 'transaction',
        balanceAssertion: null,
        transaction: {
          id: 2,
          date: '2026-11-12',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: 'refund',
          postings: [
            {
              account: 'Expenses:Family:Food:Raw',
              amount: '-12',
              currency: 'AUD',
              payee: 'Coles',
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Bohan:Bank:Commonwealth',
              amount: '12',
              currency: 'AUD',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        runningBalance: [{ currency: 'AUD', amount: '88' }],
      },
      {
        kind: 'transaction',
        balanceAssertion: null,
        transaction: {
          id: 3,
          date: '2026-12-05',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: '',
          postings: [
            {
              account: 'Expenses:Family:Food:Raw',
              amount: '50',
              currency: 'AUD',
              payee: 'Maita',
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Bohan:Bank:Commonwealth',
              amount: '-50',
              currency: 'AUD',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        runningBalance: [{ currency: 'AUD', amount: '138' }],
      },
    ];

    const metrics = computeAccountPeriodMetrics(
      rows,
      'Expenses:Family:Food:Raw',
      'expenses',
      false,
      new Map(),
      false,
      null,
    );

    expect(metrics.primaryCurrency).toBe('AUD');
    expect(metrics.netByCurrency).toEqual([{ currency: 'AUD', amount: '138.00' }]);
    expect(metrics.refundByCurrency).toEqual([{ currency: 'AUD', amount: '-12.00' }]);
    expect(metrics.topPayees[0]?.payee).toBe('Coles');
    expect(metrics.topPayees[0]?.sharePct).toBe(67);
    expect(metrics.monthlyBars).toHaveLength(2);
    expect(metrics.monthlyBars[0]).toEqual({ month: '2026-11', value: 88, formatted: '88.00' });
    expect(metrics.monthlyBars[1]).toEqual({ month: '2026-12', value: 50, formatted: '50.00' });
  });
});
