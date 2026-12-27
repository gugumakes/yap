import { expect, open, test } from 'nsh/test';
import { mockLedgerModule } from '../testing/mockBridge';

async function dashboard(width = 1360, time = '2026-12-20', language = 'en-US') {
  const app = await open('../App.tsx', {
    modules: { 'yap-native': mockLedgerModule() },
    width,
    height: 900,
    platform: 'linux',
    reducedMotion: true,
    storage: { 'ledger-language': language },
    clock: { time: new Date(time + 'T12:00:00Z') },
  });
  await app.waitFor('id:dashboard-total');
  return app;
}

test('selecting a chart month scopes the flow and expense rows, and reselecting it restores the period', async () => {
  const app = await dashboard();
  await app.press('id:dashboard-rate-toggle');
  await app.waitFor('Save %');
  await app.press('id:dashboard-range-12');
  await app.waitFor('id:dashboard-month-2026-01');
  await app.press('id:dashboard-month-2026-11');
  await app.waitFor('id:dashboard-category-Expenses:Housing:Rent');
  expect(app.shows('id:dashboard-range-12')).toBe(false);
  expect(app.texts()).toContain('+¥35,929.68');
  expect(app.texts('id:dashboard-category-Expenses:Housing:Rent').join('')).toContain('45%');
  await app.press('id:dashboard-month-2026-11');
  await app.waitFor('id:dashboard-range-12');
  await app.waitFor('No expenses in this period.');
  await app.press('id:dashboard-mode-networth');
  expect(app.shows('id:dashboard-rate-toggle')).toBe(false);
  await app.press('id:dashboard-analytics-link');
  await app.waitFor('id:analytics-tab-networth');
  expect(app.accessibility('id:analytics-tab-networth')?.selected).toBe(true);
});

test('hovering a cashflow month shows separate amounts without filtering', async () => {
  const app = await dashboard();
  await app.hover('id:dashboard-month-2026-11');
  await app.waitFor('2026-11');
  expect(app.texts()).toContain('+¥56,193.59');
  expect(app.texts()).toContain('¥20,263.91');
  expect(app.texts()).toContain('+¥35,929.68');
  expect(app.shows('id:dashboard-filtered-impact')).toBe(false);
});

test('the asset breakdown opens the selected statement and survives a trip back', async () => {
  const app = await dashboard();
  await app.press('id:dashboard-breakdown-assets');
  const cmb = 'id:dashboard-category-Assets:Bank:CMB';
  await app.waitFor(cmb);
  expect(app.texts(cmb).join('')).toContain('¥228,005.00');
  await app.press(cmb);
  await app.waitFor('id:account-statement');
  await app.keyboard.press('ctrl+left');
  await app.waitFor(cmb);
  await app.press('id:dashboard-treemap-link');
  await app.waitFor('id:breakdown-map');
  expect(app.accessibility('id:analytics-tab-breakdown')?.selected).toBe(true);
});

test('the quote tape opens only one local history at a time', async () => {
  const app = await dashboard();
  await app.press('id:fx-quote-row-USD');
  await app.waitFor('id:fx-history-chart-USD');
  await app.press('id:fx-quote-row-JPY');
  await app.waitFor('id:fx-history-chart-JPY');
  expect(app.shows('id:fx-history-chart-USD')).toBe(false);
  await app.press('id:fx-quote-row-JPY');
  expect(app.shows('id:fx-history-drawer-JPY')).toBe(false);
});

test('the empty upcoming note starts a transaction one day after the cutoff', async () => {
  const app = await dashboard();
  await app.press('id:upcoming-schedule-btn');
  await app.waitFor('id:transaction-date');
  expect(app.value('id:transaction-date')).toBe('2026-12-21');
});

test('the narrow translated ledger keeps its chart and foreign balances readable', async () => {
  const app = await dashboard(375, '2026-12-20', 'zh-CN');
  expect(app.layout('id:dashboard-trend')!.height).toBe(166);
  expect(app.layout('id:dashboard-ledger')!.width < 375).toBe(true);
  expect(app.texts('id:dashboard-hero-native-breakdown').join('')).toContain('37,608.28');
  expect(app.texts('id:dashboard-net-worth')).toContain('净资产');
});

test('a past cutoff shows upcoming payments and opens the matching activity report', async () => {
  const app = await dashboard(1180, '2026-10-31');
  await app.waitFor('id:upcoming-expenses-list');
  expect(app.texts('id:upcoming-expenses-total')).toContain('¥20,242.20');
  expect(app.texts('id:upcoming-valuation-stamp')).toContain('STALE');
  await app.press('id:upcoming-toggle-more');
  await app.waitFor('SHOW FEWER');
  await app.press('id:upcoming-runway-link');
  await app.waitFor('id:analytics-tab-activity');
  expect(app.accessibility('id:analytics-tab-activity')?.selected).toBe(true);
});
