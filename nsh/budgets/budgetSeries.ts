import type { LedgerApi } from '../api/nativeClient';
import { t } from '../i18n';
import {
  type BudgetCashFlowRequest,
  type BudgetCashActivityRequest,
  type BudgetOverviewDto,
  type BudgetEnvelopeEvaluationDto,
} from '../api/types';
import {
  isNegativeWire,
  isZeroWire,
  defaultDisplayDecimals,
  formatAmountDisplay,
} from '../lib/decimal';

export interface Point {
  date: string;
  values: [string, string, string];
}

export function fmt(value: string | null, currency: string) {
  return value === null
    ? t('Pending')
    : formatAmountDisplay(value, { minDecimals: defaultDisplayDecimals(currency) });
}
export function autoAllocationNotice(env: BudgetEnvelopeEvaluationDto) {
  if (!env.autoAllocateRules?.length) return null;
  if (isNegativeWire(env.periodAssigned))
    return { label: t('Negative assigned'), amount: env.periodAssigned };
  if (!isZeroWire(env.autoAllocationShortfall ?? '0'))
    return { label: t('Autoallocate shortfall'), amount: env.autoAllocationShortfall! };
  return null;
}

// Zoom a cumulative step chart without recomputing any ledger amounts.
export function clipSeries(days: Point[], from: string, to: string): Point[] {
  const at = (date: string) => ({ date, values: days.findLast((day) => day.date <= date)!.values });
  if (from === to) return [at(from)];
  return [at(from), ...days.filter((day) => day.date > from && day.date < to), at(to)];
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
  rows: Awaited<ReturnType<LedgerApi['getBudgetCashActivity']>>['rows'];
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
