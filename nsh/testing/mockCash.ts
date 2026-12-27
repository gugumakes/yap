import { t } from '../i18n';
import {
  EMPTY_REGISTER_FILTER,
  type BudgetCashFlowRequest,
  type BudgetCashActivityRequest,
  type BudgetCashFlowResponse,
  type BudgetCashActivityResponse,
} from '../api/types';
import { negWireDecimal as neg } from '../lib/decimal';
import {
  type Movement,
  type CashFlow,
  cashFlowRange,
  cashMovements,
  cashSeries,
  reserveMovements,
  automaticMovements,
  assignment,
} from '../features/budgets/budgetSeries';
import type { DemoLedgerBackend } from './mockBackend';

function cash(
  api: DemoLedgerBackend,
  { asOfDate: asOf, expectedVersion, horizon }: BudgetCashFlowRequest,
) {
  const overview = api.getBudgetOverview({ asOfDate: asOf });
  if (overview.snapshotVersion !== expectedVersion) throw Error('STALE_SNAPSHOT');
  const { from, to } = cashFlowRange(asOf, horizon, overview.budgetStartDate);
  const result = new Map<string, CashFlow>();
  if (from > asOf || !overview.pools.length) return result;
  const accounts = new Set(overview.onBudgetAccounts);
  const rows = new Map<string, Movement[]>();
  const changes = new Map<number, Movement[]>();
  function record(id: number, event: Movement) {
    const list = changes.get(id) ?? [];
    list.push(event);
    changes.set(id, list);
  }
  for (const p of overview.pools) rows.set(p.currency, []);
  for (const env of overview.envelopes) {
    for (const event of automaticMovements(env, from, asOf)) {
      record(env.id, event);
      rows.get(env.currency)?.push({ ...event, name: t('Autoallocate · {0}', env.name) });
    }
  }
  const filter = { ...EMPTY_REGISTER_FILTER, dateFrom: from, dateTo: to };
  const allocations = api.getBudgetAllocations({ dateFrom: from, dateTo: asOf });
  for (const a of allocations) {
    if (a.date < from || a.date > asOf) continue;
    if (a.fromEnvelope)
      record(a.fromEnvelope, assignment(a, false, a.fromEnvelopeName ?? t('Allocation')));
    if (a.toEnvelope)
      record(a.toEnvelope, assignment(a, true, a.toEnvelopeName ?? t('Allocation')));
    if (a.fromEnvelope && a.toEnvelope) continue;
    rows
      .get(a.currency)
      ?.push(
        assignment(a, !!a.toEnvelope, a.toEnvelopeName ?? a.fromEnvelopeName ?? t('Allocation')),
      );
  }
  let offset = 0;
  while (accounts.size) {
    const page = api.queryRegister({ filter, sortDirection: 'asc', limit: 500, offset });
    if (page.snapshotVersion !== overview.snapshotVersion)
      throw Error(t('Refresh the budget to see the latest cash flow.'));
    for (const row of page.rows)
      if (row.transaction && row.transaction.date >= from && row.transaction.date <= to) {
        for (const [currency, event] of cashMovements(row.transaction, accounts))
          rows.get(currency)?.push(event);
      }
    offset += page.rows.length;
    if (offset >= page.totalCount || !page.rows.length) break;
  }
  // Use the same settlement versions as the displayed budget. A posted expense
  // releases its target currency's reserve, even if paid from a different pool.
  offset = 0;
  while (overview.envelopes.length && accounts.size) {
    const page = api.getBudgetResolutionItems({ asOfDate: asOf, offset, limit: 200 });
    if (page.snapshotVersion !== overview.snapshotVersion || page.asOfDate !== asOf)
      throw Error(t('Refresh the budget to see the latest cash flow.'));
    for (const item of page.items) {
      if (item.conflict || item.date < from || item.date > asOf) continue;
      for (const [index, p] of item.parts.entries()) {
        const status = item.statuses[index];
        if (
          !p.envelopeId ||
          !p.targetAmount ||
          (status !== 'direct' &&
            status !== 'settled' &&
            status !== 'refunded' &&
            status !== 'refund')
        )
          continue;
        record(p.envelopeId, {
          date: item.date,
          series: 1,
          name: t('Payment'),
          amount: status === 'refund' ? p.targetAmount : neg(p.targetAmount),
        });
      }
    }
    offset += page.items.length;
    if (offset >= page.total || !page.items.length || page.items.at(-1)!.date < from) break;
  }
  const reserves = new Map<string, Movement[]>();
  for (const env of overview.envelopes) {
    const events = changes.get(env.id);
    if (!events) continue;
    const list = reserves.get(env.currency) ?? [];
    for (const event of reserveMovements(env, events)) list.push(event);
    reserves.set(env.currency, list);
  }
  for (const pool of overview.pools) {
    result.set(
      pool.currency,
      cashSeries(pool, rows.get(pool.currency)!, reserves.get(pool.currency) ?? [], from, asOf, to),
    );
  }
  return result;
}

export function mockCashFlow(
  api: DemoLedgerBackend,
  input: BudgetCashFlowRequest,
): BudgetCashFlowResponse {
  const series = Array.from(cash(api, input), ([currency, { opening, points }]) => ({
    currency,
    opening,
    points,
  }));
  return { snapshotVersion: input.expectedVersion, asOfDate: input.asOfDate, series };
}

export function mockCashActivity(
  api: DemoLedgerBackend,
  input: BudgetCashActivityRequest,
): BudgetCashActivityResponse {
  const activity = cash(api, input).get(input.currency)?.activity ?? [];
  const { asOfDate, offset, limit } = input;
  const future = activity.filter((row) => row.date > asOfDate);
  const posted = activity.filter((row) => row.date <= asOfDate).reverse();
  const rows = [...future, ...posted]
    .slice(offset, offset + limit)
    .map((row) => ({ ...row, transactionId: row.transactionId ?? null }));
  return { snapshotVersion: input.expectedVersion, asOfDate, total: activity.length, rows };
}
