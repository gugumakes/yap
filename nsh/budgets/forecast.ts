import {
  buildSeries,
  byDate,
  maxAmount,
  positive,
  type Movement,
  type Point,
} from '../../src/features/budgets/budgetSeries';
import { envelopePeriods, type PeriodScope } from '../../src/features/budgets/envelopePeriods';
import { nudgeIsoDate } from '../../src/lib/date';
import {
  addWireDecimals as add,
  isNegativeWire,
  isZeroWire,
  negWireDecimal as neg,
  subWireDecimals as sub,
  sumWireDecimals,
  defaultDisplayDecimals,
  divRoundHalfToEven,
  formatExactDecimal,
  parseExactDecimal,
} from '../../src/lib/decimal';
import type { Envelope, Snapshot } from './session';

function average(value: string, count: number, currency: string) {
  const parsed = parseExactDecimal(value)!;
  const scale = defaultDisplayDecimals(currency);
  return formatExactDecimal({
    mantissa: divRoundHalfToEven(
      parsed.mantissa * 10n ** BigInt(scale),
      BigInt(count) * 10n ** BigInt(parsed.scale),
    ),
    scale,
  });
}

export function forecast(
  snapshot: Snapshot,
  env: Envelope,
  actions: Movement[],
  estimates: Movement[],
  date: string,
  scope: PeriodScope,
  projectEnd: string | null,
) {
  const asOf = snapshot.asOfDate;
  const all = [...actions, ...estimates].sort(byDate);
  const timeline =
    env.cadence.kind === 'total'
      ? null
      : envelopePeriods(
          env.cadence,
          env.target,
          asOf,
          snapshot.budgetStartDate,
          all,
          date,
          scope,
          projectEnd,
        );
  const rows = timeline?.rows ?? all;
  const from =
    timeline?.from ??
    [env.periodStart ?? rows[0]?.date ?? nudgeIsoDate(asOf, -90), asOf].sort()[0]!;
  const to =
    timeline?.to ??
    [
      env.periodEnd ?? [rows.at(-1)?.date ?? asOf, nudgeIsoDate(asOf, 90)].sort()[1]!,
      asOf,
    ].sort()[1]!;
  const days = timeline?.days ?? buildSeries(rows, from, asOf, to, ['0', '0', env.target]);
  const aggregate = !!timeline && scope !== 'period';
  const current = !timeline || (!aggregate && timeline.period.k === timeline.current);
  const upcoming = rows.filter((e) => e.series === 0 && e.date > asOf);
  const known = env.available !== null && !all.some((e) => e.pending && e.date <= to);
  const scheduled = sumWireDecimals(upcoming.filter((e) => !e.estimate).map((e) => e.amount));
  const expected = sumWireDecimals(upcoming.filter((e) => e.estimate).map((e) => e.amount));
  const complete = known && (!current || isZeroWire(sub(scheduled, env.scheduledInPeriod)));

  // A total envelope can have a display window shorter than its lifetime.
  const opening = timeline
    ? '0'
    : sub(
        sub(env.cumulativeAssigned, env.periodAssigned),
        sub(env.cumulativeActivity ?? '0', env.confirmedSpent),
      );
  const balance = (day: Point) => add(sub(day.values[1], day.values[0]), opening);
  function allowance(day: Point) {
    const net = balance(day);
    if (!timeline || aggregate || isZeroWire(day.values[2])) return positive(net);
    const cap = sub(day.values[2], day.values[0]);
    return positive(isNegativeWire(sub(net, cap)) ? net : cap);
  }
  let gap = '0';
  let firstGap: string | null = null;
  for (const day of days) {
    if (day.date < asOf) continue;
    const missing = neg(balance(day));
    if (!isNegativeWire(missing) && !isZeroWire(missing)) {
      firstGap ??= day.date;
      gap = maxAmount(gap, missing);
    }
  }
  const last = days.at(-1)!;
  const averages = aggregate
    ? {
        spent: known ? average(last.values[0], timeline.count, env.currency) : null,
        assigned: average(last.values[1], timeline.count, env.currency),
        difference: known ? sub(last.values[2], last.values[0]) : null,
      }
    : null;
  const ids = current
    ? env.periodActivityTxIds
    : [
        ...new Set(
          rows.flatMap((event) =>
            event.series === 0 && event.transactionId && event.date <= asOf
              ? [event.transactionId]
              : [],
          ),
        ),
      ];
  return {
    days,
    from,
    to,
    rows,
    timeline,
    current,
    complete,
    upcoming,
    gap,
    firstGap,
    scheduled,
    expected,
    averages,
    remaining: current
      ? env.available
      : !known
        ? null
        : aggregate
          ? balance(last)
          : allowance(last),
    spent: current ? env.periodActivity : known ? last.values[0] : null,
    assigned: current ? env.periodAssigned : last.values[1],
    target: timeline?.target ?? env.target,
    toTarget: current
      ? positive(sub(env.target, timeline ? env.periodAssigned : env.cumulativeAssigned))
      : !aggregate
        ? timeline.period.gap
        : null,
    afterPayments: complete ? allowance(last) : null,
    closing: complete ? balance(last) : null,
    transactions: current
      ? env
      : { ...env, periodStart: from, periodEnd: to, periodActivityTxIds: ids },
    byDay: new Map(days.map((p) => [p.date, p])),
    balance,
  };
}

export type Forecast = ReturnType<typeof forecast>;
