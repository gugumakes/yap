import { expect, open, test, type App } from 'nsh/test';
import { mockLedgerModule } from './testing/mockBridge';

async function dashboard(
  width = 1360,
  height = 860,
  folder: string | null = null,
  bridge = mockLedgerModule(),
) {
  const app = await open('./App.tsx', {
    modules: {
      'yap-native': bridge,
      'nsh/desktop': { 'FileDialog.openFolder': () => folder },
    },
    width,
    height,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date('2026-12-20T12:00:00Z') },
  });
  await app.waitFor('id:dashboard-total');
  return app;
}

async function input(app: App, id: string, value: string) {
  await app.clear('id:' + id);
  await app.type('id:' + id, value);
}

test('the desktop header keeps the tabs above a full-width filter row', async () => {
  const app = await dashboard();
  const header = app.layout('id:top-nav')!;
  const tabs = app.layout('id:nav-transactions')!;
  const bar = app.layout('id:register-filter-bar')!;
  expect(header.width).toBe(1360);
  const active = app.layout('id:nav-dashboard')!;
  expect(active.clipped).toBe(false);
  expect(active.y + active.height).toBe(header.height);
  expect(tabs.y + tabs.height <= header.height + 1).toBe(true);
  expect(bar.width).toBe(header.width);
  expect(bar.y).toBe(header.height);
  expect(bar.height <= 38).toBe(true);
  expect(app.layout('id:filter-kind')?.clipped).toBe(false);
  const sheet = app.layout('id:dashboard-ledger')!;
  const notes = app.layout('id:upcoming-expenses-note')!;
  expect(sheet.x + sheet.width < notes.x).toBe(true);
  expect(Math.abs(sheet.y - notes.y) <= 1).toBe(true);
});

test('each date filter can be cleared independently', async () => {
  const app = await dashboard();
  await app.type('id:filter-from', '2026-10-01');
  await app.type('id:filter-to', '2026-11-30');
  await app.press('label:Clear Date from');
  expect(app.value('id:filter-from')).toBe('');
  expect(app.value('id:filter-to')).toBe('2026-11-30');
  await app.press('label:Clear Date to');
  expect(app.value('id:filter-to')).toBe('');
});

test('the dashboard reports actual ledger totals, native balances and pending entries', async () => {
  const app = await dashboard();
  expect(app.texts('id:dashboard-total')).toContain('¥611,661.34');
  await app.waitFor('id:dashboard-hero-native-breakdown');
  await app.press('id:dashboard-range-12');
  await app.waitFor('id:dashboard-trend');
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  expect(app.shows('id:register-row-1')).toBe(false);
  await app.press('id:reset-filters');
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-1');
});

test('back returns to the account tree with its search and consumes one history entry', async () => {
  const app = await dashboard();
  await app.press('id:nav-accounts');
  await app.type('id:accounts-search', 'cmb');
  await app.press('id:account-open-Assets:Bank:CMB');
  await app.waitFor('id:account-statement');
  await app.keyboard.press('ctrl+left');
  await app.waitFor('id:accounts-search');
  expect(app.value('id:accounts-search')).toBe('cmb');
  await app.keyboard.press('ctrl+left');
  expect(app.shows('id:accounts-page')).toBe(true);
});

test('as-of dates bound balances, reject an impossible date, and can be restored', async () => {
  const app = await dashboard();
  await app.press('id:as-of-date');
  await input(app, 'as-of-input', '2026-02-30');
  expect(app.enabled('label:Apply')).toBe(false);
  await input(app, 'as-of-input', '2026-08-31');
  await app.press('label:Apply');
  await app.waitUntil(() => app.texts('id:dashboard-total').includes('¥0.00'));
  await app.press('id:as-of-date');
  await app.press('label:Today');
  await app.waitUntil(() => app.texts('id:dashboard-total').includes('¥611,661.34'));
});

test('FX history loads in place and sync refreshes the demo snapshot', async () => {
  const app = await dashboard();
  await app.press('label:Toggle USD FX quote history');
  await app.waitFor('12-month history');
  expect(app.shows('id:fx-sync-btn')).toBe(true);
  await app.press('id:fx-sync-btn');
  await app.waitUntil(() => app.texts().some((text) => text.includes('prices/')));
  await app.waitFor('id:dashboard-total');
});

test('commands support fuzzy catalog search and page chords, with no draft loss', async () => {
  const app = await dashboard();
  await app.keyboard.press('g');
  await app.keyboard.press('t');
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3');
  await app.keyboard.press('j');
  await app.keyboard.press('j');
  await app.keyboard.press('e');
  await app.waitFor('id:transaction-form');
  await input(app, 'transaction-memo', 'Untitled receipt');
  await app.keyboard.press('ctrl+k');
  await app.waitFor('id:command-search');
  await app.keyboard.press('escape');
  expect(app.value('id:transaction-memo')).toBe('Untitled receipt');
  await app.press('Cancel');
  await app.press('Discard');
  await app.press('id:command-palette-trigger');
  await app.type('id:command-search', 'cmb');
  await app.waitFor('Assets:Bank:CMB');
  await app.submit('id:command-search');
  await app.waitFor('id:statement-details');
});

test('the palette scrolls through commands with the search field fixed', async () => {
  const app = await dashboard(760, 560);
  await app.press('id:command-palette-trigger');
  const top = app.layout('id:command-search')!.y;
  const list = app.layout('id:command-results')!;
  for (let i = 0; i < 11; i++) await app.keyboard.press('down');
  const command = app.layout('label:Filter: Exchange Transactions')!;
  expect(command.y >= list.y && command.y + command.height <= list.y + list.height).toBe(true);
  expect(app.layout('id:command-search')!.y).toBe(top);
  await app.submit('id:command-search');
  await app.waitFor('id:register-filter-bar');
  expect(app.shows('id:command-search')).toBe(false);
});

test('the healthy workspace has no diagnostics stamp', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Workspace.getSummary'];
  bridge['Workspace.getSummary'] = () => {
    const summary = read();
    return { ...summary, health: { ...summary.health, diagnostics: [] } };
  };
  const app = await dashboard(1360, 860, null, bridge);
  expect(app.layout('id:toolbar-diagnostics-trigger')).toBe(null);
});

test('switching workspaces resets navigation and locks writes until a healthy reload', async () => {
  const app = await dashboard(1360, 860, '/tmp/locked');
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await app.press('id:workspace-menu-trigger');
  expect(app.shows('label:Open folder')).toBe(true);
  expect(app.shows('label:Open terminal')).toBe(true);
  await app.press('label:Switch workspace');
  await app.waitFor('Workspace locked');
  const stamp = app.layout('id:toolbar-diagnostics-trigger')!;
  expect(stamp.y + stamp.height <= app.layout('id:top-nav')!.height).toBe(true);
  expect(stamp.x + stamp.width <= app.layout('id:command-palette-trigger')!.x).toBe(true);
  await app.waitFor('id:dashboard-total');
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
  expect(app.enabled('id:new-transaction')).toBe(false);
  await app.press('label:Workspace Diagnostics');
  await app.press('label:Reload workspace');
  await app.press('label:Close');
  await app.waitUntil(() => app.enabled('id:new-transaction'));
});

test('cancelling the native folder picker leaves the current register intact', async () => {
  const app = await dashboard();
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await app.press('id:workspace-menu-trigger');
  await app.press('label:Switch workspace');
  await app.waitFor('id:register-row-0');
  expect(app.shows('id:dashboard-total')).toBe(false);
});

test('Git backup validates intervals and confirms initialization before the simulated write', async () => {
  const app = await dashboard();
  await app.press('id:workspace-menu-trigger');
  await app.press('id:workspace-menu-git-backup');
  await app.waitFor('id:git-init-btn');
  await app.press('id:git-init-btn');
  await app.press('label:Cancel');
  expect(app.shows('id:git-init-btn')).toBe(true);
  await app.press('id:git-init-btn');
  await app.press('label:Confirm');
  await app.waitFor('local-only');
  await input(app, 'git-debounce', '1');
  expect(app.enabled('id:git-save-settings-btn')).toBe(false);
  await input(app, 'git-debounce', '15');
  await app.press('id:git-save-settings-btn');
  await app.waitUntil(() => app.enabled('id:git-sync-now-btn'));
  await app.press('id:git-sync-now-btn');
  await app.waitFor('0 ahead · 0 behind · Clean');
  await app.press('label:Close');
  await app.press('id:workspace-menu-trigger');
  await app.press('id:workspace-menu-git-backup');
  expect(app.value('id:git-debounce')).toBe('15');
});

test('mobile layout keeps filters, settings, language and page navigation accessible', async () => {
  const app = await dashboard(375, 800);
  expect(app.shows('id:global-filter-search')).toBe(false);
  await app.press('id:filter-toggle');
  await app.waitFor('id:global-filter-search');
  await app.press('id:filter-toggle');
  await app.press('id:workspace-menu-trigger');
  await app.press('id:theme-dark');
  await app.press('id:language-zh-CN');
  await app.waitFor('工作区诊断');
  expect(app.shows('概览')).toBe(true);
  await app.press('id:language-en-US');
  await app.press('label:Close');
  await app.press('id:nav-budgets');
  await app.waitFor('id:budgets-page');
  await app.press('id:nav-analytics');
  await app.waitFor('id:analytics-page');
  await app.press('id:nav-dashboard');
  await app.waitFor('id:dashboard-total');
});

test('shortcuts, new balance assertions and history use scoped key bindings', async () => {
  const app = await dashboard();
  await app.keyboard.press('shift+/');
  await app.waitFor('Keyboard shortcuts');
  await app.keyboard.press('escape');
  await app.keyboard.press('ctrl+b');
  await app.waitFor('id:assertion-date');
  await app.press('Cancel');
  await app.keyboard.press('ctrl+n');
  await app.waitFor('id:transaction-form');
  await app.press('Cancel');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.keyboard.press('/');
  await app.wait(5);
  for (const letter of 'interest') await app.keyboard.press(letter);
  expect(app.value('id:global-filter-search')).toBe('interest');
  await app.wait(220);
  await app.waitFor('id:dashboard-filtered-impact');
  await app.keyboard.press('escape');
  await app.waitFor('id:dashboard-net-worth');
  expect(app.value('id:global-filter-search')).toBe('');
  await app.keyboard.press('g');
  await app.keyboard.press('a');
  await app.waitFor('id:accounts-page');
});

test('clearing a pending entry, undo and redo update a filtered register', async () => {
  const app = await dashboard();
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await app.keyboard.press('c');
  await app.waitFor('No matching register entries');
  await app.waitUntil(() => app.enabled('label:Undo'));
  await app.keyboard.press('ctrl+z');
  await app.waitFor('id:register-row-0');
  expect(app.texts('id:register-row-0').join('').toUpperCase()).toContain('PENDING');
  await app.waitUntil(() => app.enabled('label:Redo'));
  await app.keyboard.press('ctrl+shift+z');
  await app.waitFor('No matching register entries');
  expect(app.shows('id:register-row-0')).toBe(false);
});

test('saved preferences restore the theme, language and register view, including localized dates', async () => {
  const app = await open('./App.tsx', {
    modules: { 'yap-native': mockLedgerModule() },
    width: 1360,
    height: 860,
    platform: 'linux',
    reducedMotion: true,
    locale: 'en-US',
    clock: { time: new Date('2026-12-20T12:00:00Z') },
    storage: {
      'ledger-language': 'zh-CN',
      'ledger-theme': 'dark',
      'ledger-register-view-mode': 'days',
    },
  });
  await app.waitFor('id:dashboard-total');
  expect(app.shows('概览')).toBe(true);
  await app.press('id:workspace-menu-trigger');
  expect(app.texts('id:workspace-as-of').join('')).toContain('2026年12月');
  await app.press('id:theme-light');
  await app.press('id:language-system');
  await app.waitFor('Workspace Diagnostics');
  await app.press('label:Close');
  await app.press('id:nav-transactions');
  await app.waitFor('id:register-row-0');
  await app.press('id:view-books');
  await app.waitUntil(() => app.storage()['ledger-register-view-mode'] === 'books');
  expect(app.storage()['ledger-theme']).toBe('light');
  expect(app.storage()['ledger-language']).toBe('system');
});

function countedBridge() {
  const bridge = mockLedgerModule();
  const counts = { 'Budgets.readOverview': 0, 'Analytics.readCashflow': 0, 'Dashboard.read': 0 };
  const count = (method: keyof typeof counts) => counts[method];
  const budget = bridge['Budgets.readOverview'];
  bridge['Budgets.readOverview'] = (req) => {
    counts['Budgets.readOverview']++;
    return budget(req);
  };
  const cashflow = bridge['Analytics.readCashflow'];
  bridge['Analytics.readCashflow'] = (req) => {
    counts['Analytics.readCashflow']++;
    return cashflow(req);
  };
  const dashboard = bridge['Dashboard.read'];
  bridge['Dashboard.read'] = (req) => {
    // Accounts also requests a tree via this export. Count only dashboard windows.
    if (req?.month) counts['Dashboard.read']++;
    return dashboard(req);
  };
  return { bridge, count };
}

test('warm page switches keep local state and reuse only matching snapshots and queries', async () => {
  const { bridge, count } = countedBridge();
  const app = await dashboard(1360, 860, '/tmp/second', bridge);
  expect(count('Budgets.readOverview')).toBe(0);
  expect(count('Analytics.readCashflow')).toBe(0);
  await app.press('id:nav-budgets');
  await app.waitFor('id:pool-CNY');
  expect(app.layout('id:register-filter-bar')).toBe(null);
  expect(app.shows('label:Global filter bar')).toBe(false);
  expect(app.layout('id:budgets-page')?.y).toBe(app.layout('id:top-nav')?.height);
  await app.type('id:budget-search', 'cloud');
  await app.press('id:nav-analytics');
  await app.waitFor('id:cashflow-plot');
  expect(app.count('id:budget-search')).toBe(0);
  await app.press('id:nav-budgets');
  expect(app.value('id:budget-search')).toBe('cloud');
  await app.press('id:nav-analytics');
  expect(count('Budgets.readOverview')).toBe(1);
  expect(count('Analytics.readCashflow')).toBe(1);
  await app.press('id:cashflow-range-6');
  await app.press('id:sankey-depth-1');
  await app.press('id:analytics-tab-networth');
  await app.press('id:analytics-tab-cashflow');
  expect(count('Analytics.readCashflow')).toBe(3);
  await app.press('id:nav-dashboard');
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await app.press('id:nav-analytics');
  await app.waitFor('id:cashflow-plot');
  expect(count('Analytics.readCashflow')).toBe(4);
  await app.press('id:nav-budgets');
  expect(count('Budgets.readOverview')).toBe(1);
  await app.press('id:workspace-menu-trigger');
  await app.press('label:Switch workspace');
  await app.waitFor('id:dashboard-total');
  await app.press('id:nav-budgets');
  await app.waitFor('id:pool-CNY');
  expect(app.value('id:budget-search')).toBe('');
  expect(count('Budgets.readOverview')).toBe(2);
});

test('back to accounts defers the changed overview until dashboard is shown', async () => {
  const { bridge, count } = countedBridge();
  const app = await dashboard(1360, 860, null, bridge);
  await app.press('id:nav-accounts');
  await app.press('id:account-open-Assets:Bank:CMB');
  await app.waitFor('id:account-statement');
  const before = count('Dashboard.read');
  await app.keyboard.press('ctrl+left');
  await app.waitFor('id:accounts-page');
  expect(count('Dashboard.read')).toBe(before);
  await app.press('id:nav-dashboard');
  await app.waitFor('id:dashboard-total');
  expect(count('Dashboard.read')).toBe(before + 1);
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
});

test('hidden register and budget detail ignore global navigation keys', async () => {
  const app = await dashboard();
  await app.press('id:nav-transactions');
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3');
  await app.press('id:register-row-3');
  await app.press('id:nav-budgets');
  await app.press('Food & Dining');
  await app.waitFor('id:envelope-detail');
  await app.press('id:nav-dashboard');
  await app.keyboard.press('end');
  await app.keyboard.press('right');
  await app.keyboard.press('escape');
  expect(app.shows('id:envelope-detail')).toBe(false);
  expect(app.shows('id:transaction-register')).toBe(false);
  await app.press('id:nav-budgets');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.press('id:nav-transactions');
  expect(app.accessibility('id:register-row-3')?.selected).toBe(true);
});

test('hiding the filter bar cancels pending search and leaves focus on the visible page', async () => {
  const app = await dashboard();
  await app.type('id:global-filter-search', 'draft');
  await app.press('id:nav-budgets');
  await app.waitFor('id:pool-CNY');
  await app.wait(220);
  await app.keyboard.press('g');
  await app.keyboard.press('d');
  await app.waitFor('id:dashboard-total');
  expect(app.value('id:global-filter-search')).toBe('');
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
});

test('a new budget date and a published snapshot invalidate cached reads once', async () => {
  const { bridge, count } = countedBridge();
  const app = await dashboard(1360, 860, null, bridge);
  await app.press('id:nav-budgets');
  await app.waitFor('id:pool-CNY');
  await app.type('id:budget-as-of', '2026-11-30');
  await app.press('id:apply-budget-date');
  await app.waitFor('126,905.00');
  await app.press('id:nav-analytics');
  await app.waitFor('id:cashflow-plot');
  await app.press('id:nav-budgets');
  expect(count('Budgets.readOverview')).toBe(2);
  await app.press('id:nav-dashboard');
  await app.press('id:workspace-menu-trigger');
  await app.press('label:Reload workspace');
  await app.waitFor('Workspace reloaded');
  await app.press('id:nav-budgets');
  await app.waitFor('126,905.00');
  await app.press('id:nav-analytics');
  await app.waitFor('id:cashflow-plot');
  expect(count('Budgets.readOverview')).toBe(3);
  expect(count('Analytics.readCashflow')).toBe(2);
});

test('back preserves the scroll position of the retained page', async () => {
  const app = await dashboard(960, 540);
  const top = () => app.layout('id:dashboard-overview')!.y;
  const initial = top();
  await app.scroll('id:dashboard-page', 230);
  const moved = top();
  expect(moved < initial).toBe(true);
  await app.press('id:nav-accounts');
  await app.waitFor('id:accounts-page');
  await app.scroll('id:accounts-page', 80);
  await app.keyboard.press('ctrl+left');
  await app.waitFor('id:dashboard-total');
  expect(top()).toBe(moved);
});
