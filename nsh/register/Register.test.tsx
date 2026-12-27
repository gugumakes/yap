import { expect, open, test, type App } from 'nsh/test';
import { mockLedgerModule } from '../testing/mockBridge';

// A fresh demo ledger per test. Keep the clock after all the seeded entries
// so that the cutoff, statement dates and newest-first book are deterministic.
async function register(width = 1360, today = '2026-12-26') {
  const app = await open('../App.tsx', {
    modules: { 'yap-native': mockLedgerModule() },
    width,
    height: 860,
    platform: 'linux',
    clock: { time: new Date(today + 'T12:00:00Z') },
    reducedMotion: true,
  });
  await app.press('id:nav-transactions');
  await app.waitFor('id:month-2026-11');
  expect(app.shows('id:register-row-3')).toBe(false);
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3');
  return app;
}

async function pick(app: App, id: string, hint: string) {
  await app.type('id:' + id, hint);
  await app.keyboard.press('enter');
}

async function sourcePosting(action: 'refund' | 'installment' | 'repeat') {
  // Show all three scheduled months, including February in the next book.
  const app = await register(1360, '2027-03-15');
  await app.press('id:register-row-3');
  await app.press('id:posting-actions');
  await app.press('id:posting-' + action + '-btn-0');
  return app;
}

test('the register switches between month books, a flat journal and filtered results', async () => {
  const app = await register();
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3', { state: 'gone' });
  await app.waitFor('NOVEMBER FOLIO');
  await app.press('id:month-2026-10');
  await app.waitFor('id:day-2026-10-25');
  await app.press('id:view-days');
  await app.waitFor('id:month-2026-10', { state: 'gone' });
  await app.press('id:register-sort');
  await app.waitFor('Oldest');
  await app.type('id:global-filter-search', 'offsite');
  await app.keyboard.press('enter');
  await app.waitFor('1 entry');
  await app.press('id:clear-search');
  await app.waitFor('21 entries');
  await app.type('id:filter-from', '20261125');
  expect(app.value('id:filter-from')).toBe('2026-11-25');
  await app.waitFor('7 entries');
  await pick(app, 'filter-payee', 'Blue');
  await app.waitFor('1 entry');
  expect(app.value('id:filter-payee')).toBe('@Blue Bottle & Tartine');
  await app.press('id:reset-filters');
  await app.waitFor('21 entries');
  expect(app.value('id:filter-from')).toBe('');
  expect(app.value('id:filter-payee')).toBe('');
});

test('folio widths, the pinned cover and day navigation follow horizontal scrolling', async () => {
  const app = await register(960);
  const firstDay = 'id:day-2026-11-28';
  const spine = 'id:month-2026-11';
  const origin = app.layout(spine)?.x;
  expect(app.layout(firstDay)?.width).toBe(324);
  // The fifth day would still be mounted with a second viewport of overscan.
  expect(app.shows('id:day-2026-11-22')).toBe(false);
  expect(app.texts(firstDay).join('')).toContain('2 TXS · 2 BALS');
  await app.press('id:folio-wide');
  expect(app.layout(firstDay)?.width).toBe(368);
  await app.press('id:folio-compact');
  expect(app.layout(firstDay)?.width).toBe(292);
  await app.scroll('id:register-list', 620);
  expect(app.layout(spine)?.x).toBe(origin);
  expect(app.layout('id:day-2026-11-26')?.clipped).toBe(false);
  await app.keyboard.press('end');
  await app.waitFor('id:register-row-15');
  expect(app.layout('id:register-row-15')?.clipped).toBe(false);
  await app.keyboard.press('home');
  await app.waitFor(firstDay);
  expect(app.shows('id:register-row-15')).toBe(false);
  await app.keyboard.press('right');
  expect(app.texts('id:entry-detail').join('')).toContain('2026-11-27');
  await app.keyboard.press('left');
  expect(app.texts('id:entry-detail').join('')).toContain('2026-11-28');
  await app.press('id:day-header-2026-11-28');
  await app.waitFor('id:pending-paste-slot');
  expect(app.value('id:transaction-date')).toBe('2026-11-28');
  expect(app.layout('id:pending-paste-slot')!.y > app.layout('id:register-row-3')!.y).toBe(true);
  await app.press('Cancel');
  await app.waitFor('id:pending-paste-slot', { state: 'gone' });
});

test('an account link opens its statement and back preserves the book selection', async () => {
  const app = await register();
  await app.press('id:register-row-3');
  await app.press('id:register-row-2 >> Bank:USD');
  await app.waitFor('id:account-statement');
  await app.waitFor('id:entry-detail');
  expect(app.texts('id:entry-detail').join('')).toContain('Assets:Bank:USD');
  expect(app.texts('id:register-row-0').join('')).toContain('15,942.18 USD');
  await app.keyboard.press('ctrl+left');
  await app.waitFor('id:day-2026-11-28');
  expect(app.accessibility('id:register-row-3')?.selected).toBe(true);
});

test('a new transaction uses exact auto-balance, edits optional posting details and can be saved continuously', async () => {
  const app = await register();
  await app.press('id:new-transaction');
  await app.type('id:transaction-memo', 'Team lunch');
  await pick(app, 'posting-1-account', 'Bank:USD');
  expect(app.value('id:posting-1-currency')).toBe('USD');
  await app.type('id:posting-1-amount', '-123.45');
  await pick(app, 'posting-2-account', 'Dining');
  await app.press('id:posting-2-balance');
  expect(app.value('id:posting-2-amount')).toBe('123.45');
  await app.press('id:posting-2-details');
  await app.type('id:posting-2-memo', 'Shared with colleagues');
  await app.press('id:posting-2-duplicate');
  expect(app.value('id:posting-3-account')).toBe('Expenses:Food:Dining');
  expect(app.value('id:posting-3-amount')).toBe('');
  await app.press('id:posting-3-remove');
  await app.press('id:tx-save-next');
  await app.waitUntil(() => app.value('id:transaction-memo') === '');
  expect(app.value('id:posting-1-account')).toBe('');
  await app.press('Cancel');
  await app.waitFor('Team lunch');
  await app.press('id:register-row-0');
  await app.waitFor('Shared with colleagues');
});

test('compact register reveals the selected entry and edits its memo', async () => {
  const app = await register(390);
  expect(app.layout('id:folio-wide')?.clipped).toBe(false);
  expect(app.layout('id:show-trading')?.clipped).toBe(false);
  await app.press('id:register-row-3');
  await app.waitFor('id:entry-detail');
  expect(app.layout('id:register-row-3')?.clipped).toBe(false);
  await app.press('id:edit-transaction');
  expect(app.value('id:transaction-date')).toBe('2026-11-28');
  await app.clear('id:transaction-memo');
  await app.type('id:transaction-memo', 'Revised team lunch');
  await app.press('id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.waitFor('Revised team lunch');
});

test('refund reverses the posting pair and links back to the source', async () => {
  const app = await sourcePosting('refund');
  expect(app.value('id:posting-1-amount')).toBe('145.00');
  expect(app.value('id:posting-2-amount')).toBe('-145.00');
  await app.press('id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.waitFor('^rf·0313');
  await app.press('^rf·0313');
  await app.waitFor('2 entries');
});

test('installments retain the remainder in the first principal and validate the counterparty', async () => {
  const app = await sourcePosting('installment');
  await app.type('id:installment-count', '3');
  expect(app.value('id:principal-0')).toBe('48.34');
  expect(app.value('id:principal-1')).toBe('48.33');
  expect(app.value('id:principal-2')).toBe('48.33');
  await app.press('id:entry-submit');
  await app.waitFor('Counterparty account is required.');
  await pick(app, 'installment-counterparty', 'Bank:USD');
  await app.press('id:entry-submit');
  await app.waitFor('id:installment-modal', { state: 'gone' });
  await app.waitFor('24 entries');
});

test('repeat handles invalid counts, schedules dates and saves the linked batch', async () => {
  const app = await sourcePosting('repeat');
  await app.press('id:entry-submit');
  await app.waitFor('Enter a whole number from 1 to 120.');
  await app.type('id:repeat-count', '3');
  expect(app.value('id:repeat-date-0')).toBe('2026-12-28');
  expect(app.value('id:repeat-date-1')).toBe('2027-01-28');
  await app.clear('id:repeat-template');
  await app.type('id:repeat-template', 'Lunch {i}/{n}');
  expect(app.value('id:repeat-memo-2')).toBe('Lunch 3/3');
  await app.press('id:entry-submit');
  await app.waitFor('id:repeat-modal', { state: 'gone' });
  await app.waitFor('24 entries');
});

test('an assertion validates the signed amount and requires confirmation to delete', async () => {
  const app = await register();
  await app.keyboard.press('ctrl+b');
  await pick(app, 'assertion-account', 'Bank:USD');
  expect(app.value('id:assertion-currency')).toBe('USD');
  await app.type('id:assertion-amount', '12x');
  await app.press('id:entry-submit');
  await app.waitFor('Amount must be a valid exact decimal (up to 18 decimal places).');
  await app.clear('id:assertion-amount');
  await app.type('id:assertion-amount', '500');
  await app.press('id:entry-submit');
  await app.waitFor('22 entries');
  await app.press('id:month-2026-12');
  await app.waitFor('EOD MISMATCH');
  await app.press('id:delete-entry');
  expect(app.shows('22 entries')).toBe(true);
  app.onDialog(() => 'Delete');
  await app.press('id:delete-entry');
  await app.waitFor('21 entries');
});

test('a draft survives a cancelled discard and keyboard dates advance by calendar units', async () => {
  const app = await register();
  await app.press('id:register-row-3');
  await app.press('id:duplicate-transaction');
  expect(app.value('id:transaction-date')).toBe('2026-12-26');
  await app.keyboard.press('w');
  expect(app.value('id:transaction-date')).toBe('2027-01-02');
  await app.keyboard.press('ctrl+.');
  expect(app.texts('id:transaction-status')).toContain('CLEARED');
  await app.press('Cancel');
  await app.waitFor('Discard changes?');
  await app.press('Keep editing');
  expect(app.value('id:transaction-date')).toBe('2027-01-02');
  await app.press('id:transaction-date-picker');
  await app.waitFor('January');
  await app.press('17');
  expect(app.value('id:transaction-date')).toBe('2027-01-17');
  await app.press('Cancel');
  await app.press('Discard');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  expect(app.shows('21 entries')).toBe(true);
  expect(app.accessibility('id:register-row-3')?.selected).toBe(true);
});

test('exchange editing shows generated trading legs without turning them into editable postings', async () => {
  const app = await register();
  await app.type('id:global-filter-search', 'Wise');
  await app.keyboard.press('enter');
  await app.waitFor('1 entry');
  await app.press('id:show-trading');
  expect(app.texts('id:entry-detail').join('')).toContain('Trading');
  await app.press('id:edit-transaction');
  expect(app.texts('id:transaction-kind')).toContain('Exchange');
  expect(app.value('id:posting-1-currency')).toBe('USD');
  expect(app.value('id:posting-2-currency')).toBe('CNY');
  expect(app.shows('id:posting-3-account')).toBe(false);
  expect(app.texts('id:tx-balance-status').join('')).toContain('Trading');
  expect(app.texts('id:tx-postings').join('')).toContain('Equity:Trading:USD');
  await app.press('id:tx-trading-toggle');
  expect(app.texts('id:tx-postings').join('')).not.toContain('Equity:Trading:USD');
  await app.press('id:tx-trading-toggle');
  expect(app.texts('id:tx-postings').join('')).toContain('Equity:Trading:USD');
  await app.press('Cancel');
  await app.waitFor('id:transaction-form', { state: 'gone' });
});

test('virtualized days fetch later register pages after a large scroll', async () => {
  const app = await register();
  for (const start of ['2026-01-01', '2025-01-01']) {
    await app.press('id:register-row-3');
    await app.press('id:posting-actions');
    await app.press('id:posting-repeat-btn-0');
    await app.press('id:repeat-pay-period');
    await app.press('Custom...');
    await app.press('id:repeat-custom-unit');
    await app.press('days');
    await app.type('id:repeat-count', '120');
    await app.clear('id:repeat-start');
    await app.type('id:repeat-start', start);
    await app.press('id:repeat-pages');
    await app.press('109–120');
    expect(app.value('id:repeat-date-119')).toBe(start.slice(0, 4) + '-08-27');
    await app.press('id:entry-submit');
    await app.waitFor('id:repeat-modal', { state: 'gone' });
  }
  await app.press('id:view-days');
  await app.waitFor('261 entries');
  // The first chunk contains 200 entries. Jump beyond it in one step.
  const last = 'id:register-row-260';
  expect(app.shows(last)).toBe(false);
  await app.keyboard.press('end');
  await app.waitFor(last);
  expect(app.texts('id:entry-detail').join('')).toContain('2025-01-01');
  await app.keyboard.press('home');
  await app.waitFor('id:register-row-0');
  expect(app.accessibility('id:register-row-0')?.selected).toBe(true);
}, 60_000);

test('a typed posting without a currency is identified before saving the lunch example', async () => {
  const app = await register();
  await app.press('id:new-transaction');
  await app.type('id:transaction-memo', 'Lunch');
  await app.type('id:posting-1-account', 'Expenses:Dining');
  await app.type('id:posting-1-amount', '35.00');
  expect(app.texts('id:tx-balance-status').join('')).toContain(
    'Row #1: Please select a valid currency.',
  );
  await pick(app, 'posting-1-currency', 'CNY');
  await app.type('id:posting-2-account', 'Assets:Cash');
  await app.type('id:posting-2-amount', '-35.00');
  await pick(app, 'posting-2-currency', 'CNY');
  await app.waitFor('Balanced');
  await app.press('id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.waitFor('Lunch');
});

test('the command palette keeps a dirty receipt mounted through cancel and discard', async () => {
  const app = await register();
  await app.press('id:new-transaction');
  await app.waitFor('id:transaction-form');
  await app.type('id:transaction-memo', 'Still editing');
  await app.keyboard.press('ctrl+k');
  await app.waitFor('id:command-search');
  await app.keyboard.press('escape');
  await app.waitFor('id:command-search', { state: 'gone' });
  expect(app.value('id:transaction-memo')).toBe('Still editing');
  await app.press('Cancel');
  await app.press('Keep editing');
  expect(app.value('id:transaction-memo')).toBe('Still editing');
  await app.press('Cancel');
  await app.press('Discard');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.waitFor('id:register-row-3');
  expect(app.shows('21 entries')).toBe(true);
});
