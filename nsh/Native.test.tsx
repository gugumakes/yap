import { checkCancelledSwitch, checkLateSwitch } from './testing/stores';
import { expectStale, pressAll } from './testing/actions';
import { counted, copyFixture, gate, until, transaction } from './testing/fixture';
import { mkdir, readFile, rmdir, writeFile } from 'fs/promises';
import { expect, open } from 'nsh/test';
import { Catalog, Dashboard, Projects, Register, Workspace, Transactions } from 'yap-native';
import { api, openedClient, workspaceTest, baselineTest, baselineStore } from './testing/workspace';
import { EMPTY_REGISTER_FILTER } from './api/types';

const page = {
  filter: EMPTY_REGISTER_FILTER,
  offset: 0,
  limit: 10,
  sortDirection: 'desc',
} as const;
const locked = { isValid: false, usingLkg: true, mutationsLocked: true };
const journal = '/journals/2026-05.toml';
const asOfDate = '2026-05-20';
const currentVersion = () => api.getWorkspaceSnapshotVersion();
const assertionInput = { account: 'Assets:Cash', date: asOfDate, currency: 'CNY', amount: '0' };
const cashFilter = { ...page.filter, accountPrefix: 'Assets:Cash' };
const readText = (path: string) => readFile(path, 'utf8');
async function reloadFile(path: string, content: string) {
  await writeFile(path, content);
  return api.reloadWorkspace();
}

async function save(memo = 'Coffee') {
  return api.upsertTransaction(
    transaction('2026-05-14', memo, ['Assets:Cash', '-10.50'], ['Expenses:Food', '10.50']),
    await currentVersion(),
  );
}

async function checkRegister(data: string, ...memos: string[]) {
  // The launcher pins Rust's workspace override to this same temporary root.
  const app = await open('./App.tsx', {
    width: 1360,
    height: 860,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date('2026-05-20T12:00:00Z') },
    modules: { process: { default: { dataDir: data } } },
  });
  try {
    await app.waitFor('id:dashboard-total');
    expect(app.texts('id:workspace-menu-trigger')).toContain('first');
    await pressAll(app, 'id:nav-transactions', 'id:month-2026-05');
    for (const memo of memos) await app.waitFor(memo);
  } finally {
    app.dispose();
  }
}

workspaceTest('QuickJS reads the native workspace and mounts it in App', async (root, data) => {
  const summary = await api.getWorkspaceSummary();
  expect(summary).toMatchObject({ workspacePath: root, displayCurrency: 'CNY', txCount: 0 });
  expect(summary.health.isValid).toBe(true);
  expect((await api.readDashboard()).overview.displayCurrency).toBe('CNY');
  expect(await api.queryRegister(page)).toMatchObject({
    snapshotVersion: summary.snapshotVersion,
    rows: [],
  });

  await save('Native coffee');
  await checkRegister(data, 'Native coffee');
});

workspaceTest('a balanced write advances the snapshot and persists the journal', async (root) => {
  const before = await api.getWorkspaceSummary();
  const saved = await save();
  expect(saved.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
  const register = await api.queryRegister(page);
  expect(register.snapshotVersion).toBe(saved.snapshotVersion);
  expect(register.rows[0]?.transaction).toMatchObject({ id: saved.entityId, memo: 'Coffee' });
  expect(await readText(root + journal)).toContain('Coffee');
});

workspaceTest('undo and redo publish new versions and restore the same transaction', async () => {
  const saved = await save();
  const undo = await api.undoLastAction();
  expect(undo.applied).toBe(true);
  expect(undo.summary.snapshotVersion).toBeGreaterThan(saved.snapshotVersion);
  expect(await api.queryRegister(page)).toMatchObject({
    snapshotVersion: undo.summary.snapshotVersion,
    rows: [],
  });
  const redo = await api.redoLastAction();
  expect(redo.applied).toBe(true);
  expect(redo.summary.snapshotVersion).toBeGreaterThan(undo.summary.snapshotVersion);
  const register = await api.queryRegister(page);
  expect(register.snapshotVersion).toBe(redo.summary.snapshotVersion);
  expect(register.rows[0]?.transaction?.id).toBe(saved.entityId);
});

workspaceTest('watcher notifies only live subscribers', async (root) => {
  const saved = await save();
  const path = root + journal;
  const content = await readText(path);
  const versions: number[] = [];
  const removed: number[] = [];
  function listen(target: number[]) {
    return Workspace.subscribe((event) => {
      if (event.type === 'snapshotPublished') target.push(event.payload.snapshotVersion);
    });
  }
  async function edit(memo: string, previous: number) {
    await writeFile(path, content.replace('Coffee', memo));
    await until(() => versions.some((v) => v > previous));
    const register = await api.queryRegister(page);
    expect(register.rows[0]?.transaction?.memo).toBe(memo);
    expect(register.snapshotVersion).toBeGreaterThan(previous);
    expect(versions).toContain(register.snapshotVersion);
    return register.snapshotVersion;
  }
  const { pending, release } = gate();
  const skipped: number[] = [];
  // JS can remove the next listener during delivery. A promise returned by
  // this callback must not block later listeners or the next event.
  const first = Workspace.subscribe((event) => {
    if (event.type === 'snapshotPublished') Workspace.unsubscribe(next);
    return pending;
  });
  const next = listen(skipped);
  const id = listen(removed);
  const observer = listen(versions);
  try {
    const version = await edit('Tea', saved.snapshotVersion);
    expect(removed).toContain(version);
    Workspace.unsubscribe(id);
    const count = removed.length;
    await edit('Juice', version);
    expect(removed).toHaveLength(count);
    expect(skipped).toEqual([]);
  } finally {
    release();
    for (const handle of [first, next, id, observer]) Workspace.unsubscribe(handle);
  }
});

workspaceTest('Tokio returns Git backup status for an unconfigured ledger', async () => {
  const status = await api.getGitBackupStatus();
  expect(status).toMatchObject({
    phase: 'disabled',
    repoInitialized: false,
    settings: { enabled: false },
  });
  expect(status.statusVersion).toBeGreaterThan(0);
  expect(typeof status.gitAvailable).toBe('boolean');
});

workspaceTest('switch replaces data in the same client', async (root, data) => {
  const second = data + '/second';
  const pref = data + '/last-workspace.json';
  await save();
  api.openAt(second, 'USD', pref);
  api.openAt(root, 'CNY', pref);
  const client = openedClient({ pickFolder: async () => second });
  expect((await client.queryRegister(page)).rows[0]?.transaction?.memo).toBe('Coffee');
  expect(await client.switchWorkspaceOutcome()).toBe('switched');
  expect(await client.getWorkspaceSummary()).toMatchObject({
    workspacePath: second,
    displayCurrency: 'USD',
    txCount: 0,
  });
  expect((await client.queryRegister(page)).rows).toEqual([]);
  expect(JSON.parse(await readText(pref))).toBe(second);
});

baselineTest('baseline TSX month and lower-version switch', async (root, data) => {
  const a = await api.reloadWorkspace();
  expect(a).toMatchObject({ txCount: 4, health: { isValid: true } });
  const result = await api.queryRegister({ ...page, sortDirection: 'asc' });
  expect(result.snapshotVersion).toBe(a.snapshotVersion);
  expect(result.rows.map((r) => r.transaction?.id ?? null)).toEqual([3, 2, 1, null, 7]);
  expect(result.rows[0]?.transaction?.postings[0]?.currency).toBe('USD');
  expect(result.rows[1]?.transaction).toMatchObject({ seq: 10, memo: 'First deposit' });
  expect(result.rows[2]?.transaction).toMatchObject({ seq: 20, memo: 'Second deposit' });
  expect(result.rows[3]?.balanceAssertion).toMatchObject({ actual: '30', passed: true });
  expect(result.rows[4]?.transaction?.postings.map((p) => p.payee)).toEqual(['A', 'B', null]);
  const budget = await api.getBudgetOverview({ asOfDate });
  expect(budget.envelopes[0]).toMatchObject({ name: 'Meals', project: 'Trip' });
  expect((await api.getBudgetAllocations())[0]).toMatchObject({ toEnvelope: 5, amount: '30' });

  await checkRegister(data, 'First deposit', 'Second deposit');

  // App.init can re-open the same root. Compare versions within the new session.
  const second = data + '/second';
  await mkdir(second);
  const client = openedClient({ pickFolder: async () => second });
  const before = await client.reloadWorkspace();
  expect(await client.switchWorkspaceOutcome()).toBe('switched');
  const b = await client.getWorkspaceSummary();
  expect(b.workspacePath).toBe(second);
  expect(b.snapshotVersion).toBeLessThan(before.snapshotVersion);
  expect((await client.queryRegister(page)).rows).toEqual([]);
  expect(await readText(root + journal)).toContain('Second deposit');
});

function externalEntry(id: number, date: string, memo: string, account: string, amount: number) {
  return `
[[tx]]
id = ${id}
date = ${date}
status = "cleared"
memo = "${memo}"
postings = [
 {account="${account}",amount="${amount}",currency="CNY"},
 {account="Assets:Cash",amount="${-amount}",currency="CNY"},
]
`;
}
const externalTransaction = externalEntry(8, '2026-05-16', 'External lunch', 'Expenses:Food', 5);

baselineTest('cancelling the picker preserves register selection', async (root) => {
  const client = openedClient({ pickFolder: async () => null });
  expect(await client.switchWorkspaceOutcome()).toBe('cancelled');
  await checkCancelledSwitch(baselineStore(client), 1);
  expect((await client.getWorkspaceSummary()).workspacePath).toBe(root);
});

for (const outcome of ['same_root', 'failure'] as const) {
  baselineTest('rollback reloads validity and Git on ' + outcome, async (root, data) => {
    const path = root + journal;
    const original = await readText(path);
    let repair = false;
    const client = openedClient({
      async pickFolder() {
        // Change A inside the store's switch, just before Rust takes the guard.
        // Disabled backup checks only the presence of .git on disk.
        if (repair) await rmdir(root + '/.git');
        else await mkdir(root + '/.git');
        await writeFile(path, repair ? original + externalTransaction : '[[tx');
        return outcome === 'same_root' ? root + '/.' : data + '/missing';
      },
    });
    // Keep watcher callbacks out of the store so only rollback reads can update it.
    client.subscribeEvents = () => api.subscribeEvents({});
    const store = baselineStore(client);
    await store.init();
    await store.navigate('transactions');
    const before = store.summary!;
    const gitVersion = store.gitBackup!.statusVersion;
    expect(before.txCount).toBe(4);
    expect(store.gitBackup?.repoInitialized).toBe(false);
    await store.switchWorkspace();
    expect(store.health).toMatchObject(locked);
    expect(store.gitBackup?.repoInitialized).toBe(true);
    expect(store.gitBackup!.statusVersion).toBeGreaterThan(gitVersion);
    expect(store.toasts.some((toast) => toast.tone === 'error')).toBe(outcome === 'failure');

    repair = true;
    await store.switchWorkspace();
    expect(store.workspaceEpoch).toBe(0);
    expect(store.activePage).toBe('transactions');
    expect(store.summary).toMatchObject({ workspacePath: root, txCount: 5 });
    expect(store.summary!.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
    expect(store.health).toMatchObject({ isValid: true, usingLkg: false, mutationsLocked: false });
    expect(store.gitBackup?.repoInitialized).toBe(false);
    expect(store.getRowAt(0)?.transaction?.memo).toBe('External lunch');
  });
}

baselineTest('switch ignores old responses and events', async (root, data) => {
  const second = data + '/second';
  await mkdir(second);
  const client = openedClient({ pickFolder: async () => second });
  const store = baselineStore(client);
  const subscribe = client.subscribeEvents.bind(client);
  const queued: (() => void)[] = [];
  client.subscribeEvents = (handlers) =>
    subscribe({
      ...handlers,
      onSnapshotPublished: (event) => queued.push(() => handlers.onSnapshotPublished?.(event)),
    });
  await store.init();
  client.subscribeEvents = subscribe;
  const a = await client.reloadWorkspace();
  expect(a.workspacePath).toBe(root);
  await until(() => queued.length > 0);
  await checkLateSwitch(store, second, a.snapshotVersion, () => {
    for (const deliver of queued) deliver();
  });
  expect(store.summary?.txCount).toBe(0);
  const updated = await client.reloadWorkspace();
  await until(() => store.summary?.snapshotVersion === updated.snapshotVersion);
  expect(store.summary?.workspacePath).toBe(second);
});

baselineTest('external same-day edits refresh an open dashboard draft', async (root) => {
  const store = baselineStore(api);
  await store.init();
  const version = store.summary!.snapshotVersion;
  const date = '2026-05-16';
  store.openNewTransaction(date);
  if (store.activeModal.kind !== 'transaction') throw Error('Expected a transaction draft');
  const draft = store.activeModal;
  store.setDraftSync(date, null, draft.seq);
  await until(() => store.draftDatePreview?.totalCount === 1);
  expect(store.draftDatePreview?.snapshotVersion).toBe(version);

  const path = root + journal;
  await writeFile(path, (await readText(path)) + externalTransaction);
  await until(() => store.draftDatePreview?.totalCount === 2);
  expect(store.activePage).toBe('dashboard');
  expect(store.activeModal).toBe(draft);
  expect(store.summary!.snapshotVersion).toBeGreaterThan(version);
  expect(store.draftDatePreview).toMatchObject({
    date,
    draftSeq: draft.seq,
    snapshotVersion: store.summary!.snapshotVersion,
    loading: false,
  });
  expect(store.draftDatePreview?.rows.map((row) => row.transaction?.memo)).toContain(
    'External lunch',
  );
});

baselineTest('account totals use original legs in chronological order', async () => {
  const food = await api.queryRegister({
    ...page,
    filter: { ...page.filter, accountPrefix: 'Expenses:Food', payee: 'A' },
  });
  const ten = [{ currency: 'CNY', amount: '10' }];
  expect(food.rows[0]?.transaction?.postings).toHaveLength(3);
  expect(food.rows[0]).toMatchObject({
    matchedPostingIndices: [0],
    matchedNet: ten,
    runningBalance: ten,
  });
  expect(food.finalBalance).toEqual(ten);
  expect(food).toMatchObject({
    accountStats: {
      txCount: 1,
      postingCount: 1,
      currencies: [{ currency: 'CNY', net: '10', months: [{ month: '2026-05', net: '10' }] }],
    },
  });

  const date = '2026-05-14';
  for (const sortDirection of ['asc', 'desc'] as const) {
    const cash = await api.queryRegister({
      ...page,
      filter: { ...cashFilter, dateFrom: date, dateTo: date },
      sortDirection,
      limit: 1,
    });
    expect(cash.rows).toHaveLength(1);
    expect(cash.rows[0]?.transaction).toMatchObject(
      sortDirection === 'asc' ? { id: 2, seq: 10 } : { id: 1, seq: 20 },
    );
    expect(cash).toMatchObject({
      totalCount: 2,
      accountStats: {
        txCount: 2,
        currencies: [{ currency: 'CNY', net: '30', eod: [{ date, balance: '30' }] }],
      },
    });
  }
});

workspaceTest('native dashboard and cashflow share a half-even savings rate', async () => {
  await api.upsertTransaction(
    transaction(
      '2026-05-14',
      'Savings',
      ['Income:Salary', '-16'],
      ['Assets:Cash', '1'],
      ['Expenses:Food', '15'],
    ),
    await currentVersion(),
  );
  const period = { asOfDate: '2026-05-31', rangeMonths: 1 };
  const { overview } = await api.readDashboard({ ...period, month: '2026-05' });
  const { data: cashflow } = await api.readCashflow(period);
  for (const result of [overview, cashflow]) {
    expect(result).toMatchObject({ savingsRatePctExact: '6.2' });
    expect(result.monthlySeries.at(-1)).toMatchObject({ savingsRatePctExact: '6.2' });
  }
  expect(cashflow.savingsRatePct).toBe(6.2);
});

workspaceTest('exchange replaces generated legs and rejects trading input', async () => {
  async function preview(exchangePreflight: import('yap-native').PostingInput[]) {
    const result = await Transactions.autoBalancePostings({ exchangePreflight });
    if (result.kind !== 'exchange-preview') throw Error('Expected exchange preview');
    return result;
  }
  const legs = [
    { account: 'Assets:Cash', amount: '-70', currency: 'CNY' },
    { account: 'Assets:USD', amount: '10', currency: 'USD' },
  ];
  const result = await preview(legs);
  expect(result.kind).toBe('exchange-preview');
  expect(result.postings).toHaveLength(4);
  expect(result.postings[3]).toMatchObject({
    account: 'Equity:Trading:USD',
    amount: '-10',
    autoTrading: true,
  });
  expect(await preview(result.postings)).toEqual(result);
  await expect(preview([legs[0], { ...legs[1], account: 'Equity:Trading:USD' }])).rejects.toThrow(
    'reserved',
  );
});

baselineTest('native refund links both transactions in one undoable write', async (root) => {
  const before = await api.getWorkspaceSummary();
  const original = await readText(root + journal);
  const batch = {
    refund: { sourceId: 7, sourcePostingIndex: 0, refundPostingIndex: 0 },
    transactions: [
      transaction('2026-05-17', 'Refund', ['Expenses:Food', '-3'], ['Assets:Cash', '3']),
    ],
  };
  const result = await api.createTransactionsBatch(batch, before.snapshotVersion);
  expect(result.updatedSourceId).toBe(7);
  const linked = await api.queryRegister({ ...page, filter: { ...page.filter, link: 'rf-7' } });
  expect(linked.rows.map((row) => row.transaction?.id)).toEqual([result.entityIds[0], 7]);
  expect((await api.undoLastAction()).applied).toBe(true);
  expect(await readText(root + journal)).toBe(original);
});

baselineTest('register page and window agree for large decimals and LKG', async (root) => {
  const cash = { ...page, filter: cashFilter };
  async function checkWindow() {
    const result = await api.queryRegister(cash);
    expect(await api.readRegisterWindow({ ...cash, includeAccountStats: true })).toMatchObject(
      result,
    );
    return result;
  }
  const result = await checkWindow();
  expect(result.rows[0].transaction?.postings).toHaveLength(3);
  expect(result.rows[0].matchedNet).toEqual([{ currency: 'CNY', amount: '-30' }]);
  expect(result.rows[1].balanceAssertion?.passed).toBe(true);
  expect(result.accountStats?.currencies.map((c) => c.currency)).toEqual(['CNY', 'USD']);
  expect(await Register.queryRegister({ ...page, filter: {} })).toEqual(
    await api.queryRegister(page),
  );
  expect((await api.queryRegister({ ...page, offset: 100 })).rows).toEqual([]);
  const path = root + '/journals/2026-04.toml';
  const original = await readText(path);
  const updated = await reloadFile(path, original.replaceAll('5"', '9007199254740993.01"'));
  expect(updated.health.isValid).toBe(true);
  const large = await checkWindow();
  expect(large.rows.at(-1)?.matchedNet?.[0].amount).toBe('9007199254740993.01');
  const lkg = await reloadFile(path, '[[invalid');
  expect(lkg.health).toMatchObject({ isValid: false, usingLkg: true });
  const fallback = await checkWindow();
  expect(fallback.rows).toEqual(large.rows);
  expect(fallback.snapshotVersion).toBe(lkg.snapshotVersion);
});

workspaceTest('register rejects bad keys, enums and unsafe IDs', async () => {
  // @ts-expect-error Also check the runtime behavior for untyped callers.
  await expect(api.queryRegister({ ...page, sortDirection: 'reverse' })).rejects.toThrow();
  // @ts-expect-error Unknown input keys must fail at both boundaries.
  await expect(api.queryRegister({ ...page, stray: true })).rejects.toThrow('stray');
  const max = Number.MAX_SAFE_INTEGER;
  const beyond = max + 1;
  for (const id of [-1, 1.5, NaN, Infinity, -Infinity, beyond, 1e20]) {
    const filter = { ...page.filter, txIds: [id] };
    await expect(api.queryRegister({ ...page, filter })).rejects.toThrow('safe');
  }
  for (const seq of [1.25, NaN, Infinity, -Infinity, beyond, -beyond]) {
    // JSON cannot preserve infinities or NaN. Submit the JS number directly.
    const input = { date: asOfDate, seq, postings: [] };
    await expect(async () => Transactions.upsert({ expectedVersion: 1, input })).rejects.toThrow(
      'safe',
    );
  }
  const filter = { ...page.filter, txIds: [max] };
  expect((await api.queryRegister({ ...page, filter })).rows).toEqual([]);
  await expect(api.readRegisterWindow({ ...page, selectedId: beyond })).rejects.toThrow('safe');
  await expect(api.readRegisterWindow({ ...page, limit: 601 })).rejects.toThrow('600');
});

baselineTest('window shares a snapshot across selection, archive and totals', async () => {
  const request = { filter: cashFilter, sortDirection: 'asc' as const };
  const result = await api.readRegisterWindow({
    ...request,
    limit: 1,
    selectedId: 7,
    includeAccountStats: true,
    includeArchiveIndex: true,
    expandedMonths: [
      { yearMonth: '2026-04', limit: 10 },
      { yearMonth: '2026-05', limit: 10 },
    ],
  });
  expect(result.snapshotVersion).toBe((await api.getWorkspaceSummary()).snapshotVersion);
  expect(result.totalCount).toBe(5);
  expect(result.rows[0].transaction?.id).toBe(3);
  expect(result.selected).toMatchObject({
    index: 4,
    row: { transaction: { id: 7 }, matchedPostingIndices: [2] },
  });
  expect(result.archiveIndex).toMatchObject({
    snapshotVersion: result.snapshotVersion,
    totalCount: 5,
  });
  expect(
    Register.readWindow({ ...request, limit: 0, includeArchiveIndex: true }).archiveIndex,
  ).toEqual(result.archiveIndex);
  for (const month of result.months)
    expect(month.page.snapshotVersion).toBe(result.snapshotVersion);
  expect(result.months.map((m) => m.page.rows.length)).toEqual([1, 4]);
  expect(result.accountStats?.txCount).toBe(4);
  const totals = result.accountStats?.currencies.map(({ currency, net }) => ({
    currency,
    amount: net,
  }));
  expect(totals).toEqual(result.finalBalance);
});

baselineTest('scroll replaces stale rows after a single-window refresh', async (root) => {
  const path = root + journal;
  const original = await readText(path);
  const additions = Array.from({ length: 201 }, (_, i) =>
    externalEntry(100 + i, '2026-05-19', 'Before ' + i, 'Income:Salary', -1),
  ).join('');
  const before = await reloadFile(path, original + additions);
  if (!before.health.isValid) throw Error(JSON.stringify(before.health.diagnostics[0]));
  const queryRegister = counted(Register.queryRegister);
  const readWindow = counted(Register.readWindow);
  const client = openedClient({ modules: { Register: { queryRegister, readWindow } } });
  // Drive the scroll ourselves without a watcher subscription racing the page read.
  const store = baselineStore(client);
  await store.reloadRegisterFromStart();
  expect(store.registerTotalCount).toBe(206);
  const id = store.getRowAt(0)?.transaction?.id;
  expect(store.getRowAt(0)?.transaction?.memo).toContain('Before');
  expect(store.getRowAt(200)).toBe(null);
  queryRegister.calls = 0;
  await store.reloadRegisterPreservingWindow();
  expect([queryRegister.calls, readWindow.calls]).toEqual([0, 1]);
  expect(store.registerLoadedVersion).toBe(before.snapshotVersion);
  const after = await reloadFile(path, original + additions.replaceAll('Before', 'After'));
  expect(after.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
  await store.ensureRangeLoaded(199, 201, true);
  expect([queryRegister.calls, readWindow.calls]).toEqual([1, 2]);
  expect(store.registerLoadedVersion).toBe(after.snapshotVersion);
  expect(store.getRowAt(0)?.transaction?.id).toBe(id);
  expect(store.getRowAt(200)?.transaction?.memo).toContain('After');
  expect(
    [...store.registerRows.values()].some((r) => r.transaction?.memo.startsWith('Before')),
  ).toBe(false);
});

baselineTest('versioned reads follow invalidation and LKG recovery', async (root) => {
  const version = await currentVersion();
  expect(api.takeRestoreWarning()).toBe(null);
  const dashboard = await api.readDashboard({ asOfDate, includeAccountTree: true });
  expect(dashboard.accountTree).toEqual(
    Dashboard.read({ asOfDate, includeAccountTree: true }).accountTree,
  );
  expect(dashboard.overview).toEqual(Dashboard.read({ asOfDate }).overview);
  const catalog = await api.readCatalog({
    asOfDate,
    includeFilterOptions: true,
    includeAutocompleteCatalog: true,
  });
  expect(catalog.filterOptions).toEqual(
    Catalog.read({ filter: page.filter, asOfDate, includeFilterOptions: true }).filterOptions,
  );
  expect(catalog.autocompleteCatalog).toEqual(
    Catalog.read({ includeAutocompleteCatalog: true }).autocompleteCatalog,
  );
  const reads = [
    dashboard,
    catalog,
    await api.readCashflow({ asOfDate }),
    await api.readHierarchy({ asOfDate, rootType: 'expenses' }),
    await api.readNetWorth({ asOfDate, groupBy: 'currency' }),
    await api.readActivity({ asOfDate, dimension: 'project', year: 2026 }),
    await api.readFxHistory({ asOfDate, currency: 'USD' }),
    await api.getBudgetOverview({ asOfDate }),
  ];
  for (const result of reads) expect(result.snapshotVersion).toBe(version);
  const path = root + journal;
  const content = await readText(path);
  const events: boolean[] = [];
  const published: number[] = [];
  const off = await api.subscribeEvents({
    onValidityChanged: (health) => events.push(health.isValid),
    onSnapshotPublished: (event) => published.push(event.snapshotVersion),
  });
  try {
    const invalid = await reloadFile(path, '[[broken');
    await until(() => events.includes(false));
    // Invalid reloads advance the state version without publishing a new ledger.
    expect(published).toEqual([]);
    expect(invalid.snapshotVersion).toBeGreaterThan(version);
    expect((await api.readDashboard({ asOfDate })).snapshotVersion).toBe(await currentVersion());
    const health = await api.getWorkspaceHealth();
    expect(health).toMatchObject(locked);
    expect(health.diagnostics.length).toBeGreaterThan(0);
    expect(await api.getWorkspaceWritable()).toBe(false);
    expect((await api.readDashboard({ asOfDate })).overview).toEqual(dashboard.overview);
    // Invalid workspace fails before provider lookup or any network request.
    await expect(api.syncLatestFxRates()).rejects.toThrow('invalid');
    off();
    const count = events.length;
    // Recovery publishes both a snapshot and a health transition for the
    // same version. A listener must receive both, even after seeing the version.
    let publishedVersion = 0;
    let recoveredAt = 0;
    const stop = await api.subscribeEvents({
      onSnapshotPublished: (event) => {
        publishedVersion = event.snapshotVersion;
      },
      onValidityChanged: (health) => {
        if (health.isValid) recoveredAt = publishedVersion;
      },
    });
    try {
      const fresh = await reloadFile(path, content + externalTransaction);
      await until(() => recoveredAt > 0);
      expect(recoveredAt).toBe(fresh.snapshotVersion);
      expect(fresh.snapshotVersion).toBeGreaterThan(invalid.snapshotVersion);
      expect(await api.getWorkspaceWritable()).toBe(true);
      expect((await api.readCashflow({ asOfDate })).snapshotVersion).toBe(fresh.snapshotVersion);
      expect(dashboard.snapshotVersion).toBe(version);
      expect(events).toHaveLength(count);
    } finally {
      stop();
    }
  } finally {
    off();
  }
});

workspaceTest('edits, deletions and assertions honor versions and history', async (root) => {
  const created = await save();
  const tx = (await api.queryRegister(page)).rows[0].transaction!;
  const edited = await api.upsertTransaction({ ...tx, memo: 'Edited' }, created.snapshotVersion);
  const text = await readText(root + journal);
  await expectStale(api.upsertTransaction(tx, created.snapshotVersion));
  await expectStale(api.deleteTransaction(tx.id, created.snapshotVersion));
  expect(await readText(root + journal)).toBe(text);
  expect((await api.deleteTransaction(tx.id, edited.snapshotVersion)).summary.txCount).toBe(0);
  expect((await api.undoLastAction()).summary.txCount).toBe(1);
  expect((await api.queryRegister(page)).rows[0].transaction?.memo).toBe('Edited');
  expect((await api.redoLastAction()).summary.txCount).toBe(0);
  const assertion = await api.createBalanceAssertion(assertionInput);
  expect(assertion.summary.balanceAssertionCount).toBe(1);
  expect(
    (await api.deleteBalanceAssertion(assertion.entityId!)).summary.balanceAssertionCount,
  ).toBe(0);
});

const envelope = {
  name: 'Coffee',
  project: null,
  currency: 'CNY',
  categories: ['Expenses:Food'],
  matchAllOutflows: false,
  cadence: { kind: 'months' as const, count: 1, anchor: '2026-05-01' },
  target: '100.00',
  archived: false,
};

baselineTest('cash flow, impact, settings and the budget lifecycle', async () => {
  const expectedVersion = await currentVersion();
  const forecast = { asOfDate, expectedVersion, horizon: 30 };
  expect((await api.getBudgetCashFlow(forecast)).snapshotVersion).toBe(expectedVersion);
  expect(
    (await api.getBudgetCashActivity({ ...forecast, currency: 'CNY', offset: 0, limit: 20 }))
      .snapshotVersion,
  ).toBe(expectedVersion);
  const impact = await api.previewBudgetImpact({
    asOfDate,
    expectedVersion,
    kind: 'startDate',
    payload: { startDate: '2026-05-01' },
  });
  expect(impact.snapshotVersion).toBe(expectedVersion);
  const start = await api.setBudgetStartDate('2026-04-01', impact.snapshotVersion);
  const accounts = await api.setAccountsOnBudget(
    [{ name: 'Assets:Cash', onBudget: true }],
    '2026-04-01',
    start.snapshotVersion,
  );
  const created = await api.upsertBudgetEnvelope(envelope, accounts.snapshotVersion);
  const edited = await api.upsertBudgetEnvelope(
    { ...envelope, id: created.entityId, name: 'Tea' },
    created.snapshotVersion,
  );
  const allocation = {
    date: '2026-05-15',
    currency: 'CNY',
    toEnvelope: created.entityId,
    fromEnvelope: null,
    amount: '25.00',
    memo: 'Coffee',
  };
  const funded = await api.upsertBudgetAllocation(allocation, edited.snapshotVersion);
  const batch = await api.createBudgetAllocationsBatch(
    { allocations: [{ ...allocation, amount: '1' }] },
    funded.snapshotVersion,
  );
  expect((await api.getBudgetAllocations({ envelopeId: created.entityId! })).length).toBe(2);
  const removed = await api.deleteBudgetAllocation(funded.entityId!, batch.snapshotVersion);
  const last = await api.deleteBudgetAllocation(batch.entityIds[0], removed.snapshotVersion);
  await api.deleteBudgetEnvelope(created.entityId!, last.snapshotVersion);
  expect((await api.getBudgetOverview({ asOfDate })).envelopes.map((e) => e.id)).toEqual([5]);
  const project = { name: 'Remodel', status: 'active' as const, startDate: '2026-05-01' };
  await api.upsertProject(project);
  const cap = { project: project.name, currency: 'CNY', target: '500' };
  await api.upsertProjectWithCaps({ project, caps: [cap] });
  await api.upsertProjectBudgetCap({ ...cap, currency: 'USD' });
  expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toHaveLength(2);
  await api.deleteProjectBudgetCap(project.name, 'USD');
  const close = { name: project.name, closeDate: asOfDate, status: 'completed' as const };
  const { snapshotVersion: source, data } = await api.readPreviewCloseProject(close);
  expect(data).toEqual([]);
  expect((await api.closeProject(close, source)).snapshotVersion).toBeGreaterThan(source);
});

baselineTest('resolutions check the source hash and reject replays', async () => {
  const coffee = await api.upsertBudgetEnvelope(envelope, await currentVersion());
  const receipt = await save('To settle');
  const items = await api.getBudgetResolutionItems({ asOfDate, transactionId: receipt.entityId });
  const item = items.items[0];
  expect(item.transactionId).toBe(receipt.entityId);
  const [expense] = item.expenses;
  const [payment] = item.payments;
  expect(expense.candidates).toContain(coffee.entityId);
  const request = {
    asOfDate,
    expectedVersion: items.snapshotVersion,
    changes: [
      {
        transactionId: item.transactionId,
        sourceHash: item.sourceHash,
        effectiveDate: item.date,
        parts: [
          {
            id: null,
            kind: 'expense' as const,
            envelopeId: coffee.entityId,
            paymentIndex: payment.index,
            expenseIndex: expense.index,
            paidCurrency: payment.currency,
            paidAmount: '10.50',
            expenseCurrency: expense.currency,
            expenseAmount: '10.50',
            targetCurrency: expense.currency,
            targetAmount: '10.50',
            valueSource: 'payment' as const,
            settled: false,
            originalTransactionId: null,
            originalPartId: null,
            reversedPaidAmount: null,
          },
        ],
      },
    ],
  };
  expect((await api.previewBudgetResolution(request)).snapshotVersion).toBe(items.snapshotVersion);
  expect((await api.applyBudgetResolution(request)).snapshotVersion).toBeGreaterThan(
    items.snapshotVersion,
  );
  await expectStale(api.applyBudgetResolution(request));
});

baselineTest('Git divergence preserves local and remote changes', async (root, data) => {
  const git = root + '/.git';
  const path = root + journal;
  const original = await readText(path);
  const settings = { enabled: true, autoCommitDebounceSeconds: 0, autoSyncIntervalMinutes: 0 };
  expect((await api.getGitBackupStatus()).phase).toBe('disabled');
  expect((await api.initGitBackup()).repoInitialized).toBe(true);
  expect((await api.updateGitBackupSettings(settings)).settings).toEqual(settings);
  const config = `[core]
  repositoryformatversion = 0
  bare = false
  hooksPath = /dev/null
[user]
  name = Backup Fixture
  email = backup@example.invalid
[commit]
  gpgsign = false
[credential]
  helper =
`;
  await writeFile(git + '/config', config);
  // Build two histories with local-only native commits. QuickJS needs no shell
  // capability, and the bare fixture can only be fetched from, never pushed to.
  await writeFile(git + '/HEAD', 'ref: refs/heads/peer\n');
  expect((await api.syncGitBackupNow()).phase).toBe('local-only');
  const base = await readText(git + '/refs/heads/peer');
  const commitEdit = async (memo: string) => {
    await reloadFile(path, original.replace('Trip meals', memo));
    expect((await api.syncGitBackupNow()).phase).toBe('local-only');
  };
  await commitEdit('Peer edit');
  const peer = await readText(git + '/refs/heads/peer');
  expect(peer).not.toBe(base);
  const bare = data + '/peer.git';
  await mkdir(bare + '/refs/heads', { recursive: true });
  await copyFixture(git + '/objects', bare + '/objects');
  await writeFile(bare + '/config', '[core]\n repositoryformatversion = 0\n bare = true\n');
  await writeFile(bare + '/HEAD', 'ref: refs/heads/peer\n');
  await writeFile(bare + '/refs/heads/peer', peer);
  await writeFile(git + '/refs/heads/local', base);
  await writeFile(git + '/HEAD', 'ref: refs/heads/local\n');
  await commitEdit('Local edit');
  await mkdir(git + '/refs/remotes/fixture', { recursive: true });
  await writeFile(git + '/refs/remotes/fixture/peer', peer);
  await writeFile(
    git + '/config',
    config +
      `[remote "fixture"]
  url = "${bare}"
  pushurl = "${data}/no-push"
  fetch = +refs/heads/*:refs/remotes/fixture/*
[branch "local"]
  remote = fixture
  merge = refs/heads/peer
`,
  );
  const phases: string[] = [];
  const off = await api.subscribeEvents({
    onGitBackupStatusChanged: (status) => phases.push(status.phase),
  });
  try {
    const conflict = await api.syncGitBackupNow();
    expect(conflict).toMatchObject({
      phase: 'diverged-conflict',
      mutationsLocked: true,
      divergence: { canAutoMerge: false, conflictKind: 'git-conflict' },
    });
    await until(() => phases.includes('diverged-conflict'));
  } finally {
    off();
  }
  await expect(api.resolveGitConflict('merge')).rejects.toThrow('conflict');
  await expect(save()).rejects.toThrow();
  expect(await readText(path)).toBe(original.replace('Trip meals', 'Local edit'));
  expect(await readText(bare + '/refs/heads/peer')).toBe(peer);
});

workspaceTest('stale assertions preserve the journal and undo history', async (root) => {
  const old = await currentVersion();
  const created = await api.createBalanceAssertion(assertionInput, old);
  const file = await readText(root + journal);
  await expectStale(api.createBalanceAssertion({ ...assertionInput, date: '2026-05-21' }, old));
  await expectStale(api.deleteBalanceAssertion(created.entityId!, old));
  expect(await api.getWorkspaceSummary()).toEqual(created.summary);
  expect(await readText(root + journal)).toBe(file);
  expect((await api.undoLastAction()).summary.balanceAssertionCount).toBe(0);
  const redo = await api.redoLastAction();
  expect(
    (await api.deleteBalanceAssertion(created.entityId!, redo.summary.snapshotVersion)).summary
      .balanceAssertionCount,
  ).toBe(0);
});

baselineTest('stale project writes preserve metadata and currency caps', async (root) => {
  const project = {
    name: 'Trip',
    status: 'active' as const,
    startDate: '2026-04-01',
    description: 'Original',
  };
  const cap = { project: project.name, currency: 'CNY', target: '100' };
  const draft = { project, caps: [cap] };
  const old = (await api.upsertProjectWithCaps(draft, await currentVersion())).snapshotVersion;
  const edit = await api.upsertProject({ ...project, description: 'Another editor' }, old);
  const latest = await api.upsertProjectBudgetCap(
    { ...cap, currency: 'USD' },
    edit.snapshotVersion,
  );
  const files = async () =>
    Promise.all(
      ['/metadata/projects.toml', '/budgets/envelopes.toml'].map((file) => readText(root + file)),
    );
  const before = await files();
  expect(before[0]).toContain('Another editor');
  await expectStale(api.upsertProject(project, old));
  await expectStale(api.upsertProjectWithCaps(draft, old));
  await expectStale(api.upsertProjectBudgetCap({ ...cap, target: '50' }, old));
  await expectStale(api.deleteProjectBudgetCap(project.name, 'USD', old));
  expect(await files()).toEqual(before);
  expect(await api.getWorkspaceSummary()).toEqual(latest.summary);
  expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toEqual([
    cap,
    { ...cap, currency: 'USD' },
  ]);
  await api.deleteProjectBudgetCap(project.name, 'USD', latest.snapshotVersion);
  expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toEqual([cap]);
});

baselineTest('closing a project requires a fresh preview after external edits', async (root) => {
  const input = {
    name: 'Trip',
    closeDate: asOfDate,
    status: 'completed' as const,
    sweepRemainingBalances: true,
  };
  const preview = await api.readPreviewCloseProject(input);
  expect(preview.snapshotVersion).toBe(await currentVersion());
  expect(preview.data).toEqual(
    Projects.previewClose({ name: input.name, closeDate: input.closeDate }),
  );
  expect(preview.data.length).toBeGreaterThan(0);
  const path = root + '/metadata/projects.toml';
  const changed = (await readText(path)) + '\ndescription = "External edit"\n';
  await writeFile(path, changed);
  await until(() => Workspace.getSnapshotVersion() > preview.snapshotVersion);
  const fresh = await api.readPreviewCloseProject(input);
  await expectStale(api.closeProject(input, preview.snapshotVersion));
  expect(await readText(path)).toBe(changed);
  expect(await currentVersion()).toBe(fresh.snapshotVersion);
  expect((await api.closeProject(input, fresh.snapshotVersion)).snapshotVersion).toBeGreaterThan(
    fresh.snapshotVersion,
  );
});
