import type * as api from '../api/types';
import { daysInMonth } from '../lib/date';
import { subWireDecimals } from '../lib/decimal';

// Only chart positions and ratios use floating point. Labels and balances retain wire precision.
export function plotValue(total: Pick<api.ValuedTotalDto, 'amount' | 'status'>): number | null {
  if (total.amount === null || total.status === 'unvalued') return null;
  const value = Number(total.amount);
  return Number.isFinite(value) ? value : null;
}

export function ticks(count: number, width: number) {
  if (count <= 1) return count ? [0] : [];
  const intervals = Math.min(count - 1, Math.max(1, Math.floor(width / 64)));
  return Array.from({ length: intervals + 1 }, (_, i) => Math.round((i * (count - 1)) / intervals));
}

export interface RelatedFlow {
  direction: 'in' | 'out';
  peer: api.SankeyNodeDto;
  value: number;
  total: api.ValuedTotalDto;
}

// The diagram, hit testing and tooltips must all use the same edges.
export function flows(nodes: api.SankeyNodeDto[], edges: api.SankeyLinkDto[]) {
  const indices = new Map(nodes.map((node, index) => [node.id, index]));
  const related: RelatedFlow[][] = nodes.map(() => []);
  const links = [];
  for (const edge of edges) {
    const source = indices.get(edge.source);
    const target = indices.get(edge.target);
    const value = Number(edge.value);
    if (source === undefined || target === undefined || source === target) continue;
    if (!Number.isFinite(value) || value <= 0) continue;
    links.push({ source, target, value });
    const total = edge.total;
    related[source]!.push({ direction: 'out', peer: nodes[target]!, value, total });
    related[target]!.push({ direction: 'in', peer: nodes[source]!, value, total });
  }
  const topRelated = related.map((list) => list.sort((a, b) => b.value - a.value).slice(0, 3));
  function connected(start: number) {
    const active = new Set([start]);
    // Stay in one direction per walk so reaching the hub doesn't light up sibling accounts.
    function visit(index: number, direction: RelatedFlow['direction']) {
      for (const edge of related[index]!) {
        if (edge.direction !== direction) continue;
        const next = indices.get(edge.peer.id)!;
        if (active.has(next)) continue;
        active.add(next);
        visit(next, direction);
      }
    }
    visit(start, 'in');
    visit(start, 'out');
    return active;
  }
  function branch(item: api.SankeyNodeDto) {
    const prefix = item.accountPrefix;
    const matches = new Set<number>();
    if (!prefix) return matches;
    // Income is a flat column. A rolled-up account can split into several nodes.
    if (item.column === 'income') {
      nodes.forEach(({ accountPrefix }, i) => {
        if (accountPrefix === prefix || accountPrefix?.startsWith(prefix + ':')) {
          for (const index of connected(i)) matches.add(index);
        }
      });
      if (matches.size) return matches;
    }
    // Prefer the exact node (including direct expenses), then the closest visible parent.
    const exact = indices.get(item.id);
    if (exact !== undefined) return connected(exact);
    let path = prefix;
    while (path.includes(':')) {
      const parent = nodes.findIndex((node) => node.accountPrefix === path);
      if (parent >= 0) return connected(parent);
      path = path.slice(0, path.lastIndexOf(':'));
    }
    return matches;
  }
  return { nodes, links, topRelated, connected, branch };
}

export function branchPath(root: api.HierarchyBreakdownNodeDto, target: string | null) {
  const path = [root];
  if (target) {
    let node = root;
    while (node.account !== target) {
      const next = node.children.find(
        (child) =>
          child.children.length > 0 &&
          (target === child.account || target.startsWith(child.account + ':')),
      );
      if (!next) return [root];
      path.push(next);
      node = next;
    }
  }
  return path;
}

export function change(report: api.NetWorthAnalyticsDto) {
  const first = report.points[0]?.netWorth;
  const last = report.points.at(-1)?.netWorth;
  if (
    !first ||
    !last ||
    first.amount === null ||
    last.amount === null ||
    first.status === 'unvalued' ||
    last.status === 'unvalued'
  )
    return null;
  const amount = subWireDecimals(last.amount, first.amount);
  const base = Math.abs(Number(first.amount));
  return {
    delta: { ...last, amount },
    percent: base > 0 ? (Number(amount) / base) * 100 : null,
  };
}

export function calendar(
  report: Pick<api.ActivityAnalyticsDto, 'year' | 'asOfDate' | 'dailyCalendar'>,
) {
  const { year, asOfDate, dailyCalendar } = report;
  const amounts = dailyCalendar
    .filter((day) => day.date <= asOfDate)
    .map((day) => plotValue(day.expenses) ?? 0)
    .filter((amount) => amount > 0)
    .sort((a, b) => a - b);
  // Quartiles keep a single large purchase from obscuring day-to-day activity.
  const breaks = [0.25, 0.5, 0.75].map(
    (fraction) => amounts[Math.floor((amounts.length - 1) * fraction)] ?? 0,
  );
  const dates = new Map(dailyCalendar.map((day) => [day.date, day]));
  const first = new Date(0);
  first.setUTCFullYear(year, 0, 1);
  const start = (first.getUTCDay() + 6) % 7;
  const monthTicks: number[] = [];
  const days = [];
  for (let month = 1; month <= 12; month++) {
    monthTicks.push(Math.floor((start + days.length) / 7));
    const count = daysInMonth(year, month);
    for (let day = 1; day <= count; day++) {
      const date = [
        String(year).padStart(4, '0'),
        String(month).padStart(2, '0'),
        String(day).padStart(2, '0'),
      ].join('-');
      const activity = dates.get(date);
      const expense = activity ? plotValue(activity.expenses) : 0;
      let level = 'empty';
      if (date > asOfDate) level = 'future';
      else if (expense === null) level = 'unvalued';
      else if (expense > 0)
        level = String(amounts.length === 1 ? 3 : 1 + breaks.filter((b) => expense > b).length);
      else if (activity && (plotValue(activity.income) ?? 0) > 0) level = 'income';
      const offset: number = start + days.length;
      days.push({
        date,
        activity,
        level,
        week: String(Math.floor(offset / 7)),
        day: String(offset % 7),
      });
    }
  }
  const weeks = Math.ceil((start + days.length) / 7);
  return { days, weeks, start, monthTicks };
}

/** Stack positive and negative slices independently. The API reports liabilities
 * in display sign, so debt belongs below zero. Missing valuations stay gaps. */
export function netWorthRows(report: api.NetWorthAnalyticsDto) {
  return report.points.map((point) => {
    const row: Record<string, number | null> = {};
    let positive = 0;
    let negative = 0;
    for (const side of ['asset', 'liability'] as const) {
      const slices = new Map(
        point[side === 'asset' ? 'assetSlices' : 'liabilitySlices'].map((s) => [s.key, s.total]),
      );
      const series = side === 'asset' ? report.assetSeriesKeys : report.liabilitySeriesKeys;
      series.forEach(({ key }, index) => {
        const slice = slices.get(key);
        const amount = slice ? plotValue(slice) : 0;
        const field = side + index;
        if (amount === null) {
          row[field + 'Base'] = row[field] = null;
          return;
        }
        const value = side === 'asset' ? amount : -amount;
        // Zero debt still starts below the axis. A zero at the top of the
        // assets stack would draw a diagonal across the assets as debt appears.
        const below = value < 0 || (value === 0 && side === 'liability');
        const base = below ? negative : positive;
        row[field + 'Base'] = base;
        row[field] = report.points.length === 1 ? value : base + value;
        if (below) negative += value;
        else positive += value;
      });
    }
    return { ...row, month: point.month, netWorth: plotValue(point.netWorth) };
  });
}
