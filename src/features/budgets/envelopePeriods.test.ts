import { expect, test } from 'bun:test';
import { envelopePeriods, type PeriodScope } from './envelopePeriods';
import type { Movement } from './budgetSeries';

test('weekly debt rolls into one period but is counted once in lifetime views', () => {
  const rows: Movement[] = [
    { date: '2026-12-10', amount: '2291.40', name: 'Flight', series: 0 },
    { date: '2026-12-18', amount: '2291.40', name: 'Funding', series: 1 },
    { date: '2026-12-20', amount: '25.25', name: 'Dinner', series: 0 },
    { date: '2027-01-05', amount: '100', name: 'January', series: 1 },
  ];
  const view = (scope: PeriodScope, date = '2026-12-18') =>
    envelopePeriods(
      { kind: 'weeks', count: 1, anchor: '2026-12-01' },
      '880.00',
      '2026-12-18',
      '2026-12-01',
      rows,
      date,
      scope,
      null,
    );
  const current = view('period');
  expect([current.from, current.to, current.previous, current.next]).toEqual([
    '2026-12-15',
    '2026-12-21',
    '2026-12-08',
    '2026-12-22',
  ]);
  expect(current.carry).toBe('-2291.40');
  expect(current.period.used).toBe('0.00');
  expect(current.days.find((d) => d.date === '2026-12-18')!.values).toEqual([
    '2291.40',
    '2291.40',
    '880.00',
  ]);
  const prior = view('period', current.previous!);
  expect(prior.days.at(-1)!.date).toBe('2026-12-14');
  expect(prior.rows.map((r) => r.name)).toEqual(['Flight']);
  const future = view('period', current.next!);
  expect(future.days[0]!.date).toBe('2026-12-22');
  expect(future.carry).toBe('-25.25');
  const history = view('history');
  expect(history.days.at(-1)).toEqual({
    date: '2026-12-18',
    values: ['2291.40', '2291.40', '2640.00'],
  });
  expect(history.rows).toHaveLength(2);
  const all = view('all');
  expect(all.days.at(-1)).toEqual({
    date: '2027-01-11',
    values: ['2316.65', '2391.40', '5280.00'],
  });
  expect(all.summary(2).used).toBe('25.25');
  expect(all.summary(3).net).toBe('0.00');
});

test('month-end navigation respects a partial opening period, leap days and the original anchor', () => {
  const view = (date: string) =>
    envelopePeriods(
      { kind: 'months', count: 1, anchor: '2024-01-31' },
      '0.000000000000000007',
      '2024-03-01',
      '2024-02-12',
      [],
      date,
      'period',
      null,
    );
  const feb = view('2024-03-01');
  expect([feb.from, feb.to, feb.previous, feb.next]).toEqual([
    '2024-02-29',
    '2024-03-30',
    '2024-02-12',
    '2024-03-31',
  ]);
  expect(view(feb.previous!).previous).toBeNull();
  expect(view(feb.next!).to).toBe('2024-04-29');
  const all = envelopePeriods(
    { kind: 'months', count: 1, anchor: '2024-01-31' },
    '0.000000000000000007',
    '2024-03-01',
    '2024-02-12',
    [],
    '2024-03-01',
    'all',
    null,
  );
  expect(all.target).toBe('0.000000000000000021');
});

test('targets track net transfers, refunds and positive carry without repeating the carry in totals', () => {
  const events: Movement[] = [
    { date: '2026-08-01', amount: '150', series: 1, name: 'Initial' },
    { date: '2026-08-31', amount: '80', series: 0, name: 'Train' },
    { date: '2026-09-05', amount: '-20', series: 0, name: 'Refund' },
    { date: '2026-09-06', amount: '-30', series: 1, name: 'Return' },
  ];
  const view = envelopePeriods(
    { kind: 'months', count: 1, anchor: '2026-09-01' },
    '100',
    '2026-09-30',
    null,
    events,
    '2026-09-30',
    'all',
    '2026-12-18',
  );
  expect(view.from).toBe('2026-08-01');
  expect(view.to).toBe('2026-12-31');
  expect(view.summary(0)).toMatchObject({ net: '-30', used: '-20', carry: '70', gap: '60' });
  expect(view.days.at(-1)!.values).toEqual(['60', '120', '500']);
});
