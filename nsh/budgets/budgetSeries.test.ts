import type { LedgerApi } from '../api/nativeClient';
import { test, expect } from 'nsh/test';
import { createMockLedgerApi } from '../testing/mockBridge';
import type { BudgetCashFlowResponse } from '../api/types';
import { buildSeries, loadCashFlow, loadEnvelopeSeries, type Movement } from './budgetSeries';
import { isZeroWire, subWireDecimals } from '../lib/decimal';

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

test('envelope plot agrees with the authoritative spending subtotal and does not count scheduled transactions early', async () => {
  const api = createMockLedgerApi();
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

test('native cash flow uses one aggregate, without register, resolution or allocation pages', async () => {
  const api: LedgerApi = createMockLedgerApi();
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
