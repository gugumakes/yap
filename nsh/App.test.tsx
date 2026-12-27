import { expect, open, test, type App } from 'nsh/test';
import { mockLedgerModule } from './testing/mockBridge';

async function dashboard(width = 1360, height = 860, folder: string | null = null) {
  const app = await open('./App.tsx', {
    modules: {
      'yap-native': mockLedgerModule(),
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

test('switching workspaces resets navigation and locks writes until a healthy reload', async () => {
  const app = await dashboard(1360, 860, '/tmp/locked');
  await app.press('id:dashboard-pending-attention');
  await app.waitFor('id:register-row-0');
  await app.press('id:workspace-menu-trigger');
  expect(app.shows('label:Open folder')).toBe(true);
  expect(app.shows('label:Open terminal')).toBe(true);
  await app.press('label:Switch workspace');
  await app.waitFor('Workspace locked');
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
