import { expect, open, test } from 'nsh/test';
import { mockLedgerModule } from '../testing/mockBridge';

async function printer(
  width = 1360,
  height = 860,
  page: 'transactions' | 'dashboard' = 'transactions',
  bridge = mockLedgerModule(),
) {
  const app = await open('../App.tsx', {
    modules: { 'yap-native': bridge },
    width,
    height,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date('2026-12-20T12:00:00Z') },
  });
  await app.waitFor('id:nav-transactions');
  if (page === 'transactions') {
    await app.press('id:nav-transactions');
    await app.waitFor('id:month-2026-11');
  }
  await app.press('id:new-transaction');
  await app.waitFor('id:transaction-form');
  return app;
}

test('the active receipt row expands and other rows keep their details in a summary', async () => {
  const app = await printer();
  const base = app.layout('id:pos-printer-base')!;
  expect(base.width).toBe(424);
  expect(base.y + base.height).toBe(860);
  expect(app.layout('id:pos-rising-receipt')!.width).toBe(408);
  expect(app.shows('id:posting-2-memo')).toBe(false);
  await app.type('id:posting-1-memo', 'Team dinner');
  await app.keyboard.press('down');
  await app.waitFor('id:posting-2-memo');
  expect(app.texts('id:posting-collapsed-summary-1')).toContain('Team dinner');
  await app.press('id:posting-collapsed-summary-1');
  expect(app.value('id:posting-1-memo')).toBe('Team dinner');
  await app.press('id:transaction-status');
  expect(app.texts('id:transaction-status')).toContain('PENDING');
  await app.press('Exchange');
  expect(app.texts('id:transaction-kind')).toContain('Exchange');
});

test('Escape leaves the field and a second Escape requests guarded dismissal', async () => {
  const app = await printer();
  await app.type('id:transaction-memo', 'Trip');
  await app.keyboard.press('down');
  await app.keyboard.press('w');
  expect(app.value('id:transaction-date')).toBe('2026-12-27');
  await app.keyboard.press('escape');
  expect(app.shows('Discard changes?')).toBe(false);
  await app.wait(500);
  await app.keyboard.press('escape');
  expect(app.shows('Discard changes?')).toBe(false);
  await app.keyboard.press('escape');
  await app.waitFor('Discard changes?');
  await app.press('Keep editing');
  expect(app.value('id:transaction-memo')).toBe('Trip');
  await app.press('Cancel');
  await app.press('Discard');
  await app.waitFor('id:transaction-form', { state: 'gone' });
});

test('the printer keys and validation stay in view on a long narrow receipt', async () => {
  const app = await printer(390, 560);
  for (let i = 0; i < 8; i++) {
    await app.keyboard.press('ctrl+d');
    await app.wait(5);
  }
  await app.waitFor('id:posting-9-account');
  const memo = app.layout('id:transaction-memo')!;
  const postings = app.layout('id:tx-postings')!;
  expect(memo.clipped).toBe(false);
  expect(app.layout('id:transaction-date')!.clipped).toBe(false);
  expect(app.layout('id:transaction-project')!.y < postings.y).toBe(true);
  expect(postings.height > 0).toBe(true);
  expect(postings.y + postings.height <= app.layout('id:tx-balance-status')!.y).toBe(true);
  const checksum = app.layout('id:tx-balance-status')!;
  expect(app.layout('id:posting-9-account')!.clipped).toBe(false);
  await app.scroll('id:tx-postings', -10000);
  const first = app.layout('id:posting-1-account')!.y;
  await app.scroll('id:tx-postings', 10000);
  expect(app.layout('id:posting-1-account')!.y < first).toBe(true);
  expect(app.layout('id:transaction-memo')!.y).toBe(memo.y);
  expect(app.layout('id:tx-balance-status')!.y).toBe(checksum.y);
  await app.keyboard.press('ctrl+enter');
  await app.waitFor('At least 2 postings are required.');
  expect(app.layout('id:tx-balance-status')?.clipped).toBe(false);
  expect(app.layout('id:entry-submit')?.clipped).toBe(false);
  expect(app.layout('id:pos-printer-base')?.width).toBe(374);
});

test('a short receipt scrolls from the header to the validation error and balance', async () => {
  const app = await printer(390, 320, 'dashboard');
  await app.waitFor('id:drawer-date-summary');
  await app.keyboard.press('ctrl+enter');
  const error = 'At least 2 postings are required.';
  await app.waitFor(error);
  expect((app.layout('id:tx-postings')?.height ?? 0) >= 120).toBe(true);
  const base = app.layout('id:pos-printer-base')!;
  await app.scroll('id:tx-receipt-scroll', 100);
  expect(app.layout('id:posting-1-account')!.clipped).toBe(false);
  expect(app.layout('id:posting-2-account')!.clipped).toBe(false);
  await app.scroll('id:tx-receipt-scroll', 10000);
  expect(app.layout('id:posting-2-account')!.clipped).toBe(false);
  expect(app.layout('id:add-posting')!.clipped).toBe(false);
  expect(app.layout(error)!.clipped).toBe(false);
  const balance = app.layout('id:tx-balance-status')!;
  expect(balance.clipped).toBe(false);
  expect(balance.y + balance.height <= base.y).toBe(true);
  expect(app.layout('id:entry-submit')!.clipped).toBe(false);
  await app.scroll('id:tx-receipt-scroll', -10000);
  expect(app.layout('id:transaction-memo')!.clipped).toBe(false);
  expect(app.layout('id:posting-1-account')!.clipped).toBe(false);
  expect(app.layout('id:pos-printer-base')!.y).toBe(base.y);
});

test('the keyboard switches scroll regions without losing the active posting', async () => {
  const app = await printer(390, 560);
  await app.press('id:posting-2-details');
  await app.type('id:posting-2-memo', 'Dinner');
  await app.setKeyboardHeight(240);
  await app.waitUntil(() => app.layout('id:posting-2-memo')?.clipped === false);
  const base = app.layout('id:pos-printer-base')!;
  expect(base.y + base.height <= 320).toBe(true);
  await app.setKeyboardHeight(0);
  expect(app.value('id:posting-2-memo')).toBe('Dinner');
  expect(app.layout('id:transaction-memo')!.clipped).toBe(false);
  expect(app.layout('id:tx-balance-status')!.clipped).toBe(false);
  expect(app.layout('id:tx-postings')!.clipped).toBe(false);
});

for (const fails of [false, true]) {
  test(`the focused posting stays above the keyboard when a delayed date preview ${fails ? 'fails' : 'succeeds'}`, async () => {
    const bridge = mockLedgerModule();
    const call = bridge['LedgerBridge.callSync'];
    let previewRequested = false;
    bridge['LedgerBridge.callSync'] = (command, json) => {
      if (command === 'query_register') {
        const { dateFrom, dateTo } = JSON.parse(json).request.filter;
        if (dateFrom && dateFrom === dateTo) {
          previewRequested = true;
          if (fails)
            throw new Error(
              'The ledger could not load entries for this date. Please try again later.',
            );
        }
      }
      return call(command, json);
    };
    const app = await printer(390, 560, 'dashboard', bridge);
    await app.press('id:posting-2-details');
    await app.type('id:posting-2-memo', 'Dinner');
    await app.setKeyboardHeight(240);
    // Let the keyboard settle before the date preview debounce expires.
    await app.wait(40);
    expect(previewRequested).toBe(false);
    expect(app.layout('id:posting-2-memo')!.clipped).toBe(false);
    const initialHeight = app.layout('id:drawer-date-summary')!.height;
    await app.waitUntil(() =>
      app
        .texts('id:drawer-date-summary')
        .join('')
        .includes(fails ? 'Preview unavailable' : 'on date'),
    );
    await app.wait(60);
    expect(app.layout('id:drawer-date-summary')!.height > initialHeight).toBe(true);
    const input = app.layout('id:posting-2-memo')!;
    const base = app.layout('id:pos-printer-base')!;
    expect(app.value('id:posting-2-memo')).toBe('Dinner');
    expect(input.clipped).toBe(false);
    expect(input.y >= app.layout('id:tx-receipt-scroll')!.y).toBe(true);
    expect(input.y + input.height <= base.y).toBe(true);
    expect(base.y + base.height <= 320).toBe(true);
  });
}

test('a closed shelf previews the new month until the ticket is cancelled', async () => {
  const app = await printer();
  await app.waitFor('id:month-2026-12');
  expect(app.texts('id:month-2026-12').join('')).toContain('NEW VOL');
  await app.press('Cancel');
  await app.waitFor('id:month-2026-12', { state: 'gone' });
  expect(app.shows('21 entries')).toBe(true);
});

test('a ticket dated outside the open month switches books after it is saved', async () => {
  const app = await printer();
  await app.press('Cancel');
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3');
  await app.press('id:new-transaction');
  await app.clear('id:transaction-date');
  await app.type('id:transaction-date', '2026-12-18');
  expect(app.shows('id:register-row-3')).toBe(true);
  await app.type('id:transaction-memo', 'December lunch');
  await app.type('id:posting-1-account', 'Bank:USD');
  await app.keyboard.press('enter');
  await app.type('id:posting-1-amount', '-25');
  await app.type('id:posting-2-account', 'Dining');
  await app.keyboard.press('enter');
  await app.keyboard.press('ctrl+enter');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.waitFor('22 entries');
  await app.waitFor('December lunch');
});
