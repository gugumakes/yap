import { keyAndWait, pressAll, pressAndWait, replaceInput } from '../testing/actions';
import { openDemo } from '../testing/app';
import { expect, test } from 'nsh/test';
import { mockLedgerModule } from '../testing/mockBridge';

// Each test gets its own demo ledger. Keep the clock after December's allocations
// but before month end so the forecast has both posted and future days.
async function budgets(width = 1360, bridge = mockLedgerModule(), entry = '../App.tsx') {
  const app = await openDemo({ entry, bridge, width, date: '2026-12-26' });
  await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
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
  const poolWidth = spine.x - app.layout('id:budgets-page')!.x;
  expect(poolWidth >= 305 && poolWidth <= 340).toBe(true);
  expect(app.layout('id:pool-CNY')!.x < spine.x).toBe(true);
  expect(app.layout('id:budget-search')!.x > spine.x).toBe(true);
  checkGrid(app, 3);
  await pressAndWait(app, 'id:envelope-row-2026090180000102', 'id:budget-timeline');
  expect(app.layout('id:detail-spine')!.width).toBe(3);
  expect(app.layout('id:detail-activity')!.x > app.layout('id:budget-timeline')!.x).toBe(true);
  expect(app.shows('id:budget-forecast')).toBe(true);
  await pressAndWait(app, 'id:period-previous', '2026-11-01 – 2026-11-30');
  expect(app.shows('id:budget-forecast')).toBe(false);
  await pressAndWait(app, 'id:budget-payments', 'id:payments-pending');
  expect(app.shows('id:pool-CNY')).toBe(true);
  await pressAndWait(app, 'id:budget-history', 'Allocation history');
  expect(app.shows('id:cash-mini-timeline')).toBe(true);
  await pressAndWait(app, 'id:budget-envelopes', 'id:budget-search');
});

test('envelope grids fit two or four columns according to the measured paper width', async () => {
  checkGrid(await budgets(960 + 196 + 40), 2);
  checkGrid(await budgets(1600 + 196 + 40), 4);
});

test('mounted envelope tracks follow the workspace theme', async () => {
  const app = await budgets();
  const color = (part: string) =>
    app.viewStyle('id:' + part + '-2026090180000202')?.backgroundColor;
  expect(color('track')).toBe('#d9d3c5ff');
  expect(color('spent')).toBe('#b4552bff');
  expect(color('target')).toBe('#655c50ff');
  await pressAll(app, 'id:sidebar-settings', 'id:theme-dark', 'label:Close');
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
  await pressAndWait(app, 'id:budget-cash', 'id:budget-timeline');
  expect(app.shows('id:budget-search')).toBe(false);
  await pressAndWait(app, 'id:budget-payments', 'id:payments-pending');
  await pressAndWait(app, 'id:budget-history', 'Allocation history');
  await pressAndWait(app, 'id:budget-envelopes', 'id:budget-search');
  expect(app.shows('id:budget-timeline')).toBe(false);
});

test('the budget tab stop follows the active pane, including after keyboard re-entry', async () => {
  const app = await budgets(390);
  await app.type('id:budget-as-of', '2026-12-26');
  await app.keyboard.press('shift+tab');
  await keyAndWait(app, 'end', 'Allocation history');
  expect(app.accessibility('id:budget-history')?.selected).toBe(true);
  await app.keyboard.press('tab');
  await app.keyboard.press('shift+tab');
  await keyAndWait(app, 'left', 'id:payments-pending');
  expect(app.accessibility('id:budget-payments')?.selected).toBe(true);
  await keyAndWait(app, 'home', 'id:budget-search');
  expect(app.accessibility('id:budget-envelopes')?.selected).toBe(true);
});

test('compact budgets filter currency and search without losing the query on back', async () => {
  const app = await budgets(390);
  expect(app.layout('id:pool-USD')?.clipped).toBe(false);
  await app.press('id:pool-USD');
  expect(app.shows('Food & Dining')).toBe(false);
  await app.type('id:budget-search', 'cloud');
  await app.submit('id:budget-search');
  expect(app.shows('US Dining & Travel')).toBe(false);
  await pressAndWait(app, 'Cloud & Infrastructure', 'id:budget-timeline');
  await app.keyboard.press('right');
  expect(app.texts('id:envelope-detail')).toEqual(['Cloud & Infrastructure']);
  await app.press('id:envelope-back');
  expect(app.value('id:budget-search')).toBe('cloud');
  await app.clear('id:budget-search');
  await app.submit('id:budget-search');
  await pressAll(app, 'id:pool-USD', 'Collapse all');
  expect(app.shows('Food & Dining')).toBe(false);
  await app.press('id:scope-general');
  expect(app.shows('Food & Dining')).toBe(true);
});

test('native Back returns to the scrolled register and focuses the last envelope visited', async () => {
  const app = await budgets(390);
  const first = 'id:envelope-row-2026090180000101';
  const initial = app.layout(first)!.y;
  await app.scroll('id:budgets-scroll', 110);
  const scrolled = app.layout(first)!.y;
  expect(scrolled < initial).toBe(true);
  await pressAndWait(app, first, 'id:envelope-detail');
  expect(app.count('id:budgets-scroll')).toBe(1);
  await app.keyboard.press('right');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.back();
  expect(app.shows('id:envelope-detail')).toBe(false);
  expect(app.layout(first)!.y).toBe(scrolled);
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.press('id:envelope-back');
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
});

test('back retraces budget panes and returns to the same envelope', async () => {
  const app = await budgets();
  await pressAndWait(app, 'Food & Dining', 'id:envelope-detail');
  await pressAndWait(app, 'id:budget-history', 'Allocation history');
  await pressAndWait(app, 'id:budget-payments', 'id:payments-pending');
  await keyAndWait(app, 'ctrl+left', 'Allocation history');
  await app.back();
  await app.waitFor('id:envelope-detail');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.back();
  await app.waitFor('id:budget-search');
});

for (const warm of [false, true]) {
  test(
    'a dashboard funding notice opens the envelope on ' + (warm ? 'warm' : 'cold') + ' mount',
    async () => {
      const bridge = mockLedgerModule();
      const summary = bridge['Workspace.getSummary'];
      const read = bridge['Budgets.readOverview'];
      const dates: string[] = [];
      bridge['Workspace.getSummary'] = () => ({ ...summary(), hasAutoAllocateRules: true });
      bridge['Budgets.readOverview'] = (req) => {
        dates.push(req?.asOfDate ?? '');
        const snapshot = read(req);
        const food = snapshot.envelopes.find((env) => env.name === 'Food & Dining')!;
        food.autoAllocateRules = [{ from: '2026-09-01', target: '3500' }];
        food.autoAllocationShortfall = '50';
        return snapshot;
      };
      const app = await openDemo({ entry: '../App.tsx', bridge, date: '2026-12-26' });
      const notice = 'id:dashboard-auto-allocate-2026090180000102';
      await app.waitFor(notice);
      if (warm) {
        // Mount Budgets first on a different date, then return to dashboard and open notice.
        await pressAndWait(app, 'id:nav-budgets', 'id:pool-CNY');
        await app.type('id:budget-as-of', '2026-11-30');
        await pressAndWait(app, 'id:apply-budget-date', '126,905.00');
        await pressAndWait(app, 'id:nav-dashboard', notice);
      }
      const before = dates.length;
      await pressAndWait(app, notice, 'id:envelope-detail');
      expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
      expect(app.value('id:budget-as-of')).toBe('2026-12-26');
      expect(dates.slice(before)).toEqual(['2026-12-26']);
      await app.back();
      expect(app.shows('id:budget-search')).toBe(true);
      await keyAndWait(app, 'ctrl+left', notice);
      if (warm) {
        await keyAndWait(app, 'ctrl+left', 'id:budget-search');
        expect(app.value('id:budget-as-of')).toBe('2026-11-30');
      }
    },
  );
}

test('the detail keyboard respects dialogs and the selected period drills into its exact transactions', async () => {
  const app = await budgets();
  await pressAndWait(app, 'Food & Dining', 'id:budget-timeline');
  await app.keyboard.press('escape');
  await app.keyboard.press('down');
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Commute & Transit']);
  await app.keyboard.press('left');
  await pressAndWait(app, 'id:period-jump', 'id:period-date');
  await app.keyboard.press('right');
  await keyAndWait(app, 'escape', 'id:period-jump');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await app.press('id:edit-envelope');
  await app.keyboard.press('escape');
  await app.waitFor('id:budget-submit', { state: 'gone' });
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  await pressAndWait(app, 'id:period-previous', '2026-11-01 – 2026-11-30');
  expect(app.texts()).toContain('874.80 CNY');
  await pressAndWait(app, 'id:envelope-transactions', 'id:transaction-register');
  expect(app.texts()).toContain('2 entries');
  expect(app.texts()).toContain('Weekend bistro dinner');
  await keyAndWait(app, 'ctrl+left', 'id:envelope-detail');
  expect(app.texts('id:envelope-detail')).toEqual(['Food & Dining']);
  expect(app.shows('2026-11-01 – 2026-11-30')).toBe(true);
  await app.back();
  await app.waitFor('2026-12-01 – 2026-12-31');
  await keyAndWait(app, 'ctrl+left', 'id:budget-search');
});

test('expected expenses affect the forecast only and are local to an envelope', async () => {
  const app = await budgets();
  await pressAndWait(app, 'Food & Dining', 'id:budget-timeline');
  await pressAll(app, 'id:activity-tab-0', 'id:expected-expense');
  await app.type('id:estimate-name', 'Preview meals');
  await app.type('id:estimate-amount', '12.50');
  await app.press('id:estimate-preview');
  expect(app.texts()).toContain('Preview meals · Expected');
  expect(app.texts()).toContain('4,612.70 CNY');
  await app.press('Include expected expenses');
  expect(app.texts()).not.toContain('4,612.70 CNY');
  await app.keyboard.press('escape');
  await pressAndWait(app, 'Food & Dining', 'id:budget-timeline');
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
  await pressAll(app, 'id:envelope-mode-savings', 'id:autoallocate-toggle');
  await keyAndWait(app, 'mod+enter', 'Rainy day');
  await app.waitFor('123.00 CNY');
  expect(app.texts()).toContain('123.00 CNY');
  await pressAndWait(app, 'Rainy day', 'id:budget-timeline');
  await pressAndWait(app, 'id:envelope-history', '2026-12-01 · Rainy day');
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
  await pressAndWait(app, 'id:budget-submit', '115,692.70');
  await pressAndWait(app, 'id:budget-history', '2026-12-26 · Rollover test');
  await app.press('label:Edit allocation >> nth=0');
  expect(app.value('id:allocation-memo')).toBe('Rollover test');
  await app.clear('id:allocation-amount');
  expect(app.enabled('id:budget-submit')).toBe(false);
  await app.type('id:allocation-amount', '8.50');
  await app.waitFor('115,692.70 CNY → 115,696.50 CNY');
  await pressAndWait(app, 'id:budget-submit', '8.50 CNY');
  await pressAndWait(app, 'label:Delete allocation >> nth=0', 'Delete allocation?');
  await pressAndWait(app, 'id:budget-submit', { gone: '2026-12-26 · Rollover test' });
  await pressAndWait(app, 'id:budget-envelopes', '115,705.00');
});

test('a project can be created with a cap, closed after preview and reopened', async () => {
  const app = await budgets();
  await pressAll(app, 'id:pool-USD', 'id:new-project');
  await app.type('id:project-name', 'Garden');
  await app.press('id:add-cap');
  await app.type('id:cap-target-0', '2000');
  await pressAndWait(app, 'id:budget-submit', 'Assigned 0.00 CNY / 2,000.00 CNY');
  await app.type('id:budget-search', 'Garden');
  await app.submit('id:budget-search');
  await app.press('id:close-project-Garden');
  await app.waitUntil(() => app.enabled('id:budget-submit'));
  await pressAndWait(app, 'id:budget-submit', { gone: 'id:budget-submit' });
  await app.waitFor('id:reopen-project-Garden');
  await pressAndWait(app, 'id:reopen-project-Garden', 'id:close-project-Garden');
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
  await pressAndWait(app, 'id:budget-cash', 'Cash item 20');
  await pressAndWait(app, 'label:Next >> nth=0', 'Cash item 21');
  await pressAndWait(app, 'id:budget-envelopes', 'id:cash-mini-timeline');
  const items = () => app.texts().filter((text) => text.startsWith('Cash item '));
  await app.waitUntil(() => items().length === 5);
  expect(items()).toEqual([
    'Cash item 1',
    'Cash item 2',
    'Cash item 3',
    'Cash item 4',
    'Cash item 5',
  ]);
  await pressAndWait(app, 'id:budget-cash', 'Cash item 21');
  expect(items()[0]).toBe('Cash item 21');
});

test('cash flow reconciles the selected currency and includes dated inflows and outflows', async () => {
  const app = await budgets();
  await pressAndWait(app, 'id:budget-cash', 'id:budget-timeline');
  await pressAndWait(app, 'id:cash-USD', '15,608.28 USD');
  expect(app.texts()).toContain('14,602.18 USD');
  expect(app.texts()).toContain('42.18 USD');
  expect(app.texts()).toContain('USD to CNY conversion via Wise');
});

test('the account boundary uses unfiltered balances and saves only a changed account', async () => {
  const app = await budgets();
  await pressAndWait(app, ['id:budget-settings', 'id:open-budget-accounts'], '-333.90 USD');
  await app.type('id:budget-account-search', 'Chase');
  await app.submit('id:budget-account-search');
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
  await pressAll(app, 'id:budget-payments', 'id:payments-pending');
  await app.waitFor('id:payment-2026110343200302');
  await pressAndWait(app, 'id:payment-2026110343200302', 'id:settlement-target-0');
  expect(app.enabled('id:settlement-review')).toBe(false);
  await app.waitFor('id:settlement-fill-rate-0');
  expect(app.value('id:settlement-target-0')).toBe('');
  await app.press('id:settlement-fill-rate-0');
  expect(app.value('id:settlement-target-0')).toMatch(/^[0-9]+[.][0-9]{2}$/);
  await replaceInput(app, 'id:settlement-target-0', '288.76');
  await pressAndWait(app, 'id:settlement-review', 'Pending → 12,381.24 CNY');
  await keyAndWait(app, 'escape', 'id:settlement-target-0');
  expect(app.value('id:settlement-target-0')).toBe('288.76');
  await pressAndWait(app, 'id:settlement-review', 'Pending → 12,381.24 CNY');
  expect(app.texts()).toContain('115,705.00 CNY → 115,993.76 CNY');
  await app.clear('id:payment-effective');
  expect(app.enabled('id:settlement-confirm')).toBe(false);
  await app.type('id:payment-effective', '2026-12-26');
  await app.waitFor('id:budget-preview');
  await pressAndWait(app, 'id:settlement-confirm', 'No matching payments.');
  await pressAndWait(app, 'id:payments-all', 'id:payment-2026110343200302');
  await keyAndWait(app, 'ctrl+left', 'No matching payments.');
  await pressAndWait(app, 'id:payments-all', 'id:payment-2026110343200302');
  await pressAndWait(app, 'id:payment-2026110343200302', 'Confirmed 2026-12-26');
});

test('as-of and chart ranges change the visible period without changing the ledger', async () => {
  const app = await budgets(320);
  expect(app.layout('id:budget-history')?.clipped).toBe(false);
  await app.type('id:budget-as-of', '2026-11-30');
  await pressAndWait(app, 'id:apply-budget-date', '126,905.00');
  await pressAndWait(app, 'Emergency Reserve', 'id:budget-timeline');
  await app.press('id:chart-days-30');
  expect(app.texts()).toContain('2026-10-31');
  expect(app.texts()).toContain('2026-12-30');
  await app.press('id:chart-days-0');
  expect(app.texts()).toContain('2026-09-02');
  await pressAndWait(app, ['id:envelope-back', 'Today'], '115,705.00');
  await pressAndWait(app, 'Food & Dining', 'id:period-history');
  expect(app.layout('id:period-previous')?.y).toBe(app.layout('id:period-next')?.y);
  await app.press('id:period-jump');
  await app.type('id:period-date', '2026-11-15');
  await pressAndWait(app, 'id:period-apply', '2026-11-01 – 2026-11-30');
  await app.press('id:period-history');
  expect(app.texts()).toContain('218.70 CNY');
  expect(app.texts()).toContain('1,375.00 CNY');
});

test('an unfunded envelope can be archived, restored and deleted only after confirmation', async () => {
  const bridge = mockLedgerModule();
  const app = await budgets(1360, bridge);
  const spare = () =>
    bridge['Budgets.readOverview']({ asOfDate: '2026-12-26' }).envelopes.find(
      (e) => e.name === 'Spare',
    );
  // A refreshed row can appear before the previous write unlocks the editor.
  async function edit(action: 'archive' | 'delete') {
    const button = 'id:' + action + '-envelope';
    await app.waitUntil(() => app.enabled(button));
    await app.press(button);
  }
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Spare');
  await pressAll(app, 'id:envelope-mode-savings', 'id:budget-submit');
  await app.waitFor('id:budget-submit', { state: 'gone' });
  await app.waitFor('Spare');
  await app.press('Spare');
  await edit('archive');
  await app.waitFor('id:show-archived');
  await app.waitFor('Spare', { state: 'gone' });
  expect(spare()?.archived).toBe(true);
  await pressAll(app, 'id:show-archived', 'Spare');
  await edit('archive');
  await app.waitFor('id:envelope-detail', { state: 'gone' });
  await app.waitFor('id:pool-CNY');
  await app.press('Spare');
  await edit('delete');
  await pressAndWait(app, 'Cancel', { gone: 'id:budget-submit' });
  expect(app.shows('id:envelope-detail')).toBe(true);
  expect(spare()?.archived).toBe(false);
  await edit('delete');
  await pressAndWait(app, 'id:budget-submit', { gone: 'id:budget-submit' });
  await app.waitFor('id:pool-CNY');
  await app.waitFor('Spare', { state: 'gone' });
  expect(spare()).toBeUndefined();
});

test('linking a register refund confirms its original and protects both during a boundary edit', async () => {
  const app = await budgets();
  await pressAndWait(app, ['id:nav-transactions', 'id:month-2026-11'], 'id:register-row-3');
  await app.press('id:register-row-3');
  await pressAll(app, 'id:posting-actions', 'id:posting-refund-btn-0', 'id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  await pressAndWait(app, 'id:nav-budgets', 'id:budget-payments');
  await pressAll(app, 'id:budget-payments', 'id:payments-needsSplit');
  const refund = 'Refund: Team offsite lunch (awaiting receipt settlement)';
  await app.waitFor(refund);
  await pressAndWait(app, refund, 'Original payment');
  await app.press('label:Original payment');
  await app.press('Linked · 2026-11-28 · US Dining & Travel · 145.00 USD · #2026112839000313/1');
  await pressAndWait(app, 'id:settlement-review', 'Pending → 400.00 USD');
  await pressAndWait(app, 'id:settlement-confirm', 'No matching payments.');
  await app.press('id:budget-settings');
  await app.press('id:open-budget-accounts');
  await pressAll(app, 'id:budget-account-Liabilities:Card:Chase', 'id:budget-submit');
  await app.waitFor('400.00 USD → Pending');
  expect(app.texts().some((line) => /suspend confirmed payments for #\d+, #\d+/.test(line))).toBe(
    true,
  );
  await pressAndWait(app, 'id:budget-impact-cancel', { gone: 'id:budget-impact-cancel' });
  expect(app.shows('On-Budget Accounts (4)')).toBe(true);
  await pressAndWait(app, 'id:budget-submit', 'id:budget-impact-save');
  await app.press('id:budget-impact-save');
  await app.waitFor('Updated on-budget status for Liabilities:Card:Chase');
});

test('currency and category suggestions retain a manual envelope rule on reopening', async () => {
  const app = await budgets();
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Produce');
  await replaceInput(app, 'id:envelope-currency', 'US');
  await app.keyboard.press('enter');
  expect(app.value('id:envelope-currency')).toBe('USD');
  await app.type('id:envelope-category', 'grc');
  await pressAndWait(app, ['Expenses:Food:Groceries', 'id:budget-submit'], 'Produce');
  await pressAndWait(app, ['Produce', 'id:edit-envelope'], 'label:Remove Expenses:Food:Groceries');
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
        await replaceInput(app, 'id:allocation-memo', 'My memo');
      }
    } else {
      await app.press('Food & Dining');
      if (action === 'edit envelope') {
        await app.press('id:edit-envelope');
        await replaceInput(app, 'id:envelope-name', 'My draft');
      } else await app.press('id:delete-envelope');
    }
    await app.waitUntil(() => app.enabled('id:budget-submit'));
    expect(versions.at(-1)).toBe(1);
    await keyAndWait(app, 'ctrl+r', 'Workspace reloaded');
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

test('command palette New Project works on cold and warm mount and blocks shortcuts', async () => {
  const app = await openDemo({ entry: '../App.tsx', width: 1360, date: '2026-12-26' });
  await app.press('id:command-palette-trigger');
  await app.type('label:Search commands, accounts, tags and payees', 'New Project');
  await app.submit('label:Search commands, accounts, tags and payees');
  await app.waitFor('id:project-name');
  expect(app.shows('id:budgets-page')).toBe(true);
  // Open dialog blocks global shortcuts like command palette trigger via mod+k.
  await app.keyboard.press('ctrl+k');
  expect(app.shows('label:Search commands, accounts, tags and payees')).toBe(false);
  await app.press('Cancel');
  await app.waitFor('id:project-name', { state: 'gone' });
  // Re-trigger while Budgets is already mounted and hidden.
  await pressAndWait(app, 'id:nav-dashboard', 'id:dashboard-total');
  await app.press('id:command-palette-trigger');
  await app.type('label:Search commands, accounts, tags and payees', 'New Project');
  await app.submit('label:Search commands, accounts, tags and payees');
  await app.waitFor('id:project-name');
  expect(app.shows('id:budgets-page')).toBe(true);
});

test('search and collapse persist across panes and tabs, and creating an envelope reveals its group', async () => {
  const app = await budgets();
  await app.press('id:scope-general');
  expect(app.shows('Food & Dining')).toBe(false);
  await app.type('id:budget-search', 'commute');
  await app.submit('id:budget-search');
  await app.waitFor('Commute & Transit');
  await pressAndWait(app, 'id:budget-cash', 'id:budget-timeline');
  await pressAndWait(app, 'id:nav-dashboard', 'id:dashboard-total');
  await pressAndWait(app, 'id:nav-budgets', 'id:budget-timeline');
  await pressAndWait(app, 'id:budget-envelopes', 'id:budget-search');
  expect(app.value('id:budget-search')).toBe('commute');
  expect(app.shows('Commute & Transit')).toBe(true);

  // Filter to USD, open New envelope for General (CNY), save -> clears search, clears
  // mismatched currency filter, and expands General so the new envelope is visible.
  await app.press('id:pool-USD');
  await app.press('id:new-envelope');
  await app.type('id:envelope-name', 'Revealed Envelope');
  await replaceInput(app, 'id:envelope-currency', 'CNY');
  await pressAndWait(app, 'id:envelope-mode-savings', 'id:budget-submit');
  await pressAndWait(app, 'id:budget-submit', 'Revealed Envelope');
  expect(app.value('id:budget-search')).toBe('');
  expect(app.shows('Food & Dining')).toBe(true);
  expect(app.shows('Revealed Envelope')).toBe(true);
  expect(app.accessibility('id:pool-USD')?.selected).toBe(false);
});

test('saving a future project expands it after the refreshed overview arrives', async () => {
  const app = await budgets();
  await app.press('id:new-project');
  await app.type('id:project-name', 'Orchard');
  await app.type('id:project-start', '2027-04-01');
  await app.type('id:project-description', 'Plant apple trees');
  await pressAndWait(app, 'id:budget-submit', 'id:scope-Orchard');
  expect(app.shows('Plant apple trees')).toBe(true);
  await app.press('id:scope-Orchard');
  expect(app.shows('Plant apple trees')).toBe(false);
});

test('register keyboard arrows skip collapsed groups and match detail left/right traversal', async () => {
  const app = await budgets();
  await app.press('id:scope-general');
  expect(app.shows('Food & Dining')).toBe(false);
  await pressAndWait(app, 'Materials & Furnishings', 'id:envelope-detail');
  expect(app.texts('id:envelope-detail')).toEqual(['Materials & Furnishings']);
  await app.keyboard.press('right');
  expect(app.texts('id:envelope-detail')).toEqual(['Delivery & Logistics']);
  await app.press('id:envelope-back');
  // Focus is restored to Delivery & Logistics; up moves to Materials & Furnishings without visiting General.
  await app.keyboard.press('up');
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Materials & Furnishings']);
  await app.press('id:envelope-back');
  // Materials & Furnishings is the first visible envelope, so Up stays on it.
  await app.keyboard.press('up');
  await app.keyboard.press('enter');
  expect(app.texts('id:envelope-detail')).toEqual(['Materials & Furnishings']);
});

test('command palette New Project works when Budgets is already active without reloading', async () => {
  const bridge = mockLedgerModule();
  const read = bridge['Budgets.readOverview'];
  let overviewReads = 0;
  bridge['Budgets.readOverview'] = (req) => {
    overviewReads++;
    return read(req);
  };
  const app = await budgets(1360, bridge);
  const readsBefore = overviewReads;
  await app.press('id:command-palette-trigger');
  await app.type('label:Search commands, accounts, tags and payees', 'New Project');
  await app.submit('label:Search commands, accounts, tags and payees');
  await app.waitFor('id:project-name');
  expect(overviewReads).toBe(readsBefore);
  await app.press('Cancel');
  await app.waitFor('id:project-name', { state: 'gone' });
});
