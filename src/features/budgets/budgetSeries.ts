import { t } from '#yap-i18n';
import {
  EMPTY_REGISTER_FILTER,
  type LedgerApi,
  type BudgetCashFlowRequest,
  type BudgetCashActivityRequest,
  type BudgetOverviewDto,
  type CurrencyBudgetPoolDto,
  type BudgetEnvelopeEvaluationDto,
  type TransactionDto,
  type BudgetAllocationDto,
} from '../../api/types';
import { formatCalendarDate, nudgeIsoDate } from '../../lib/date';
import {
  addWireDecimals as add,
  subWireDecimals as sub,
  negWireDecimal as neg,
  isNegativeWire,
  isZeroWire,
  parsePostingAmount,
  formatExactDecimal,
  defaultDisplayDecimals,
  formatAmountDisplay,
} from '../../lib/decimal';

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
export function stamp(iso: string, year = false) {
  return formatCalendarDate(new Date(iso + 'T00:00:00Z'), year ? 'fullDate' : 'date');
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
export function cashMovements(tx: TransactionDto, accounts: Set<string>): [string, Movement][] {
  const net = new Map<string, string>();
  for (const p of tx.postings) {
    if (!accounts.has(p.account) || p.autoTrading) continue;
    const amount = parsePostingAmount(p.amount);
    if (!amount) throw Error(t('Invalid posting amount'));
    net.set(p.currency, add(net.get(p.currency) ?? '0', formatExactDecimal(amount.sum)));
  }
  const name =
    tx.memo ||
    tx.postings.find((p) => p.payee)?.payee ||
    tx.postings.find((p) => !accounts.has(p.account) && !p.autoTrading)?.account ||
    t('Transfer');
  const rows: [string, Movement][] = [];
  for (const [currency, value] of net) {
    if (isZeroWire(value)) continue;
    const out = isNegativeWire(value);
    rows.push([
      currency,
      {
        date: tx.date,
        transactionId: tx.id,
        name,
        amount: out ? neg(value) : value,
        series: out ? 2 : 0,
      },
    ]);
  }
  return rows;
}

export function assignment(a: BudgetAllocationDto, into: boolean, name: string): Movement {
  return { date: a.date, name: a.memo || name, amount: into ? a.amount : neg(a.amount), series: 1 };
}

export interface CashFlow {
  opening: string;
  activity: Movement[];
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
  activity: Movement[],
  signal: AbortSignal,
): Promise<CashActivityPage> {
  signal.throwIfAborted();
  if (api.getBudgetCashActivity) {
    const page = await api.getBudgetCashActivity(input);
    signal.throwIfAborted();
    checkCashSnapshot(input, page);
    return page;
  }
  // Only the demo ledger keeps chronological activity in the chart response.
  // Read upcoming rows forwards, then posted rows backwards, including same-day ties.
  const { asOfDate, offset, limit } = input;
  const upcoming = activity.findIndex((row) => row.date > asOfDate);
  const split = upcoming === -1 ? activity.length : upcoming;
  const futureCount = activity.length - split;
  const rows = [];
  for (let i = offset; i < Math.min(activity.length, offset + limit); i++) {
    rows.push(activity[i < futureCount ? split + i : activity.length - 1 - i]!);
  }
  return { total: activity.length, rows };
}

export function cashFlowRange(asOf: string, horizon: number, budgetStart: string | null) {
  const start = nudgeIsoDate(asOf, -horizon);
  return {
    from: budgetStart && budgetStart > start ? budgetStart : start,
    to: nudgeIsoDate(asOf, horizon),
  };
}

// Reverse each envelope's dated changes from the signed closing balance. A
// deficit in one envelope can't cancel a positive reserve in another.
export function reserveMovements(env: BudgetEnvelopeEvaluationDto, changes: Movement[]) {
  let balance = env.trueBalances.find((b) => b.currency === env.currency)!.available;
  const result: Movement[] = [];
  for (const event of changes.sort(byDate).reverse()) {
    const before = sub(balance, event.amount);
    const amount = sub(positive(balance), positive(before));
    if (!isZeroWire(amount)) result.push({ ...event, amount });
    balance = before;
  }
  return result;
}

export function cashSeries(
  pool: CurrencyBudgetPoolDto,
  activity: Movement[],
  reserves: Movement[],
  from: string,
  asOf: string,
  to: string,
): CashFlow {
  // Activity lists actual transfers. The plot uses their effect on reserves.
  const events = [...activity.filter((e) => e.series !== 1), ...reserves].sort(byDate);
  let opening = pool.cashPool;
  let reserved = pool.reservedTotal;
  for (const e of events) {
    if (e.date > asOf) break;
    if (e.series === 1) reserved = sub(reserved, e.amount);
    else opening = e.series === 0 ? sub(opening, e.amount) : add(opening, e.amount);
  }
  return {
    opening,
    activity: activity.sort(byDate),
    points: buildSeries(events, from, asOf, to, [opening, reserved, '0']),
  };
}

export async function loadCashFlow(
  api: Pick<
    LedgerApi,
    'getBudgetCashFlow' | 'getBudgetAllocations' | 'queryRegister' | 'getBudgetResolutionItems'
  >,
  overview: BudgetOverviewDto,
  horizon: number,
  signal: AbortSignal,
) {
  const asOf = overview.asOfDate;
  const { from, to } = cashFlowRange(asOf, horizon, overview.budgetStartDate);
  const result = new Map<string, CashFlow>();
  if (from > asOf || !overview.pools.length) return result;
  signal.throwIfAborted();
  if (api.getBudgetCashFlow) {
    const input = { asOfDate: asOf, expectedVersion: overview.snapshotVersion, horizon };
    const response = await api.getBudgetCashFlow(input);
    signal.throwIfAborted();
    checkCashSnapshot(input, response);
    for (const { currency, opening, points } of response.series) {
      if (!points.some((p) => p.date === asOf))
        throw Error(t('Missing cash flow balance for {0} on {1}.', currency, asOf));
      result.set(currency, { opening, points, activity: [] });
    }
    return result;
  }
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
  const allocations = await api.getBudgetAllocations({ dateFrom: from, dateTo: asOf });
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
    signal.throwIfAborted();
    const page = await api.queryRegister({ filter, sortDirection: 'asc', limit: 500, offset });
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
    signal.throwIfAborted();
    const page = await api.getBudgetResolutionItems({ asOfDate: asOf, offset, limit: 200 });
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

// Group only the parts attributed to this envelope. A posting can be funded by
// several payments, and its amount in the envelope currency can differ from the journal.
export function groupActivityRows(rows: readonly Movement[]) {
  const groups = new Map<number | Movement, Movement[]>();
  for (const row of rows) {
    const key = row.transactionId ?? row;
    const parts = groups.get(key);
    if (parts) parts.push(row);
    else groups.set(key, [row]);
  }

  return Array.from(groups.values(), (parts) => {
    const postings = new Map<number | Movement, Movement>();
    const paidFrom = new Set<string>();
    const indices = new Set<number>();
    let amount = '0';
    for (const part of parts) {
      if (part.paidFrom) paidFrom.add(part.paidFrom);
      if (part.expenseIndex !== undefined) indices.add(part.expenseIndex);
      amount = add(amount, part.amount);
      const key = part.expenseIndex ?? part;
      const posting = postings.get(key);
      if (posting) {
        posting.amount = add(posting.amount, part.amount);
        posting.pending ||= part.pending;
      } else postings.set(key, { ...part });
    }
    const lines = [...postings.values()].sort(
      (a, b) => (a.expenseIndex ?? Infinity) - (b.expenseIndex ?? Infinity),
    );
    return {
      ...lines[0]!,
      amount,
      pending: parts.some((part) => part.pending),
      lines,
      indices,
      paymentAccounts: [...paidFrom],
    };
  });
}

export async function loadActivityTransactions(
  api: Pick<LedgerApi, 'queryRegister'>,
  rows: readonly Movement[],
  expectedVersion: number,
  signal: AbortSignal,
) {
  const txIds = [...new Set(rows.flatMap((row) => (row.transactionId ? [row.transactionId] : [])))];
  const transactions = new Map<number, TransactionDto>();
  if (!txIds.length) return transactions;

  // Load the original journals without changing the user's register filters or selection.
  const filter = { ...EMPTY_REGISTER_FILTER, txIds };
  let offset = 0;
  while (offset < txIds.length) {
    signal.throwIfAborted();
    const page = await api.queryRegister({ filter, offset, limit: 200, sortDirection: 'desc' });
    signal.throwIfAborted();
    if (page.snapshotVersion !== expectedVersion || !page.rows.length) {
      throw Error(t('Refresh the budget to see the latest payments.'));
    }
    for (const { transaction } of page.rows) {
      if (transaction) transactions.set(transaction.id, transaction);
    }
    offset += page.rows.length;
    if (offset >= page.totalCount) break;
  }
  if (txIds.some((id) => !transactions.has(id))) {
    throw Error(t('Refresh the budget to see the latest payments.'));
  }
  return transactions;
}
