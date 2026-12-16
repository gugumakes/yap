import { test, expect } from 'bun:test';
import { DemoLedgerBackend } from '../../api/mockBackend';
import type { TransactionDto } from '../../api/types';
import {
  buildSeries,
  cashMovements,
  loadCashFlow,
  loadEnvelopeSeries,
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
