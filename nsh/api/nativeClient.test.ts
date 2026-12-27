import { expect, test } from 'nsh/test';
import { LedgerStore } from '../ledgerStore';
import { createMockTypedModules } from '../testing/mockBridge';
import type { GitBackupStatus, WorkspaceAppEvent } from './bridge';
import { createNativeLedgerClient } from './nativeClient';
import { EMPTY_REGISTER_FILTER as filter, type LedgerApi } from './types';

test('each of the 51 client operations calls its typed method once and propagates failure', async () => {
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

  const routes = {
    getWorkspaceSummary: [Workspace.getSummary, () => api.getWorkspaceSummary()],
    getOverview: [Dashboard.read, () => api.getOverview()],
    getAccountTree: [Dashboard.read, () => api.getAccountTree()],
    getCashflowAnalytics: [Analytics.readCashflow, () => api.getCashflowAnalytics()],
    getHierarchyBreakdown: [
      Analytics.readHierarchy,
      () => api.getHierarchyBreakdown({ rootType: 'assets' }),
    ],
    getNetWorthAnalytics: [
      Analytics.readNetWorth,
      () => api.getNetWorthAnalytics({ groupBy: 'owner' }),
    ],
    getActivityAnalytics: [
      Analytics.readActivity,
      () => api.getActivityAnalytics({ dimension: 'tag' }),
    ],
    getFxHistory: [Analytics.readFxHistory, () => api.getFxHistory({ currency: 'USD' })],
    queryRegister: [
      Register.queryRegister,
      () => api.queryRegister({ filter, sortDirection: 'asc', limit: 20, offset: 0 }),
    ],
    getRegisterArchiveIndex: [
      Register.readWindow,
      () => api.getRegisterArchiveIndex({ filter, sortDirection: 'asc' }),
    ],
    getRegisterFilterOptions: [Catalog.read, () => api.getRegisterFilterOptions(filter, date)],
    getAutocompleteCatalog: [Catalog.read, () => api.getAutocompleteCatalog()],
    upsertTransaction: [
      Transactions.upsert,
      () =>
        api.upsertTransaction(
          {
            id: null,
            date,
            kind: 'standard',
            status: 'pending',
            project: null,
            tags: [],
            memo: '',
            postings: [],
          },
          2,
        ),
    ],
    createTransactionsBatch: [
      Transactions.createBatch,
      () => api.createTransactionsBatch({ transactions: [] }, 2),
    ],
    deleteTransaction: [Transactions.delete, () => api.deleteTransaction(1, 2)],
    createBalanceAssertion: [
      Transactions.createBalanceAssertion,
      () =>
        api.createBalanceAssertion({ date, account: 'Assets:Cash', amount: '1', currency: 'USD' }),
    ],
    deleteBalanceAssertion: [
      Transactions.deleteBalanceAssertion,
      () => api.deleteBalanceAssertion(1),
    ],
    undoLastAction: [History.undo, () => api.undoLastAction()],
    redoLastAction: [History.redo, () => api.redoLastAction()],
    reloadWorkspace: [Workspace.reload, () => api.reloadWorkspace()],
    switchWorkspace: [Workspace.switchOutcome, () => api.switchWorkspace()],
    autoBalancePostings: [
      Transactions.autoBalancePostings,
      () => api.autoBalancePostings({ postings: [], targetIndex: 0, kind: 'standard' }),
    ],
    syncLatestFxRates: [FX.syncLatestRates, () => api.syncLatestFxRates()],
    getGitBackupStatus: [GitBackup.getStatus, () => api.getGitBackupStatus()],
    initGitBackup: [GitBackup.init, () => api.initGitBackup()],
    updateGitBackupSettings: [
      GitBackup.updateSettings,
      () =>
        api.updateGitBackupSettings({
          enabled: true,
          autoCommitDebounceSeconds: 10,
          autoSyncIntervalMinutes: 30,
        }),
    ],
    syncGitBackupNow: [GitBackup.syncNow, () => api.syncGitBackupNow()],
    resolveGitConflict: [GitBackup.resolveConflict, () => api.resolveGitConflict('merge')],
    openWorkspaceInTerminal: [Workspace.openInTerminal, () => api.openWorkspaceInTerminal()],
    openWorkspaceInFolder: [Workspace.openInFolder, () => api.openWorkspaceInFolder()],
    getBudgetCashFlow: [Budgets.getCashFlow, () => api.getBudgetCashFlow(cash)],
    getBudgetCashActivity: [
      Budgets.getCashActivity,
      () => api.getBudgetCashActivity({ ...cash, currency: 'USD', offset: 0, limit: 20 }),
    ],
    getBudgetResolutionItems: [
      Budgets.getResolutionItems,
      () => api.getBudgetResolutionItems({ asOfDate: date }),
    ],
    previewBudgetResolution: [
      Budgets.previewResolution,
      () => api.previewBudgetResolution(resolution),
    ],
    applyBudgetResolution: [Budgets.applyResolution, () => api.applyBudgetResolution(resolution)],
    previewBudgetImpact: [
      Budgets.previewImpact,
      () =>
        api.previewBudgetImpact({ ...resolution, kind: 'startDate', payload: { startDate: date } }),
    ],
    getBudgetOverview: [Budgets.readOverview, () => api.getBudgetOverview()],
    getBudgetAllocations: [Budgets.getAllocations, () => api.getBudgetAllocations()],
    upsertProject: [Projects.upsert, () => api.upsertProject(project)],
    upsertProjectWithCaps: [
      Projects.upsertWithCaps,
      () => api.upsertProjectWithCaps({ project, caps: [] }),
    ],
    previewCloseProject: [
      Projects.previewClose,
      () => api.previewCloseProject({ name: 'Trip', closeDate: date }),
    ],
    closeProject: [
      Projects.close,
      () => api.closeProject({ name: 'Trip', closeDate: date, status: 'completed' }, 2),
    ],
    setAccountsOnBudget: [
      Budgets.setAccountsOnBudget,
      () => api.setAccountsOnBudget([], undefined, 2),
    ],
    setBudgetStartDate: [Budgets.setStartDate, () => api.setBudgetStartDate(null, 2)],
    upsertBudgetEnvelope: [
      Budgets.upsertEnvelope,
      () =>
        api.upsertBudgetEnvelope(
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
        ),
    ],
    deleteBudgetEnvelope: [Budgets.deleteEnvelope, () => api.deleteBudgetEnvelope(1, 2)],
    upsertProjectBudgetCap: [
      Projects.upsertBudgetCap,
      () => api.upsertProjectBudgetCap({ project: 'Trip', currency: 'USD', target: '100' }),
    ],
    deleteProjectBudgetCap: [
      Projects.deleteBudgetCap,
      () => api.deleteProjectBudgetCap('Trip', 'USD'),
    ],
    upsertBudgetAllocation: [
      Budgets.upsertAllocation,
      () => api.upsertBudgetAllocation(allocation, 2),
    ],
    deleteBudgetAllocation: [Budgets.deleteAllocation, () => api.deleteBudgetAllocation(1, 2)],
    createBudgetAllocationsBatch: [
      Budgets.createAllocationsBatch,
      () => api.createBudgetAllocationsBatch({ allocations: [allocation] }, 2),
    ],
  } satisfies Record<Exclude<keyof LedgerApi, 'subscribeEvents'>, [Method, () => Promise<unknown>]>;
  expect(Object.keys(routes)).toHaveLength(51);
  for (const [method, invoke] of Object.values(routes)) {
    await expect(invoke()).rejects.toThrow('native failure');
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
  expect(await api.switchWorkspace()).toBe(false);
  choice = first;
  expect(await api.switchWorkspaceOutcome()).toBe('same_root');
  expect(await api.switchWorkspace()).toBe(false);
  choice = '/tmp/second';
  expect(await api.switchWorkspaceOutcome()).toBe('switched');
  choice = first;
  expect(await api.switchWorkspace()).toBe(true);
  choice = ' ';
  await expect(api.switchWorkspaceOutcome()).rejects.toThrow('workspace path cannot be empty');
  await expect(api.switchWorkspace()).rejects.toThrow('workspace path cannot be empty');
  expect(paths).toEqual([null, null, first, first, '/tmp/second', first, ' ', ' ']);
});

test('both factory signatures initialize the supplied session and keep it isolated', async () => {
  const first = createNativeLedgerClient({ modules: createMockTypedModules() });
  const second = createNativeLedgerClient(undefined, { modules: createMockTypedModules() });
  const original = await second.getWorkspaceSummary();
  first.openAt('/tmp/another');
  expect((await first.getWorkspaceSummary()).workspacePath).toBe('/tmp/another');
  expect(await second.getWorkspaceSummary()).toEqual(original);
  first.reset();
  expect(await second.getWorkspaceSummary()).toEqual(original);
});

test('startup consumes the restore warning once and rejects native failures', async () => {
  let warning: string | null =
    'Could not reopen the last workspace: folder unavailable\nOpened /tmp/data/workspace instead.';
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
  expect(alerts).toEqual([
    'Could not reopen the last workspace: folder unavailable\nOpened /tmp/data/workspace instead.',
  ]);
  await expect(api.getOverview()).rejects.toThrow('read failed');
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
  let release!: (result: GitBackupStatus) => void;
  const delayed = new Promise<GitBackupStatus>((resolve) => {
    release = resolve;
  });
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
  const store = new LedgerStore(api);
  await store.init();
  await store.reload();
  expect(store.summary?.snapshotVersion).toBe(2);
  store.activeDraftDate = '2026-01-10';
  store.isDraftDirty = true;
  store.commandPaletteOpen = true;
  store.accountTreeSearch = 'Cash';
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
  expect(store.commandPaletteOpen).toBe(false);
  expect(store.accountTreeSearch).toBe('');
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
  const store = new LedgerStore(api);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await store.init();
    await store.reload();
    expect(store.summary?.snapshotVersion).toBe(2);
    // Delay delivery after the mock has read A. The native sync export stays synchronous.
    const read = api.queryRegister.bind(api);
    api.queryRegister = async (request) => {
      const page = await read(request);
      expect(page.snapshotVersion).toBe(2);
      await delayed;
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
    store.destroy();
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
  expect(await api.getRegisterArchiveIndex({ filter, sortDirection: 'asc' })).toEqual(
    window.archiveIndex,
  );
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
  const api = createNativeLedgerClient(undefined, { modules });
  const name = 'Test version';
  const project = { name, status: 'active' as const };
  const cap = { project: name, currency: 'CNY', target: '120' };
  const close = { name, closeDate: '2026-05-20', status: 'completed' as const };
  const old = await api.getWorkspaceSnapshotVersion();
  await api.upsertProject(project, old);
  const preview = await api.readPreviewCloseProject(close);
  expect(preview.data).toEqual(await api.previewCloseProject(close));
  expect(preview.snapshotVersion).toBe(await api.getWorkspaceSnapshotVersion());
  await api.upsertProjectBudgetCap(cap, preview.snapshotVersion);
  const assertion = { account: 'Assets:Cash', date: '2026-05-20', currency: 'CNY', amount: '0' };
  await expect(api.createBalanceAssertion(assertion, old)).rejects.toThrow('STALE_SNAPSHOT');
  await expect(api.deleteBalanceAssertion(1, old)).rejects.toThrow('STALE_SNAPSHOT');
  await expect(api.upsertProject(project, old)).rejects.toThrow('STALE_SNAPSHOT');
  await expect(api.upsertProjectWithCaps({ project, caps: [] }, old)).rejects.toThrow(
    'STALE_SNAPSHOT',
  );
  await expect(api.upsertProjectBudgetCap(cap, old)).rejects.toThrow('STALE_SNAPSHOT');
  await expect(api.deleteProjectBudgetCap(name, 'CNY', old)).rejects.toThrow('STALE_SNAPSHOT');
  await expect(api.closeProject(close, preview.snapshotVersion)).rejects.toThrow('STALE_SNAPSHOT');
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
  expect(await api.getOverview({ asOfDate, filter })).toEqual(dashboard.overview);
  expect(await api.getAccountTree({ asOfDate, filter })).toEqual(dashboard.accountTree);
  expect(await api.getAutocompleteCatalog()).toEqual(catalog.autocompleteCatalog);
  expect(await api.getRegisterFilterOptions(filter, asOfDate)).toEqual(catalog.filterOptions);
  expect((await api.readDashboard({ asOfDate })).accountTree).toBe(undefined);
  const params = { asOfDate, currency: 'USD' };
  const rates = await api.readFxHistoryVersioned(params);
  expect(rates.data).toEqual(await api.getFxHistory(params));
  await api.reloadWorkspace();
  expect(await api.getWorkspaceSnapshotVersion()).toBeGreaterThan(version);
  for (const result of [dashboard, catalog, rates]) expect(result.snapshotVersion).toBe(version);
});
