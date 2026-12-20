import { test, expect } from 'bun:test';
import { DemoLedgerBackend } from '../../api/mockBackend';
import type { BudgetCashFlowResponse, LedgerApi, TransactionDto } from '../../api/types';
import {
  buildSeries,
  cashMovements,
  cashSeries,
  cashFlowRange,
  reserveMovements,
  loadCashFlow,
  loadCashActivity,
  loadEnvelopeSeries,
  projectedAllocations,
  autoAllocationNotice,
  type Movement,
} from './budgetSeries';
import { isZeroWire, subWireDecimals } from '../../lib/decimal';

test('cash flow nets internal transfers by currency, including split postings and exchange', () => {
  const accounts = new Set(['Assets:Bank', 'Assets:Cash']);
  const posting = (account: string, amount: string, currency = 'CNY') => ({
    account,
    amount,
    currency,
    payee: null,
    memo: null,
    tags: [],
    autoTrading: false,
  });
  const tx: TransactionDto = {
    id: 1,
    kind: 'standard',
    project: null,
    tags: [],
    memo: 'Transfer',
    date: '2026-02-01',
    status: 'cleared',
    postings: [posting('Assets:Bank', '-100-5'), posting('Assets:Cash', '105')],
  };
  expect(cashMovements(tx, accounts)).toEqual([]);
  tx.postings = [
    posting('Assets:Bank', '-10', 'AUD'),
    posting('Assets:Cash', '40'),
    posting('Expenses:Food', '2'),
  ];
  tx.kind = 'exchange';
  expect(cashMovements(tx, accounts)).toEqual([
    ['AUD', expect.objectContaining({ amount: '10', series: 2 })],
    ['CNY', expect.objectContaining({ amount: '40', series: 0 })],
  ]);
});

test('narrowing a plot retains earlier funding, same-day refunds and exact projected totals', () => {
  const rows: Movement[] = [
    { date: '2026-02-01', amount: '50.000000000000000001', series: 1, name: 'Allocation' },
    { date: '2026-02-03', amount: '20.1', series: 0, name: 'Lunch' },
    { date: '2026-02-03', amount: '-0.1', series: 0, name: 'Refund' },
    { date: '2026-02-05', amount: '1', series: 0, name: 'Upcoming' },
  ];
  const points = buildSeries(rows, '2026-02-02', '2026-02-04', '2026-02-06', ['0', '60', '200']);
  expect(points.map((p) => p.date)).toEqual([
    '2026-02-02',
    '2026-02-03',
    '2026-02-04',
    '2026-02-05',
    '2026-02-06',
  ]);
  expect(points[0]!.values).toEqual(['0', '110.000000000000000001', '200']);
  expect(points[2]!.values[0]).toBe('20.0');
  expect(points[4]!.values[0]).toBe('21.0');
});

test('cash flow uses all pages, excludes transfers between envelopes and rejects stale snapshots', async () => {
  const api = new DemoLedgerBackend();
  const summary = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
  const query = api.queryRegister.bind(api);
  let pages = 0;
  api.queryRegister = (input) => {
    pages++;
    return query({ ...input, limit: 2 });
  };
  const task = new AbortController();
  const before = await loadCashFlow(api, summary, 90, task.signal);
  expect(pages).toBeGreaterThan(1);
  const allocations = api.getBudgetAllocations.bind(api);
  api.getBudgetAllocations = async (filter) => [
    ...(await allocations(filter)),
    {
      id: 123,
      date: '2026-11-12',
      amount: '99',
      currency: 'CNY',
      fromEnvelope: 1,
      toEnvelope: 2,
      fromEnvelopeName: 'Home',
      toEnvelopeName: 'Dining',
      memo: null,
    },
  ];
  expect(await loadCashFlow(api, summary, 90, task.signal)).toEqual(before);
  await expect(
    loadCashFlow(
      api,
      { ...summary, snapshotVersion: summary.snapshotVersion + 1 },
      90,
      task.signal,
    ),
  ).rejects.toThrow('Refresh');
});

test('envelope plot agrees with the authoritative spending subtotal and does not count scheduled transactions early', async () => {
  const api = new DemoLedgerBackend();
  const summary = await api.getBudgetOverview({ asOfDate: '2026-11-15' });
  const task = new AbortController();
  let upcoming = 0;
  for (const env of summary.envelopes) {
    const rows = await loadEnvelopeSeries(api, summary, env, task.signal);
    const points = buildSeries(
      rows,
      env.periodStart ?? '2026-01-01',
      summary.asOfDate,
      env.periodEnd ?? '2027-01-01',
    );
    const now = points.find((p) => p.date === summary.asOfDate)!;
    const scheduled = subWireDecimals(points.at(-1)!.values[0], now.values[0]);
    expect(isZeroWire(subWireDecimals(scheduled, env.scheduledInPeriod))).toBe(true);
    if (!isZeroWire(scheduled)) upcoming++;
    if (env.cadence.kind === 'total' || !env.carryoverIn.startsWith('-'))
      expect(isZeroWire(subWireDecimals(now.values[0], env.confirmedSpent))).toBe(true);
  }
  expect(upcoming).toBeGreaterThan(0);
});

test('Funds carries in prior cash, while scheduled transactions only affect future points', async () => {
  const api = new DemoLedgerBackend();
  const overview = await api.getBudgetOverview({ asOfDate: '2026-12-19' });
  const from = '2026-12-01';
  const asOf = overview.asOfDate;
  const to = '2026-12-31';
  const flow = cashSeries(
    { ...overview.pools[0]!, cashPool: '4000', reservedTotal: '1500' },
    [
      { date: from, amount: '2000', series: 0, name: 'Salary' },
      { date: from, amount: '2500', series: 1, name: 'Rent' },
      { date: '2026-12-10', amount: '3000', series: 2, name: 'Bill' },
      { date: to, amount: '600', series: 2, name: 'Scheduled' },
    ],
    [
      { date: from, amount: '2500', series: 1, name: 'Rent' },
      { date: '2026-12-10', amount: '-1000', series: 1, name: 'Payment' },
    ],
    from,
    asOf,
    to,
  );
  expect(flow.opening).toBe('5000');
  expect(flow.points[0]!.values).toEqual(['7000', '2500', '0']);
  expect(flow.points.find((p) => p.date === asOf)!.values).toEqual(['7000', '1500', '3000']);
  expect(flow.points.at(-1)!.values).toEqual(['7000', '1500', '3600']);
});

test('an overdrawn envelope releases only its reserve and a refund first covers the deficit', async () => {
  const api = new DemoLedgerBackend();
  const summary = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
  const env = summary.envelopes[0]!;
  const changes = reserveMovements(
    { ...env, trueBalances: env.trueBalances.map((b) => ({ ...b, available: '20' })) },
    [
      { date: '2026-11-01', amount: '100', series: 1, name: 'Allocation' },
      { date: '2026-11-02', amount: '-150', series: 1, name: 'Bill' },
      { date: '2026-11-03', amount: '70', series: 1, name: 'Refund' },
    ],
  );
  expect(changes.reverse().map((e) => e.amount)).toEqual(['100', '-100', '20']);
});

test('the chart clips activity to the budget period and reconciles every pool at the viewing date', async () => {
  const api = new DemoLedgerBackend();
  const asOfDate = '2026-11-30';
  const from = '2026-11-20';
  const initial = await api.getBudgetOverview({ asOfDate });
  await api.setBudgetStartDate(from, initial.snapshotVersion);
  const summary = await api.getBudgetOverview({ asOfDate });
  const task = new AbortController();
  const flows = await loadCashFlow(api, summary, 90, task.signal);
  expect(cashFlowRange(asOfDate, 7, from).from).toBe('2026-11-23');
  expect(flows.get('CNY')!.activity.length).toBeGreaterThan(0);
  const previous = await api.getBudgetOverview({ asOfDate: '2026-11-19' });
  expect((await loadCashFlow(api, previous, 90, task.signal)).size).toBe(0);
  for (const pool of summary.pools) {
    const flow = flows.get(pool.currency)!;
    expect(flow.points[0]!.date).toBe(from);
    expect(flow.activity.every((e) => e.date >= from)).toBe(true);
    const priorCash = previous.pools.find((p) => p.currency === pool.currency)?.cashPool ?? '0';
    expect(isZeroWire(subWireDecimals(flow.opening, priorCash))).toBe(true);
    const [funds, reserved, outflow] = flow.points.find((p) => p.date === asOfDate)!.values;
    const ready = subWireDecimals(subWireDecimals(funds, outflow), reserved);
    expect(isZeroWire(subWireDecimals(ready, pool.readyToAssign))).toBe(true);
  }
});

test('historical reserve points match daily balances in the demo ledger', async () => {
  const api = new DemoLedgerBackend();
  const summary = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
  const payments = api.getBudgetResolutionItems.bind(api);
  api.getBudgetResolutionItems = (input) => payments({ ...input, limit: 2 });
  const flows = await loadCashFlow(api, summary, 90, new AbortController().signal);
  for (const [currency, flow] of flows) {
    for (const point of flow.points) {
      if (point.date > summary.asOfDate) break;
      const day = await api.getBudgetOverview({ asOfDate: point.date });
      const reserved = day.pools.find((p) => p.currency === currency)?.reservedTotal ?? '0';
      expect(isZeroWire(subWireDecimals(point.values[1], reserved))).toBe(true);
    }
  }
});

test('automatic funding, manual returns and projected grants reconcile without writing history', async () => {
  const api = new DemoLedgerBackend();
  const opening = '2026-11-01';
  const saved = await api.upsertBudgetEnvelope(
    {
      name: 'Moving costs',
      project: null,
      currency: 'CNY',
      categories: [],
      matchAllOutflows: false,
      cadence: { kind: 'months', count: 1, anchor: opening },
      target: '100',
      autoAllocateRules: [{ from: opening, target: '100' }],
      archived: false,
    },
    (await api.getWorkspaceSummary()).snapshotVersion,
  );
  const id = saved.entityId!;
  const release = await api.upsertBudgetAllocation(
    {
      date: '2026-11-04',
      currency: 'CNY',
      fromEnvelope: id,
      toEnvelope: null,
      amount: '25',
      memo: 'Return',
    },
    saved.snapshotVersion,
  );
  const snapshot = await api.getBudgetOverview({ asOfDate: '2026-11-30' });
  const env = snapshot.envelopes.find((e) => e.id === id)!;
  expect(autoAllocationNotice(env)).toBeNull();
  expect(autoAllocationNotice({ ...env, periodAssigned: '-25' })).toEqual({
    label: 'Negative assigned',
    amount: '-25',
  });
  const signal = new AbortController().signal;
  const events = await loadEnvelopeSeries(api, snapshot, env, signal, true);
  expect(events).toEqual([
    { date: opening, name: 'Autoallocate', series: 1, amount: '100' },
    { date: '2026-11-04', name: 'Return', series: 1, amount: '-25' },
  ]);
  const series = (await loadCashFlow(api, snapshot, 60, signal)).get('CNY')!;
  for (const date of [opening, '2026-11-04', snapshot.asOfDate]) {
    const actual = series.points.find((p) => p.date === date)!.values[1];
    const day = await api.getBudgetOverview({ asOfDate: date });
    const expected = day.pools.find((p) => p.currency === 'CNY')!.reservedTotal;
    expect(isZeroWire(subWireDecimals(actual, expected))).toBe(true);
  }
  expect(await projectedAllocations(api, snapshot, id, '2027-01-31')).toEqual([
    { date: '2026-12-01', name: 'Autoallocate', series: 1, amount: '25' },
  ]);
  expect(await api.getBudgetAllocations({ envelopeId: id })).toHaveLength(1);
  expect((await api.getWorkspaceSummary()).snapshotVersion).toBe(release.snapshotVersion);
  await api.undoLastAction();
  await expect(projectedAllocations(api, snapshot, id, '2027-01-31')).rejects.toThrow('Refresh');
});

test('native cash flow uses one aggregate, without register, resolution or allocation pages', async () => {
  const api: LedgerApi = new DemoLedgerBackend();
  const asOfDate = '2026-11-30';
  const summary = await api.getBudgetOverview({ asOfDate });
  const expectedVersion = summary.snapshotVersion;
  const signal = new AbortController().signal;
  const response: BudgetCashFlowResponse = {
    asOfDate,
    snapshotVersion: expectedVersion,
    series: summary.pools.map(({ currency }) => ({
      currency,
      opening: '0.000000000000000001',
      points: [{ date: asOfDate, values: ['9007199254740993.01', '0', '0'] }],
    })),
  };
  let calls = 0;
  api.getBudgetCashFlow = async (input) => {
    expect(input).toEqual({ asOfDate, expectedVersion, horizon: 180 });
    calls++;
    return response;
  };
  const unexpected = async () => {
    throw Error('Unexpected detail request');
  };
  api.queryRegister = api.getBudgetResolutionItems = api.getBudgetAllocations = unexpected;
  const result = await loadCashFlow(api, summary, 180, signal);
  expect(calls).toBe(1);
  expect(result.size).toBe(summary.pools.length);
  expect(result.get('CNY')).toEqual({
    opening: '0.000000000000000001',
    activity: [],
    points: [{ date: asOfDate, values: ['9007199254740993.01', '0', '0'] }],
  });

  response.snapshotVersion++;
  await expect(loadCashFlow(api, summary, 180, signal)).rejects.toThrow('Refresh');
  response.snapshotVersion--;
  response.asOfDate = '2026-11-29';
  await expect(loadCashFlow(api, summary, 180, signal)).rejects.toThrow('Refresh');
  const task = new AbortController();
  const pending = loadCashFlow(api, summary, 180, task.signal);
  task.abort();
  await expect(pending).rejects.toThrow(/abort/i);
});

test('demo activity pages put upcoming first, then reverse posted rows across the page boundary', async () => {
  const api = new DemoLedgerBackend();
  const signal = new AbortController().signal;
  const input = {
    asOfDate: '2026-11-30',
    expectedVersion: 1,
    currency: 'CNY',
    horizon: 30,
    limit: 3,
  };
  const activity: Movement[] = ['29', '30', '30', '01', '01'].map((day, i) => ({
    name: String(i),
    date: (i < 3 ? '2026-11-' : '2026-12-') + day,
    amount: '1',
    series: 0,
  }));
  const page = async (offset: number) => {
    const data = await loadCashActivity(api, { ...input, offset }, activity, signal);
    expect(data.total).toBe(5);
    return data.rows.map((row) => row.name);
  };
  expect(await page(0)).toEqual(['3', '4', '2']);
  expect(await page(3)).toEqual(['1', '0']);
  input.asOfDate = '2026-12-01';
  expect(await page(0)).toEqual(['4', '3', '2']);
});
