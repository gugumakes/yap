import type { LedgerApi } from '../api/nativeClient';
import { t } from '../i18n';
import {
  type BudgetCashFlowRequest,
  type BudgetCashActivityRequest,
  type BudgetOverviewDto,
  type BudgetEnvelopeEvaluationDto,
  type BudgetAllocationDto,
} from '../api/types';
import {
  addWireDecimals as add,
  subWireDecimals as sub,
  negWireDecimal as neg,
  isNegativeWire,
  isZeroWire,
  defaultDisplayDecimals,
  formatAmountDisplay,
} from '../lib/decimal';

export interface Movement {
  date: string;
  name: string;
  amount: string;
  series: 0 | 1 | 2;
  transactionId?: number;
  expenseIndex?: number;
  paidFrom?: string;
  estimate?: number;
  pending?: boolean;
}
export interface Point {
  date: string;
  values: [string, string, string];
}

export function fmt(value: string | null, currency: string) {
  return value === null
    ? t('Pending')
    : formatAmountDisplay(value, { minDecimals: defaultDisplayDecimals(currency) });
}
export const positive = (v: string) => (isNegativeWire(v) ? '0' : v);
export const maxAmount = (a: string, b: string) => (isNegativeWire(sub(a, b)) ? b : a);
export const byDate = (a: Movement, b: Movement) => a.date.localeCompare(b.date);

export function autoAllocationNotice(env: BudgetEnvelopeEvaluationDto) {
  if (!env.autoAllocateRules?.length) return null;
  if (isNegativeWire(env.periodAssigned))
    return { label: t('Negative assigned'), amount: env.periodAssigned };
  if (!isZeroWire(env.autoAllocationShortfall ?? '0'))
    return { label: t('Autoallocate shortfall'), amount: env.autoAllocationShortfall! };
  return null;
}

export function automaticMovements(
  env: BudgetEnvelopeEvaluationDto,
  from: string,
  to: string,
): Movement[] {
  return (env.autoAllocations ?? [])
    .filter((grant) => grant.date >= from && grant.date <= to)
    .map(({ date, amount }) => ({ date, amount, series: 1, name: t('Autoallocate') }));
}

// Only request the displayed forecast horizon. An unbounded history query
// would also replay every daily rule through year 9999.
export async function projectedAllocations(
  api: Pick<LedgerApi, 'getBudgetOverview'>,
  overview: BudgetOverviewDto,
  envelopeId: number,
  through: string,
): Promise<Movement[]> {
  if (through <= overview.asOfDate) return [];
  const projection = await api.getBudgetOverview({ asOfDate: through });
  const env = projection.envelopes.find((e) => e.id === envelopeId);
  if (
    !env ||
    projection.snapshotVersion !== overview.snapshotVersion ||
    projection.asOfDate !== through
  )
    throw Error(t('Refresh the budget to see the latest projections.'));
  return automaticMovements(env, overview.asOfDate, through).filter(
    (e) => e.date > overview.asOfDate,
  );
}

// Use exact ledger decimals until mapping the finished series onto screen coordinates.
export function buildSeries(
  events: readonly Movement[],
  from: string,
  asOf: string,
  to: string,
  opening: Point['values'] = ['0', '0', '0'],
): Point[] {
  const days = new Set([from, to]);
  if (from <= asOf && asOf <= to) days.add(asOf);
  for (const e of events) if (e.date >= from && e.date <= to) days.add(e.date);
  const values: Point['values'] = [...opening];
  let i = 0;
  return [...days].sort().map((date) => {
    while (i < events.length && events[i]!.date <= date) {
      const e = events[i++]!;
      values[e.series] = add(values[e.series], e.amount);
    }
    return { date, values: [...values] };
  });
}

// Net the on-budget legs within each currency first. A transfer between two
// participating accounts must not inflate both sides of the cash flow chart.
export function assignment(a: BudgetAllocationDto, into: boolean, name: string): Movement {
  return { date: a.date, name: a.memo || name, amount: into ? a.amount : neg(a.amount), series: 1 };
}

export interface CashFlow {
  opening: string;
  points: Point[];
}

function checkCashSnapshot(
  request: BudgetCashFlowRequest,
  response: { snapshotVersion: number; asOfDate: string },
) {
  if (
    request.expectedVersion !== response.snapshotVersion ||
    request.asOfDate !== response.asOfDate
  )
    throw Error(t('Refresh the budget to see the latest cash flow.'));
}

export type CashActivityPage = {
  total: number;
  rows: Pick<Movement, 'date' | 'name' | 'amount' | 'series'>[];
};

export async function loadCashActivity(
  api: Pick<LedgerApi, 'getBudgetCashActivity'>,
  input: BudgetCashActivityRequest,
  signal: AbortSignal,
): Promise<CashActivityPage> {
  signal.throwIfAborted();
  const page = await api.getBudgetCashActivity(input);
  signal.throwIfAborted();
  checkCashSnapshot(input, page);
  return page;
}

export async function loadCashFlow(
  api: Pick<LedgerApi, 'getBudgetCashFlow'>,
  overview: BudgetOverviewDto,
  horizon: number,
  signal: AbortSignal,
) {
  const asOf = overview.asOfDate;
  const result = new Map<string, CashFlow>();
  if ((overview.budgetStartDate && overview.budgetStartDate > asOf) || !overview.pools.length)
    return result;
  signal.throwIfAborted();
  const input = { asOfDate: asOf, expectedVersion: overview.snapshotVersion, horizon };
  const response = await api.getBudgetCashFlow(input);
  signal.throwIfAborted();
  checkCashSnapshot(input, response);
  for (const { currency, opening, points } of response.series) {
    if (!points.some((p) => p.date === asOf))
      throw Error(t('Missing cash flow balance for {0} on {1}.', currency, asOf));
    result.set(currency, { opening, points });
  }
  return result;
}

export async function loadEnvelopeSeries(
  api: Pick<LedgerApi, 'getBudgetAllocations' | 'getBudgetResolutionItems'>,
  overview: BudgetOverviewDto,
  env: BudgetEnvelopeEvaluationDto,
  signal: AbortSignal,
  allPeriods = false,
) {
  const asOf = overview.asOfDate;
  const from =
    [allPeriods ? null : env.periodStart, overview.budgetStartDate]
      .filter((d): d is string => !!d)
      .sort()
      .at(-1) ?? '0001-01-01';
  const to = (allPeriods ? null : env.periodEnd) ?? '9999-12-31';
  const events = automaticMovements(env, from, asOf < to ? asOf : to);
  if (from > to) return events;
  const allocations = await api.getBudgetAllocations({
    envelopeId: env.id,
    dateFrom: from,
    dateTo: to,
  });
  for (const a of allocations) {
    const into = a.toEnvelope === env.id;
    events.push(
      assignment(
        a,
        into,
        into
          ? t('From {0}', a.fromEnvelopeName ?? t('unassigned funds'))
          : t('To {0}', a.toEnvelopeName ?? t('unassigned funds')),
      ),
    );
  }
  // Preserve historical attribution. A confirmation after the selected day
  // may change earlier payments and must never leak into their historical view.
  async function payments(cutoff: string, future: boolean) {
    let offset = 0;
    while (true) {
      signal.throwIfAborted();
      const page = await api.getBudgetResolutionItems({
        asOfDate: cutoff,
        envelopeId: env.id,
        offset,
        limit: 200,
      });
      if (page.snapshotVersion !== overview.snapshotVersion || page.asOfDate !== cutoff)
        throw Error(t('Refresh the budget to see the latest payments.'));
      for (const item of page.items) {
        if (item.conflict || item.date < from || item.date > to || item.date > asOf !== future)
          continue;
        for (const [i, p] of item.parts.entries()) {
          if (
            p.envelopeId !== env.id ||
            (!p.targetAmount && !allPeriods) ||
            (p.kind !== 'expense' && p.kind !== 'refund')
          )
            continue;
          if (p.kind === 'refund' && item.statuses[i] !== 'refund') continue;
          const account =
            item.expenses.find((e) => e.index === p.expenseIndex)?.account ?? env.name;
          events.push({
            date: item.date,
            transactionId: item.transactionId,
            expenseIndex: p.expenseIndex ?? undefined,
            paidFrom: item.payments.find((leg) => leg.index === p.paymentIndex)?.account,
            name: account,
            amount: p.targetAmount
              ? p.kind === 'refund'
                ? neg(p.targetAmount)
                : p.targetAmount
              : '0',
            pending: !p.targetAmount,
            series: 0,
          });
        }
      }
      offset += page.items.length;
      if (offset >= page.total || !page.items.length || itemBefore(page.items.at(-1)?.date)) break;
    }
    function itemBefore(date?: string) {
      return !!date && (date < from || (future && date <= asOf));
    }
  }
  if (from <= asOf) await payments(asOf, false);
  if (to > asOf) await payments(to, true);
  return events.sort(byDate);
}
