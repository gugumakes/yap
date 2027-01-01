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

test('owner icons, persisted favourites and fuzzy results are shared by jump and filter', async () => {
  const bridge = mockLedgerModule();
  const summary = bridge['Workspace.getSummary'];
  bridge['Workspace.getSummary'] = () => ({
    ...summary(),
    ownerMode: true,
    ownerEmojis: { Bank: '🏦' },
  });
  const app = await openDemo({ bridge });
  const account = 'Assets:Bank:CMB';
  await pressAndWait(app, 'id:nav-accounts', 'id:account-open-' + account);
  expect(app.texts('id:account-folder-Assets:Bank').join('')).toContain('🏦');
  await app.hover('id:account-open-' + account);
  await pressAndWait(
    app,
    'id:account-favourite-' + account,
    'label:Remove ' + account + ' from favourites',
  );
  for (const id of ['accounts-search', 'filter-account']) {
    const input = 'id:' + id;
    await pressAndWait(app, input, input + '-star-' + account);
    expect(app.texts(input + '-result-' + account).join('')).toContain('🏦');
    expect(app.shows(input + '-result-Assets:Bank:USD')).toBe(false);
    await app.type(input, 'bk');
    await app.waitFor(input + '-star-' + account);
    await app.type(input, 'ud');
    await app.waitFor(input + '-result-Assets:Bank:USD');
    expect(app.shows(input + '-star-Assets:Bank:USD')).toBe(false);
    expect(app.shows(input + '-result-' + account)).toBe(false);
    await app.keyboard.press('enter');
    if (id === 'accounts-search') {
      expect(app.accessibility('id:account-open-Assets:Bank:USD')?.selected).toBe(true);
      expect(app.shows('id:account-statement')).toBe(false);
    } else {
      await app.waitFor('id:account-statement');
      expect(app.value(input)).toBe('Assets:Bank:USD');
    }
  }
});

test('no owner decorations when disabled and empty favourites stay searchable', async () => {
  const app = await report('accounts');
  await pressAndWait(app, 'id:accounts-search', 'No favourites yet. Type to search accounts.');
  await app.type('id:accounts-search', 'dning');
  await app.waitFor('id:accounts-search-result-Expenses:Food:Dining');
  await app.keyboard.press('enter');
  await app.waitFor('id:account-open-Expenses:Food:Dining');
  expect(app.accessibility('id:account-toggle-Expenses')?.expanded).toBe(true);
  expect(app.accessibility('id:account-open-Expenses:Food:Dining')?.selected).toBe(true);
});

test('a favourite beyond the fuzzy limit can be reached in a collapsed, virtualized folder', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Dashboard.read'];
  const catalog = bridge['Catalog.read'];
  const names = Array.from({ length: 92 }, (_, i) => 'Assets:Bank:Saving' + i);
  bridge['Catalog.read'] = (req) => {
    const res = catalog(req);
    const items = res.autocompleteCatalog?.accounts;
    if (items) items.push(...names.map((name) => ({ ...items[0], name, favourite: true })));
    return res;
  };
  bridge['Dashboard.read'] = (req) => {
    const res = read(req);
    const bank = res.accountTree
      ?.find((root) => root.name === 'Assets')
      ?.children.find((node) => node.segment === 'Bank');
    if (bank)
      bank.children.push(
        ...names.map((name) => ({ ...bank.children[0], name, segment: name.split(':').at(-1)! })),
      );
    return res;
  };
  const app = await openDemo({ bridge });
  await pressAndWait(app, 'id:nav-accounts', 'id:account-folder-Assets:Bank');
  await pressAll(app, 'id:account-toggle-Assets', 'id:accounts-search');
  await app.waitFor('id:accounts-search-star-' + names[0]);
  await app.keyboard.press('up');
  await app.keyboard.press('enter');
  const last = 'id:account-open-' + names.at(-1);
  await app.waitFor(last);
  expect(app.accessibility(last)?.selected).toBe(true);
  expect(app.layout(last)?.clipped).toBe(false);
});

test('a favourite can be removed and the next opening starts with a fresh query', async () => {
  const bridge = mockLedgerModule();
  const name = 'Assets:Bank:CMB';
  bridge['Catalog.setAccountFavourite']({ name, favourite: true, expectedVersion: 1 });
  const app = await openDemo({ bridge });
  await pressAndWait(app, 'id:nav-accounts', 'id:account-open-' + name);
  await app.press('id:accounts-search');
  await app.type('id:accounts-search', 'zxyzz');
  await pressAndWait(app, 'id:accounts-search-close', { gone: 'SEARCH RESULTS' });
  await pressAndWait(app, 'id:accounts-search', 'id:accounts-search-star-' + name);
  await app.keyboard.press('enter');
  await pressAndWait(app, 'id:account-favourite-' + name, 'label:Add ' + name + ' to favourites');
  await pressAndWait(app, 'id:filter-account', 'No favourites yet. Type to search accounts.');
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

test('large folders recycle offscreen accounts and keep siblings accessible', async () => {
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
  const leaf = 'id:account-open-Assets:Bank:CMB';
  const first = 'id:account-open-Assets:Bank:Reserve:Extra0';
  const last = 'id:account-open-Assets:Bank:Reserve:Extra95';
  await app.waitFor(first);
  expect(app.shows('id:accounts-toolbar')).toBe(true);
  expect(app.layout(last)).toBe(null);
  await app.scroll('id:account-column-Assets:Bank:Reserve', 10000);
  await app.waitFor(last);
  expect(app.accessibility(last)?.label).toBe('Assets:Bank:Reserve:Extra95');
  expect(app.texts(last).join('')).toContain('Extra95');
  expect(app.shows(first)).toBe(false);
  await app.scroll('id:account-column-Assets:Bank:Reserve', -10000);
  await app.waitFor(first);
  await pressAndWait(app, 'id:account-folder-Assets:Cash', 'id:account-open-Assets:Cash:EUR');
  expect(app.shows(leaf)).toBe(false);
  await pressAndWait(app, 'id:account-folder-Assets:Bank', leaf);
  await pressAll(app, 'id:account-toggle-Assets', 'id:account-toggle-Assets');
  expect(app.shows(leaf)).toBe(true);
  await app.hover(leaf);
  expect(app.layout('id:account-assert-Assets:Bank:CMB')).toBe(null);
  expect(app.shows('id:account-favourite-Assets:Bank:CMB')).toBe(true);
});

test('folder actions share the name line and only empty leaves show a dash', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Dashboard.read'];
  const name = 'Assets:Bank:CMB';
  bridge['Dashboard.read'] = (req) => {
    const res = read(req);
    const assets = res.accountTree?.find((root) => root.name === 'Assets');
    if (!assets) return res;
    const bank = assets.children.find((row) => row.segment === 'Bank')!;
    const cmb = bank.children.find((row) => row.name === name)!;
    assets.rollupBalances = [];
    bank.rollupBalances = [];
    cmb.children = [
      {
        ...cmb,
        name: name + ':Empty',
        segment: 'Empty',
        rollupBalances: [],
        latestAssertion: null,
      },
    ];
    return res;
  };
  const app = await openDemo({ bridge });
  const folder = 'id:account-folder-' + name;
  const favourite = 'id:account-favourite-' + name;
  const open = 'id:account-open-' + name;
  await pressAndWait(app, 'id:nav-accounts', folder);
  expect(app.texts('id:account-toggle-Assets').join('').includes('—')).toBe(false);
  expect(app.texts('id:account-folder-Assets:Bank').join('').includes('—')).toBe(false);
  expect(app.texts(open + ':Empty').join('')).toContain('—');
  await app.hover(folder);
  const star = app.layout(favourite)!;
  const arrow = app.layout(open)!;
  expect(arrow.x).toBeGreaterThan(star.x);
  expect(arrow.y + arrow.height / 2).toBe(star.y + star.height / 2);
  const row = app.layout(folder)!;
  expect(row.y + row.height / 2).toBeGreaterThan(arrow.y + arrow.height / 2);
  await pressAndWait(app, favourite, 'label:Remove ' + name + ' from favourites');
  await pressAndWait(app, open, 'id:account-statement');
});

test('account classes follow book order and show unmodified credit balances', async () => {
  const app = await report('accounts');
  const roots = ['Assets', 'Liabilities', 'Expenses', 'Income', 'Equity'];
  const positions = roots.map((root) => app.layout('id:account-toggle-' + root)!.y);
  for (let i = 1; i < positions.length; i++) expect(positions[i]).toBeGreaterThan(positions[i - 1]);
  for (const root of ['Liabilities', 'Income', 'Equity']) {
    expect(app.texts('id:account-toggle-' + root).join('')).toContain('-');
  }
});

test('stock statements align the header, assertion, entries and inline FX journal', async () => {
  const app = await report('accounts');
  await pressAndWait(app, 'id:account-open-Assets:Bank:CMB', 'id:register-row-3');
  const header = app.texts('id:statement-header').join('');
  for (const title of ['DATE', 'COUNTERPARTY & MEMO', 'META', 'DELTA', 'RUNNING BAL'])
    expect(header).toContain(title);
  const balance = app.texts('id:register-row-0').join('');
  expect(balance).toContain('EOD PASS');
  expect(balance).toContain('Exp 228,005.00');
  expect(balance).toContain('Δ 0.00');
  const row = 'id:register-row-3';
  expect(app.layout(row)!.width).toBe(app.layout('id:statement-header')!.width);
  expect(app.layout('id:statement-days')?.clipped).toBe(false);
  expect(app.layout('id:register-sort')?.clipped).toBe(false);
  expect(app.texts(row).join('')).toContain('+7,205.00 CNY');
  await pressAndWait(app, row, 'id:entry-detail');
  expect(app.texts('id:entry-detail').join('')).toContain('Assets:Bank:USD');
  expect(app.texts('id:entry-detail').join('').includes('Trading')).toBe(false);
  await app.press('id:show-trading');
  expect(app.texts('id:entry-detail').join('')).toContain('Trading');
  await pressAndWait(app, 'label:Collapse Journal Entry', { gone: 'id:entry-detail' });
  await app.setViewport(390, 850);
  await app.scroll('id:statement-table', 800);
  expect(app.layout('id:statement-header')!.x).toBe(app.layout(row)!.x);
  expect(app.layout('id:edit-transaction')?.clipped).toBe(false);
});

test('compact accounts scroll across columns and open the account bound after scrolling', async () => {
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

test('the account tree preserves the selected path across drill-in, reconciles openings, and retains raw signs', async () => {
  const app = await report('accounts');
  await pressAll(app, 'id:accounts-expand', 'id:accounts-collapse');
  expect(app.shows('id:account-open-Assets:Bank:CMB')).toBe(false);
  await app.type('id:accounts-search', 'cmb');
  await app.keyboard.press('enter');
  await app.waitFor('id:account-open-Assets:Bank:CMB');
  expect(app.shows('id:account-folder-Assets:Broker')).toBe(true);
  await pressAndWait(app, 'id:account-open-Assets:Bank:CMB', 'id:transaction-register');
  await app.waitFor('228,005.00 CNY');
  expect(app.layout('id:statement-assert')).toBe(null);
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
  expect(app.accessibility('id:account-open-Assets:Bank:CMB')?.selected).toBe(true);
  await app.hover('id:accounts-toolbar');
  expect(app.layout('id:accounts-sign')).toBe(null);
  expect(app.layout('id:accounts-assert')).toBe(null);
  await app.press('id:accounts-expand');
  expect(app.texts('id:account-open-Income:Salary').join('')).toContain('-38,500.00');
  await pressAndWait(app, 'id:account-open-Income:Salary', 'id:statement-cumulative-all');
  await pressAndWait(app, 'id:statement-cumulative-all', '-38,500.00 CNY');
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
