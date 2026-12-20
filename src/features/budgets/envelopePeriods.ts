import { t } from '../../lib/i18n/index.svelte';
import type { BudgetCadence } from '../../api/types';
import { addDaysIso, periodicIndexAndBounds, periodicStartForIndex } from '../../lib/ledger/budget';
import {
  addWireDecimals as add,
  subWireDecimals as sub,
  parseExactDecimal,
  formatExactDecimal,
} from '../../lib/decimal';
import { buildSeries, positive, stamp, type Movement } from './budgetSeries';

export type PeriodScope = 'period' | 'history' | 'all';

export function periodLabel(start: string, end: string) {
  if (start === end) return stamp(start, true);
  return stamp(start, start.slice(0, 4) !== end.slice(0, 4)) + ' – ' + stamp(end, true);
}

export function envelopeHorizon(
  cadence: Exclude<BudgetCadence, { kind: 'total' }>,
  asOf: string,
  selected: string,
  lastEvent: string | undefined,
  projectEnd: string | null,
) {
  const current = periodicIndexAndBounds(cadence, asOf)!;
  const horizon = projectEnd ?? periodicStartForIndex(cadence, current.k + 1) ?? asOf;
  const latest = [asOf, horizon, lastEvent ?? asOf, selected].sort().at(-1)!;
  return periodicIndexAndBounds(cadence, latest)!;
}

// Display targets use the current envelope settings. Dated automatic grants
// contribute to net funding in the period in which they were derived.
export function envelopePeriods(
  cadence: Exclude<BudgetCadence, { kind: 'total' }>,
  target: string,
  asOf: string,
  budgetStart: string | null,
  events: readonly Movement[],
  selected: string,
  scope: PeriodScope,
  projectEnd: string | null,
) {
  const at = (date: string) => periodicIndexAndBounds(cadence, date)!;
  const current = at(asOf);
  // A correction may put activity before the anchor. Include that period too.
  const firstDate = [asOf, cadence.anchor, events[0]?.date ?? asOf].sort()[0]!;
  const origin = at(firstDate).start;
  const start = budgetStart && budgetStart <= asOf && budgetStart > origin ? budgetStart : origin;
  const first = at(start).k;
  const picked = at(selected < start ? start : selected);
  const last =
    scope === 'history'
      ? current.k
      : envelopeHorizon(cadence, asOf, selected, events.at(-1)?.date, projectEnd).k;
  const bounds = (k: number) => {
    const from = k === first ? start : periodicStartForIndex(cadence, k)!;
    const next = periodicStartForIndex(cadence, k + 1);
    const end = next ? addDaysIso(next, -1)! : '9999-12-31';
    return { start: from, end: scope === 'history' && k === current.k ? asOf : end };
  };
  // Index cumulative postings once. Looking up a row never needs another ledger query.
  const totals = buildSeries(events, start, asOf, bounds(last).end);
  function through(date: string, exclusive = false) {
    let lo = 0,
      hi = totals.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const day = totals[mid]!.date;
      if (day < date || (!exclusive && day === date)) lo = mid + 1;
      else hi = mid;
    }
    return totals[lo - 1]?.values ?? (['0', '0', '0'] as const);
  }
  const pendingDates = events.filter((e) => e.pending).map((e) => e.date);
  const summary = (k: number) => {
    const window = bounds(k);
    const [spentBefore, assignedBefore] = through(window.start, true);
    const cutoff = k === current.k && scope === 'period' ? asOf : window.end;
    const [spent, assigned] = through(cutoff);
    const carry = sub(assignedBefore, spentBefore);
    const net = sub(assigned, assignedBefore);
    const used = sub(spent, spentBefore);
    const funded = add(net, positive(carry));
    const pending = pendingDates.some((d) => d >= window.start && d <= cutoff);
    const gap =
      pendingDates[0] && pendingDates[0] < window.start ? null : positive(sub(target, funded));
    return { ...window, k, carry, net, used: pending ? null : used, gap };
  };
  const single = scope === 'period';
  const period = summary(picked.k);
  const from = single ? period.start : start;
  const to = single ? period.end : bounds(last).end;
  const count = single ? 1 : last - first + 1;
  const decimal = parseExactDecimal(target)!;
  const targetAt = (n: number) =>
    formatExactDecimal({ ...decimal, mantissa: decimal.mantissa * BigInt(n) });
  const rows = events.filter((e) => e.date >= from && e.date <= to);
  const carry = single ? period.carry : '0';
  const chartEvents = [...rows];
  if (!single) {
    // Keep extremely long daily ledgers bounded while preserving exact totals on posting dates.
    const step = Math.ceil(count / 4000);
    for (let k = first + step; k <= last; k += step)
      chartEvents.push({ date: bounds(k).start, series: 2, name: t('Target'), amount: '0' });
    chartEvents.sort((a, b) => a.date.localeCompare(b.date));
  }
  const days = buildSeries(chartEvents, from, asOf, to, [
    positive(sub('0', carry)),
    positive(carry),
    target,
  ]);
  if (!single) for (const day of days) day.values[2] = targetAt(at(day.date).k - first + 1);
  return {
    first,
    start,
    last,
    current: current.k,
    period,
    summary,
    from,
    to,
    count,
    rows,
    days,
    target: targetAt(count),
    carry,
    previous: picked.k > first ? bounds(picked.k - 1).start : null,
    next: periodicStartForIndex(cadence, picked.k + 1),
  };
}
