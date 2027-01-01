import { keyAndWait, pressAll, pressAndWait, replaceInput } from './testing/actions';
import { openDemo } from './testing/app';
import { expect, test, type App } from 'nsh/test';
import { mockLedgerModule } from './testing/mockBridge';

function dashboard(
  width = 1360,
  height = 860,
  folder: string | null = null,
  bridge = mockLedgerModule(),
) {
  return openDemo({ entry: './App.tsx', folder, bridge, width, height });
}

async function input(app: App, id: string, value: string) {
  await replaceInput(app, 'id:' + id, value);
}

test('the sidebar reflows the page without losing the active filter or adding a visit', async () => {
  const app = await dashboard();
  const sidebar = () => app.layout('id:sidebar')!;
  const filters = () => app.layout('id:register-filter-bar')!;
  const tabs = app.layout('id:nav-transactions')!;
  const active = app.layout('id:nav-dashboard')!;
  expect(sidebar().width).toBe(196);
  expect(sidebar().height).toBe(860);
  expect(tabs.y >= active.y + active.height).toBe(true);
  expect(filters().x).toBe(sidebar().width + 27);
  expect(filters().width).toBe(1124);
  expect(filters().y).toBe(13);
  expect(filters().height <= 38).toBe(true);
  expect(app.layout('id:filter-kind')?.clipped).toBe(false);
  const sheet = app.layout('id:dashboard-ledger')!;
  const notes = app.layout('id:upcoming-expenses-note')!;
  expect(sheet.x + sheet.width < notes.x).toBe(true);
  expect(Math.abs(sheet.y - notes.y) <= 1).toBe(true);
  await app.type('id:global-filter-search', 'lunch');
  await app.submit('id:global-filter-search');
  await app.waitFor('id:dashboard-filtered-impact');
  await app.press('id:sidebar-toggle');
  expect(sidebar().width).toBe(60);
  expect(filters().width).toBe(1260);
  expect(app.storage()['ledger-sidebar']).toBe('collapsed');
  expect(app.value('id:global-filter-search')).toBe('lunch');
  expect(app.accessibility('id:nav-dashboard')?.selected).toBe(true);
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-net-worth');
  expect(sidebar().width).toBe(60);
  await app.press('id:sidebar-toggle');
  expect(sidebar().width).toBe(196);
  expect(app.storage()['ledger-sidebar']).toBe('expanded');
});

test('settings below Git owns the workspace controls and the logo is a static label', async () => {
  const app = await dashboard();
  const git = app.layout('id:git-backup-badge')!;
  expect(app.layout('id:sidebar-settings')!.y >= git.y + git.height).toBe(true);
  expect(app.texts('id:sidebar-toggle').join('')).toBe('');
  await app.setViewport(1360, 520);
  for (const id of ['nav-analytics', 'git-backup-badge', 'sidebar-settings', 'sidebar-toggle']) {
    expect(app.layout('id:' + id)?.clipped).toBe(false);
  }
  expect(app.shows('id:workspace-label')).toBe(true);
  expect(app.accessibility('id:workspace-label')?.role === 'button').toBe(false);
  await pressAndWait(app, 'id:sidebar-settings', 'label:Switch workspace');
  expect(app.shows('id:theme-dark')).toBe(true);
  expect(app.shows('id:workspace-as-of')).toBe(true);
  await app.keyboard.press('ctrl+/');
  expect(app.layout('id:sidebar')!.width).toBe(196);
  await app.press('label:Close');
  await app.keyboard.press('ctrl+/');
  expect(app.layout('id:sidebar')!.width).toBe(60);
  await pressAndWait(app, 'id:sidebar-settings', 'id:language-system');
  await app.press('label:Close');
  await app.keyboard.press('ctrl+/');
  expect(app.layout('id:sidebar')!.width).toBe(196);
});

test('the same paper stays behind every page except the book shelf', async () => {
  const app = await dashboard();
  function paper() {
    const { x, y, width, height } = app.layout('id:workspace-paper')!;
    return { x, y, width, height, color: app.viewStyle('id:workspace-paper')?.backgroundColor };
  }
  const initial = paper();
  expect(initial.color).toBe('#f6f2e7ff');
  expect(initial.x).toBe(208);
  expect(initial.y).toBe(12);
  for (const page of ['budgets', 'accounts', 'analytics', 'dashboard']) {
    await pressAndWait(app, 'id:nav-' + page, 'id:' + page + '-page');
    expect(paper()).toEqual(initial);
  }
  await pressAndWait(app, 'id:nav-transactions', 'id:month-2026-11');
  expect(paper().x).toBe(196);
  expect(paper().y).toBe(0);
  await pressAndWait(app, 'id:view-days', 'id:register-row-0');
  expect(paper()).toEqual(initial);
});

test('the assertion shortcut sits below New and opens the filtered account in either mode', async () => {
  const app = await openDemo({ entry: './App.tsx', storage: { 'ledger-sidebar': 'collapsed' } });
  expect(app.layout('id:sidebar')?.width).toBe(60);
  await app.type('id:filter-account', 'Bank:CMB');
  await app.keyboard.press('enter');
  await app.waitFor('id:dashboard-filtered-impact');
  for (const width of [40, 176]) {
    const create = app.layout('id:new-transaction')!;
    const assertion = app.layout('id:new-balance-assertion')!;
    expect(assertion.width).toBe(width);
    expect(assertion.y >= create.y + create.height).toBe(true);
    expect(assertion.y < app.layout('id:command-palette-trigger')!.y).toBe(true);
    await pressAndWait(app, 'id:new-balance-assertion', 'id:assertion-date');
    expect(app.value('id:assertion-account')).toBe('Assets:Bank:CMB');
    await pressAndWait(app, 'Cancel', { gone: 'id:assertion-date' });
    await app.press('id:sidebar-toggle');
  }
});

test('narrow drawer overlays the page, dismisses on Escape and leaves desktop settings alone', async () => {
  const app = await dashboard(390, 800);
  const width = () => app.layout('id:dashboard-page')!.width;
  expect(width()).toBe(318);
  await app.press('id:sidebar-toggle');
  expect(app.layout('id:sidebar')?.width).toBe(196);
  expect(width()).toBe(318);
  await app.keyboard.press('escape');
  expect(app.layout('id:sidebar')?.width).toBe(60);
  await pressAndWait(app, ['id:sidebar-toggle', 'id:new-balance-assertion'], 'id:assertion-date');
  expect(app.layout('id:sidebar')?.width).toBe(60);
  await app.press('Cancel');
  await app.setViewport(1360, 860);
  expect(app.layout('id:sidebar')?.width).toBe(196);
});

test('the page tab stop selects and opens pages with arrows, Home and End', async () => {
  const app = await dashboard();
  const tab = (page: string) => app.accessibility('id:nav-' + page);
  expect(app.count('role:navigation >> role:tablist >> role:tab')).toBe(5);
  expect(tab('dashboard')?.selected).toBe(true);
  // Two create actions, command palette, selected page.
  for (let i = 0; i < 4; i++) await app.keyboard.press('tab');
  await keyAndWait(app, 'down', 'id:transaction-register');
  expect(tab('dashboard')?.selected).toBe(false);
  expect(tab('transactions')?.selected).toBe(true);
  await keyAndWait(app, 'end', 'id:cashflow-plot');
  expect(tab('analytics')?.selected).toBe(true);
  await keyAndWait(app, 'home', 'id:dashboard-total');
  expect(tab('dashboard')?.selected).toBe(true);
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
  await pressAndWait(app, 'id:dashboard-range-12', 'id:dashboard-trend');
  await pressAndWait(app, 'id:dashboard-pending-attention', 'id:register-row-0');
  expect(app.shows('id:register-row-1')).toBe(false);
  await pressAndWait(app, ['id:reset-filters', 'id:month-2026-11'], 'id:register-row-1');
});

test('back restores the selected account and previous folder before returning to the dashboard', async () => {
  const app = await dashboard();
  await app.press('id:nav-accounts');
  await app.type('id:accounts-search', 'bkcmb');
  await app.keyboard.press('enter');
  const leaf = 'id:account-open-Assets:Bank:CMB';
  expect(app.accessibility(leaf)?.selected).toBe(true);
  await pressAndWait(app, leaf, 'id:account-statement');
  await keyAndWait(app, 'ctrl+left', 'id:accounts-search');
  expect(app.accessibility(leaf)?.selected).toBe(true);
  await app.keyboard.press('ctrl+left');
  expect(app.accessibility(leaf)?.selected).toBe(false);
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-total');
  await app.keyboard.press('ctrl+left');
  expect(app.shows('id:dashboard-total')).toBe(true);
});

test('revisiting a tab keeps one mounted page and restores each visit in order', async () => {
  const app = await dashboard();
  await pressAll(
    app,
    'id:nav-accounts',
    'id:nav-analytics',
    'id:analytics-tab-activity',
    'id:nav-accounts',
  );
  await keyAndWait(app, 'ctrl+left', 'id:analytics-page');
  expect(app.accessibility('id:analytics-tab-activity')?.selected).toBe(true);
  await keyAndWait(app, 'ctrl+left', 'id:cashflow-plot');
  await keyAndWait(app, 'ctrl+left', 'id:accounts-page');
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-total');
  await pressAndWait(app, 'id:nav-budgets', 'id:budget-search');
  await app.back();
  await app.waitFor('id:dashboard-total');
});

test('as-of dates bound balances, reject an impossible date, and can be restored', async () => {
  const app = await dashboard();
  await app.press('id:as-of-date');
  await input(app, 'as-of-input', '2026-02-30');
  expect(app.enabled('label:Apply')).toBe(false);
  await input(app, 'as-of-input', '2026-08-31');
  await app.press('label:Apply');
  await app.waitUntil(() => app.texts('id:dashboard-total').includes('¥0.00'));
  await pressAll(app, 'id:as-of-date', 'label:Today');
  await app.waitUntil(() => app.texts('id:dashboard-total').includes('¥611,661.34'));
});

test('FX history loads in place and sync refreshes the demo snapshot', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'label:Toggle USD FX quote history', '12-month history');
  expect(app.shows('id:fx-sync-btn')).toBe(true);
  await app.press('id:fx-sync-btn');
  await app.waitUntil(() => app.texts().some((text) => text.includes('prices/')));
  await app.waitFor('id:dashboard-total');
});

test('commands support fuzzy catalog search and page chords, with no draft loss', async () => {
  const app = await dashboard();
  await app.keyboard.press('g');
  await app.keyboard.press('t');
  await pressAndWait(app, 'id:month-2026-11', 'id:register-row-3');
  await app.keyboard.press('j');
  await app.keyboard.press('j');
  await keyAndWait(app, 'e', 'id:transaction-form');
  await input(app, 'transaction-memo', 'Untitled receipt');
  await keyAndWait(app, 'ctrl+k', 'label:Search commands, accounts, tags and payees');
  await app.keyboard.press('escape');
  expect(app.value('id:transaction-memo')).toBe('Untitled receipt');
  await pressAll(app, 'Cancel', 'Discard', 'id:command-palette-trigger');
  await app.type('label:Search commands, accounts, tags and payees', 'cmb');
  await app.waitFor('Assets:Bank:CMB');
  await app.submit('label:Search commands, accounts, tags and payees');
  await app.waitFor('id:statement-details');
});

test('the palette scrolls through commands with the search field fixed', async () => {
  const app = await dashboard(780, 560);
  await app.press('id:command-palette-trigger');
  const top = app.layout('label:Search commands, accounts, tags and payees')!.y;
  const list = app.layout('id:command-results >> role:listbox')!;
  for (let i = 0; i < 11; i++) await app.keyboard.press('down');
  const command = app.layout('label:Filter: Exchange Transactions')!;
  expect(command.y >= list.y && command.y + command.height <= list.y + list.height).toBe(true);
  expect(app.layout('label:Search commands, accounts, tags and payees')!.y).toBe(top);
  await app.submit('label:Search commands, accounts, tags and payees');
  await app.waitFor('id:register-filter-bar');
  expect(app.shows('label:Search commands, accounts, tags and payees')).toBe(false);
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
  await pressAll(app, 'id:nav-analytics', 'id:nav-dashboard');
  await pressAndWait(app, 'id:dashboard-pending-attention', 'id:register-row-0');
  await app.press('id:sidebar-settings');
  expect(app.shows('label:Open folder')).toBe(true);
  expect(app.shows('label:Open terminal')).toBe(true);
  await pressAndWait(app, 'label:Switch workspace', 'Workspace locked');
  const stamp = app.layout('id:toolbar-diagnostics-trigger')!;
  expect(stamp.y + stamp.height <= app.layout('id:sidebar-toggle')!.y).toBe(true);
  expect(stamp.x + stamp.width <= app.layout('id:sidebar')!.width).toBe(true);
  await app.waitFor('id:dashboard-total');
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
  await app.keyboard.press('ctrl+left');
  await app.keyboard.press('ctrl+left');
  expect(app.shows('id:dashboard-total')).toBe(true);
  expect(app.enabled('id:new-transaction')).toBe(false);
  expect(app.enabled('id:new-balance-assertion')).toBe(false);
  await pressAll(app, 'label:Workspace Diagnostics', 'label:Reload workspace', 'label:Close');
  await app.waitUntil(() => app.enabled('id:new-transaction'));
});

test('cancelling the native folder picker leaves the current register intact', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:dashboard-pending-attention', 'id:register-row-0');
  await pressAll(app, 'id:sidebar-settings', 'label:Switch workspace');
  await app.waitFor('id:register-row-0');
  expect(app.shows('id:dashboard-total')).toBe(false);
});

test('Git backup validates intervals and confirms initialization before the simulated write', async () => {
  const app = await dashboard();
  await pressAll(app, 'id:git-backup-badge');
  await app.waitFor('id:git-init-btn');
  await pressAll(app, 'id:git-init-btn', 'label:Cancel');
  expect(app.shows('id:git-init-btn')).toBe(true);
  await pressAndWait(app, ['id:git-init-btn', 'label:Confirm'], 'local-only');
  await input(app, 'git-debounce', '1');
  expect(app.enabled('id:git-save-settings-btn')).toBe(false);
  await input(app, 'git-debounce', '15');
  await app.press('id:git-save-settings-btn');
  await app.waitUntil(() => app.enabled('id:git-sync-now-btn'));
  await pressAndWait(app, 'id:git-sync-now-btn', '0 ahead · 0 behind · Clean');
  await pressAll(app, 'label:Close', 'id:git-backup-badge');
  expect(app.value('id:git-debounce')).toBe('15');
});

test('mobile layout keeps filters, settings, language and page navigation accessible', async () => {
  const app = await dashboard(375, 800);
  expect(app.shows('id:global-filter-search')).toBe(false);
  await pressAndWait(app, 'id:filter-toggle', 'id:global-filter-search');
  await app.press('id:filter-toggle');
  await pressAll(app, 'id:sidebar-settings', 'id:theme-dark', 'id:language-zh-CN');
  await app.waitFor('设置');
  expect(app.shows('概览')).toBe(true);
  await pressAll(app, 'id:language-en-US', 'label:Close', 'id:nav-budgets');
  await app.waitFor('id:budgets-page');
  await pressAndWait(app, 'id:nav-analytics', 'id:analytics-page');
  await pressAndWait(app, 'id:nav-dashboard', 'id:dashboard-total');
});

test('shortcuts, new balance assertions and history use scoped key bindings', async () => {
  const app = await dashboard();
  await keyAndWait(app, 'shift+/', 'Keyboard shortcuts');
  await app.keyboard.press('escape');
  await keyAndWait(app, 'ctrl+b', 'id:assertion-date');
  await app.press('Cancel');
  await keyAndWait(app, 'ctrl+n', 'id:transaction-form');
  await pressAndWait(app, 'Cancel', { gone: 'id:transaction-form' });
  await app.keyboard.press('/');
  await app.wait(5);
  for (const letter of 'interest') await app.keyboard.press(letter);
  expect(app.value('id:global-filter-search')).toBe('interest');
  await app.wait(220);
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
  await app.submit('id:global-filter-search');
  await app.waitFor('id:dashboard-filtered-impact');
  await keyAndWait(app, 'escape', 'id:dashboard-net-worth');
  expect(app.value('id:global-filter-search')).toBe('');
  await app.keyboard.press('g');
  await keyAndWait(app, 'a', 'id:accounts-page');
});

test('clearing a pending entry, undo and redo update a filtered register', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:dashboard-pending-attention', 'id:register-row-0');
  await keyAndWait(app, 'c', 'No matching register entries');
  await app.waitUntil(() => app.enabled('label:Undo'));
  await keyAndWait(app, 'ctrl+z', 'id:register-row-0');
  expect(app.texts('id:register-row-0').join('').toUpperCase()).toContain('PENDING');
  await app.waitUntil(() => app.enabled('label:Redo'));
  await keyAndWait(app, 'ctrl+shift+z', 'No matching register entries');
  expect(app.shows('id:register-row-0')).toBe(false);
});

test('saved preferences restore the theme, language and register view, including localized dates', async () => {
  const app = await openDemo({
    entry: './App.tsx',
    locale: 'en-US',
    storage: {
      'ledger-language': 'zh-CN',
      'ledger-theme': 'dark',
      'ledger-register-view-mode': 'days',
    },
  });
  expect(app.shows('概览')).toBe(true);
  await app.press('id:sidebar-settings');
  expect(app.texts('id:workspace-as-of').join('')).toContain('2026年12月');
  await pressAndWait(app, ['id:theme-light', 'id:language-system'], 'Settings');
  await pressAndWait(app, ['label:Close', 'id:nav-transactions'], 'id:register-row-0');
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
  await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
  expect(app.layout('id:register-filter-bar')).toBe(null);
  expect(app.shows('label:Global filter bar')).toBe(false);
  expect(app.layout('id:budgets-page')?.y).toBe(13);
  await app.type('id:budget-search', 'cloud');
  await app.submit('id:budget-search');
  await pressAndWait(app, 'id:nav-analytics', 'id:cashflow-plot');
  expect(app.count('id:budget-search')).toBe(0);
  await app.press('id:nav-budgets');
  expect(app.value('id:budget-search')).toBe('cloud');
  await app.press('id:nav-analytics');
  expect(count('Budgets.readOverview')).toBe(1);
  expect(count('Analytics.readCashflow')).toBe(1);
  await app.press('id:cashflow-range-6');
  await app.press('id:sankey-depth-1');
  await pressAll(app, 'id:analytics-tab-networth', 'id:analytics-tab-cashflow');
  expect(count('Analytics.readCashflow')).toBe(3);
  await pressAll(app, 'id:nav-dashboard', 'id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await pressAndWait(app, 'id:nav-analytics', 'id:cashflow-plot');
  expect(count('Analytics.readCashflow')).toBe(4);
  await app.press('id:nav-budgets');
  expect(count('Budgets.readOverview')).toBe(1);
  await pressAll(app, 'id:sidebar-settings', 'label:Switch workspace');
  await app.waitFor('id:dashboard-total');
  await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
  expect(app.value('id:budget-search')).toBe('');
  expect(count('Budgets.readOverview')).toBe(2);
});

test('back to accounts defers the changed overview until dashboard is shown', async () => {
  const { bridge, count } = countedBridge();
  const app = await dashboard(1360, 860, null, bridge);
  await pressAll(app, 'id:nav-accounts', 'id:account-open-Assets:Bank:CMB');
  await app.waitFor('id:account-statement');
  const before = count('Dashboard.read');
  await keyAndWait(app, 'ctrl+left', 'id:accounts-page');
  expect(count('Dashboard.read')).toBe(before);
  await pressAndWait(app, 'id:nav-dashboard', 'id:dashboard-total');
  expect(count('Dashboard.read')).toBe(before + 1);
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
});

test('hidden register and budget detail ignore global navigation keys', async () => {
  const app = await dashboard();
  await pressAndWait(app, ['id:nav-transactions', 'id:month-2026-11'], 'id:register-row-3');
  await pressAll(app, 'id:register-row-3', 'id:nav-budgets', 'Food & Dining');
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
  await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
  await app.wait(220);
  await app.keyboard.press('g');
  await keyAndWait(app, 'd', 'id:dashboard-total');
  expect(app.value('id:global-filter-search')).toBe('');
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
});

test('a new budget date and a published snapshot invalidate cached reads once', async () => {
  const { bridge, count } = countedBridge();
  const app = await dashboard(1360, 860, null, bridge);
  await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
  await app.type('id:budget-as-of', '2026-11-30');
  await pressAndWait(app, 'id:apply-budget-date', '126,905.00');
  await pressAndWait(app, 'id:nav-analytics', 'id:cashflow-plot');
  await app.press('id:nav-budgets');
  expect(count('Budgets.readOverview')).toBe(2);
  await pressAll(app, 'id:nav-dashboard', 'id:sidebar-settings', 'label:Reload workspace');
  await app.waitFor('Workspace reloaded');
  await pressAndWait(app, 'id:nav-budgets', '126,905.00');
  await pressAndWait(app, 'id:nav-analytics', 'id:cashflow-plot');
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
  await pressAndWait(app, 'id:nav-accounts', 'id:accounts-page');
  await app.scroll('id:accounts-page', 80);
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-total');
  expect(top()).toBe(moved);
});

test('Back restores submitted budget queries and report options after eviction', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:nav-budgets', 'Food & Dining');
  await app.type('id:budget-search', 'cloud');
  expect(app.shows('Food & Dining')).toBe(true);
  await app.submit('id:budget-search');
  expect(app.shows('Food & Dining')).toBe(false);
  await pressAndWait(app, 'id:nav-analytics', 'id:cashflow-range-6');
  await pressAll(
    app,
    'id:cashflow-range-6',
    'id:nav-dashboard',
    'id:nav-accounts',
    'id:nav-transactions',
  );
  await keyAndWait(app, 'ctrl+left', 'id:accounts-page');
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-total');
  await keyAndWait(app, 'ctrl+left', 'id:cashflow-plot');
  expect(app.accessibility('id:cashflow-range-6')?.checked).toBe('true');
  await app.keyboard.press('ctrl+left');
  expect(app.accessibility('id:cashflow-range-12')?.checked).toBe('true');
  await keyAndWait(app, 'ctrl+left', 'id:budget-search');
  expect(app.value('id:budget-search')).toBe('cloud');
  await keyAndWait(app, 'ctrl+left', 'Food & Dining');
  expect(app.value('id:budget-search')).toBe('');
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-total');
});
