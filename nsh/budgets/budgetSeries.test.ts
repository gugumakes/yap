import type { LedgerApi } from '../api/nativeClient';
import { test, expect } from 'nsh/test';
import { createMockLedgerApi } from '../testing/mockBridge';
import type { BudgetCashFlowResponse } from '../api/types';
import { fundingStart } from '../lib/ledger/budget';
import { clipSeries, loadCashFlow } from './budgetSeries';
import { isZeroWire, subWireDecimals } from '../lib/decimal';

test('narrowing a plot keeps exact day-end balances at both edges', () => {
  const points = clipSeries(
    [
      { date: '2026-02-01', values: ['0', '110.000000000000000001', '200'] },
      { date: '2026-02-03', values: ['20.0', '110.000000000000000001', '200'] },
      { date: '2026-02-04', values: ['20.0', '110.000000000000000001', '200'] },
      { date: '2026-02-05', values: ['21.0', '110.000000000000000001', '200'] },
    ],
    '2026-02-02',
    '2026-02-06',
  );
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
  let upcoming = 0;
  for (const env of summary.envelopes) {
    const { days: points } = await api.readEnvelopeDetail({
      envelopeId: env.id,
      expectedVersion: summary.snapshotVersion,
      asOfDate: summary.asOfDate,
      selected: summary.asOfDate,
      displayScale: 2,
      estimates: [],
      scope: 'period',
    });
    const now = points.find((p) => p.date === summary.asOfDate)!;
    const scheduled = subWireDecimals(points.at(-1)!.values[0], now.values[0]);
    expect(isZeroWire(subWireDecimals(scheduled, env.scheduledInPeriod))).toBe(true);
    if (!isZeroWire(scheduled)) upcoming++;
    if (env.cadence.kind === 'total' || !env.carryoverIn.startsWith('-'))
      expect(isZeroWire(subWireDecimals(now.values[0], env.confirmedSpent))).toBe(true);
  }
  expect(upcoming).toBeGreaterThan(0);
});

test('detail and payment reads reject stale versions and use no client-side history pages', async () => {
  const api = createMockLedgerApi();
  const asOfDate = '2026-11-30';
  const overview = await api.getBudgetOverview({ asOfDate });
  const food = overview.envelopes.find((e) => e.name === 'Food & Dining')!;
  const base = { asOfDate, expectedVersion: overview.snapshotVersion, envelopeId: food.id };
  const request = {
    ...base,
    selected: asOfDate,
    displayScale: 2,
    estimates: [],
    scope: 'period' as const,
  };
  const unexpected = async () => {
    throw Error('Unexpected additional read');
  };
  api.getBudgetOverview = api.getBudgetResolutionItems = api.getBudgetAllocations = unexpected;
  const detail = await api.readEnvelopeDetail(request);
  expect(detail.transactionIds).toEqual(food.periodActivityTxIds);
  // The market receipt has two expense legs attributed to the same envelope.
  const payment = { ...base, transactionId: 2026111645000307 };
  const balance = await api.readPaymentBalance(payment);
  const parts = detail.rows.filter((r) => r.transactionId === payment.transactionId);
  expect(parts.map((r) => r.amount)).toEqual(['258.80', '88.00']);
  expect(subWireDecimals(balance!.before, balance!.after)).toBe('346.80');
  const expectedVersion = base.expectedVersion + 1;
  await expect(api.readEnvelopeDetail({ ...request, expectedVersion })).rejects.toThrow(
    'STALE_SNAPSHOT',
  );
  await expect(api.readPaymentBalance({ ...payment, expectedVersion })).rejects.toThrow(
    'STALE_SNAPSHOT',
  );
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

test('draft funding respects the anchor, leap days and multi-week periods', () => {
  const monthly = { kind: 'months' as const, count: 1, anchor: '2024-01-31' };
  expect(fundingStart(monthly, '2023-12-25')).toBe(monthly.anchor);
  expect(fundingStart(monthly, '2024-02-28')).toBe(monthly.anchor);
  expect(fundingStart(monthly, '2024-03-30')).toBe('2024-02-29');
  expect(fundingStart(monthly, '2024-03-31')).toBe('2024-03-31');
  expect(fundingStart({ kind: 'weeks', count: 2, anchor: '2024-02-20' }, '2024-03-09')).toBe(
    '2024-03-05',
  );
});
