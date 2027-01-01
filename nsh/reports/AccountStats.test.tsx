import { transaction } from '../testing/fixture';
import { pressAndWait } from '../testing/actions';
import { openDemo } from '../testing/app';
import { computeAccountPeriodMetrics } from './period';
import { expect, test } from 'nsh/test';
import { storeTest } from '../testing/workspace';
import {
  EMPTY_REGISTER_FILTER,
  type RegisterAccountStatsDto,
  type UpsertTransactionInput,
} from '../api/types';
import { analyzeTransactionForAccount } from './accountAnalysis';
import { parseExactDecimal } from '../lib/decimal';
import { createMockLedgerApi, mockLedgerModule } from '../testing/mockBridge';

const date = '2026-12-20';
const food = 'Expenses:Food:Dining';
function split(): UpsertTransactionInput {
  const base = { currency: 'USD', tags: ['lunch'], memo: null };
  return {
    ...transaction(date, 'Split meal'),
    tags: ['trip'],
    postings: [
      { ...base, account: food, amount: '10', payee: 'A', links: ['group'] },
      { ...base, account: food, amount: '20', payee: 'B' },
      { ...base, account: 'Assets:Bank:USD', amount: '-30', payee: null },
    ],
  };
}

function metrics(stats: RegisterAccountStatsDto) {
  return computeAccountPeriodMetrics(stats, 'income', new Map(), false);
}

test('account stats original posting offsets survive hidden auto-trading legs', () => {
  const input = split();
  const postings = input.postings.map((p) => ({ ...p, links: p.links ?? [], autoTrading: false }));
  postings.unshift({ ...postings[2], autoTrading: true });
  const tx = { ...input, id: 42, postings };
  for (const showAuto of [true, false]) {
    const analysis = analyzeTransactionForAccount(tx, new Set([1]), showAuto);
    expect(analysis.selfPostings.map((p) => p.posting.payee)).toEqual(['A']);
    expect(analysis.visiblePostings.length).toBe(showAuto ? 4 : 3);
  }
});

test('account stats mock intersects filters on a single posting and handles empty results', async () => {
  const api = createMockLedgerApi();
  const { snapshotVersion } = await api.getWorkspaceSummary();
  await api.upsertTransaction(split(), snapshotVersion);
  for (const tagScope of ['posting', 'transaction', 'effective'] as const) {
    const filter = {
      ...EMPTY_REGISTER_FILTER,
      accountPrefix: 'Expenses:Food',
      payee: 'A',
      tagScope,
      tag: tagScope === 'posting' ? 'lunch' : 'trip',
      link: '^group',
    };
    const request = { filter, offset: 0, limit: 1, sortDirection: 'desc' as const };
    const result = await api.queryRegister(request);
    expect(result.rows[0].matchedPostingIndices).toEqual([0]);
    expect(result.rows[0].matchedNet).toEqual([{ currency: 'USD', amount: '10' }]);
    expect(result.rows[0].transaction?.postings.length).toBe(3);
    expect(result.accountStats?.currencies[0]).toMatchObject({
      net: '10',
      monthlyAverage: '10',
      topPayees: [{ payee: 'A', amount: '10', count: 1 }],
    });
    const empty = await api.queryRegister({ ...request, filter: { ...filter, payee: 'B' } });
    expect(empty.accountStats).toEqual({ txCount: 0, postingCount: 0, currencies: [] });
  }
});

async function statement(transactions: UpsertTransactionInput[], payee: string) {
  const bridge = mockLedgerModule();
  bridge['Transactions.createBatch']({ input: { transactions }, expectedVersion: 1 });
  const query = bridge['Register.queryRegister'];
  bridge['Register.queryRegister'] = (request) =>
    query({ ...request, filter: { ...request.filter, payee } });
  const window = bridge['Register.readWindow'];
  bridge['Register.readWindow'] = (request) =>
    window({ ...request, filter: { ...request.filter, payee } });
  const app = await openDemo({ bridge, height: 920, date });
  await app.press('id:nav-accounts');
  return app;
}

test('account stats statement displays filtered delta, full detail and only one matched leg', async () => {
  const app = await statement([split()], 'A');
  await app.type('id:accounts-search', 'Dining');
  await app.keyboard.press('enter');
  await pressAndWait(app, 'id:account-open-' + food, 'id:register-row-0');
  const row = app.texts('id:register-row-0').join(' ');
  const header = app.texts('id:statement-header').join('');
  for (const label of ['PAYEE & DETAIL', 'SPLIT', 'PAID FROM', 'EXPENSE', 'PERIOD CUMUL'])
    expect(header).toContain(label);
  expect(row.split('10.00 USD').length - 1).toBe(2);
  expect(row).toContain('@A');
  expect(row).toContain('Bank:USD');
  expect(app.shows('id:entry-detail')).toBe(false);
  expect(app.texts('id:statement-kpi').join(' ')).toContain('1 POSTINGS');
  expect(app.texts('id:statement-chart').join(' ')).toContain('10.00 USD');
  await app.press('id:register-row-0');
  const detail = app.texts('id:entry-detail');
  expect(detail.join(' ').split('THIS').length - 1).toBe(1);
  expect(detail.join(' ')).toContain('20.00 USD');
  expect(detail.join(' ')).toContain('Assets:Bank:USD');
});

test('grouped postings retain their own payees and amounts below one net and balance', async () => {
  const bridge = mockLedgerModule();
  bridge['Transactions.createBatch']({ input: { transactions: [split()] }, expectedVersion: 1 });
  const app = await openDemo({ bridge, height: 920, date });
  await app.press('id:nav-accounts');
  await app.type('id:accounts-search', 'Dining');
  await app.keyboard.press('enter');
  await pressAndWait(app, 'id:account-open-' + food, 'id:register-row-0');
  const first = 'id:register-row-0';
  const text = app.texts(first).join(' ');
  for (const value of [
    '2 postings',
    '@A',
    '@B',
    '10.00 USD',
    '20.00 USD',
    '30.00 USD',
    '1→2',
    'Bank:USD',
  ])
    expect(text).toContain(value);
  expect(app.shows('id:entry-detail')).toBe(false);
  await pressAndWait(app, first, 'id:entry-detail');
  expect(app.texts('id:entry-detail').join('').split('THIS').length - 1).toBe(2);
  await pressAndWait(app, 'label:Collapse Journal Entry', { gone: 'id:entry-detail' });
  await pressAndWait(app, 'id:edit-transaction', 'id:transaction-form');
  expect(app.value('id:transaction-memo')).toBe('Split meal');
});

test('account stats statement shows raw income for a full period with only 200 rows loaded', async () => {
  // 1000 x 0.09 plus two 5.00 deposits, all from the same source.
  const transactions = Array.from({ length: 1002 }, (_, index) => {
    const amount = index < 1000 ? '0.09' : '5';
    const tx = split();
    const leg = { currency: 'CNY', tags: [], memo: null };
    tx.postings = [
      { ...leg, account: 'Income:Salary', amount: '-' + amount, payee: 'Employer' },
      { ...leg, account: 'Assets:Bank:CMB', amount, payee: null },
    ];
    return tx;
  });
  const app = await statement(transactions, 'Employer');
  await app.type('id:accounts-search', 'Salary');
  await app.keyboard.press('enter');
  await pressAndWait(app, 'id:account-open-Income:Salary', 'id:register-row-0');
  expect(app.texts('id:statement-header').join('')).toContain('DEPOSITED TO');
  const headerY = app.layout('id:statement-header')!.y;
  await app.scroll('id:register-list', 1200);
  expect(app.layout('id:statement-header')!.y).toBe(headerY);
  const kpi = () => app.texts('id:statement-kpi').join(' ');
  const chart = () => app.texts('id:statement-chart').join(' ');
  expect(kpi()).toContain('200 / 1002');
  expect(kpi()).toContain('1002 POSTINGS');
  expect(app.layout('id:statement-sign')).toBe(null);
  expect(chart()).toContain('2026-12 · -100.00 CNY');
  expect(kpi().replace(/\s/g, '')).toContain('Monthlyavg-100.00CNY');
  await pressAndWait(app, 'label:Next page', 'id:register-row-1000');
  expect(kpi()).toContain('2 / 1002');
  expect(kpi()).toContain('1002 POSTINGS');
  expect(chart()).toContain('2026-12 · -100.00 CNY');
  expect(kpi()).toContain('Employer');
  await pressAndWait(app, 'id:statement-details', 'Offsets / refunds');
  expect(app.texts().join(' ')).toContain('Offsets / refunds 0.00');
});

test('account stats signs preserve tiny and negative monthly amounts and full-period average', () => {
  const stats = {
    txCount: 10,
    postingCount: 10,
    currencies: [
      {
        currency: 'CNY',
        postingCount: 10,
        net: '-0.001',
        inflow: '-100',
        outflow: '99.999',
        refund: '99.999',
        monthlyAverage: '-0.0001',
        months: Array.from({ length: 10 }, (_, i) => ({
          month: '2026-' + String(i + 1).padStart(2, '0'),
          net: i === 0 ? '-100' : i === 9 ? '99.999' : '0',
        })),
        eod: [],
        topPayees: [{ payee: 'Employer', amount: '-100', count: 1 }],
      },
    ],
  };
  expect(metrics(stats).monthlyAvgFormatted).toBe('-0.0001');
  expect(metrics(stats).monthlyAvg).toBe(-0.0001);
  expect(metrics(stats).monthlyBars.at(-1)?.value).toBe(99.999);
  expect(metrics(stats).topPayees[0].sharePct).toBe(100);
  expect(metrics(stats).topPayees[0].amount).toBe('-100.00');
});

// The test launcher makes and removes the parent directory and T00 fixture.
storeTest(
  'account stats real QuickJS preserves matches, EOD, signs and both currencies across 1002 rows',
  async (store, api) => {
    const page = { offset: 0, limit: 1, sortDirection: 'asc' as const };
    const result = await api.queryRegister({
      ...page,
      filter: { ...EMPTY_REGISTER_FILTER, accountPrefix: 'Expenses:Food', payee: 'A' },
    });
    expect(result.rows[0].transaction?.postings.length).toBe(3);
    expect(result.rows[0].matchedPostingIndices).toEqual([0]);
    expect(result.rows[0].matchedNet).toEqual([{ currency: 'CNY', amount: '10' }]);
    expect(result.rows[0].runningBalance).toEqual(result.finalBalance);
    const meals = computeAccountPeriodMetrics(result.accountStats!, 'expenses', new Map(), false);
    expect(meals.monthlyBars[0].value).toBe(10);
    expect(meals.netByCurrency[0].amount).toBe('10.00');
    for (const sortDirection of ['asc', 'desc'] as const) {
      const cash = await api.queryRegister({
        ...page,
        sortDirection,
        filter: {
          ...EMPTY_REGISTER_FILTER,
          accountPrefix: 'Assets:Cash',
          dateFrom: '2026-05-14',
          dateTo: '2026-05-15',
        },
      });
      const stats = cash.accountStats!;
      expect(stats.txCount).toBe(2);
      expect(cash.totalCount).toBe(3);
      const points = computeAccountPeriodMetrics(stats, 'assets', new Map(), false).stepPoints;
      expect(points.map((p) => p.value)).toEqual([30, 30]);
      expect(points[1].assertion).toBe('pass');
      const opening = new Map([['CNY', parseExactDecimal('5')!]]);
      expect(
        computeAccountPeriodMetrics(stats, 'assets', opening, true).stepPoints.map((p) => p.value),
      ).toEqual([35, 30]);
    }

    const salary = {
      ...split(),
      date: '2026-06-01',
      memo: 'Salary',
      postings: [
        {
          ...split().postings[0],
          account: 'Income:Salary',
          amount: '-100',
          currency: 'CNY',
          payee: 'Employer',
          links: [],
        },
        { ...split().postings[2], account: 'Assets:Cash', amount: '100', currency: 'CNY' },
      ],
    };
    const transactions = Array.from({ length: 1002 }, (_, i) => {
      const tx = split();
      tx.date = '2026-0' + (6 + (i % 3)) + '-02';
      tx.postings = tx.postings.map((p, index) => ({
        ...p,
        account: index === 2 ? 'Assets:Cash' : 'Expenses:Food',
        currency: i % 2 ? 'USD' : 'CNY',
        amount: index === 2 ? '-0.02' : '0.01',
      }));
      return tx;
    });
    await api.createTransactionsBatch(
      { transactions: [salary, ...transactions] },
      result.snapshotVersion,
    );
    const income = await api.queryRegister({
      ...page,
      filter: { ...EMPTY_REGISTER_FILTER, accountPrefix: 'Income', payee: 'Employer' },
    });
    const view = metrics(income.accountStats!);
    expect(view.inflowByCurrency[0].amount).toBe('-100.00');
    expect(view.refundByCurrency).toEqual([]);
    expect(view.monthlyAvg).toBe(-100);
    expect(view.monthlyBars[0].value).toBe(view.monthlyAvg);
    expect(view.monthlyAvgFormatted).toBe(view.inflowByCurrency[0].amount);
    store.asOfDate = date;
    store.filter = {
      ...store.filter,
      dateTo: date,
      tag: 'lunch',
      tagScope: 'posting',
      link: '^group',
    };
    await store.init();
    await store.openAccountView('Expenses:Food');
    const stats = store.registerAccountStats!;
    expect(store.registerRows.size).toBe(200);
    expect(stats.txCount).toBe(1002);
    expect(stats.postingCount).toBe(1002);
    expect(
      stats.currencies.map((c) => [c.currency, c.postingCount, c.net, c.monthlyAverage]),
    ).toEqual([
      ['CNY', 501, '5.01', '1.67'],
      ['USD', 501, '5.01', '1.67'],
    ]);
    await store.ensureRangeLoaded(200, 999, true);
    expect(store.registerRows.size).toBe(1000);
    expect(store.registerAccountStats).toEqual(stats);
    const ids = new Set([...store.registerRows.values()].map((row) => row.transaction!.id));
    await store.setRegisterPage(1);
    expect(store.registerRows.size).toBe(2);
    for (const row of store.registerRows.values()) ids.add(row.transaction!.id);
    expect(ids.size).toBe(1002);
    expect(store.registerAccountStats).toEqual(stats);
    await store.reloadRegisterPreservingWindow();
    expect(store.registerAccountStats).toEqual(stats);
    await store.setFilter({ payee: 'Missing' });
    expect(store.registerTotalCount).toBe(0);
    expect(store.registerAccountStats).toEqual({ txCount: 0, postingCount: 0, currencies: [] });
  },
);
