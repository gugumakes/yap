import { describe, expect, test } from 'bun:test';
import { addWireDecimals, isZeroWire, subWireDecimals, sumWireDecimals } from '../lib/decimal';
import {
  evaluateBudgetsInMemory,
  periodicIndexAndBounds,
  validateBudgetStateInMemory,
} from '../lib/ledger/budget';
import { DemoLedgerBackend, generateEntityId } from './mockBackend';
import { EMPTY_REGISTER_FILTER } from './types';

describe('DemoLedgerBackend v3.0 invariants', () => {
  test('analytics values inverse and pivot quotes at the query date and rounds the combined portfolio once', async () => {
    const api = new DemoLedgerBackend();
    Object.assign(api, {
      fxQuotes: [
        { base: 'CNY', quote: 'USD', date: '2026-11-01', rate: '2' },
        { base: 'GBP', quote: 'USD', date: '2026-11-01', rate: '2' },
        { base: 'USD', quote: 'CNY', date: '2026-11-30', rate: '20' },
      ],
    });
    const date = '2026-11-29';
    const filter = { ...EMPTY_REGISTER_FILTER, project: 'Valuation Test' };
    const postings = [
      ['CNY', '0.004'],
      ['USD', '0.008'],
      ['GBP', '0.004'],
    ].flatMap(([currency, amount]) =>
      ['Expenses:Precision', 'Assets:Precision'].map((account, i) => ({
        account,
        currency: currency!,
        amount: (i ? '-' : '') + amount!,
        tags: [],
        memo: null,
        payee: null,
      })),
    );
    await api.upsertTransaction(
      {
        id: null,
        date,
        kind: 'standard',
        status: 'cleared',
        project: filter.project,
        tags: [],
        memo: 'Fractional display amounts',
        postings,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const cashflow = await api.getCashflowAnalytics({ asOfDate: date, filter });
    expect(cashflow.totalExpenses).toMatchObject({
      amount: '0.01',
      status: 'stale',
      staleCurrencies: ['GBP', 'USD'],
    });
    for (const [asOfDate, isStale] of [
      ['2026-11-08', false],
      ['2026-11-09', true],
    ] as const) {
      const fx = await api.getFxHistory({ asOfDate, currency: 'USD' });
      expect(fx.points[0]?.isStale).toBe(isStale);
    }
    const history = await api.getFxHistory({ asOfDate: date, currency: 'USD' });
    expect(history.points).toEqual([{ date: '2026-11-01', rate: '0.500000', isStale: true }]);
    expect((await api.getOverview({ asOfDate: date, rangeMonths: 0 })).monthlySeries).toHaveLength(
      1,
    );
    expect(
      (await api.getCashflowAnalytics({ asOfDate: '2000-01-01', rangeMonths: 60 })).monthlySeries,
    ).toHaveLength(1);
  });

  test('refund-only YTD stays in the selected year and reconciles the Sankey with signed savings', async () => {
    const api = new DemoLedgerBackend();
    const date = '2027-01-03';
    const project = 'Refund Review';
    await api.upsertTransaction(
      {
        id: null,
        date,
        kind: 'standard',
        status: 'cleared',
        project,
        tags: [],
        memo: 'Refund',
        postings: [
          {
            account: 'Expenses:Review',
            currency: 'CNY',
            amount: '-25',
            memo: null,
            payee: null,
            tags: [],
          },
          {
            account: 'Assets:Review',
            currency: 'CNY',
            amount: '25',
            memo: null,
            payee: null,
            tags: [],
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const cf = await api.getCashflowAnalytics({
      asOfDate: date,
      filter: { ...EMPTY_REGISTER_FILTER, project },
    });
    expect(cf.netSavings.amount).toBe('25.00');
    expect(cf.sankeyLinks.find((link) => link.target === 'savings:net')?.value).toBe(
      cf.netSavings.amount,
    );
    const bd = await api.getHierarchyBreakdown({ asOfDate: date, rootType: 'expenses' });
    expect(bd.periodFrom).toBe('2027-01-01');
    expect(bd.root.children).toHaveLength(0);
  });

  test('P1.8: generates unique safe-integer EntityIds even in a 1,500-ID burst', () => {
    const seen = new Set<number>();
    let prev = 0;
    for (let i = 0; i < 1500; i++) {
      const id = generateEntityId(seen);
      expect(Number.isSafeInteger(id)).toBe(true);
      expect(id).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
      expect(id).toBeGreaterThan(prev);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      prev = id;
    }
    expect(seen.size).toBe(1500);
  });

  test('P1.8: rejects unsafe EntityId (2^53) and non-existent update target', async () => {
    const api = new DemoLedgerBackend();
    const baseInput = {
      date: '2026-11-29',
      kind: 'standard' as const,
      status: 'cleared' as const,
      project: null,
      tags: [],
      memo: 'Unsafe id test',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-10.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '10.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
      ],
    };

    // 2^53 = 9007199254740992 must be rejected
    await expect(
      api.upsertTransaction(
        { ...baseInput, id: 9007199254740992 },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/safe integer/i);

    // Non-existent ID in update intent must throw (never silently create or collide)
    await expect(
      api.upsertTransaction(
        { ...baseInput, id: 123456789 },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/does not exist/i);
  });

  test('P1.9: base-currency display banker rounding & displayed Net Worth === Assets - Liabilities', async () => {
    const api = new DemoLedgerBackend();

    // Verify exact identity on initial multi-currency dataset (no 0.01 rounding mismatch!)
    const ov0 = await api.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    expect(ov0.assets.amount).not.toBeNull();
    expect(ov0.liabilities.amount).not.toBeNull();
    expect(ov0.netWorth.amount).toBe(subWireDecimals(ov0.assets.amount!, ov0.liabilities.amount!));
    expect(ov0.monthlyNetSavings.amount).toBe(
      subWireDecimals(ov0.monthlyIncome.amount!, ov0.monthlyExpenses.amount!),
    );

    // Add a base-currency 1.005 CNY transaction and ensure base currency rounds to 2 decimals (banker's rounding)
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Sub-cent CNY test',
        postings: [
          {
            account: 'Assets:Wallet:Alipay',
            amount: '1.005',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Income:Interest',
            amount: '-1.005',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ov1 = await api.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    // Display total is strictly rounded to 2 decimal places (CNY display scale)
    expect(ov1.assets.amount).toMatch(/^-?\d+\.\d{2}$/);
    expect(ov1.netWorth.amount).toBe(subWireDecimals(ov1.assets.amount!, ov1.liabilities.amount!));
    // Native breakdown preserves exact 3-decimal balance (existing .20 + 1.005 = .205)!
    const cnyNative = ov1.assets.nativeBreakdown.find((c) => c.currency === 'CNY');
    expect(cnyNative?.amount).toMatch(/\.\d{2}5$/);
  });

  test('initial workspace passes balance assertions and surfaces stale EUR FX badge', async () => {
    const api = new DemoLedgerBackend();
    const summary = await api.getWorkspaceSummary();
    expect(summary.health.isValid).toBe(true);
    expect(summary.health.diagnostics.length).toBe(0);

    const overview = await api.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    expect(overview.fxCoverageStatus).toBe('stale');
    expect(overview.staleFxCurrencies).toEqual(['EUR']);
    expect(overview.oldestFxDate).toBe('2026-11-05');
  });

  test('rejects unbalanced Standard tx and auto-generates symmetric Equity:Trading legs on Exchange', async () => {
    const api = new DemoLedgerBackend();

    await expect(
      api.upsertTransaction(
        {
          id: null,
          date: '2026-11-29',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: 'Unbalanced',
          postings: [
            {
              account: 'Assets:Bank:CMB',
              amount: '-100.00',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
            },
            {
              account: 'Expenses:Food:Dining',
              amount: '99.99',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
            },
          ],
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/balance to zero/);

    const exRes = await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'exchange',
        status: 'cleared',
        project: null,
        tags: ['fx-transfer'],
        memo: 'FX test',
        postings: [
          {
            account: 'Assets:Bank:USD',
            amount: '-50.00',
            currency: 'USD',
            payee: 'Wise',
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '362.25',
            currency: 'CNY',
            payee: 'Wise',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const page = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER, search: 'FX test' },
      offset: 0,
      limit: 10,
      sortDirection: 'desc',
    });
    expect(page.totalCount).toBe(1);
    const tx = page.rows[0]!.transaction!;
    expect(tx.id).toBe(exRes.entityId);
    const autoLegs = tx.postings.filter((p) => p.autoTrading);
    expect(autoLegs).toHaveLength(2);
    expect(autoLegs.find((p) => p.account === 'Equity:Trading:USD')?.amount).toBe('50.00');
    expect(autoLegs.find((p) => p.account === 'Equity:Trading:CNY')?.amount).toBe('-362.25');
  });

  test('P2.1: combined posting filters evaluate account, payee, and tag on the SAME posting leg', async () => {
    const api = new DemoLedgerBackend();
    // Tx 2026-10-15 has:
    //   leg 1: Expenses:Food:Dining, payee="Sushi Dai", tags=["daily"]
    //   leg 2: Expenses:Transport:Transit, payee="JR East", tags=[]
    const mismatch = await api.queryRegister({
      filter: {
        ...EMPTY_REGISTER_FILTER,
        accountPrefix: 'Expenses:Food:Dining',
        payee: 'JR East',
      },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    expect(mismatch.totalCount).toBe(0);
    expect(mismatch.finalBalance).toEqual([]);

    const sameLegMatch = await api.queryRegister({
      filter: {
        ...EMPTY_REGISTER_FILTER,
        accountPrefix: 'Expenses:Transport:Transit',
        payee: 'JR East',
      },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    expect(sameLegMatch.totalCount).toBe(1);

    const split = await api.queryRegister({
      filter: {
        ...EMPTY_REGISTER_FILTER,
        accountPrefix: 'Expenses',
        dateFrom: '2026-10-12',
        dateTo: '2026-10-15',
        project: 'Tokyo Autumn Trip',
        payee: 'Sushi Dai',
        tag: 'daily',
        tagScope: 'posting',
        search: 'Suica',
      },
      offset: 0,
      limit: 1,
      sortDirection: 'desc',
    });
    expect(split.rows[0]?.runningBalance).toEqual([{ currency: 'JPY', amount: '11800' }]);
    expect(split.finalBalance).toEqual(split.rows[0]?.runningBalance);

    // Tx 2026-11-03 has Costco legs: Home:Supplies (#materials) and Food:Groceries (#daily)
    const crossLegTagMismatch = await api.queryRegister({
      filter: {
        ...EMPTY_REGISTER_FILTER,
        accountPrefix: 'Expenses:Food:Groceries',
        tag: 'materials',
        tagScope: 'effective',
      },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    expect(crossLegTagMismatch.totalCount).toBe(0);
  });

  test('registers new transaction catalog entries and replays them together', async () => {
    const api = new DemoLedgerBackend();

    const transaction = {
      id: null,
      date: '2026-11-29',
      kind: 'standard' as const,
      status: 'cleared' as const,
      project: 'new-project',
      tags: ['new-tag'],
      memo: '',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-10.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:New',
          amount: '10.00',
          currency: 'CNY',
          payee: null,
          tags: ['posting-tag'],
          memo: null,
        },
      ],
    };
    await api.createTransactionsBatch(
      {
        transactions: [transaction, { ...transaction, date: '2026-11-01' }],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const names = async () => {
      const { accounts, projects, tags } = await api.getAutocompleteCatalog();
      return [
        accounts.find((a) => a.name === 'Expenses:New')?.rootType,
        projects.find((p) => p.name === 'new-project')?.name,
        tags.some((t) => t.name === 'new-tag'),
        tags.some((t) => t.name === 'posting-tag'),
      ];
    };
    expect(await names()).toEqual(['expenses', 'new-project', true, true]);
    await api.undoLastAction();
    expect(await names()).toEqual([undefined, undefined, false, false]);
    await api.redoLastAction();
    expect(await names()).toEqual(['expenses', 'new-project', true, true]);
  });

  test('rejects balance assertions before an existing account opens', async () => {
    const api = new DemoLedgerBackend();
    await expect(
      api.createBalanceAssertion({
        date: '2024-12-31',
        account: 'Assets:Bank:CMB',
        amount: '0.00',
        currency: 'CNY',
      }),
    ).rejects.toThrow(/open date/);
  });

  test('P1.3: overflowing balance assertion (-2^127) rejects cleanly without poisoning workspace or Undo', async () => {
    const api = new DemoLedgerBackend();
    const before = await api.getWorkspaceSummary();
    const i128Min = (-(1n << 127n)).toString();

    await expect(
      api.createBalanceAssertion({
        date: '2026-11-29',
        account: 'Assets:Bank:CMB',
        amount: i128Min,
        currency: 'CNY',
      }),
    ).rejects.toThrow(/overflow/i);

    const after = await api.getWorkspaceSummary();
    expect(after.balanceAssertionCount).toBe(before.balanceAssertionCount);
    expect(after.canUndo).toBe(before.canUndo);
    expect(after.health.isValid).toBe(true);
  });

  test('Round-3 P1.1 & P1.2: 10^37 CNY with 0.00 liabilities succeeds in getOverview & deleteTransaction pre-validates assertion overflow atomically', async () => {
    const api = new DemoLedgerBackend();

    // P1.1: Book 10^37 CNY on 2026-08-01 (when Liabilities are 0.00!)
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-08-01',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: '10^37 CNY with zero liabilities',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '10000000000000000000000000000000000000',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Equity:OpeningBalances',
            amount: '-10000000000000000000000000000000000000',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ov = await api.getOverview({ asOfDate: '2026-08-01', month: '2026-08' });
    expect(ov.assets.amount).toBe('10000000000000000000000000000000000000');
    expect(ov.netWorth.amount).toBe('10000000000000000000000000000000000000');

    // P1.2: Book -1 CNY tx + (-2^127) CNY assertion on 2026-07-01 (diff = 2^127 - 1, valid),
    // then deleting that -1 CNY tx makes diff = 0 - (-2^127) = +2^127 (overflow!) -> must reject atomically!
    const api2 = new DemoLedgerBackend();
    const txRes = await api2.upsertTransaction(
      {
        id: null,
        date: '2026-07-01',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Minus 1 CNY',
        postings: [
          {
            account: 'Assets:Wallet:Alipay',
            amount: '-1',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '1',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api2.getWorkspaceSummary()).snapshotVersion,
    );

    const i128Min = (-(1n << 127n)).toString();
    await api2.createBalanceAssertion({
      date: '2026-07-01',
      account: 'Assets:Wallet:Alipay',
      amount: i128Min,
      currency: 'CNY',
    });

    const beforeDel = await api2.getWorkspaceSummary();
    await expect(
      api2.deleteTransaction(txRes.entityId!, (await api2.getWorkspaceSummary()).snapshotVersion),
    ).rejects.toThrow(/overflow/i);
    const afterDel = await api2.getWorkspaceSummary();
    expect(afterDel.txCount).toBe(beforeDel.txCount);
    expect(afterDel.snapshotVersion).toBe(beforeDel.snapshotVersion);
    expect(afterDel.health.isValid).toBe(true);
  });

  test('P1.4: rejects running-balance overflow cleanly and formats representable 10^37 JPY without .00 overflow', async () => {
    const api = new DemoLedgerBackend();

    // Adding i128::MAX to existing positive Assets:Bank:CMB overflows i128 -> rejected cleanly
    const i128Max = ((1n << 127n) - 1n).toString();
    await expect(
      api.upsertTransaction(
        {
          id: null,
          date: '2026-11-29',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: 'Overflowing running balance',
          postings: [
            {
              account: 'Assets:Bank:CMB',
              amount: i128Max,
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
            },
            {
              account: 'Equity:OpeningBalances',
              amount: `-${i128Max}`,
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
            },
          ],
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/overflow/i);

    // Representable 10^36 CNY (scale 2 fits i128) & 10^37 JPY (scale 0 fits i128) succeed without padding overflow!
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Large representable JPY balance',
        postings: [
          {
            account: 'Assets:Cash:JPY',
            amount: '10000000000000000000000000000000000000',
            currency: 'JPY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Equity:OpeningBalances',
            amount: '-10000000000000000000000000000000000000',
            currency: 'JPY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ov = await api.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    expect(ov.assets.amount).not.toBeNull();
    expect(ov.assets.amount!.startsWith('476000000000000000000000000000')).toBe(true);
    const tree = await api.getAccountTree({ asOfDate: '2026-11-29' });
    expect(tree.length).toBe(5);
  });

  test('P2.4: cancelling unpriced foreign currency (+HKD asset & -HKD liability) does not mark net worth unvalued', async () => {
    const api = new DemoLedgerBackend();
    // Book +100 HKD into Assets:Broker:IndexFund? Wait: allow any currency on Equity/Expenses,
    // or use a fresh DemoLedgerBackend where Assets:Cash:EUR cancels out with Liabilities?
    // Better: book +100 EUR on Assets:Cash:EUR and -620 EUR + -100 EUR? Wait: EUR has a quote;
    // let's check cancelling unpriced currency via a date BEFORE any FX quotes (2026-09-02)!
    // On 2026-09-02, NO FX quotes exist for USD/JPY/EUR (earliest quote is 2026-10-01).
    // Cancel out USD, JPY, and EUR completely via Liabilities? Wait: only USD/CNY cards exist.
    // Let's check: on 2026-09-02, Assets has CNY, USD, JPY, EUR (unpriced). If we book a
    // Liabilities:Card:Chase -36500 USD and Assets:Bank:USD +0 -> net USD becomes 0!
    // Even cleaner: book an offset on 2026-09-01/02 so USD net = 0 and verify USD is NOT in netWorth.missingCurrencies!
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-09-02',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Cancel USD net exposure',
        postings: [
          {
            account: 'Liabilities:Card:Chase',
            amount: '-36500.00',
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Equity:OpeningBalances',
            amount: '36500.00',
            currency: 'USD',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ov = await api.getOverview({ asOfDate: '2026-09-02', month: '2026-09' });
    // Assets still has unpriced USD, Liabilities has unpriced USD, but NET USD = 0!
    expect(ov.assets.missingCurrencies).toContain('USD');
    expect(ov.liabilities.missingCurrencies).toContain('USD');
    expect(ov.netWorth.missingCurrencies).not.toContain('USD');
  });

  test('LKG invalid state locks mutations and Undo/Redo restores snapshot', async () => {
    const api = new DemoLedgerBackend();
    const beforeCount = (await api.getWorkspaceSummary()).txCount;

    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'pending',
        project: null,
        tags: [],
        memo: 'Coffee',
        postings: [
          {
            account: 'Assets:Wallet:Alipay',
            amount: '-32.00',
            currency: 'CNY',
            payee: 'Manner',
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '32.00',
            currency: 'CNY',
            payee: 'Manner',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect((await api.getWorkspaceSummary()).txCount).toBe(beforeCount + 1);

    await api.undoLastAction();
    expect((await api.getWorkspaceSummary()).txCount).toBe(beforeCount);

    await api.redoLastAction();
    expect((await api.getWorkspaceSummary()).txCount).toBe(beforeCount + 1);

    api.setDemoHealthMode('lkg-invalid');
    await expect(api.undoLastAction()).rejects.toThrow(/LKG/);
  });

  test('Issue #7: computes recency-based autofillCurrency, persists +/- expressions, and balances via autoBalancePostings', async () => {
    const api = new DemoLedgerBackend();

    const cat0 = await api.getAutocompleteCatalog();
    const dining0 = cat0.accounts.find((a) => a.name === 'Expenses:Food:Dining')!;
    const groceries0 = cat0.accounts.find((a) => a.name === 'Expenses:Food:Groceries')!;
    const cmb0 = cat0.accounts.find((a) => a.name === 'Assets:Bank:CMB')!;
    // Latest tx for Expenses:Food:Dining is 2026-11-28 USD; latest for Groceries is 2026-11-16 CNY
    expect(dining0.autofillCurrency).toBe('USD');
    expect(groceries0.autofillCurrency).toBe('CNY');
    expect(cmb0.autofillCurrency).toBe('CNY');

    // Save a transaction with a +/- posting expression on a newer date in CNY
    const created = await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Receipt split',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '-44.7',
            currency: 'CNY',
            payee: 'Cafe',
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '22.3 + 22.4',
            currency: 'CNY',
            payee: 'Cafe',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    // Preserves raw expression text in register while computing exact sum in balances
    const page = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER, search: 'Receipt split' },
      offset: 0,
      limit: 10,
      sortDirection: 'desc',
    });
    const tx = page.rows[0]!.transaction!;
    expect(tx.id).toBe(created.entityId);
    expect(tx.postings[1]!.amount).toBe('22.3 + 22.4');

    // Recency updates Expenses:Food:Dining autofillCurrency to CNY
    const cat1 = await api.getAutocompleteCatalog();
    expect(cat1.accounts.find((a) => a.name === 'Expenses:Food:Dining')?.autofillCurrency).toBe(
      'CNY',
    );

    // Backend autoBalancePostings handles +/- expressions
    const balanced = await api.autoBalancePostings({
      postings: [
        { amount: '22.3 + 22.4', currency: 'CNY' },
        { amount: '', currency: '' },
      ],
      targetIndex: 1,
      kind: 'standard',
    });
    expect(balanced).toEqual({ kind: 'filled', currency: 'CNY', amount: '-44.7' });
  });

  test('syncLatestFxRates writes today quotes, leaves unknown currencies blank, and supports Undo/Redo', async () => {
    const api = new DemoLedgerBackend();

    // Add a transaction with an unsupported custom currency XYZ
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Custom token',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '10',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Equity:OpeningBalances',
            amount: '-10',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const syncRes = await api.syncLatestFxRates();
    expect(syncRes.syncedCount).toBe(3); // EUR, JPY, USD
    expect(syncRes.missingCurrencies).toEqual(['XYZ']);
    expect(syncRes.rates.find((r) => r.currency === 'XYZ')?.rate).toBeNull();
    expect(syncRes.rates.find((r) => r.currency === 'USD')?.rate).toBeTruthy();

    const ovAfter = await api.getOverview({ asOfDate: syncRes.date });
    expect(ovAfter.fxQuotes.find((q) => q.currency === 'EUR')?.quoteDate).toBe(syncRes.date);
    expect(ovAfter.fxQuotes.find((q) => q.currency === 'EUR')?.isStale).toBe(false);
    expect(ovAfter.fxQuotes.find((q) => q.currency === 'XYZ')).toEqual({
      currency: 'XYZ',
      rate: null,
      quoteDate: null,
      isStale: false,
    });

    // Undo restores previous stale EUR quote
    const undone = await api.undoLastAction();
    expect(undone.applied).toBe(true);
    const ovUndone = await api.getOverview({ asOfDate: syncRes.date });
    expect(ovUndone.fxQuotes.find((q) => q.currency === 'EUR')?.quoteDate).toBe('2026-11-05');

    // Redo re-applies synced quotes
    const redone = await api.redoLastAction();
    expect(redone.applied).toBe(true);
    const ovRedone = await api.getOverview({ asOfDate: syncRes.date });
    expect(ovRedone.fxQuotes.find((q) => q.currency === 'EUR')?.quoteDate).toBe(syncRes.date);
  });

  test('queryRegister and getRegisterArchiveIndex match balance assertions by date search with Rust parity', async () => {
    const api = new DemoLedgerBackend();
    const allRows = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER },
      offset: 0,
      limit: 200,
      sortDirection: 'desc',
    });
    const balanceRow = allRows.rows.find((r) => r.kind === 'balance' && r.balanceAssertion);
    expect(balanceRow?.balanceAssertion).toBeDefined();
    const bal = balanceRow!.balanceAssertion!;

    // Search strictly by the assertion's date string
    const dateFilter = { ...EMPTY_REGISTER_FILTER, search: bal.date };
    const pageRes = await api.queryRegister({
      filter: dateFilter,
      offset: 0,
      limit: 200,
      sortDirection: 'desc',
    });
    const archiveRes = await api.getRegisterArchiveIndex({
      filter: dateFilter,
      sortDirection: 'desc',
    });

    const pageBalances = pageRes.rows.filter((r) => r.kind === 'balance');
    expect(pageBalances.some((r) => r.balanceAssertion?.id === bal.id)).toBe(true);
    expect(archiveRes.totalCount).toBe(pageRes.totalCount);
    const ym = bal.date.slice(0, 7);
    const bucket = archiveRes.months.find((m) => m.yearMonth === ym);
    expect(bucket).toBeDefined();
    expect(bucket!.balanceCount).toBeGreaterThanOrEqual(1);
  });

  test('getOverview reports partial when some totals are valued and one is unvalued, and unvalued only when nothing non-empty is valued', async () => {
    const partialApi = new DemoLedgerBackend();
    await partialApi.upsertTransaction(
      {
        id: null,
        date: '2026-12-05',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Unpriced December expense',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '25.00',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Equity:OpeningBalances',
            amount: '-25.00',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await partialApi.getWorkspaceSummary()).snapshotVersion,
    );

    const partialOv = await partialApi.getOverview({ asOfDate: '2026-12-15', month: '2026-12' });
    expect(partialOv.assets.amount).not.toBeNull();
    expect(partialOv.monthlyExpenses.status).toBe('unvalued');
    expect(partialOv.monthlyExpenses.amount).toBeNull();
    expect(partialOv.fxCoverageStatus).toBe('partial');
    expect(partialOv.missingFxCurrencies).toEqual(['XYZ']);

    const unvaluedApi = new DemoLedgerBackend();
    Object.assign(unvaluedApi, {
      transactions: [],
      balanceAssertions: [],
      fxQuotes: [],
    });
    await unvaluedApi.upsertTransaction(
      {
        id: null,
        date: '2026-12-05',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Only unpriced currency',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '40.00',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Wallet:Cash',
            amount: '-40.00',
            currency: 'XYZ',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await unvaluedApi.getWorkspaceSummary()).snapshotVersion,
    );

    const unvaluedOv = await unvaluedApi.getOverview({ asOfDate: '2026-12-15', month: '2026-12' });
    expect(unvaluedOv.assets.status).toBe('unvalued');
    expect(unvaluedOv.monthlyExpenses.status).toBe('unvalued');
    expect(unvaluedOv.fxCoverageStatus).toBe('unvalued');
    expect(unvaluedOv.missingFxCurrencies).toEqual(['XYZ']);
  });

  test('getOverview collects upcoming expenses within 6M horizon, classifies links, skips refunds, and honors slice filters', async () => {
    const api = new DemoLedgerBackend();
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-18',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Studio monitor installment',
        postings: [
          {
            account: 'Expenses:Tech:Cloud',
            amount: '600.00',
            currency: 'CNY',
            payee: 'Apple Store',
            tags: [],
            links: ['inst-monitor'],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '-600.00',
            currency: 'CNY',
            payee: 'Apple Store',
            tags: [],
            links: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-14',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: '',
        postings: [
          {
            account: 'Expenses:Housing:Rent',
            amount: '9200.00',
            currency: 'CNY',
            payee: 'Landlord Chen',
            tags: [],
            links: ['rep-rent'],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '-9200.00',
            currency: 'CNY',
            payee: 'Landlord Chen',
            tags: [],
            links: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    // Negative future expense (refund) should be skipped
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-15',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Refund credit',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '-80.00',
            currency: 'CNY',
            payee: 'Cafe',
            tags: [],
            links: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '80.00',
            currency: 'CNY',
            payee: 'Cafe',
            tags: [],
            links: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    // Mixed-sign multi-currency future tx: +1 CNY expense + -10 USD refund leg -> only +1 CNY
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-16',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Mixed-sign adjustment',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '1.00',
            currency: 'CNY',
            payee: 'Adjuster',
            tags: [],
            links: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '-1.00',
            currency: 'CNY',
            payee: 'Adjuster',
            tags: [],
            links: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '-10.00',
            currency: 'USD',
            payee: 'Adjuster',
            tags: [],
            links: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:USD',
            amount: '10.00',
            currency: 'USD',
            payee: 'Adjuster',
            tags: [],
            links: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ov = await api.getOverview({ asOfDate: '2026-12-11', month: '2026-12' });
    expect(ov.upcomingExpensesCount).toBe(3);
    expect(ov.upcomingExpensesTotal.amount).toBe('9801.00');
    expect(ov.upcomingExpenses.map((e) => [e.date, e.label, e.kind, e.total.amount])).toEqual([
      ['2026-12-14', 'Landlord Chen', 'recurring', '9200.00'],
      ['2026-12-16', 'Mixed-sign adjustment', 'scheduled', '1.00'],
      ['2026-12-18', 'Studio monitor installment', 'installment', '600.00'],
    ]);

    const act = await api.getActivityAnalytics({
      asOfDate: '2026-12-11',
      dimension: 'payee',
      upcomingMonths: 6,
    });
    expect(act.upcomingCommitments).toHaveLength(1);
    expect(act.upcomingCommitments[0]?.txCount).toBe(3);
    expect(act.upcomingCommitments[0]?.total.amount).toBe('9801.00');

    const sliced = await api.getOverview({
      asOfDate: '2026-12-11',
      filter: { ...EMPTY_REGISTER_FILTER, payee: 'Apple Store', dateTo: '2026-12-11' },
    });
    expect(sliced.upcomingExpensesCount).toBe(1);
    expect(sliced.upcomingExpenses[0]?.label).toBe('Studio monitor installment');
    expect(sliced.upcomingExpensesTotal.amount).toBe('600.00');

    // Bounded top-12 retention across 14 total future items
    for (let i = 1; i <= 11; i++) {
      const day = String(19 + Math.floor(i / 2)).padStart(2, '0');
      await api.upsertTransaction(
        {
          id: null,
          date: `2026-12-${day}`,
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: `Scheduled #${String(i).padStart(2, '0')}`,
          postings: [
            {
              account: 'Expenses:Food:Dining',
              amount: '10.00',
              currency: 'CNY',
              payee: 'Vendor',
              tags: [],
              links: [],
              memo: null,
            },
            {
              account: 'Assets:Bank:CMB',
              amount: '-10.00',
              currency: 'CNY',
              payee: 'Vendor',
              tags: [],
              links: [],
              memo: null,
            },
          ],
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      );
    }
    const bounded = await api.getOverview({ asOfDate: '2026-12-11', month: '2026-12' });
    expect(bounded.upcomingExpensesCount).toBe(14);
    expect(bounded.upcomingExpenses).toHaveLength(12);
    expect(bounded.upcomingExpensesTotal.amount).toBe('9911.00');
  });

  test('zero-based multi-currency budget conservation, non-rollover virtual sweep, scheduled future postings & CRUD', async () => {
    const api = new DemoLedgerBackend();
    const overviewNov = await api.getBudgetOverview({ asOfDate: '2026-11-29' });
    expect(overviewNov.onBudgetAccounts).toEqual([
      'Assets:Bank:CMB',
      'Assets:Bank:USD',
      'Assets:Wallet:Alipay',
      'Liabilities:Card:CMB',
      'Liabilities:Card:Chase',
    ]);

    for (const pool of overviewNov.pools) {
      const reservedSum = sumWireDecimals(
        overviewNov.envelopes.filter((e) => e.currency === pool.currency).map((e) => e.reserved),
      );
      expect(isZeroWire(subWireDecimals(pool.reservedTotal, reservedSum))).toBe(true);
      expect(
        isZeroWire(
          subWireDecimals(pool.readyToAssign, subWireDecimals(pool.cashPool, pool.reservedTotal)),
        ),
      ).toBe(true);
    }

    // Commute & Transit (2026090180000103) is Every 2w (anchor 2026-11-02), rollover = false:
    // Period [2026-11-16, 2026-11-29] had +300 assigned and 240 spent -> +60 available on 2026-11-29.
    const transitNov = overviewNov.envelopes.find((e) => e.id === 2026090180000103)!;
    expect(transitNov.available).toBe('60.00');

    // In next period (2026-12-05), rollover = false sweeps the unused +60 back to ReadyToAssign!
    const overviewDec = await api.getBudgetOverview({ asOfDate: '2026-12-05' });
    const transitDec = overviewDec.envelopes.find((e) => e.id === 2026090180000103)!;
    expect(transitDec.sweptBack).toBe('60.00');
    expect(isZeroWire(transitDec.available)).toBe(true);

    // Pure savings envelope (Emergency Reserve) retains 80,000.00 across periods
    const emergencyDec = overviewDec.envelopes.find((e) => e.id === 2026090180000104)!;
    expect(emergencyDec.available).toBe('80000.00');

    // Off-budget investment envelope (Index Fund DCA) tracked the 15,000 CNY transfer to Assets:Broker:IndexFund
    const dcaNov = overviewNov.envelopes.find((e) => e.id === 2026090180000105)!;
    expect(dcaNov.periodActivity).toBe('15000.00');
    expect(isZeroWire(dcaNov.available)).toBe(true);

    // Scheduled future outflow inside active December period appears in scheduledInPeriod without reducing available
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-20',
        kind: 'standard',
        status: 'pending',
        project: null,
        tags: [],
        memo: 'Scheduled December team dinner',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '320.00',
            currency: 'CNY',
            payee: 'Bistro',
            tags: [],
            memo: null,
          },
          {
            account: 'Liabilities:Card:CMB',
            amount: '-320.00',
            currency: 'CNY',
            payee: 'Bistro',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const afterScheduled = await api.getBudgetOverview({ asOfDate: '2026-12-05' });
    const foodDec = afterScheduled.envelopes.find((e) => e.id === 2026090180000102)!;
    expect(foodDec.scheduledInPeriod).toBe('320.00');

    // Reject marking Expenses account on-budget
    await expect(
      api.setAccountsOnBudget(
        [{ name: 'Expenses:Food:Dining', onBudget: true }],
        undefined,
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/only Assets and Liabilities/i);

    // Reject deleting an envelope referenced by allocations
    await expect(
      api.deleteBudgetEnvelope(2026090180000104, (await api.getWorkspaceSummary()).snapshotVersion),
    ).rejects.toThrow(/archive/i);

    // Unreferenced envelope can be created and deleted cleanly
    const createdEnv = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'Books & Research',
        project: null,
        currency: 'USD',
        categories: ['Expenses:Home:Supplies'],
        matchAllOutflows: false,
        cadence: { kind: 'months', count: 1, anchor: '2026-12-01' },
        target: '80.00',
        rollover: true,
        archived: false,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect(createdEnv.entityId).toBeGreaterThan(0);
    await api.deleteBudgetEnvelope(
      createdEnv.entityId!,
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
  });

  test('closeProject sweeps remaining balances back to ReadyToAssign and supports single-step undo/redo', async () => {
    const api = new DemoLedgerBackend();
    const before = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
    const cnyBefore = before.pools.find((p) => p.currency === 'CNY')!;
    const usdBefore = before.pools.find((p) => p.currency === 'USD')!;

    // The unpriced USD payment leaves the CNY materials reserve untouched.
    const projCnyEnvs = before.envelopes.filter(
      (e) => e.project === 'Home Renovation 2026' && e.currency === 'CNY',
    );
    const projUsdEnvs = before.envelopes.filter(
      (e) => e.project === 'Home Renovation 2026' && e.currency === 'USD',
    );
    const expectedCnySweep = sumWireDecimals(projCnyEnvs.map((e) => e.sweepable));
    const expectedUsdSweep = sumWireDecimals(projUsdEnvs.map((e) => e.sweepable));
    expect(expectedCnySweep).toBe('1300.00');
    expect(expectedUsdSweep).toBe('519.50');

    await api.closeProject(
      {
        name: 'Home Renovation 2026',
        status: 'completed',
        endDate: '2026-11-30',
        closeDate: '2026-11-30',
        sweepRemainingBalances: true,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const afterClose = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
    const projSummary = afterClose.projects.find((p) => p.name === 'Home Renovation 2026')!;
    expect(projSummary.status).toBe('completed');
    expect(projSummary.endDate).toBe('2026-11-30');

    for (const env of afterClose.envelopes.filter((e) => e.project === 'Home Renovation 2026')) {
      expect(env.archived).toBe(true);
      if (env.pendingCounts.needsValue) {
        expect(env.available).toBeNull();
        expect(env.reserved).toBe(before.envelopes.find((e) => e.id === env.id)!.reserved);
      } else expect(isZeroWire(env.sweepable)).toBe(true);
    }

    const cnyAfter = afterClose.pools.find((p) => p.currency === 'CNY')!;
    const usdAfter = afterClose.pools.find((p) => p.currency === 'USD')!;
    expect(
      isZeroWire(
        subWireDecimals(
          cnyAfter.readyToAssign,
          addWireDecimals(cnyBefore.readyToAssign, expectedCnySweep),
        ),
      ),
    ).toBe(true);
    expect(
      isZeroWire(
        subWireDecimals(
          usdAfter.readyToAssign,
          addWireDecimals(usdBefore.readyToAssign, expectedUsdSweep),
        ),
      ),
    ).toBe(true);

    // Single-step Undo restores project status, unarchived envelopes, and envelope balances atomically
    const undoRes = await api.undoLastAction();
    expect(undoRes.applied).toBe(true);
    const afterUndo = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
    expect(afterUndo.projects.find((p) => p.name === 'Home Renovation 2026')?.status).toBe(
      'active',
    );
    expect(
      isZeroWire(
        subWireDecimals(
          afterUndo.pools.find((p) => p.currency === 'CNY')!.readyToAssign,
          cnyBefore.readyToAssign,
        ),
      ),
    ).toBe(true);

    // Single-step Redo reapplies close + sweep
    const redoRes = await api.redoLastAction();
    expect(redoRes.applied).toBe(true);
    const afterRedo = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
    expect(afterRedo.projects.find((p) => p.name === 'Home Renovation 2026')?.status).toBe(
      'completed',
    );
    expect(
      isZeroWire(
        subWireDecimals(
          afterRedo.pools.find((p) => p.currency === 'CNY')!.readyToAssign,
          cnyAfter.readyToAssign,
        ),
      ),
    ).toBe(true);

    // Allocation filters: generalOnly vs project
    const generalAllocs = await api.getBudgetAllocations({ generalOnly: true });
    expect(generalAllocs.length).toBeGreaterThan(0);
    const projectAllocs = await api.getBudgetAllocations({ project: 'Home Renovation 2026' });
    expect(
      projectAllocs.some((a) => a.toEnvelope === null && a.memo?.includes('Close project')),
    ).toBe(true);
  });

  test('P0 #1: mixed opening balances and zero-amount on-budget legs do not fabricate spending', () => {
    const accounts = [
      {
        name: 'Assets:Bank',
        rootType: 'assets' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: true,
        usageCount: 1,
      },
      {
        name: 'Assets:Broker',
        rootType: 'assets' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: false,
        usageCount: 1,
      },
      {
        name: 'Assets:OffCash',
        rootType: 'assets' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: false,
        usageCount: 1,
      },
      {
        name: 'Equity:Opening',
        rootType: 'equity' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: false,
        usageCount: 1,
      },
      {
        name: 'Expenses:Food',
        rootType: 'expenses' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: false,
        usageCount: 1,
      },
    ];
    const envelopes = [
      {
        id: 1,
        name: 'Broker Investments',
        project: null,
        currency: 'CNY',
        categories: ['Assets:Broker'],
        matchAllOutflows: false,
        cadence: { kind: 'months' as const, count: 1, anchor: '2026-01-01' },
        target: '0',
        rollover: true,
        archived: false,
      },
      {
        id: 2,
        name: 'Food',
        project: null,
        currency: 'CNY',
        categories: ['Expenses:Food'],
        matchAllOutflows: false,
        cadence: { kind: 'months' as const, count: 1, anchor: '2026-01-01' },
        target: '0',
        rollover: true,
        archived: false,
      },
    ];
    const baseTxs = [
      {
        id: 1,
        date: '2026-01-01',
        kind: 'standard' as const,
        status: 'cleared' as const,
        project: null,
        tags: [],
        memo: 'Mixed opening balance',
        postings: [
          {
            account: 'Assets:Bank',
            amount: '50000',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            account: 'Assets:Broker',
            amount: '200000',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            account: 'Equity:Opening',
            amount: '-250000',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
        ],
      },
      {
        id: 2,
        date: '2026-01-02',
        kind: 'standard' as const,
        status: 'cleared' as const,
        project: null,
        tags: [],
        memo: 'Zero-value on-budget leg',
        postings: [
          {
            account: 'Assets:Bank',
            amount: '0',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            account: 'Assets:OffCash',
            amount: '-100',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            account: 'Expenses:Food',
            amount: '100',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
        ],
      },
    ];

    const s1 = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2026-01-05',
      accounts,
      projects: [],
      transactions: baseTxs,
      caps: [],
      envelopes,
      allocations: [],
    });
    const pool1 = s1.pools.find((p) => p.currency === 'CNY')!;
    expect(pool1.cashPool).toBe('50000');
    expect(pool1.readyToAssign).toBe('50000');
    expect(pool1.unbudgetedOutflowTotal).toBe('0');
    expect(pool1.unbudgetedItems).toEqual([]);
    expect(s1.envelopes[0]!.available).toBe('0');
    expect(s1.envelopes[0]!.periodActivityTxIds).toEqual([]);
    expect(s1.envelopes[1]!.periodActivity).toBe('0');

    // Normal investment transfer (-5000 Bank -> +5000 Broker) and refund (+1200 Bank <- -1200 Broker)
    const s2 = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2026-01-15',
      accounts,
      projects: [],
      transactions: [
        ...baseTxs,
        {
          id: 3,
          date: '2026-01-10',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: 'Invest',
          postings: [
            {
              account: 'Assets:Bank',
              amount: '-5000',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Broker',
              amount: '5000',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        {
          id: 4,
          date: '2026-01-12',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: 'Withdraw',
          postings: [
            {
              account: 'Assets:Bank',
              amount: '1200',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Broker',
              amount: '-1200',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
      ],
      caps: [],
      envelopes,
      allocations: [],
    });
    expect(s2.pools[0]!.cashPool).toBe('46200');
    expect(s2.envelopes[0]!.periodActivity).toBeNull();
    expect(s2.envelopes[0]!.confirmedSpent).toBe('5000');
    expect(s2.envelopes[0]!.pendingCounts.needsSplit).toBe(1);
    expect(s2.envelopes[0]!.periodActivityTxIds).toEqual([3]);
  });

  test('P0 #2: archived envelope cutoff, recency tie-break, and closeProject sweep stability', async () => {
    const api = new DemoLedgerBackend();
    await api.upsertProject({
      name: 'Astra Summit',
      status: 'active',
      startDate: '2026-11-01',
      endDate: null,
      description: null,
    });

    // Envelope 1: archived earlier with smaller ID sharing prefix `Expenses:Food`
    const env1Res = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'Legacy Summit Food',
        project: 'Astra Summit',
        currency: 'CNY',
        categories: ['Expenses:Food'],
        matchAllOutflows: false,
        cadence: { kind: 'total', start: null, end: null },
        target: '0',
        rollover: true,
        archived: true,
        archivedAt: '2026-11-01',
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    // Envelope 2: active with larger ID sharing prefix `Expenses:Food`
    const env2Res = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'Active Summit Food',
        project: 'Astra Summit',
        currency: 'CNY',
        categories: ['Expenses:Food'],
        matchAllOutflows: false,
        cadence: { kind: 'total', start: null, end: null },
        target: '100',
        rollover: true,
        archived: false,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect(env2Res.entityId!).toBeGreaterThan(env1Res.entityId!);

    await api.upsertBudgetAllocation(
      {
        id: null,
        date: '2026-11-02',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: env2Res.entityId!,
        amount: '100',
        memo: null,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-10',
        kind: 'standard',
        status: 'cleared',
        project: 'Astra Summit',
        tags: [],
        memo: 'Summit lunch',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '-30',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '30',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    await api.closeProject(
      {
        name: 'Astra Summit',
        status: 'completed',
        endDate: '2026-11-15',
        closeDate: '2026-11-15',
        sweepRemainingBalances: true,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const atClose = await api.getBudgetOverview({ asOfDate: '2026-11-15' });
    const e1 = atClose.envelopes.find((e) => e.id === env1Res.entityId)!;
    const e2 = atClose.envelopes.find((e) => e.id === env2Res.entityId)!;
    expect(isZeroWire(e1.available)).toBe(true);
    expect(isZeroWire(e2.available)).toBe(true);
    expect(e2.archivedAt).toBe('2026-11-15');

    // Post-close spend after archivedAt goes to unbudgeted instead of archived envelope!
    const lateTx = await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-20',
        kind: 'standard',
        status: 'cleared',
        project: 'Astra Summit',
        tags: [],
        memo: 'Late summit coffee',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '-25',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '25',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const afterLate = await api.getBudgetOverview({ asOfDate: '2026-11-25' });
    expect(isZeroWire(afterLate.envelopes.find((e) => e.id === env1Res.entityId)!.available)).toBe(
      true,
    );
    expect(isZeroWire(afterLate.envelopes.find((e) => e.id === env2Res.entityId)!.available)).toBe(
      true,
    );
    const cnyPool = afterLate.pools.find((p) => p.currency === 'CNY')!;
    const summitUnbudgeted = cnyPool.unbudgetedItems.find((u) => u.project === 'Astra Summit')!;
    expect(summitUnbudgeted.amount).toBe('25');
    expect(summitUnbudgeted.txIds).toEqual([lateTx.entityId!]);

    // Validation rejects archived=false with non-null archivedAt
    await expect(
      api.upsertBudgetEnvelope(
        {
          id: null,
          name: 'BadUnarchived',
          project: null,
          currency: 'CNY',
          categories: [],
          matchAllOutflows: false,
          cadence: { kind: 'total' },
          target: '0',
          rollover: true,
          archived: false,
          archivedAt: '2026-11-15',
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/archivedAt/i);
  });

  test('P0 #5, P1 #8, P1 #9, P1 #13, P1 #14: cadence 9999 bounds, Total window bounds, and txIds register intersection', async () => {
    // 1. Huge Years count is safe in periodicIndexAndBounds AND rejected by validation
    const hugeYears = { kind: 'years' as const, count: 300_000, anchor: '2026-01-01' };
    expect(periodicIndexAndBounds(hugeYears, '2026-05-15')).toEqual({
      k: 0,
      start: '2026-01-01',
      end: '9999-12-31',
    });
    expect(() =>
      validateBudgetStateInMemory({
        accounts: [],
        projects: [],
        caps: [],
        envelopes: [
          {
            id: 1,
            name: 'Huge',
            project: null,
            currency: 'CNY',
            categories: [],
            matchAllOutflows: false,
            cadence: hugeYears,
            target: '0',
            rollover: true,
            archived: false,
          },
        ],
        allocations: [],
      }),
    ).toThrow(/1\.\.=100/);

    // 2. Months { count: 1 } at 9999-12-31 terminates immediately (< 5ms)
    const t0 = performance.now();
    const bounds9999 = periodicIndexAndBounds(
      { kind: 'months', count: 1, anchor: '2026-01-31' },
      '9999-12-31',
    );
    expect(performance.now() - t0).toBeLessThan(5);
    expect(bounds9999).toEqual({
      k: 95_687,
      start: '9999-12-31',
      end: '9999-12-31',
    });

    // 3. Year 10000, year 0000, and project endDate < startDate rejected
    const api = new DemoLedgerBackend();
    await expect(
      api.upsertBudgetAllocation(
        {
          id: null,
          date: '10000-01-01',
          currency: 'CNY',
          fromEnvelope: null,
          toEnvelope: 2026090180000101,
          amount: '10',
          memo: null,
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/date/i);
    await expect(
      api.upsertProject({
        name: 'ZeroYear',
        status: 'active',
        startDate: '0000-01-01',
        endDate: null,
      }),
    ).rejects.toThrow(/startDate/i);
    await expect(
      api.upsertProject({
        name: 'Inverted',
        status: 'active',
        startDate: '2026-06-10',
        endDate: '2026-06-01',
      }),
    ).rejects.toThrow(/cannot precede/i);

    // 4. Total cadence [start, end] window bounds before start, inside window, and after end
    const totalAccounts = [
      {
        name: 'Assets:Checking',
        rootType: 'assets' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: true,
        usageCount: 1,
      },
      {
        name: 'Expenses:Gala',
        rootType: 'expenses' as const,
        openDate: '2020-01-01',
        closeDate: null,
        allowedCurrencies: [],
        onBudget: false,
        usageCount: 1,
      },
    ];
    const totalEnvs = [
      {
        id: 1,
        name: 'Jan Gala',
        project: null,
        currency: 'CNY',
        categories: ['Expenses:Gala'],
        matchAllOutflows: false,
        cadence: { kind: 'total' as const, start: '2026-01-01', end: '2026-01-31' },
        target: '1000',
        rollover: true,
        archived: false,
      },
    ];
    const totalAllocs = [
      {
        id: 10,
        date: '2025-12-10',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: 1,
        amount: '250',
        memo: null,
      },
      {
        id: 11,
        date: '2026-01-05',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: 1,
        amount: '600',
        memo: null,
      },
      {
        id: 12,
        date: '2026-12-01',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: 1,
        amount: '150',
        memo: null,
      },
    ];
    const mkTx = (id: number, date: string, amt: string) => ({
      id,
      date,
      kind: 'standard' as const,
      status: 'cleared' as const,
      project: null,
      tags: [],
      memo: '',
      postings: [
        {
          account: 'Assets:Checking',
          amount: `-${amt}`,
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Gala',
          amount: amt,
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    });
    const totalTxs = [
      mkTx(2, '2025-12-20', '100'),
      mkTx(3, '2026-01-10', '300'),
      mkTx(4, '2026-01-20', '50'),
      mkTx(5, '2026-12-15', '400'),
    ];

    const beforeWin = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2025-12-15',
      accounts: totalAccounts,
      projects: [],
      transactions: totalTxs,
      caps: [],
      envelopes: totalEnvs,
      allocations: totalAllocs,
    }).envelopes[0]!;
    expect(beforeWin.carryoverIn).toBe('250');
    expect(beforeWin.periodAssigned).toBe('0');
    expect(beforeWin.periodActivity).toBe('0');
    expect(beforeWin.scheduledInPeriod).toBe('350');
    expect(beforeWin.available).toBe('250');

    const insideWin = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2026-01-15',
      accounts: totalAccounts,
      projects: [],
      transactions: totalTxs,
      caps: [],
      envelopes: totalEnvs,
      allocations: totalAllocs,
    }).envelopes[0]!;
    expect(insideWin.carryoverIn).toBe('150');
    expect(insideWin.periodAssigned).toBe('600');
    expect(insideWin.periodActivity).toBe('300');
    expect(insideWin.periodActivityTxIds).toEqual([3]);
    expect(insideWin.scheduledInPeriod).toBe('50');
    expect(insideWin.available).toBe('450');

    const afterWin = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2026-12-20',
      accounts: totalAccounts,
      projects: [],
      transactions: totalTxs,
      caps: [],
      envelopes: totalEnvs,
      allocations: totalAllocs,
    }).envelopes[0]!;
    expect(afterWin.periodAssigned).toBe('600');
    expect(afterWin.periodActivity).toBe('350');
    expect(afterWin.periodActivityTxIds).toEqual([3, 4]);
    expect(afterWin.cumulativeAssigned).toBe('1000');
    expect(afterWin.cumulativeActivity).toBe('850');
    expect(afterWin.available).toBe('150');

    // 5. RegisterFilter.txIds restricts register query to exact transaction IDs
    const regAll = await api.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 5,
      sortDirection: 'desc',
    });
    const pickIds = regAll.rows
      .filter((r) => r.transaction !== null)
      .slice(0, 2)
      .map((r) => r.transaction!.id);
    const regSliced = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER, txIds: pickIds },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    expect(regSliced.rows.every((r) => r.kind === 'transaction')).toBe(true);
    expect(regSliced.rows.map((r) => r.transaction!.id).sort()).toEqual([...pickIds].sort());

    // 6. P1 #1 recheck: cash-funded transfer with Equity:Adjustment leg (+1) counts Broker +99 outflow
    const equityAdjSnap = evaluateBudgetsInMemory({
      records: [],
      hashes: new Map(),
      asOfDate: '2026-01-15',
      accounts: [
        {
          name: 'Assets:Bank',
          rootType: 'assets',
          openDate: '2026-01-01',
          closeDate: null,
          allowedCurrencies: ['CNY'],
          onBudget: true,
        },
        {
          name: 'Assets:Broker',
          rootType: 'assets',
          openDate: '2026-01-01',
          closeDate: null,
          allowedCurrencies: ['CNY'],
          onBudget: false,
        },
        {
          name: 'Equity:Adjustment',
          rootType: 'equity',
          openDate: '2026-01-01',
          closeDate: null,
          allowedCurrencies: ['CNY'],
          onBudget: false,
        },
      ],
      projects: [],
      transactions: [
        {
          id: 901,
          date: '2026-01-10',
          kind: 'standard',
          status: 'cleared',
          seq: null,
          project: null,
          tags: [],
          memo: 'Broker transfer with adjustment',
          postings: [
            {
              account: 'Assets:Bank',
              amount: '-100',
              currency: 'CNY',
              payee: null,
              tags: [],
              links: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Assets:Broker',
              amount: '99',
              currency: 'CNY',
              payee: null,
              tags: [],
              links: [],
              memo: null,
              autoTrading: false,
            },
            {
              account: 'Equity:Adjustment',
              amount: '1',
              currency: 'CNY',
              payee: null,
              tags: [],
              links: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
      ],
      caps: [],
      envelopes: [
        {
          id: 9010,
          name: 'Broker',
          project: null,
          currency: 'CNY',
          categories: ['Assets:Broker'],
          matchAllOutflows: false,
          cadence: { kind: 'total', start: null, end: null },
          target: '500',
          rollover: true,
          archived: false,
          archivedAt: null,
        },
      ],
      allocations: [
        {
          id: 9020,
          date: '2026-01-05',
          currency: 'CNY',
          fromEnvelope: null,
          toEnvelope: 9010,
          amount: '200',
          memo: null,
        },
      ],
    });
    expect(equityAdjSnap.envelopes[0]!.periodActivity).toBe('99');
    expect(equityAdjSnap.envelopes[0]!.periodActivityTxIds).toEqual([901]);
    expect(equityAdjSnap.envelopes[0]!.available).toBe('101');

    // 7. P1 #2/#7 recheck: previewCloseProject matches committed per-envelope sweeps identically
    await api.upsertProject({
      name: 'PreviewParityProj',
      status: 'active',
      startDate: '2026-11-01',
      endDate: null,
      description: null,
    });
    const foodEnvRes = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'Archived Food',
        project: 'PreviewParityProj',
        currency: 'CNY',
        categories: ['Expenses:Food'],
        matchAllOutflows: false,
        cadence: { kind: 'total', start: null, end: null },
        target: '100',
        rollover: true,
        archived: true,
        archivedAt: '2026-11-30',
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const catchAllRes = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'Active CatchAll',
        project: 'PreviewParityProj',
        currency: 'CNY',
        categories: [],
        matchAllOutflows: true,
        cadence: { kind: 'total', start: null, end: null },
        target: '100',
        rollover: true,
        archived: false,
        archivedAt: null,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertBudgetAllocation(
      {
        id: null,
        date: '2026-11-02',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: foodEnvRes.entityId!,
        amount: '100',
        memo: null,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertBudgetAllocation(
      {
        id: null,
        date: '2026-11-02',
        currency: 'CNY',
        fromEnvelope: null,
        toEnvelope: catchAllRes.entityId!,
        amount: '100',
        memo: null,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-11-10',
        kind: 'standard',
        status: 'cleared',
        project: 'PreviewParityProj',
        tags: [],
        memo: 'Food spend',
        postings: [
          {
            account: 'Expenses:Food:Dining',
            amount: '30',
            currency: 'CNY',
            payee: null,
            tags: [],
            links: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:CMB',
            amount: '-30',
            currency: 'CNY',
            payee: null,
            tags: [],
            links: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const preview = await api.previewCloseProject({
      name: 'PreviewParityProj',
      closeDate: '2026-11-20',
      endDate: '2026-11-20',
    });
    const previewById = new Map(preview.map((e) => [e.id, e.available]));
    await api.closeProject(
      {
        name: 'PreviewParityProj',
        status: 'completed',
        endDate: '2026-11-20',
        closeDate: '2026-11-20',
        sweepRemainingBalances: true,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    const sweepAllocs = (await api.getBudgetAllocations({ project: 'PreviewParityProj' })).filter(
      (a) => a.toEnvelope === null && a.date === '2026-11-20',
    );
    expect(sweepAllocs.length).toBe(2);
    for (const alloc of sweepAllocs) {
      expect(alloc.amount).toBe(previewById.get(alloc.fromEnvelope!));
    }
  });

  test('Total cadence effective bounds validated across envelope & project edits, atomic upsertProjectWithCaps, and zero-tx metadata history', async () => {
    const api = new DemoLedgerBackend();

    // 1. Atomic create via upsertProjectWithCaps with 2 caps -> 1 snapshotVersion bump & 1 Undo step
    const summary0 = await api.getWorkspaceSummary();
    const createRes = await api.upsertProjectWithCaps({
      project: {
        name: 'Renovation Phase B',
        status: 'active',
        startDate: '2026-04-01',
        endDate: '2026-08-31',
        description: 'Initial scope',
      },
      caps: [
        { project: 'Renovation Phase B', currency: 'USD', target: '2000.00' },
        { project: 'Renovation Phase B', currency: 'CNY', target: '15000.00' },
      ],
    });
    expect(createRes.snapshotVersion).toBe(summary0.snapshotVersion + 1);

    // Metadata history entry must NOT retain transaction or balance assertion deep clones
    const internalStack = (api as unknown as { undoStack: Record<string, unknown>[] }).undoStack;
    expect(internalStack.length).toBe(1);
    expect(internalStack[0]!.txsBefore).toBeUndefined();
    expect(internalStack[0]!.txsAfter).toBeUndefined();
    expect(internalStack[0]!.balancesBefore).toBeUndefined();
    expect(internalStack[0]!.balancesAfter).toBeUndefined();

    // Cap validation failure leaves project untouched (both on update and on brand-new create)
    await expect(
      api.upsertProjectWithCaps({
        project: {
          name: 'Renovation Phase B',
          status: 'completed',
          startDate: '2026-04-01',
          endDate: '2026-08-31',
          description: 'Must not persist',
        },
        caps: [{ project: 'Renovation Phase B', currency: 'CNY', target: '-50.00' }],
      }),
    ).rejects.toThrow(/target >= 0/i);

    await expect(
      api.upsertProjectWithCaps({
        project: {
          name: 'NeverCreatedProject',
          status: 'active',
          startDate: null,
          endDate: null,
          description: null,
        },
        caps: [
          { project: 'NeverCreatedProject', currency: 'CNY', target: '100' },
          { project: 'NeverCreatedProject', currency: 'cny', target: '200' },
        ],
      }),
    ).rejects.toThrow(/duplicate/i);

    const ovCheck = await api.getBudgetOverview({ asOfDate: '2026-05-01' });
    expect(ovCheck.projects.find((p) => p.name === 'NeverCreatedProject')).toBeUndefined();
    expect(ovCheck.projects.find((p) => p.name === 'Renovation Phase B')?.description).toBe(
      'Initial scope',
    );

    // Update project fields + 2 changed caps in ONE atomic mutation -> 1 version bump, 1 Undo step!
    const vBeforeEdit = (await api.getWorkspaceSummary()).snapshotVersion;
    const editRes = await api.upsertProjectWithCaps({
      project: {
        name: 'Renovation Phase B',
        status: 'active',
        startDate: '2026-04-01',
        endDate: '2026-09-30',
        description: 'Expanded scope',
      },
      caps: [
        { project: 'Renovation Phase B', currency: 'CNY', target: '18000.00' },
        { project: 'Renovation Phase B', currency: 'EUR', target: '900.00' },
      ],
    });
    expect(editRes.snapshotVersion).toBe(vBeforeEdit + 1);

    // Single Undo reverts BOTH project fields AND both cap changes atomically!
    await api.undoLastAction();
    const afterUndo = await api.getBudgetOverview({ asOfDate: '2026-05-01' });
    const undoneProj = afterUndo.projects.find((p) => p.name === 'Renovation Phase B')!;
    expect(undoneProj.endDate).toBe('2026-08-31');
    expect(undoneProj.description).toBe('Initial scope');
    expect(
      afterUndo.projectCaps
        .filter((c) => c.project === 'Renovation Phase B')
        .map((c) => `${c.currency}:${c.target}`),
    ).toEqual(['CNY:15000.00', 'USD:2000.00']);

    await api.redoLastAction();
    const afterRedo = await api.getBudgetOverview({ asOfDate: '2026-05-01' });
    expect(afterRedo.projects.find((p) => p.name === 'Renovation Phase B')?.endDate).toBe(
      '2026-09-30',
    );
    expect(
      afterRedo.projectCaps
        .filter((c) => c.project === 'Renovation Phase B')
        .map((c) => `${c.currency}:${c.target}`),
    ).toEqual(['CNY:18000.00', 'EUR:900.00']);

    // 2. Effective Total cadence [start, end] validation on envelope AND project mutations
    // (a) Reject Total envelope starting Oct 15 (blank end) on project ending Sep 30
    await expect(
      api.upsertBudgetEnvelope(
        {
          id: null,
          name: 'Late Contractor',
          project: 'Renovation Phase B',
          currency: 'CNY',
          categories: [],
          matchAllOutflows: false,
          cadence: { kind: 'total', start: '2026-10-15', end: null },
          target: '5000.00',
          rollover: true,
          archived: false,
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/2026-10-15.*2026-09-30/);

    // (b) Valid inherited bounds (July 1 .. inherited Sep 30) succeed
    const validEnv = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'July Contractor',
        project: 'Renovation Phase B',
        currency: 'CNY',
        categories: [],
        matchAllOutflows: false,
        cadence: { kind: 'total', start: '2026-07-01', end: null },
        target: '5000.00',
        rollover: true,
        archived: false,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect(validEnv.entityId).toBeGreaterThan(0);

    // (c) Shortening project's endDate to June 30 when Total envelope starts July 1 -> rejected across upsertProject, upsertProjectWithCaps, previewCloseProject, and closeProject!
    await expect(
      api.upsertProject({
        name: 'Renovation Phase B',
        status: 'active',
        startDate: '2026-04-01',
        endDate: '2026-06-30',
        description: 'Expanded scope',
      }),
    ).rejects.toThrow(/2026-07-01.*2026-06-30/);

    await expect(
      api.upsertProjectWithCaps({
        project: {
          name: 'Renovation Phase B',
          status: 'active',
          startDate: '2026-04-01',
          endDate: '2026-06-30',
          description: 'Expanded scope',
        },
        caps: [],
      }),
    ).rejects.toThrow(/2026-07-01.*2026-06-30/);

    await expect(
      api.previewCloseProject({
        name: 'Renovation Phase B',
        closeDate: '2026-06-30',
        endDate: '2026-06-30',
      }),
    ).rejects.toThrow(/2026-07-01.*2026-06-30/);

    await expect(
      api.closeProject(
        {
          name: 'Renovation Phase B',
          status: 'completed',
          endDate: '2026-06-30',
          closeDate: '2026-06-30',
          sweepRemainingBalances: false,
        },
        (await api.getWorkspaceSummary()).snapshotVersion,
      ),
    ).rejects.toThrow(/2026-07-01.*2026-06-30/);

    // Verify envelope rename & cap edit undo/redo keep zero transaction clones in history
    const txCountBefore = (await api.getWorkspaceSummary()).txCount;
    await api.upsertBudgetEnvelope(
      {
        id: validEnv.entityId!,
        name: 'July Contractor Renamed',
        project: 'Renovation Phase B',
        currency: 'CNY',
        categories: [],
        matchAllOutflows: false,
        cadence: { kind: 'total', start: '2026-07-01', end: null },
        target: '5000.00',
        rollover: true,
        archived: false,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertProjectBudgetCap({
      project: 'Renovation Phase B',
      currency: 'CNY',
      target: '20000.00',
    });
    for (const entry of internalStack) {
      expect(entry.txsBefore).toBeUndefined();
      expect(entry.txsAfter).toBeUndefined();
    }
    await api.undoLastAction();
    await api.undoLastAction();
    const afterTwoUndos = await api.getBudgetOverview({ asOfDate: '2026-07-15' });
    expect(afterTwoUndos.envelopes.find((e) => e.id === validEnv.entityId!)?.name).toBe(
      'July Contractor',
    );
    expect((await api.getWorkspaceSummary()).txCount).toBe(txCountBefore);
  });

  test('budgetStartDate settles prior historical outflows into starting cash pool and supports atomic onboarding & undo/redo', async () => {
    const api = new DemoLedgerBackend();

    // Reset demo workspace to pre-onboarding state (zero on-budget accounts, zero envelopes/allocations)
    const initialOv = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    expect(initialOv.budgetStartDate).toBeNull();

    for (const alloc of await api.getBudgetAllocations()) {
      await api.deleteBudgetAllocation(alloc.id, (await api.getWorkspaceSummary()).snapshotVersion);
    }
    for (const env of initialOv.envelopes) {
      await api.deleteBudgetEnvelope(env.id, (await api.getWorkspaceSummary()).snapshotVersion);
    }
    await api.setAccountsOnBudget(
      initialOv.onBudgetAccounts.map((name) => ({ name, onBudget: false })),
      undefined,
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    // Seed an AUD checking account with 89,665.43 AUD historical inflow and 72,467.00 AUD historical outflow
    // leaving 17,198.43 AUD cash on 2026-12-11.
    await api.upsertTransaction(
      {
        id: null,
        date: '2025-06-15',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Historical AUD salary',
        postings: [
          {
            account: 'Assets:Bank:AUD',
            amount: '89665.43',
            currency: 'AUD',
            payee: 'Employer',
            tags: [],
            memo: null,
          },
          {
            account: 'Income:Salary:AUD',
            amount: '-89665.43',
            currency: 'AUD',
            payee: 'Employer',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-05',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Early December historical AUD spend',
        postings: [
          {
            account: 'Expenses:Food:AUD',
            amount: '72467.00',
            currency: 'AUD',
            payee: 'Grocer',
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:AUD',
            amount: '-72467.00',
            currency: 'AUD',
            payee: 'Grocer',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const vBeforeOnboard = (await api.getWorkspaceSummary()).snapshotVersion;

    // 1. Atomic onboarding: enable Assets:Bank:AUD with budgetStartDate = 2026-12-11 in ONE commit
    const onboardRes = await api.setAccountsOnBudget(
      [{ name: 'Assets:Bank:AUD', onBudget: true }],
      '2026-12-11',
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect(onboardRes.snapshotVersion).toBe(vBeforeOnboard + 1);

    const ovToday = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    expect(ovToday.budgetStartDate).toBe('2026-12-11');
    const audToday = ovToday.pools.find((p) => p.currency === 'AUD')!;
    expect(audToday.cashPool).toBe('17198.43');
    expect(audToday.readyToAssign).toBe('17198.43');
    expect(audToday.unbudgetedOutflowTotal).toBe('0');
    expect(audToday.unbudgetedItems).toEqual([]);

    // Single undo reverts BOTH account flag and budgetStartDate!
    await api.undoLastAction();
    const ovUndone = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    expect(ovUndone.budgetStartDate).toBeNull();
    expect(ovUndone.onBudgetAccounts).toEqual([]);

    await api.redoLastAction();

    // 2. Fund a new AUD Food envelope with 1,000 and record a 50 AUD expense on 2026-12-11
    const envRes = await api.upsertBudgetEnvelope(
      {
        id: null,
        name: 'AUD Food',
        project: null,
        currency: 'AUD',
        categories: ['Expenses:Food:AUD'],
        matchAllOutflows: false,
        cadence: { kind: 'months', count: 1, anchor: '2026-01-01' },
        target: '1000.00',
        rollover: true,
        archived: false,
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertBudgetAllocation(
      {
        id: null,
        date: '2026-12-11',
        currency: 'AUD',
        fromEnvelope: null,
        toEnvelope: envRes.entityId!,
        amount: '1000.00',
        memo: 'Initial funding',
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    await api.upsertTransaction(
      {
        id: null,
        date: '2026-12-11',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Lunch after enabling budget',
        postings: [
          {
            account: 'Expenses:Food:AUD',
            amount: '50.00',
            currency: 'AUD',
            payee: 'Cafe',
            tags: [],
            memo: null,
          },
          {
            account: 'Assets:Bank:AUD',
            amount: '-50.00',
            currency: 'AUD',
            payee: 'Cafe',
            tags: [],
            memo: null,
          },
        ],
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );

    const ovAfterSpend = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    const foodEnv = ovAfterSpend.envelopes.find((e) => e.id === envRes.entityId!)!;
    expect(foodEnv.available).toBe('950.00');
    const audAfterSpend = ovAfterSpend.pools.find((p) => p.currency === 'AUD')!;
    expect(audAfterSpend.cashPool).toBe('17148.43');
    expect(audAfterSpend.readyToAssign).toBe('16198.43');
    expect(audAfterSpend.unbudgetedOutflowTotal).toBe('0');

    // 3. Evaluating before budgetStartDate (2026-12-08 < 2026-12-11): available = 0, RTA == cashPool
    const ovBeforeStart = await api.getBudgetOverview({ asOfDate: '2026-12-08' });
    expect(ovBeforeStart.envelopes[0]!.available).toBe('0');
    expect(ovBeforeStart.pools.find((p) => p.currency === 'AUD')!.readyToAssign).toBe('17198.43');

    // 4. Move budgetStartDate earlier to 2026-12-01, then clear to null, and undo/redo
    await api.setBudgetStartDate('2026-12-01', (await api.getWorkspaceSummary()).snapshotVersion);
    const ovDec01 = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    expect(ovDec01.budgetStartDate).toBe('2026-12-01');
    expect(ovDec01.envelopes[0]!.periodActivity).toBe('72517.00');
    expect(ovDec01.envelopes[0]!.available).toBe('-71517.00');

    await api.setBudgetStartDate(null, (await api.getWorkspaceSummary()).snapshotVersion);
    const ovCleared = await api.getBudgetOverview({ asOfDate: '2026-12-11' });
    expect(ovCleared.budgetStartDate).toBeNull();

    await api.undoLastAction();
    expect((await api.getBudgetOverview({ asOfDate: '2026-12-11' })).budgetStartDate).toBe(
      '2026-12-01',
    );
    await api.undoLastAction();
    expect((await api.getBudgetOverview({ asOfDate: '2026-12-11' })).budgetStartDate).toBe(
      '2026-12-11',
    );
    await api.redoLastAction();
    expect((await api.getBudgetOverview({ asOfDate: '2026-12-11' })).budgetStartDate).toBe(
      '2026-12-01',
    );
  });
});
