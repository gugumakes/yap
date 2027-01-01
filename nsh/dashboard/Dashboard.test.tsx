import { keyAndWait, pressAndWait } from '../testing/actions';
import { openDemo } from '../testing/app';
import { expect, test } from 'nsh/test';

function dashboard(width = 1360, time = '2026-12-20', language = 'en-US') {
  return openDemo({
    width,
    height: 900,
    date: time,
    storage: { 'ledger-language': language },
  });
}

test('selecting a chart month scopes the flow and expense rows, and reselecting it restores the period', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:dashboard-rate-toggle', 'Save %');
  await pressAndWait(app, 'id:dashboard-range-12', 'id:dashboard-month-2026-01');
  await app.press('id:dashboard-month-2026-11');
  await app.waitFor('id:dashboard-category-Expenses:Housing:Rent');
  expect(app.shows('id:dashboard-range-12')).toBe(false);
  expect(app.texts()).toContain('+¥35,929.68');
  expect(app.texts('id:dashboard-category-Expenses:Housing:Rent').join('')).toContain('45%');
  await pressAndWait(app, 'id:dashboard-month-2026-11', 'id:dashboard-range-12');
  await app.waitFor('No expenses in this period.');
  await app.press('id:dashboard-mode-networth');
  expect(app.shows('id:dashboard-rate-toggle')).toBe(false);
  await pressAndWait(app, 'id:dashboard-analytics-link', 'id:analytics-tab-networth');
  expect(app.accessibility('id:analytics-tab-networth')?.selected).toBe(true);
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-analytics-link');
  expect(app.shows('id:dashboard-rate-toggle')).toBe(false);
  await keyAndWait(app, 'ctrl+left', 'id:dashboard-rate-toggle');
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
  await pressAndWait(app, cmb, 'id:account-statement');
  await keyAndWait(app, 'ctrl+left', cmb);
  await pressAndWait(app, 'id:dashboard-treemap-link', 'id:breakdown-map');
  expect(app.accessibility('id:analytics-tab-breakdown')?.selected).toBe(true);
});

test('the quote tape opens only one local history at a time', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:fx-quote-row-USD', 'id:fx-history-chart-USD');
  await pressAndWait(app, 'id:fx-quote-row-JPY', 'id:fx-history-chart-JPY');
  expect(app.shows('id:fx-history-chart-USD')).toBe(false);
  await app.press('id:fx-quote-row-JPY');
  expect(app.shows('id:fx-history-drawer-JPY')).toBe(false);
});

test('the empty upcoming note starts a transaction one day after the cutoff', async () => {
  const app = await dashboard();
  await pressAndWait(app, 'id:upcoming-schedule-btn', 'id:transaction-date');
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
  await pressAndWait(app, 'id:upcoming-toggle-more', 'SHOW FEWER');
  await pressAndWait(app, 'id:upcoming-runway-link', 'id:analytics-tab-activity');
  expect(app.accessibility('id:analytics-tab-activity')?.selected).toBe(true);
});
