import { expectStale } from '../testing/actions';
import { counted, gate, transaction } from '../testing/fixture';
import { expect, test } from 'nsh/test';
import { testStore, createMockTypedModules } from '../testing/mockBridge';
import type { GitBackupStatus, WorkspaceAppEvent } from 'yap-native';
import { createNativeLedgerClient, NativeLedgerClient, type LedgerApi } from './nativeClient';
import { EMPTY_REGISTER_FILTER as filter } from './types';

test('each client operation calls its typed method once and propagates failure', async () => {
  const modules = createMockTypedModules();
  const api = createNativeLedgerClient({ modules, pickFolder: async () => '/tmp/ledger' });
  // Fail at the boundary before any side effect. A retry or a second route is observable.
  type Method = (...args: never[]) => unknown;
  const calls: Method[] = [];
  for (const module of Object.values(modules)) {
    for (const name of Object.keys(module)) {
      if (name === 'takeRestoreWarning') continue;
      function fail(): never {
        calls.push(fail);
        throw Error('native failure');
      }
      Object.defineProperty(module, name, { value: fail });
    }
  }
  const {
    Workspace,
    Dashboard,
    Catalog,
    Analytics,
    Register,
    Transactions,
    History,
    Budgets,
    Projects,
    FX,
    GitBackup,
  } = modules;
  const date = '2026-12-20';
  const cash = { asOfDate: date, expectedVersion: 2, horizon: 30 };
  const resolution = { asOfDate: date, expectedVersion: 2, changes: [] };
  const project = { name: 'Trip', status: 'active' } as const;
  const allocation = {
    date,
    currency: 'USD',
    fromEnvelope: null,
    toEnvelope: 1,
    amount: '4.25',
    memo: null,
  };

  type Operation = Exclude<keyof LedgerApi, 'subscribeEvents'>;
  type Routes = { [K in Operation]: [Method, ...Parameters<LedgerApi[K]>] };
  const routes: Routes = {
    getWorkspaceSummary: [Workspace.getSummary],
    getWorkspaceHealth: [Workspace.getHealth],
    getWorkspaceSnapshotVersion: [Workspace.getSnapshotVersion],
    getWorkspaceWritable: [Workspace.getWritable],
    readDashboard: [Dashboard.read],
    readCatalog: [Catalog.read],
    setAccountFavourite: [Catalog.setAccountFavourite, 'Assets:Cash', true, 2],
    readCashflow: [Analytics.readCashflow],
    readHierarchy: [Analytics.readHierarchy, { rootType: 'assets' }],
    readNetWorth: [Analytics.readNetWorth, { groupBy: 'owner' }],
    readActivity: [Analytics.readActivity, { dimension: 'tag' }],
    readFxHistory: [Analytics.readFxHistory, { currency: 'USD' }],
    queryRegister: [Register.queryRegister, { filter, sortDirection: 'asc', limit: 20, offset: 0 }],
    readRegisterWindow: [Register.readWindow, { filter, sortDirection: 'asc', limit: 1 }],
    upsertTransaction: [Transactions.upsert, { ...transaction(date, ''), status: 'pending' }, 2],
    createTransactionsBatch: [Transactions.createBatch, { transactions: [] }, 2],
    deleteTransaction: [Transactions.delete, 1, 2],
    createBalanceAssertion: [
      Transactions.createBalanceAssertion,
      { date, account: 'Assets:Cash', amount: '1', currency: 'USD' },
    ],
    deleteBalanceAssertion: [Transactions.deleteBalanceAssertion, 1],
    undoLastAction: [History.undo],
    redoLastAction: [History.redo],
    reloadWorkspace: [Workspace.reload],
    switchWorkspaceOutcome: [Workspace.switchOutcome],
    autoBalancePostings: [
      Transactions.autoBalancePostings,
      { postings: [], targetIndex: 0, kind: 'standard' },
    ],
    syncLatestFxRates: [FX.syncLatestRates],
    getGitBackupStatus: [GitBackup.getStatus],
    initGitBackup: [GitBackup.init],
    updateGitBackupSettings: [
      GitBackup.updateSettings,
      {
        enabled: true,
        autoCommitDebounceSeconds: 10,
        autoSyncIntervalMinutes: 30,
      },
    ],
    syncGitBackupNow: [GitBackup.syncNow],
    resolveGitConflict: [GitBackup.resolveConflict, 'merge'],
    openWorkspaceInTerminal: [Workspace.openInTerminal],
    openWorkspaceInFolder: [Workspace.openInFolder],
    readEnvelopeDetail: [
      Budgets.readEnvelopeDetail,
      {
        asOfDate: date,
        expectedVersion: 2,
        envelopeId: 1,
        selected: date,
        scope: 'period',
        displayScale: 2,
        estimates: [],
      },
    ],
    readPaymentBalance: [
      Budgets.readPaymentBalance,
      {
        asOfDate: date,
        expectedVersion: 2,
        envelopeId: 1,
        transactionId: 3,
      },
    ],
    getBudgetCashFlow: [Budgets.getCashFlow, cash],
    getBudgetCashActivity: [
      Budgets.getCashActivity,
      { ...cash, currency: 'USD', offset: 0, limit: 20 },
    ],
    getBudgetResolutionItems: [Budgets.getResolutionItems, { asOfDate: date }],
    previewBudgetResolution: [Budgets.previewResolution, resolution],
    applyBudgetResolution: [Budgets.applyResolution, resolution],
    previewBudgetImpact: [
      Budgets.previewImpact,
      { ...resolution, kind: 'startDate', payload: { startDate: date } },
    ],
    getBudgetOverview: [Budgets.readOverview],
    getBudgetAllocations: [Budgets.getAllocations],
    upsertProject: [Projects.upsert, project],
    upsertProjectWithCaps: [Projects.upsertWithCaps, { project, caps: [] }],
    readPreviewCloseProject: [Projects.readPreviewClose, { name: 'Trip', closeDate: date }],
    closeProject: [Projects.close, { name: 'Trip', closeDate: date, status: 'completed' }, 2],
    setAccountsOnBudget: [Budgets.setAccountsOnBudget, [], undefined, 2],
    setBudgetStartDate: [Budgets.setStartDate, null, 2],
    upsertBudgetEnvelope: [
      Budgets.upsertEnvelope,
      {
        name: 'Food',
        project: null,
        currency: 'USD',
        categories: [],
        matchAllOutflows: false,
        cadence: { kind: 'total' },
        target: '30',
        archived: false,
      },
      2,
    ],
    deleteBudgetEnvelope: [Budgets.deleteEnvelope, 1, 2],
    upsertProjectBudgetCap: [
      Projects.upsertBudgetCap,
      { project: 'Trip', currency: 'USD', target: '100' },
    ],
    deleteProjectBudgetCap: [Projects.deleteBudgetCap, 'Trip', 'USD'],
    upsertBudgetAllocation: [Budgets.upsertAllocation, allocation, 2],
    deleteBudgetAllocation: [Budgets.deleteAllocation, 1, 2],
    createBudgetAllocationsBatch: [
      Budgets.createAllocationsBatch,
      { allocations: [allocation] },
      2,
    ],
  };
  const operations = Object.keys(routes) as Operation[];
  for (const name of operations) {
    const [method, ...args] = routes[name];
    await expect(Reflect.apply(api[name], api, args)).rejects.toThrow('native failure');
    expect(calls).toHaveLength(1);
    expect(calls.pop()).toBe(method);
  }
});

test('native picker forwards null, preserves switch outcomes and rejects failures', async () => {
  const modules = createMockTypedModules();
  const paths: (string | null | undefined)[] = [];
  let choice: string | null | undefined = null;
  const switchOutcome = modules.Workspace.switchOutcome;
  modules.Workspace.switchOutcome = async (path) => {
    paths.push(path);
    return switchOutcome(path);
  };
  const api = createNativeLedgerClient({ modules, pickFolder: async () => choice });
  const first = (await api.getWorkspaceSummary()).workspacePath;
  expect(await api.switchWorkspaceOutcome()).toBe('cancelled');
  choice = undefined;
  expect(await api.switchWorkspaceOutcome()).toBe('cancelled');
  choice = first;
  expect(await api.switchWorkspaceOutcome()).toBe('same_root');
  choice = '/tmp/second';
  expect(await api.switchWorkspaceOutcome()).toBe('switched');
  choice = first;
  expect(await api.switchWorkspaceOutcome()).toBe('switched');
  choice = ' ';
  await expect(api.switchWorkspaceOutcome()).rejects.toThrow('workspace path cannot be empty');
  expect(paths).toEqual([null, null, first, '/tmp/second', first, ' ']);
});

test('the client factory initializes each supplied session once and keeps it isolated', async () => {
  const modules = createMockTypedModules();
  const init = counted(modules.Workspace.init);
  modules.Workspace.init = init;
  const direct = new NativeLedgerClient(modules, {});
  expect(init.calls).toBe(0);
  direct.init();
  expect(init.calls).toBe(1);
  const first = createNativeLedgerClient({ modules });
  expect(init.calls).toBe(2);
  const second = createNativeLedgerClient({ modules: createMockTypedModules() });
  const original = await second.getWorkspaceSummary();
  first.openAt('/tmp/another');
  expect((await first.getWorkspaceSummary()).workspacePath).toBe('/tmp/another');
  expect(await second.getWorkspaceSummary()).toEqual(original);
  first.reset();
  expect(await second.getWorkspaceSummary()).toEqual(original);
});

test('startup consumes the restore warning once and rejects native failures', async () => {
  const message =
    'Could not reopen the last workspace: folder unavailable\nOpened /tmp/data/workspace instead.';
  let warning: string | null = message;
  const alerts: string[] = [];
  const modules = createMockTypedModules();
  const dirs: (string | null | undefined)[] = [];
  modules.Workspace.init = (dataDir, configDir) => {
    dirs.push(dataDir, configDir);
  };
  modules.Workspace.takeRestoreWarning = () => {
    const result = warning;
    warning = null;
    return result;
  };
  modules.Dashboard.read = () => {
    throw Error('read failed');
  };
  modules.FX.syncLatestRates = async () => {
    throw Error('sync failed');
  };
  const api = createNativeLedgerClient({
    modules,
    dataDir: '/tmp/data',
    showAlert: async (_, message) => {
      alerts.push(message);
    },
  });
  expect(dirs).toEqual(['/tmp/data', '/tmp/data']);
  await api.getWorkspaceSummary();
  await api.getWorkspaceSummary();
  expect(alerts).toEqual([message]);
  await expect(api.readDashboard()).rejects.toThrow('read failed');
  await expect(api.syncLatestFxRates()).rejects.toThrow('sync failed');
});

test('one subscription receives all three event payloads and detaches exactly once', async () => {
  const modules = createMockTypedModules();
  const removed: number[] = [];
  const events: unknown[] = [];
  const unsubscribe = modules.Workspace.unsubscribe;
  modules.Workspace.unsubscribe = (id) => {
    removed.push(id);
    unsubscribe(id);
  };
  const api = createNativeLedgerClient({ modules });
  const off = await api.subscribeEvents({
    onValidityChanged: (status) => events.push(status.isValid),
    onSnapshotPublished: (event) => events.push(event.snapshotVersion),
    onGitBackupStatusChanged: (status) => events.push(status.phase),
  });
  const summary = await api.reloadWorkspace();
  const git = await api.initGitBackup();
  expect(events).toEqual([true, summary.snapshotVersion, git.phase]);
  off();
  off();
  await api.reloadWorkspace();
  expect(removed).toEqual([1]);
  expect(events.length).toBe(3);
});

test('workspace changes discard stale Git results, drafts and previous subscriptions', async () => {
  const modules = createMockTypedModules();
  const removed: number[] = [];
  const { pending: delayed, release } = gate<GitBackupStatus>();
  const getStatus = modules.GitBackup.getStatus;
  const oldStatus = await getStatus();
  let defer = false;
  modules.GitBackup.getStatus = () => (defer ? delayed : getStatus());
  const unsubscribe = modules.Workspace.unsubscribe;
  modules.Workspace.unsubscribe = (id) => {
    removed.push(id);
    unsubscribe(id);
  };
  const api = createNativeLedgerClient({ modules, pickFolder: async () => '/tmp/second' });
  const store = testStore(api);
  await store.init();
  await store.reload();
  expect(store.summary?.snapshotVersion).toBe(2);
  store.activeDraftDate = '2026-01-10';
  store.isDraftDirty = true;
  await store.navigate('accounts');
  await store.navigate('dashboard');
  store.overlay = 'palette';
  store.accountPaths = { Assets: 'Assets:Cash' };
  store.registerViewPref = 'days';
  store.theme = 'dark';
  defer = true;
  const previous = store.refreshGitBackupStatus();
  defer = false;
  await store.switchWorkspace();
  release({ ...oldStatus, statusVersion: 99, mutationsLocked: true });
  await previous;
  expect(store.summary?.workspacePath).toBe('/tmp/second');
  expect(store.summary?.snapshotVersion).toBe(1);
  expect(store.isMutationsLocked).toBe(false);
  expect(store.activeDraftDate).toBe(null);
  expect(store.isDraftDirty).toBe(false);
  expect(store.overlay).toBe(null);
  await store.goBack();
  expect(store.pages.routes().map((route) => route.page)).toEqual(['dashboard']);
  expect(store.accountPaths).toEqual({});
  expect(store.registerViewPref).toBe('days');
  expect(store.theme).toBe('dark');
  expect(removed).toEqual([1]);
  await api.initGitBackup();
  expect(store.gitBackup?.repoInitialized).toBe(true);
  store.destroy();
  expect(removed).toEqual([1, 2]);
});

test('the higher-version A page arrives after the first B page', async () => {
  const api = createNativeLedgerClient({
    modules: createMockTypedModules(),
    pickFolder: async () => '/tmp/second',
  });
  const store = testStore(api);
  const { hold, release } = gate();
  try {
    await store.init();
    await store.reload();
    expect(store.summary?.snapshotVersion).toBe(2);
    // Delay delivery after the mock has read A. The native sync export stays synchronous.
    const read = api.queryRegister.bind(api);
    api.queryRegister = async (request) => {
      const page = await hold(read(request));
      expect(page.snapshotVersion).toBe(2);
      return page;
    };
    const previous = store.reloadRegisterFromStart();
    api.queryRegister = read;
    await store.switchWorkspace();
    expect(store.summary?.workspacePath).toBe('/tmp/second');
    expect(await store.reloadRegisterFromStart()).toBe(true);
    const rows = store.registerRows;
    expect(rows.size).toBeGreaterThan(0);
    expect(store.registerLoadedVersion).toBe(1);
    release();
    expect(await previous).toBe(false);
    expect(store.registerRows).toBe(rows);
    expect(store.registerLoadedVersion).toBe(1);
  } finally {
    release();
  }
});

test('page and window agree and the archive query loads only the index', async () => {
  const modules = createMockTypedModules();
  const read = modules.Register.readWindow;
  const limits: number[] = [];
  modules.Register.readWindow = (req) => {
    limits.push(req.limit);
    return read(req);
  };
  const api = createNativeLedgerClient({ modules });
  const req = { filter, offset: 0, limit: 10, sortDirection: 'asc' as const };
  const page = await api.queryRegister(req);
  const { readRegisterWindow } = api;
  const window = await readRegisterWindow({ ...req, includeArchiveIndex: true });
  expect(page.rows.length).toBeGreaterThan(0);
  expect(window.rows).toEqual(page.rows);
  const index = await readRegisterWindow({ ...req, limit: 0, includeArchiveIndex: true });
  expect(index.rows).toEqual([]);
  expect(index.archiveIndex).toEqual(window.archiveIndex);
  expect(limits).toEqual([10, 0]);
  await expect(api.readRegisterWindow({ ...req, limit: 601 })).rejects.toThrow();
});

test('typed callbacks deliver same-version health changes and discard queued events after detach', async () => {
  const modules = createMockTypedModules();
  let emit!: (event: WorkspaceAppEvent) => void;
  modules.Workspace.subscribe = (listener) => {
    emit = listener;
    return 9;
  };
  const api = createNativeLedgerClient({ modules });
  const snapshotVersion = await api.getWorkspaceSnapshotVersion();
  const health = await api.getWorkspaceHealth();
  const status = await api.getGitBackupStatus();
  const received: (boolean | number | string)[] = [];
  const off = await api.subscribeEvents({
    onSnapshotPublished: (e) => received.push(e.snapshotVersion),
    onValidityChanged: (e) => received.push(e.isValid),
    onGitBackupStatusChanged: (e) => received.push(e.phase),
  });
  emit({ type: 'snapshotPublished', payload: { snapshotVersion } });
  emit({ type: 'validityChanged', payload: { ...health, isValid: false, mutationsLocked: true } });
  emit({ type: 'validityChanged', payload: health });
  expect(await api.getWorkspaceSnapshotVersion()).toBe(snapshotVersion);
  emit({ type: 'gitBackupStatusChanged', payload: status });
  off();
  emit({ type: 'validityChanged', payload: health });
  expect(received).toEqual([snapshotVersion, false, true, status.phase]);
});

test('typed assertion and project writes use the supplied version, including the close preview', async () => {
  const modules = createMockTypedModules();
  const api = createNativeLedgerClient({ modules });
  const name = 'Test version';
  const project = { name, status: 'active' as const };
  const cap = { project: name, currency: 'CNY', target: '120' };
  const close = { name, closeDate: '2026-05-20', status: 'completed' as const };
  const old = await api.getWorkspaceSnapshotVersion();
  await api.upsertProject(project, old);
  const preview = await api.readPreviewCloseProject(close);
  expect(preview.data).toEqual(modules.Projects.previewClose({ name, closeDate: close.closeDate }));
  expect(preview.snapshotVersion).toBe(await api.getWorkspaceSnapshotVersion());
  await api.upsertProjectBudgetCap(cap, preview.snapshotVersion);
  const assertion = { account: 'Assets:Cash', date: '2026-05-20', currency: 'CNY', amount: '0' };
  await expectStale(api.createBalanceAssertion(assertion, old));
  await expectStale(api.deleteBalanceAssertion(1, old));
  await expectStale(api.upsertProject(project, old));
  await expectStale(api.upsertProjectWithCaps({ project, caps: [] }, old));
  await expectStale(api.upsertProjectBudgetCap(cap, old));
  await expectStale(api.deleteProjectBudgetCap(name, 'CNY', old));
  await expectStale(api.closeProject(close, preview.snapshotVersion));
});

test('composite reads select only the requested data and preserve its version', async () => {
  const modules = createMockTypedModules();
  const api = createNativeLedgerClient({ modules });
  const asOfDate = '2026-05-20';
  const version = await api.getWorkspaceSnapshotVersion();
  const dashboard = await api.readDashboard({ asOfDate, filter, includeAccountTree: true });
  const catalog = await api.readCatalog({
    asOfDate,
    filter,
    includeFilterOptions: true,
    includeAutocompleteCatalog: true,
  });
  expect(modules.Dashboard.read({ asOfDate, filter }).overview).toEqual(dashboard.overview);
  expect(
    modules.Dashboard.read({ asOfDate, filter, includeAccountTree: true }).accountTree,
  ).toEqual(dashboard.accountTree);
  expect(modules.Catalog.read({ includeAutocompleteCatalog: true }).autocompleteCatalog).toEqual(
    catalog.autocompleteCatalog,
  );
  expect(
    modules.Catalog.read({ filter, asOfDate, includeFilterOptions: true }).filterOptions,
  ).toEqual(catalog.filterOptions);
  expect((await api.readDashboard({ asOfDate })).accountTree).toBe(undefined);
  const params = { asOfDate, currency: 'USD' };
  const rates = await api.readFxHistory(params);
  expect(rates.data).toEqual(modules.Analytics.readFxHistory(params).data);
  await api.reloadWorkspace();
  expect(await api.getWorkspaceSnapshotVersion()).toBeGreaterThan(version);
  for (const result of [dashboard, catalog, rates]) expect(result.snapshotVersion).toBe(version);
});
