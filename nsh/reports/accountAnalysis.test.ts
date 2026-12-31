import { describe, expect, test } from 'nsh/test';
import type { AccountTreeNodeDto, TransactionDto } from '../api/types';
import { EMPTY_REGISTER_FILTER } from '../api/types';
import { computeAccountPeriodMetrics } from './period';
import { transaction } from '../testing/fixture';
import { createMockLedgerApi } from '../testing/mockBridge';
import {
  analyzeTransactionForAccount,
  canComputeExactOpeningBalance,
  computeOpeningBalanceMap,
  computeRowDisplayRunningBalance,
  isFlowAccount,
} from './accountAnalysis';

describe('accountAnalysis — Stock vs Flow & 1:1 / 1:N / M:N topology', () => {
  test('classifies 1:1, multi-self 2:1, star 1:N, and pool M:N transactions honestly', () => {
    function entry(
      date: string,
      memo: string,
      currency: string,
      ...rows: [string, string, string?][]
    ): TransactionDto {
      const tx = transaction(date, memo);
      const id = Number(date.replaceAll('-', '') + '00000001');
      return {
        ...tx,
        id,
        postings: rows.map(([account, amount, payee = null]) => ({
          account,
          amount,
          currency,
          payee,
          tags: [],
          memo: null,
          autoTrading: false,
          links: [],
        })),
      };
    }
    const mnTx = entry(
      '2026-05-05',
      '买菜合并记账',
      'CNY',
      ['Assets:Family:Bank:3985', '-55'],
      ['Assets:Gugucool:Bank:Wechat', '-23'],
      ['Expenses:Family:Food:Raw', '64'],
      ['Expenses:Family:Food:早中晚餐及夜宵', '14'],
    );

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
    const multiSelfTx = entry(
      '2026-11-14',
      '',
      'AUD',
      ['Expenses:Family:Food:Raw', '53.93', 'Coles'],
      ['Assets:Bohan:Bank:Commonwealth', '-86.43'],
      ['Expenses:Family:Food:Raw', '32.5', 'Maita'],
    );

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

    for (const patch of [{ payee: 'Coles' }, { link: 'rf-2026111400000001' }, { txIds: [123] }]) {
      expect(
        canComputeExactOpeningBalance(
          { ...EMPTY_REGISTER_FILTER, accountPrefix: node.name, ...patch },
          '2026-12-07',
          node,
        ),
      ).toBe(false);
    }
  });

  test('computes Flow account monthly bars, refunds, and top payees accurately', async () => {
    expect(isFlowAccount('expenses')).toBe(true);
    expect(isFlowAccount('income')).toBe(true);
    expect(isFlowAccount('assets')).toBe(false);

    const api = createMockLedgerApi();
    const accountPrefix = 'Expenses:Food:Groceries';
    function purchase(date: string, amount: number, payee: string) {
      const tx = transaction(
        date,
        'Test groceries',
        [accountPrefix, String(amount), 'USD'],
        ['Assets:Bank:USD', String(-amount), 'USD'],
      );
      return {
        ...tx,
        tags: ['period-test'],
        postings: tx.postings.map((p, i) => (i ? p : { ...p, payee })),
      };
    }
    await api.createTransactionsBatch(
      {
        transactions: [
          purchase('2026-11-10', 100, 'Coles'),
          purchase('2026-11-12', -12, 'Coles'),
          purchase('2026-12-05', 50, 'Maita'),
        ],
      },
      await api.getWorkspaceSnapshotVersion(),
    );
    const { accountStats } = await api.readRegisterWindow({
      filter: { ...EMPTY_REGISTER_FILTER, accountPrefix, tag: 'period-test' },
      sortDirection: 'asc',
      limit: 1,
      includeAccountStats: true,
    });
    const metrics = computeAccountPeriodMetrics(accountStats, 'expenses', false, new Map(), false);

    expect(metrics.primaryCurrency).toBe('USD');
    expect(metrics.netByCurrency).toEqual([{ currency: 'USD', amount: '138.00' }]);
    expect(metrics.refundByCurrency).toEqual([{ currency: 'USD', amount: '-12.00' }]);
    expect(metrics.topPayees[0]?.payee).toBe('Coles');
    expect(metrics.topPayees[0]?.sharePct).toBe(67);
    expect(metrics.monthlyBars).toHaveLength(2);
    expect(metrics.monthlyBars[0]).toEqual({ month: '2026-11', value: 88, formatted: '88.00' });
    expect(metrics.monthlyBars[1]).toEqual({ month: '2026-12', value: 50, formatted: '50.00' });
  });
});
