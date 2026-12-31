import { keyAndWait, pressAll, pressAndWait, replaceInput } from '../testing/actions';
import { openDemo } from '../testing/app';
import { expect, test } from 'nsh/test';
import { colorScheme, setColorScheme } from 'nsh';
import { mockLedgerModule } from '../testing/mockBridge';
import { formatAmountDisplay, isNegativeWire } from '../lib/decimal';
import { valued } from '../testing/fixture';
import type { NetWorthAnalyticsDto } from '../api/types';
import { buildRunwaySeries, heatmapPalette } from './Activity';
import { formatSankeyNodeLabel } from './Analytics';
import { nodeDomain, nodeIndex, nodeTargets } from './hit';
import { calendar, change, netWorthRows, ticks } from './model';

async function report(page: 'analytics' | 'accounts', width = 1360, language = 'en-US') {
  const app = await openDemo({ width, height: 920, storage: { 'ledger-language': language } });
  await app.press('id:nav-' + page);
  await app.waitFor(page === 'analytics' ? 'id:cashflow-plot' : 'id:account-open-Assets:Bank:CMB');
  return app;
}

test('arrow keys activate report tabs and the next group of exclusive choices', async () => {
  const app = await report('analytics', 390);
  // The compact header has workspace, filters, command, new and the page tab stop.
  for (let i = 0; i < 5; i++) await app.keyboard.press('tab');
  await app.keyboard.press('tab');
  await keyAndWait(app, 'right', 'id:breakdown-map');
  expect(app.accessibility('id:analytics-tab-breakdown')?.selected).toBe(true);
  expect(app.accessibility('id:analytics-tab-cashflow')?.selected).toBe(false);
  await app.keyboard.press('tab');
  await keyAndWait(app, 'right', 'id:breakdown-item-Assets:Bank');
  const assets = app.accessibility('id:breakdown-root-assets');
  expect(assets?.role).toBe('radio');
  expect(assets?.checked).toBe('true');
});

test('account owner tabs filter the account list from the keyboard', async () => {
  const bridge = mockLedgerModule();
  const summary = bridge['Workspace.getSummary'];
  bridge['Workspace.getSummary'] = () => ({
    ...summary(),
    ownerMode: true,
    ownerEmojis: { Bank: 'B' },
  });
  const app = await openDemo({ bridge });
  await pressAndWait(app, 'id:nav-accounts', 'id:account-open-Income:Salary');
  await app.type('id:accounts-search', 'Salary');
  await app.submit('id:accounts-search');
  await app.keyboard.press('shift+tab');
  await app.keyboard.press('right');
  expect(app.accessibility('id:accounts-owner-Bank')?.selected).toBe(true);
  expect(app.shows('id:account-open-Income:Salary')).toBe(false);
  await keyAndWait(app, 'home', 'id:account-open-Income:Salary');
  expect(app.accessibility('id:accounts-owner-__all__')?.selected).toBe(true);
});

test('Chinese reports translate totals and periods while keeping account names intact', async () => {
  const app = await report('analytics', 1360, 'zh-CN');
  await pressAndWait(app, 'id:sankey-details', 'Income:Salary');
  const texts = app.texts();
  expect(texts).toContain('Expenses:Food:Dining');
  expect(texts.some((text) => text.startsWith('现金流总额 · '))).toBe(true);
  expect(texts).toContain('净储蓄');
  await pressAndWait(app, 'id:nav-accounts', 'id:account-open-Assets:Bank:CMB');
  await pressAndWait(app, 'id:account-open-Assets:Bank:CMB', 'id:account-period-30d');
  for (const label of ['30 天', '90 天', '今年至今', '全部']) expect(app.texts()).toContain(label);
});

test('large trees expand every level by default and recycle offscreen accounts', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Dashboard.read'];
  bridge['Dashboard.read'] = (req) => {
    const response = read(req);
    const roots = response.accountTree;
    if (!roots) return response;
    const assets = roots.find((root) => root.name === 'Assets')!;
    const bank = assets.children.find((child) => child.name === 'Assets:Bank')!;
    const name = bank.name + ':Reserve';
    bank.children.push({
      ...bank,
      name,
      segment: 'Reserve',
      children: Array.from({ length: 96 }, (_, i) => ({
        ...bank.children[0]!,
        name: name + ':Extra' + i,
        segment: 'Extra' + i,
        latestAssertion: null,
      })),
    });
    return response;
  };
  const app = await openDemo({ bridge, height: 920 });
  await app.press('id:nav-accounts');
  const toggle = 'id:account-toggle-Assets:Bank';
  const leaf = 'id:account-open-Assets:Bank:CMB';
  const first = 'id:account-open-Assets:Bank:Reserve:Extra0';
  const last = 'id:account-open-Assets:Bank:Reserve:Extra95';
  await app.waitFor(first);
  expect(app.shows('id:accounts-toolbar')).toBe(true);
  expect(app.shows('As of 2026-12-20')).toBe(false);
  for (const name of ['Assets', 'Assets:Bank', 'Assets:Bank:Reserve']) {
    expect(app.accessibility('id:account-toggle-' + name)?.expanded).toBe(true);
  }
  expect(app.layout(last)).toBe(null);
  await app.scroll('id:accounts-page', 10000);
  await app.waitFor(last);
  expect(app.accessibility(last)?.label).toBe('Assets:Bank:Reserve:Extra95');
  expect(app.texts(last).join('')).toContain('Extra95');
  expect(app.shows(first)).toBe(false);
  await app.scroll('id:accounts-page', -10000);
  await app.waitFor(first);
  await app.press(toggle);
  expect(app.shows(leaf)).toBe(false);
  expect(app.shows(first)).toBe(false);
  await app.type('id:accounts-search', 'cmb');
  await app.submit('id:accounts-search');
  await app.waitFor(leaf);
  expect(app.enabled(toggle)).toBe(false);
  await app.press('id:accounts-clear');
  expect(app.shows(leaf)).toBe(false);
  await pressAndWait(app, toggle, leaf);
  await pressAll(app, 'id:account-toggle-Assets', 'id:account-toggle-Assets');
  expect(app.shows(leaf)).toBe(true);
  await pressAndWait(app, 'id:account-assert-Assets:Bank:CMB', 'id:assertion-account');
  expect(app.value('id:assertion-account')).toBe('Assets:Bank:CMB');
});

test('compact accounts stack both columns and open the account bound after scrolling', async () => {
  const app = await report('accounts', 390);
  const salary = 'id:account-open-Income:Salary';
  await app.scroll('id:accounts-page', 975);
  await app.waitFor(salary);
  expect(app.layout(salary)?.clipped).toBe(false);
  await pressAndWait(app, salary, 'id:account-statement', 'November payroll deposit');
  expect(app.texts()).toContain('Salary');
});

test('amount display preserves exact signs, scale, invalid inputs and i128 limits', () => {
  for (const raw of ['-0', ' -0.00 ', '-000.000']) {
    expect(isNegativeWire(raw)).toBe(false);
    expect(formatAmountDisplay(raw, { minDecimals: 3, showPlus: true })).toBe('0.000');
  }
  for (const raw of [
    '',
    '  ',
    '-1e3',
    '-.1',
    '-1.',
    '-0.0000000000000000001',
    '-170141183460469231731687303715884105729',
  ]) {
    expect(isNegativeWire(raw)).toBe(false);
    expect(formatAmountDisplay(raw)).toBe(raw);
  }
  expect(isNegativeWire('  -000.010 ')).toBe(true);
  expect(isNegativeWire('-170141183460469231731687303715884105728')).toBe(true);
  expect(formatAmountDisplay('170141183460469231731687303715884105727', { minDecimals: 2 })).toBe(
    '170,141,183,460,469,231,731,687,303,715,884,105,727',
  );
  const amount = ' +001234.5 ';
  expect(formatAmountDisplay(amount, { minDecimals: 2 })).toBe('1,234.50');
  expect(formatAmountDisplay(amount, { showPlus: true })).toBe('+1,234.5');
  expect(formatAmountDisplay(amount, { minDecimals: 2 })).toBe('1,234.50');
});

test('the account tree preserves a search across drill-in, reconciles openings, and respects sign mode', async () => {
  const app = await report('accounts');
  await app.press('id:accounts-collapse');
  expect(app.shows('id:account-open-Assets:Bank:CMB')).toBe(false);
  await app.type('id:accounts-search', 'cmb');
  await app.submit('id:accounts-search');
  await app.waitFor('id:account-open-Assets:Bank:CMB');
  expect(app.shows('id:account-open-Assets:Broker')).toBe(false);
  await pressAndWait(app, 'id:account-open-Assets:Bank:CMB', 'id:transaction-register');
  await app.waitFor('228,005.00 CNY');
  expect(app.shows('id:statement-kpi')).toBe(true);
  await app.press('id:statement-chart-toggle');
  expect(app.shows('id:statement-chart')).toBe(false);
  expect(app.shows('id:statement-kpi')).toBe(true);
  expect(app.texts('id:statement-kpi').join('')).toContain('228,005.00 CNY');
  await app.press('id:statement-chart-toggle');
  expect(app.shows('id:statement-chart')).toBe(true);
  await app.setViewport(1360, 520);
  expect(app.shows('id:statement-chart')).toBe(false);
  expect(app.shows('id:statement-kpi')).toBe(true);
  expect(app.texts('id:statement-kpi').join('')).toContain('228,005.00 CNY');
  await app.setViewport(1360, 920);
  await replaceInput(app, 'id:filter-to', '2026-11-20');
  expect(app.accessibility('id:account-period-all')?.checked).toBe('false');
  await app.press('id:account-period-all');
  expect(app.value('id:filter-to')).toBe('2026-12-20');
  await pressAndWait(app, 'id:account-period-30d', '3 entries');
  await pressAndWait(app, 'id:statement-details', 'Opening balance');
  expect(app.texts()).toContain('204,505.00 CNY');
  expect(app.texts()).toContain('+23,500.00 CNY');
  await pressAll(app, 'label:Close', 'id:account-back');
  expect(app.value('id:accounts-search')).toBe('cmb');
  await pressAll(app, 'id:accounts-clear', 'id:accounts-expand', 'id:accounts-sign');
  expect(app.texts('id:account-open-Income:Salary').join('')).toContain('-38,500.00');
  await pressAndWait(app, 'id:account-open-Income:Salary', 'id:statement-cumulative-all');
  await pressAndWait(app, ['id:statement-cumulative-all', 'id:statement-sign'], '38,500.00 CNY');
  expect(app.shows('TOP PAYEES')).toBe(true);
  await pressAndWait(app, 'id:statement-days', 'Statement view');
  expect(app.shows('id:account-statement')).toBe(false);
  await pressAndWait(app, 'Statement view', 'id:account-statement');
});

test('cashflow windows, Sankey depth, and monthly filters update the active report', async () => {
  const app = await report('analytics');
  expect(app.texts()).toContain('+¥71,250.00');
  // Every Sankey node label includes its compact amount even when >12 nodes are shown.
  expect(app.texts('id:sankey-plot').some((text) => text.includes('Salary · ¥'))).toBe(true);
  expect(app.texts('id:sankey-plot').some((text) => text.includes('Dining · ¥'))).toBe(true);
  await pressAndWait(app, ['id:cashflow-range-6', 'id:cashflow-prev'], 'Nov 2026');
  expect(app.texts('id:cashflow-detail').join('')).toContain('Savings Rate');
  await app.press('id:cashflow-rate');
  expect(app.texts('id:cashflow-detail').join('')).not.toContain('Savings Rate');
  await pressAndWait(app, ['id:sankey-depth-1', 'id:sankey-details'], 'Income:Salary');
  await pressAndWait(app, 'id:sankey-depth-2', 'Expenses:Food:Dining');
  const inspected = app.texts('id:cashflow-detail');
  await app.press('id:sankey-depth-3');
  expect(app.texts('id:sankey-plot').some((text) => text.includes('Dining · ¥'))).toBe(true);
  await app.press('id:sankey-depth-2');
  expect(app.texts('id:cashflow-detail')).toEqual(inspected);
  await pressAndWait(app, 'id:cashflow-open', 'id:analytics-filtered-stamp');
  expect(app.texts('id:analytics-filtered-stamp').join('')).toContain('FILTERED SCOPE');
  expect(app.shows('id:cashflow-range-6')).toBe(false);
  expect(app.texts('id:cashflow-open').join('')).toContain('Nov 2026');
}, 60_000);

function checkSankeyLabels(compact: boolean) {
  const label = (id: string, column: 'income' | 'expense', label: string, amount = '77000.00') =>
    formatSankeyNodeLabel({ id, column, label, total: valued(amount) }, compact);
  const salary = label('income:salary', 'income', 'Salary');
  if (compact) expect(salary).toMatch(/· ¥77k$/);
  else expect(salary).toBe('Salary · ¥77k');
  expect(label('expense:very-long', 'expense', 'VeryLongCategoryNameHere')).toMatch(/… · ¥77k$/);
  if (compact) expect(label('expense:dining', 'expense', '𠮷野家', '305.59')).toBe('𠮷… · ¥305.59');
}

test('Sankey labels keep compact amounts and hovering a node reveals the pointer tooltip with related flows', async () => {
  checkSankeyLabels(false);
  const app = await report('analytics');
  await app.waitUntil(() => app.viewStyle('id:sankey-plot')?.effectiveOpacity === 1);
  await app.press('id:sankey-depth-1');
  const restingLabels = app.texts('id:sankey-plot');
  await app.hover('label:Cashflow Sankey diagram');
  await app.waitFor('id:sankey-tooltip');
  const tip = app.texts('id:sankey-tooltip').join(' ');
  expect(tip).toMatch(/HUB|INCOME|EXPENSE|SAVINGS/);
  expect(tip).toMatch(/¥/);
  expect(tip).toMatch(/←|→/);
  await app.hover('id:sankey-depth-1');
  await app.waitUntil(() => !app.shows('id:sankey-tooltip'));
  expect(app.texts('id:sankey-plot')).toEqual(restingLabels);
});

test('narrow 390px Sankey keeps compact amounts beside nodes across depths 1, 2, and 3', async () => {
  checkSankeyLabels(true);
  const app = await report('analytics', 390);
  await app.waitUntil(() => app.viewStyle('id:sankey-plot')?.effectiveOpacity === 1);
  for (const depth of [1, 2, 3] as const) {
    await app.press('id:sankey-depth-' + depth);
    await app.waitUntil(() => app.texts('id:sankey-plot').length > 0);
    const labels = app.texts('id:sankey-plot');
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label).toMatch(/· ¥/);
    }
  }
});

test('upcoming runway honors active date filters instead of reusing stale cashflow cache', async () => {
  // Load Cashflow first so ledger.cashflowAnalytics caches the full unfiltered 2026 series.
  const app = await report('analytics');
  await pressAndWait(app, 'id:analytics-tab-activity', 'id:activity-weeks-0');

  // Filter to 2026-11-01..2026-11-20 while on Activity tab; entries after 2026-11-20 populate runway.
  await app.clear('id:filter-from');
  await app.type('id:filter-from', '2026-11-01');
  await app.submit('id:filter-from');
  await replaceInput(app, 'id:filter-to', '2026-11-20');
  await app.submit('id:filter-to');
  await app.waitFor('id:analytics-filtered-stamp');
  await app.waitFor('id:upcoming-plot');
  await app.waitFor('2026-11-20');

  const plotTexts = app.texts('id:upcoming-plot');
  for (const forbidden of ['Aug', 'Sep', 'Oct']) {
    expect(plotTexts).not.toContain(forbidden);
  }
  // Walk all rows in upcoming runway to verify no out-of-range historical months leaked.
  const seenMonths: string[] = [];
  for (let i = 0; i < 12; i++) {
    const label = app.texts('id:upcoming-open').join('').trim();
    const detail = app.texts('id:upcoming-detail').join('');
    seenMonths.push(label);
    expect(label).not.toMatch(/^(Aug|Sep|Oct) 2026$/);
    expect(detail).not.toContain('¥3,219.76');
    if (!app.enabled('id:upcoming-prev')) break;
    await app.press('id:upcoming-prev');
  }
  expect(seenMonths.length).toBeGreaterThan(0);

  // Unit check: buildRunwaySeries filters dailyCalendar strictly to [dateFrom, asOfDate].
  const day = (date: string, amount: string) => ({
    date,
    txCount: 1,
    expenses: valued(amount),
    income: valued('0'),
    net: valued('-' + amount),
  });
  const series = buildRunwaySeries(
    {
      asOfDate: '2026-11-20',
      displayCurrency: 'CNY',
      year: 2026,
      dailyCalendar: [day('2026-10-15', '3219.76'), day('2026-11-10', '500.00')],
      upcomingCommitments: [
        {
          month: '2026-12',
          installment: valued('1000.00'),
          recurring: valued('0'),
          other: valued('0'),
          total: valued('1000.00'),
          txCount: 1,
        },
      ],
    },
    '2026-11-01',
  );
  expect(series.rows.map((r) => r.month)).toEqual(['2026-11', '2026-12']);
  expect(series.rows[0]?.actual).toBe(500);
});

test('net worth grouping and hierarchical breakdown support drill-downs to account statements', async () => {
  const app = await report('analytics');
  await pressAndWait(app, 'id:analytics-tab-networth', 'id:networth-plot');
  expect(app.texts('id:networth-asset0').join('')).toContain('Bank');
  await app.press('id:networth-group-currency');
  await app.waitUntil(() => app.texts('id:networth-asset0').join('').includes('CNY'));
  await pressAndWait(app, 'id:analytics-tab-breakdown', 'id:breakdown-map');
  expect(app.shows('id:currency-exposure-panel')).toBe(true);
  // A touch press has no preceding hover event.
  await app.press('id:breakdown-map', { position: { x: 30, y: 70 } });
  await app.waitFor('id:breakdown-path-Expenses:Housing');
  await app.press('id:breakdown-back');
  expect(app.shows('id:breakdown-path-Expenses:Housing')).toBe(false);
  await app.press('id:breakdown-item-Expenses:Food');
  await app.waitFor('id:breakdown-item-Expenses:Food:Dining');
  await app.press('id:breakdown-path-Expenses');
  expect(app.shows('id:breakdown-item-Expenses:Food:Dining')).toBe(false);
  await pressAndWait(
    app,
    'id:breakdown-item-Expenses:Food',
    'id:breakdown-item-Expenses:Food:Dining',
  );
  await app.press('id:breakdown-root-expenses');
  expect(app.shows('id:breakdown-item-Expenses:Food:Dining')).toBe(false);
  await pressAndWait(app, 'id:breakdown-root-assets', 'id:breakdown-item-Assets:Bank');
  await pressAll(app, 'id:breakdown-item-Assets:Bank', 'id:breakdown-item-Assets:Bank:CMB');
  await app.waitFor('id:account-statement');
  expect(app.texts()).toContain('228,005.00 CNY');
});

test('compact activity view shows both half-years and filters by project', async () => {
  const app = await report('analytics', 390);
  await pressAndWait(app, 'id:analytics-tab-activity', 'id:activity-weeks-0');
  expect(app.shows('id:activity-weeks-26')).toBe(true);
  const last = app.texts('id:activity-day-open');
  await app.press('id:activity-day-prev');
  expect(app.texts('id:activity-day-open')).not.toEqual(last);
  await app.press('id:activity-day-next');
  expect(app.texts('id:activity-day-open')).toEqual(last);
  await app.press('id:activity-dim-tag');
  expect(app.shows('id:dimension-row-Home Renovation 2026')).toBe(false);
  await pressAll(app, 'id:activity-dim-project', 'id:dimension-row-Home Renovation 2026');
  await app.waitFor('id:activity-project-detail');
  await pressAndWait(app, 'id:activity-project-open', 'id:transaction-register', '3 entries');
});

test('activity heatmap uses warm ochre-to-ink spending ramp, emerald income, and drills empty past dates', async () => {
  const previous = colorScheme();
  function check(mode: 'light' | 'dark', states: string[], spending: string[]) {
    setColorScheme(mode);
    const colors = heatmapPalette().map((c) => c.toUpperCase().replace(/^(#[0-9A-F]{6})FF$/, '$1'));
    expect(colors).toEqual([...states, ...spending]);
  }
  try {
    check(
      'light',
      ['#EFEBE0', '#E2DCD0', '#186246', '#B63024'],
      ['#ECD7B8', '#CE934E', '#9E5614', '#1C1916'],
    );
    check(
      'dark',
      ['#1B1A18', '#2A2723', '#4EC493', '#EB6D60'],
      ['#473521', '#8A5A28', '#E2A050', '#EFE9DC'],
    );
  } finally {
    setColorScheme(previous);
  }

  const app = await report('analytics');
  await pressAndWait(app, 'id:analytics-tab-activity', 'id:activity-weeks-0');
  // Click an empty historical date in January 2026 (first column, row 4 -> 2026-01-02).
  const grid = app.layout('id:activity-weeks-0')!;
  await app.press('id:activity-weeks-0', {
    position: { x: 4, y: grid.height * 0.65 },
  });
  await app.waitFor('id:transaction-register');
});

test('one Sankey layout keeps hit targets centered as the plot resizes', () => {
  const links = [
    { source: 0, target: 1, value: 10 },
    { source: 1, target: 2, value: 6 },
    { source: 1, target: 3, value: 4 },
  ];
  const targets = nodeTargets(4, links, 204);
  expect(targets.map((node) => node.x)).toEqual([0, 0.5, 1, 1]);
  expect(links[0]!.source).toBe(0);
  for (const [width, bar] of [
    [162, 8],
    [896, 13],
    [642, 13],
  ] as const) {
    const [min, max] = nodeDomain(width, bar);
    for (const [index, target] of targets.entries()) {
      const x = (width * (target.x - min)) / (max - min);
      expect(Math.abs(x - (bar / 2 + (width - bar) * target.x))).toBeLessThan(0.001);
      expect(nodeIndex(targets, width, bar, { x, y: target.y })).toBe(index);
    }
    expect(nodeIndex(targets, width, bar, { x: width / 4, y: 100 })).toBe(-1);
  }
});

test('pressing a cashflow band narrows the window and tapping a node filters the Sankey in place', async () => {
  const app = await report('analytics');
  const bars = app.layout('id:cashflow-plot')!;
  await app.press('id:cashflow-plot', {
    position: { x: (bars.width * 9.5) / 12, y: bars.height / 2 },
  });
  await app.waitFor('Oct 2026');
  await pressAndWait(app, 'id:cashflow-open', 'id:cashflow-range-12');
  const flows = app.layout('id:sankey-plot')!;
  await app.press('id:sankey-plot', { position: { x: 152, y: flows.height * 0.4 } });
  await app.waitFor('id:sankey-reset');
  const labels = () => app.texts('id:sankey-plot').join(' ');
  expect(labels()).toContain('Salary');
  expect(labels()).toContain('Dining');
  expect(labels()).not.toContain('Interest');
  await app.press('id:sankey-reset');
  expect(labels()).toContain('Interest');
  await pressAndWait(app, 'id:sankey-details', 'Expenses:Food:Dining');
  await app.press('id:sankey-expense:1:Expenses:Food');
  expect(labels()).toContain('Dining');
  expect(labels()).not.toContain('Rent');
  expect(app.shows('Expenses:Housing:Rent')).toBe(false);
  await app.press('id:sankey-expense:2:Expenses:Food:Dining');
  expect(labels()).toContain('Food');
  expect(labels()).not.toContain('Groceries');
  await pressAndWait(app, 'id:sankey-depth-1', { gone: 'Expenses:Food:Dining' });
  expect(labels()).toContain('Food');
  expect(labels()).not.toContain('Housing');
  await pressAndWait(app, 'id:sankey-depth-3', 'Expenses:Food:Dining');
  expect(labels()).not.toContain('Groceries');
  await pressAndWait(app, 'id:sankey-reset', 'Expenses:Housing:Rent');
  await keyAndWait(app, 'ctrl+left', 'id:sankey-reset');
  expect(labels()).not.toContain('Groceries');
  await app.keyboard.press('ctrl+left');
  await app.waitUntil(() => app.accessibility('id:sankey-depth-1')?.checked === 'true');
  expect(labels()).not.toContain('Dining');
});

test('leap-day positions use Monday-first weeks and a cutoff never marks tomorrow active', () => {
  const grid = calendar({ year: 2024, asOfDate: '2024-02-29', dailyCalendar: [] });
  expect(grid.days.length).toBe(366);
  expect(grid.days[59]).toMatchObject({ date: '2024-02-29', week: '8', day: '3', level: 'empty' });
  expect(grid.days[60]?.level).toBe('future');
  expect(ticks(60, 220)).toEqual([0, 20, 39, 59]);
});

test('the chart keeps debt below zero, exact decimal changes, and unvalued gaps', () => {
  const total = (value: string | null) => valued(value, 'USD');
  const report: NetWorthAnalyticsDto = {
    asOfDate: '2026-03-31',
    displayCurrency: 'USD',
    groupBy: 'category',
    ownerModeEnabled: false,
    isFiltered: false,
    assetSeriesKeys: [{ key: 'bank', label: 'Bank', accountPrefix: 'Assets:Bank' }],
    liabilitySeriesKeys: [{ key: 'card', label: 'Card', accountPrefix: 'Liabilities:Card' }],
    points: ['9007199254740992.01', null, '9007199254740992.02'].map((balance, index) => {
      const month = '2026-0' + (index + 1);
      const assets = total(index === 2 ? '9007199254741002.02' : balance);
      const debt = total(index === 2 ? '10.00' : '0.00');
      return {
        month,
        date: month + '-28',
        netWorth: total(balance),
        assetsTotal: assets,
        liabilitiesTotal: debt,
        assetSlices: [{ key: 'bank', total: assets }],
        liabilitySlices: [{ key: 'card', total: debt }],
      };
    }),
  };
  const rows = netWorthRows(report);
  expect(rows[0]).toMatchObject({ liability0Base: 0, liability0: 0 });
  expect(rows[1]).toMatchObject({ asset0: null, netWorth: null });
  expect(rows[2]).toMatchObject({ liability0Base: 0, liability0: -10 });
  expect(change(report)?.delta.amount).toBe('0.01');
});
