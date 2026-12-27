import { expect, open, test } from 'nsh/test';
import { mockLedgerModule } from '../testing/mockBridge';

// Each test gets its own demo ledger. Keep the clock after December's allocations
// but before month end so the forecast has both posted and future days.
async function budgets(width = 1360, bridge = mockLedgerModule(), entry = '../App.tsx') {
  const app = await open(entry, {
    modules: { 'yap-native': bridge },
    width,
    height: 860,
    platform: 'linux',
    clock: { time: new Date('2026-12-26T12:00:00Z') },
    reducedMotion: true,
  });
  await app.press('id:nav-budgets');
  await app.waitFor('id:pool-CNY');
  return app;
}

function checkGrid(app: Awaited<ReturnType<typeof budgets>>, columns: number) {
  const grid = app.layout('id:envelope-grid-general')!;
  const card = (i: number) => app.layout('id:envelope-row-202609018000010' + i)!;
  const first = card(1);
  const gap = columns >= 3 ? 12 : 10;
  expect(first.width).toBe(Math.floor((grid.width - gap * (columns - 1)) / columns));
  for (let i = 1; i <= columns; i++) {
    expect(card(i).y).toBe(first.y);
    expect(card(i).x).toBe(first.x + (i - 1) * (first.width + gap));
  }
  expect(card(columns + 1).x).toBe(first.x);
  expect(card(columns + 1).y >= first.y + first.height + gap - 1).toBe(true);
}

test('desktop budgets keep one toolbar and a separate cash column while navigating', async () => {
  const app = await budgets();
  await app.waitFor('id:cash-mini-timeline');
  const toolbar = app.layout('id:budget-toolbar')!;
  const spine = app.layout('id:budget-spine')!;
  expect(toolbar.height <= 40).toBe(true);
  expect(app.layout('id:new-envelope')!.height).toBe(26);
  expect(spine.width).toBe(3);
  expect(spine.x >= 305 && spine.x <= 340).toBe(true);
  expect(app.layout('id:pool-CNY')!.x < spine.x).toBe(true);
  expect(app.layout('id:budget-search')!.x > spine.x).toBe(true);
  checkGrid(app, 3);
  await app.press('id:envelope-row-2026090180000102');
  await app.waitFor('id:budget-timeline');
  expect(app.layout('id:detail-spine')!.width).toBe(3);
  expect(app.layout('id:detail-activity')!.x > app.layout('id:budget-timeline')!.x).toBe(true);
  expect(app.shows('id:budget-forecast')).toBe(true);
  await app.press('id:period-previous');
  await app.waitFor('2026-11-01 – 2026-11-30');
  expect(app.shows('id:budget-forecast')).toBe(false);
  await app.press('id:budget-payments');
  await app.waitFor('id:payments-pending');
  expect(app.shows('id:pool-CNY')).toBe(true);
  await app.press('id:budget-history');
  await app.waitFor('Allocation history');
  expect(app.shows('id:cash-mini-timeline')).toBe(true);
  await app.press('id:budget-envelopes');
  await app.waitFor('id:budget-search');
});

test('envelope grids fit two or four columns according to the measured paper width', async () => {
  checkGrid(await budgets(960), 2);
  checkGrid(await budgets(1600), 4);
});

test('mounted envelope tracks follow the workspace theme', async () => {
  const app = await budgets();
  const color = (part: string) =>
    app.viewStyle('id:' + part + '-2026090180000202')?.backgroundColor;
  expect(color('track')).toBe('#d9d3c5ff');
  expect(color('spent')).toBe('#b4552bff');
  expect(color('target')).toBe('#655c50ff');
  await app.press('id:workspace-menu-trigger');
  await app.press('id:theme-dark');
  await app.press('label:Close');
  expect(color('track')).toBe('#49453fff');
  expect(color('spent')).toBe('#d67745ff');
  expect(color('target')).toBe('#ded5c2ff');
});

test('a tiny target keeps both pixels of the marker inside the left edge', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Budgets.readOverview'];
  bridge['Budgets.readOverview'] = (req) => {
    const snapshot = read(req);
    const envelope = snapshot.envelopes.find((e) => e.id === 2026090180000101)!;
    envelope.periodAssigned = '1000';
    envelope.target = '1';
    return snapshot;
  };
  const app = await budgets(1360, bridge);
  const track = app.layout('id:track-2026090180000101')!;
  const marker = app.layout('id:target-2026090180000101')!;
  expect(marker.width).toBe(2);
  expect(marker.x).toBe(track.x);
  expect(marker.x + marker.width <= track.x + track.width).toBe(true);
});

test('only the excess over assigned is hatched and the target stays inside the track', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Budgets.readOverview'];
  bridge['Budgets.readOverview'] = (req) => {
    const snapshot = read(req);
    Object.assign(
      snapshot.envelopes.find((e) => e.id === 2026090180000101)!,
      {
        periodAssigned: '50',
        periodActivity: '75',
        target: '100',
        available: '-25',
      },
    );
    return snapshot;
  };
  const app = await budgets(1360, bridge);
  const track = app.layout('id:track-2026090180000101')!;
  const spent = app.layout('id:spent-2026090180000101')!;
  const overrun = app.layout('id:overrun-2026090180000101')!;
  const target = app.layout('id:target-2026090180000101')!;
  expect(track.height).toBe(7);
  expect(app.viewStyle('id:spent-2026090180000101')?.backgroundColor).toBe('#b4552bff');
  expect(Math.abs(spent.width - track.width / 2) <= 1).toBe(true);
  expect(overrun.x).toBe(spent.x + spent.width);
  expect(Math.abs(overrun.width - track.width / 4) <= 1).toBe(true);
  expect(target.height).toBe(13);
  expect(target.width).toBe(2);
  expect(target.x + target.width).toBe(track.x + track.width);
  expect(app.layout('id:overrun-2026090180000102')).toBe(null);
});

test('compact tabs switch between the register, cash, payments and history', async () => {
  const app = await budgets(390);
  expect(app.shows('id:budget-spine')).toBe(false);
  checkGrid(app, 1);
  await app.press('id:budget-cash');
  await app.waitFor('id:budget-timeline');
  expect(app.shows('id:budget-search')).toBe(false);
  await app.press('id:budget-payments');
  await app.waitFor('id:payments-pending');
  await app.press('id:budget-history');
  await app.waitFor('Allocation history');
  await app.press('id:budget-envelopes');
  await app.waitFor('id:budget-search');
  expect(app.shows('id:budget-timeline')).toBe(false);
});

test('compact budgets filter currency and search without losing the query on back', async () => {
  const app = await budgets(390);
  expect(app.layout('id:pool-USD')?.clipped).toBe(false);
  await app.press('id:pool-USD');
  expect(app.shows('Food & Dining')).toBe(false);
  await app.type('id:budget-search', 'cloud');
  expect(app.shows('US Dining & Travel')).toBe(false);
  await app.press('Cloud & Infrastructure');
  await app.waitFor('id:budget-timeline');
  await app.keyboard.press('right');
  expect(app.texts('id:envelope-detail')).toEqual(['Cloud & Infrastructure']);
  await app.press('id:envelope-back');
  expect(app.value('id:budget-search')).toBe('cloud');
  await app.clear('id:budget-search');
  await app.press('id:pool-USD');
  await app.press('Collapse all');
  expect(app.shows('Food & Dining')).toBe(false);
  await app.press('id:scope-general');
  expect(app.shows('Food & Dining')).toBe(true);
});

test('the detail keyboard respects dialogs and the selected period drills into its exact transactions', async () => {
  const app = await budgets();
  await app.press('Food & Dining');
  await app.waitFor('id:budget-timeline');
  await app.keyboard.press('escape');
  await app.keyboard.press('down');
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Commute & Transit']);
  await app.keyboard.press('left');
  await app.press('id:edit-envelope');
  await app.keyboard.press('escape');
  await app.waitFor('id:budget-submit', { state: 'gone' });
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.press('id:period-previous');
  await app.waitFor('2026-11-01 – 2026-11-30');
  expect(app.texts()).toContain('874.80 CNY');
  await app.press('id:envelope-transactions');
  await app.waitFor('id:transaction-register');
  expect(app.texts()).toContain('2 entries');
  expect(app.texts()).toContain('Weekend bistro dinner');
  await app.keyboard.press('ctrl+left');
  await app.waitFor('id:envelope-detail');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
});

test('expected expenses affect the forecast only and are local to an envelope', async () => {
  const app = await budgets();
  await app.press('Food & Dining');
  await app.waitFor('id:budget-timeline');
  await app.press('id:activity-tab-0');
  await app.press('id:expected-expense');
  await app.type('id:estimate-name', 'Preview meals');
  await app.type('id:estimate-amount', '12.50');
  await app.press('id:estimate-preview');
  expect(app.texts()).toContain('Preview meals · Expected');
  expect(app.texts()).toContain('4,612.70 CNY');
  await app.press('Include expected expenses');
  expect(app.texts()).not.toContain('4,612.70 CNY');
  await app.keyboard.press('escape');
  await app.press('Food & Dining');
  await app.waitFor('id:budget-timeline');
  await app.press('id:activity-tab-0');
  expect(app.shows('Preview meals · Expected')).toBe(false);
});

test('monthly savings validates category mode, funds the first period and shows the automatic history', async () => {
  const app = await budgets();
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Rainy day');
  await app.type('id:envelope-target', '123');
  await app.press('id:budget-submit');
  await app.waitFor(
    'Add at least one account/category prefix, or switch mode to Pure Savings or All Outflows.',
  );
  await app.press('id:envelope-mode-savings');
  await app.press('id:autoallocate-toggle');
  await app.keyboard.press('mod+enter');
  await app.waitFor('Rainy day');
  expect(app.texts()).toContain('123.00 CNY');
  await app.press('Rainy day');
  await app.waitFor('id:budget-timeline');
  await app.press('id:envelope-history');
  await app.waitFor('2026-12-01 · Rainy day');
  expect(app.texts()).toContain('123.00 CNY');
  expect(app.shows('label:Edit allocation')).toBe(false);
});

test('allocation previews stay current through create, edit and confirmed deletion', async () => {
  const app = await budgets();
  await app.press('id:allocate');
  expect(app.enabled('id:budget-submit')).toBe(false);
  await app.type('id:allocation-amount', '12.30');
  await app.waitFor('115,705.00 CNY → 115,692.70 CNY');
  await app.type('id:allocation-memo', 'Rollover test');
  await app.press('id:budget-submit');
  await app.waitFor('115,692.70');
  await app.press('id:budget-history');
  await app.waitFor('2026-12-26 · Rollover test');
  await app.press('label:Edit allocation >> nth=0');
  expect(app.value('id:allocation-memo')).toBe('Rollover test');
  await app.clear('id:allocation-amount');
  expect(app.enabled('id:budget-submit')).toBe(false);
  await app.type('id:allocation-amount', '8.50');
  await app.waitFor('115,692.70 CNY → 115,696.50 CNY');
  await app.press('id:budget-submit');
  await app.waitFor('8.50 CNY');
  await app.press('label:Delete allocation >> nth=0');
  await app.waitFor('Delete allocation?');
  await app.press('id:budget-submit');
  await app.waitFor('2026-12-26 · Rollover test', { state: 'gone' });
  await app.press('id:budget-envelopes');
  await app.waitFor('115,705.00');
});

test('a project can be created with a cap, closed after preview and reopened', async () => {
  const app = await budgets();
  await app.press('id:pool-USD');
  await app.press('id:new-project');
  await app.type('id:project-name', 'Garden');
  await app.press('id:add-cap');
  await app.type('id:cap-target-0', '2000');
  await app.press('id:budget-submit');
  await app.waitFor('Assigned 0.00 CNY / 2,000.00 CNY');
  await app.type('id:budget-search', 'Garden');
  await app.press('id:close-project-Garden');
  await app.waitUntil(() => app.enabled('id:budget-submit'));
  await app.press('id:budget-submit');
  await app.waitFor('id:budget-submit', { state: 'gone' });
  await app.waitFor('id:reopen-project-Garden');
  await app.press('id:reopen-project-Garden');
  await app.waitFor('id:close-project-Garden');
});

test('the cash summary shows the first five rows while full cash flow retains its page', async () => {
  const bridge = mockLedgerModule();
  bridge['Budgets.getCashActivity'] = (input) => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      date: input.asOfDate,
      name: 'Cash item ' + (i + 1),
      amount: '10',
      series: 0,
      transactionId: null,
    }));
    return {
      snapshotVersion: input.expectedVersion,
      asOfDate: input.asOfDate,
      total: rows.length,
      rows: rows.slice(input.offset, input.offset + input.limit),
    };
  };
  const app = await budgets(1360, bridge);
  await app.press('id:budget-cash');
  await app.waitFor('Cash item 20');
  await app.press('label:Next >> nth=0');
  await app.waitFor('Cash item 21');
  await app.press('id:budget-envelopes');
  await app.waitFor('id:cash-mini-timeline');
  const items = () => app.texts().filter((text) => text.startsWith('Cash item '));
  await app.waitUntil(() => items().length === 5);
  expect(items()).toEqual([
    'Cash item 1',
    'Cash item 2',
    'Cash item 3',
    'Cash item 4',
    'Cash item 5',
  ]);
  await app.press('id:budget-cash');
  await app.waitFor('Cash item 21');
  expect(items()[0]).toBe('Cash item 21');
});

test('cash flow reconciles the selected currency and includes dated inflows and outflows', async () => {
  const app = await budgets();
  await app.press('id:budget-cash');
  await app.waitFor('id:budget-timeline');
  await app.press('id:cash-USD');
  await app.waitFor('15,608.28 USD');
  expect(app.texts()).toContain('14,602.18 USD');
  expect(app.texts()).toContain('42.18 USD');
  expect(app.texts()).toContain('USD to CNY conversion via Wise');
});

test('the account boundary uses unfiltered balances and saves only a changed account', async () => {
  const app = await budgets();
  await app.press('id:budget-settings');
  await app.press('id:open-budget-accounts');
  await app.waitFor('-333.90 USD');
  await app.type('id:budget-account-search', 'Chase');
  expect(app.shows('Assets:Bank:USD')).toBe(false);
  await app.press('id:budget-account-Liabilities:Card:Chase');
  expect(app.texts()).toContain('On-Budget Accounts (4)');
  await app.press('id:budget-submit');
  await app.waitFor('Updated on-budget status for Liabilities:Card:Chase');
  await app.press('id:budget-settings');
  expect(app.shows('On-Budget Accounts (4)')).toBe(true);
});

test('a pending multicurrency split requires a price and effective date before confirming', async () => {
  const app = await budgets();
  await app.press('id:budget-payments');
  await app.press('id:payments-pending');
  await app.waitFor('id:payment-2026110343200302');
  await app.press('id:payment-2026110343200302');
  await app.waitFor('id:settlement-target-0');
  expect(app.enabled('id:settlement-review')).toBe(false);
  await app.waitFor('id:settlement-fill-rate-0');
  expect(app.value('id:settlement-target-0')).toBe('');
  await app.press('id:settlement-fill-rate-0');
  expect(app.value('id:settlement-target-0')).toMatch(/^[0-9]+[.][0-9]{2}$/);
  await app.clear('id:settlement-target-0');
  await app.type('id:settlement-target-0', '288.76');
  await app.press('id:settlement-review');
  await app.waitFor('Pending → 12,381.24 CNY');
  await app.keyboard.press('escape');
  await app.waitFor('id:settlement-target-0');
  expect(app.value('id:settlement-target-0')).toBe('288.76');
  await app.press('id:settlement-review');
  await app.waitFor('Pending → 12,381.24 CNY');
  expect(app.texts()).toContain('115,705.00 CNY → 115,993.76 CNY');
  await app.clear('id:payment-effective');
  expect(app.enabled('id:settlement-confirm')).toBe(false);
  await app.type('id:payment-effective', '2026-12-26');
  await app.waitFor('id:budget-preview');
  await app.press('id:settlement-confirm');
  await app.waitFor('No matching payments.');
  await app.press('id:payments-all');
  await app.waitFor('id:payment-2026110343200302');
  await app.press('id:payment-2026110343200302');
  await app.waitFor('Confirmed 2026-12-26');
});

test('as-of and chart ranges change the visible period without changing the ledger', async () => {
  const app = await budgets(320);
  expect(app.layout('id:budget-history')?.clipped).toBe(false);
  await app.type('id:budget-as-of', '2026-11-30');
  await app.press('id:apply-budget-date');
  await app.waitFor('126,905.00');
  await app.press('Emergency Reserve');
  await app.waitFor('id:budget-timeline');
  await app.press('id:chart-days-30');
  expect(app.texts()).toContain('2026-10-31');
  expect(app.texts()).toContain('2026-12-30');
  await app.press('id:chart-days-0');
  expect(app.texts()).toContain('2026-09-02');
  await app.press('id:envelope-back');
  await app.press('Today');
  await app.waitFor('115,705.00');
  await app.press('Food & Dining');
  await app.waitFor('id:period-history');
  expect(app.layout('id:period-previous')?.y).toBe(app.layout('id:period-next')?.y);
  await app.press('id:period-jump');
  await app.type('id:period-date', '2026-11-15');
  await app.press('id:period-apply');
  await app.waitFor('2026-11-01 – 2026-11-30');
  await app.press('id:period-history');
  expect(app.texts()).toContain('218.70 CNY');
  expect(app.texts()).toContain('1,375.00 CNY');
});

test('an unfunded envelope can be archived, restored and deleted only after confirmation', async () => {
  const app = await budgets();
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Spare');
  await app.press('id:envelope-mode-savings');
  await app.press('id:budget-submit');
  await app.waitFor('Spare');
  await app.press('Spare');
  await app.press('id:archive-envelope');
  await app.waitFor('id:show-archived');
  expect(app.shows('Spare')).toBe(false);
  await app.press('id:show-archived');
  await app.press('Spare');
  await app.press('id:archive-envelope');
  await app.waitFor('id:pool-CNY');
  await app.press('Spare');
  await app.press('id:delete-envelope');
  await app.press('Cancel');
  expect(app.shows('id:envelope-detail')).toBe(true);
  await app.press('id:delete-envelope');
  await app.press('id:budget-submit');
  await app.waitFor('id:pool-CNY');
  expect(app.shows('Spare')).toBe(false);
});

test('linking a register refund confirms its original and protects both during a boundary edit', async () => {
  const app = await budgets();
  await app.press('id:nav-transactions');
  await app.press('id:month-2026-11');
  await app.waitFor('id:register-row-3');
  await app.press('id:register-row-3');
  await app.press('id:posting-actions');
  await app.press('id:posting-refund-btn-0');
  await app.press('id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await app.press('id:nav-budgets');
  await app.waitFor('id:budget-payments');
  await app.press('id:budget-payments');
  await app.press('id:payments-needsSplit');
  const refund = 'Refund: Team offsite lunch (awaiting receipt settlement)';
  await app.waitFor(refund);
  await app.press(refund);
  await app.waitFor('Original payment');
  await app.press('label:Original payment');
  await app.press('Linked · 2026-11-28 · US Dining & Travel · 145.00 USD · #2026112839000313/1');
  await app.press('id:settlement-review');
  await app.waitFor('Pending → 400.00 USD');
  await app.press('id:settlement-confirm');
  await app.waitFor('No matching payments.');
  await app.press('id:budget-settings');
  await app.press('id:open-budget-accounts');
  await app.press('id:budget-account-Liabilities:Card:Chase');
  await app.press('id:budget-submit');
  await app.waitFor('400.00 USD → Pending');
  expect(app.texts().some((line) => /suspend confirmed payments for #\d+, #\d+/.test(line))).toBe(
    true,
  );
  await app.press('id:budget-impact-cancel');
  await app.waitFor('id:budget-impact-cancel', { state: 'gone' });
  expect(app.shows('On-Budget Accounts (4)')).toBe(true);
  await app.press('id:budget-submit');
  await app.waitFor('id:budget-impact-save');
  await app.press('id:budget-impact-save');
  await app.waitFor('Updated on-budget status for Liabilities:Card:Chase');
});

test('currency and category suggestions retain a manual envelope rule on reopening', async () => {
  const app = await budgets();
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Produce');
  await app.clear('id:envelope-currency');
  await app.type('id:envelope-currency', 'US');
  await app.keyboard.press('enter');
  expect(app.value('id:envelope-currency')).toBe('USD');
  await app.type('id:envelope-category', 'grc');
  await app.press('Expenses:Food:Groceries');
  await app.press('id:budget-submit');
  await app.waitFor('Produce');
  await app.press('Produce');
  await app.press('id:edit-envelope');
  await app.waitFor('label:Remove Expenses:Food:Groceries');
  expect(app.value('id:envelope-currency')).toBe('USD');
});

for (const action of [
  'delete allocation',
  'edit allocation',
  'edit envelope',
  'delete envelope',
] as const) {
  test('budget refresh cannot rebase an open dialog: ' + action, async () => {
    const bridge = mockLedgerModule();
    const read = bridge['Budgets.readOverview'];
    const versions: number[] = [];
    bridge['Budgets.readOverview'] = (request) => {
      const overview = read(request);
      versions.push(overview.snapshotVersion);
      const env = overview.envelopes.find((e) => e.name === 'Food & Dining')!;
      env.cumulativeAssigned = '0';
      if (overview.snapshotVersion > 1) env.name = 'External edit';
      return overview;
    };
    const allocations = bridge['Budgets.getAllocations'];
    bridge['Budgets.getAllocations'] = (filter) => {
      const rows = allocations(filter);
      if (versions.at(-1) === 2 && rows.length) rows[0]!.memo = 'External memo';
      return rows;
    };
    const writes: number[] = [];
    function record({ expectedVersion }: { expectedVersion: number }): never {
      writes.push(expectedVersion);
      throw Error('Intercepted write');
    }
    bridge['Budgets.deleteAllocation'] =
      bridge['Budgets.upsertAllocation'] =
      bridge['Budgets.deleteEnvelope'] =
      bridge['Budgets.upsertEnvelope'] =
        record;
    const app = await budgets(1360, bridge, '../testing/BudgetRefresh.tsx');
    if (action === 'delete allocation' || action === 'edit allocation') {
      await app.press('id:budget-history');
      if (action === 'delete allocation') await app.press('label:Delete allocation >> nth=0');
      else {
        await app.press('label:Edit allocation >> nth=0');
        await app.clear('id:allocation-memo');
        await app.type('id:allocation-memo', 'My memo');
      }
    } else {
      await app.press('Food & Dining');
      if (action === 'edit envelope') {
        await app.press('id:edit-envelope');
        await app.clear('id:envelope-name');
        await app.type('id:envelope-name', 'My draft');
      } else await app.press('id:delete-envelope');
    }
    await app.waitUntil(() => app.enabled('id:budget-submit'));
    expect(versions.at(-1)).toBe(1);
    await app.keyboard.press('ctrl+r');
    await app.waitFor('Workspace reloaded');
    expect(versions.at(-1)).toBe(2);
    if (app.enabled('id:budget-submit')) await app.press('id:budget-submit');
    else await app.keyboard.press('ctrl+enter');
    expect(writes).toEqual([]);
    expect(app.shows('id:budget-submit')).toBe(true);
    expect(app.enabled('id:budget-submit')).toBe(false);
    expect(app.shows('The budget changed. Reopen this dialog to review the latest values.')).toBe(
      true,
    );
    if (action === 'edit allocation') expect(app.value('id:allocation-memo')).toBe('My memo');
    if (action === 'edit envelope') expect(app.value('id:envelope-name')).toBe('My draft');
    await app.press('Cancel');
    if (action === 'delete allocation') {
      await app.press('label:Delete allocation >> nth=0');
      expect(app.texts().some((line) => line.includes('External memo'))).toBe(true);
      await app.press('id:budget-submit');
      expect(writes).toEqual([2]);
    }
  });
}
