import {
  EMPTY_REGISTER_FILTER,
  type LedgerApi,
  type BudgetOverviewDto,
  type BudgetEnvelopeEvaluationDto,
  type TransactionDto,
  type BudgetAllocationDto,
} from '../../api/types';
import { nudgeIsoDate } from '../../lib/date';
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
  estimate?: number;
}
export interface Point {
  date: string;
  values: [string, string, string];
}

export function fmt(value: string | null, currency: string) {
  return value === null
    ? 'Pending'
    : formatAmountDisplay(value, { minDecimals: defaultDisplayDecimals(currency) });
}
const short = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const long = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});
export function stamp(iso: string, year = false) {
  return (year ? long : short).format(new Date(iso + 'T00:00:00Z'));
}
export const positive = (v: string) => (isNegativeWire(v) ? '0' : v);
export const maxAmount = (a: string, b: string) => (isNegativeWire(sub(a, b)) ? b : a);
export const byDate = (a: Movement, b: Movement) => a.date.localeCompare(b.date);

// Use exact ledger decimals until mapping the finished series onto screen coordinates.
export function buildSeries(
  events: readonly Movement[],
  from: string,
  asOf: string,
  to: string,
  opening: Point['values'] = ['0', '0', '0'],
): Point[] {
  const days = new Set([from, asOf, to]);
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
    if (!amount) throw Error('Invalid posting amount');
    net.set(p.currency, add(net.get(p.currency) ?? '0', formatExactDecimal(amount.sum)));
  }
  const name =
    tx.memo ||
    tx.postings.find((p) => p.payee)?.payee ||
    tx.postings.find((p) => !accounts.has(p.account) && !p.autoTrading)?.account ||
    'Transfer';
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

function assignment(a: BudgetAllocationDto, into: boolean, name: string): Movement {
  return { date: a.date, name: a.memo || name, amount: into ? a.amount : neg(a.amount), series: 1 };
}

export async function loadCashFlow(
  api: LedgerApi,
  overview: BudgetOverviewDto,
  horizon: number,
  signal: AbortSignal,
) {
  const asOf = overview.asOfDate;
  const from = nudgeIsoDate(asOf, -horizon),
    to = nudgeIsoDate(asOf, horizon);
  const accounts = new Set(overview.onBudgetAccounts);
  const rows = new Map<string, Movement[]>();
  for (const p of overview.pools) rows.set(p.currency, []);
  const filter = { ...EMPTY_REGISTER_FILTER, dateFrom: from, dateTo: to };
  const allocations = await api.getBudgetAllocations({ dateFrom: from, dateTo: asOf });
  for (const a of allocations) {
    if (
      (a.fromEnvelope && a.toEnvelope) ||
      (overview.budgetStartDate && a.date < overview.budgetStartDate)
    )
      continue;
    rows
      .get(a.currency)
      ?.push(assignment(a, !!a.toEnvelope, a.toEnvelopeName ?? a.fromEnvelopeName ?? 'Allocation'));
  }
  let offset = 0;
  while (accounts.size) {
    signal.throwIfAborted();
    const page = await api.queryRegister({ filter, sortDirection: 'asc', limit: 500, offset });
    if (page.snapshotVersion !== overview.snapshotVersion)
      throw Error('Refresh the budget to see the latest cash flow.');
    for (const row of page.rows)
      if (row.transaction) {
        for (const [currency, event] of cashMovements(row.transaction, accounts))
          rows.get(currency)?.push(event);
      }
    offset += page.rows.length;
    if (offset >= page.totalCount || !page.rows.length) break;
  }
  for (const entries of rows.values()) entries.sort(byDate);
  return rows;
}

export async function loadEnvelopeSeries(
  api: LedgerApi,
  overview: BudgetOverviewDto,
  env: BudgetEnvelopeEvaluationDto,
  signal: AbortSignal,
) {
  const asOf = overview.asOfDate;
  const from =
    [env.periodStart, overview.budgetStartDate]
      .filter((d): d is string => !!d)
      .sort()
      .at(-1) ?? '1000-01-01';
  const to = env.periodEnd ?? '9999-12-31';
  const events: Movement[] = [];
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
          ? 'From ' + (a.fromEnvelopeName ?? 'unassigned funds')
          : 'To ' + (a.toEnvelopeName ?? 'unassigned funds'),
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
      if (page.snapshotVersion !== overview.snapshotVersion)
        throw Error('Refresh the budget to see the latest payments.');
      for (const item of page.items) {
        if (item.conflict || item.date < from || item.date > to || item.date > asOf !== future)
          continue;
        for (const [i, p] of item.parts.entries()) {
          if (
            p.envelopeId !== env.id ||
            !p.targetAmount ||
            (p.kind !== 'expense' && p.kind !== 'refund')
          )
            continue;
          if (p.kind === 'refund' && item.statuses[i] !== 'refund') continue;
          const account =
            item.expenses.find((e) => e.index === p.expenseIndex)?.account ?? env.name;
          events.push({
            date: item.date,
            transactionId: item.transactionId,
            name: account,
            amount: p.kind === 'refund' ? neg(p.targetAmount) : p.targetAmount,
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
