import { expect, test } from 'nsh/test';
import { LedgerStore } from '../ledgerStore';
import {
  createMockTypedModules,
  createMockNativeBridge,
  mockRegisterModule,
} from '../testing/mockBridge';
import {
  Analytics,
  Budgets,
  GitBackup,
  Projects,
  Transactions,
  Workspace,
  type WorkspaceAppEvent,
} from './bridge';
import { createNativeLedgerClient } from './nativeClient';
import { EMPTY_REGISTER_FILTER as filter } from './types';

test('native commands use the Rust dispatch paths and camelCase argument keys', async () => {
  const calls: string[] = [];
  function capture(kind: string, command: string, json: string) {
    calls.push([kind, command, ...Object.keys(JSON.parse(json)).sort()].join(' '));
    return 'null';
  }
  const api = createNativeLedgerClient(
    {
      ...createMockNativeBridge(),
      callSync: (cmd, json) => capture('sync', cmd, json),
      callAsync: async (cmd, json) => capture('async', cmd, json),
      switchWorkspaceOutcome: undefined,
      async switchWorkspace(path) {
        calls.push('switch ' + path);
        return true;
      },
    },
    { useLegacyRegisterRead: true, pickFolder: async () => '/tmp/ledger' },
  );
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

  await api.getWorkspaceSummary();
  await api.getOverview();
  await api.getAccountTree();
  await api.getCashflowAnalytics();
  await api.getHierarchyBreakdown({ rootType: 'assets' });
  await api.getNetWorthAnalytics({ groupBy: 'owner' });
  await api.getActivityAnalytics({ dimension: 'tag' });
  await api.getFxHistory({ currency: 'USD' });
  await api.queryRegister({ filter, sortDirection: 'asc', limit: 20, offset: 0 });
  await api.getRegisterArchiveIndex({ filter, sortDirection: 'asc' });
  await api.getRegisterFilterOptions(filter, date);
  await api.getAutocompleteCatalog();
  await api.upsertTransaction(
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
  );
  await api.createTransactionsBatch({ transactions: [] }, 2);
  await api.deleteTransaction(1, 2);
  await api.createBalanceAssertion({ date, account: 'Assets:Cash', amount: '1', currency: 'USD' });
  await api.deleteBalanceAssertion(1);
  await api.undoLastAction();
  await api.redoLastAction();
  await api.reloadWorkspace();
  await api.switchWorkspace();
  await api.autoBalancePostings({ postings: [], targetIndex: 0, kind: 'standard' });
  await api.syncLatestFxRates();
  await api.getGitBackupStatus();
  await api.initGitBackup();
  await api.updateGitBackupSettings({
    enabled: true,
    autoCommitDebounceSeconds: 10,
    autoSyncIntervalMinutes: 30,
  });
  await api.syncGitBackupNow();
  await api.resolveGitConflict('merge');
  await api.openWorkspaceInTerminal();
  await api.openWorkspaceInFolder();
  await api.getBudgetCashFlow(cash);
  await api.getBudgetCashActivity({ ...cash, currency: 'USD', offset: 0, limit: 20 });
  await api.getBudgetResolutionItems({ asOfDate: date });
  await api.previewBudgetResolution(resolution);
  await api.applyBudgetResolution(resolution);
  await api.previewBudgetImpact({ ...resolution, kind: 'startDate', payload: { startDate: date } });
  await api.getBudgetOverview();
  await api.getBudgetAllocations();
  await api.upsertProject(project);
  await api.upsertProjectWithCaps({ project, caps: [] });
  await api.previewCloseProject({ name: 'Trip', closeDate: date });
  await api.closeProject({ name: 'Trip', closeDate: date, status: 'completed' }, 2);
  await api.setAccountsOnBudget([], undefined, 2);
  await api.setBudgetStartDate(null, 2);
  await api.upsertBudgetEnvelope(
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
  );
  await api.deleteBudgetEnvelope(1, 2);
  await api.upsertProjectBudgetCap({ project: 'Trip', currency: 'USD', target: '100' });
  await api.deleteProjectBudgetCap('Trip', 'USD');
  await api.upsertBudgetAllocation(allocation, 2);
  await api.deleteBudgetAllocation(1, 2);
  await api.createBudgetAllocationsBatch({ allocations: [allocation] }, 2);

  expect(calls).toEqual([
    'sync get_workspace_summary locale',
    'sync get_overview asOfDate filter month rangeMonths',
    'sync get_account_tree asOfDate filter',
    'sync get_cashflow_analytics asOfDate filter rangeMonths sankeyDepth',
    'sync get_hierarchy_breakdown asOfDate filter rootType',
    'sync get_net_worth_analytics asOfDate filter groupBy rangeMonths',
    'sync get_activity_analytics asOfDate dimension filter selectedProject upcomingMonths year',
    'sync get_fx_history asOfDate currency rangeMonths',
    'sync query_register request',
    'sync get_register_archive_index request',
    'sync get_register_filter_options asOfDate filter',
    'sync get_autocomplete_catalog',
    'sync upsert_transaction expectedVersion input',
    'sync create_transactions_batch expectedVersion input',
    'sync delete_transaction expectedVersion id',
    'sync create_balance_assertion input',
    'sync delete_balance_assertion id',
    'sync undo_last_action',
    'sync redo_last_action',
    'sync reload_workspace',
    'switch /tmp/ledger',
    'sync auto_balance_postings request',
    'async sync_latest_fx_rates',
    'async get_git_backup_status',
    'async init_git_backup allowNested',
    'async update_git_backup_settings settings',
    'async sync_git_backup_now',
    'async resolve_git_conflict action',
    'sync open_workspace_in_terminal',
    'sync open_workspace_in_folder',
    'sync get_budget_cash_flow input',
    'sync get_budget_cash_activity input',
    'sync get_budget_resolution_items input',
    'sync preview_budget_resolution input',
    'sync apply_budget_resolution input',
    'sync preview_budget_impact input',
    'sync get_budget_overview asOfDate',
    'sync get_budget_allocations filter',
    'sync upsert_project input',
    'sync upsert_project_with_caps input',
    'sync preview_close_project input',
    'sync close_project expectedVersion input',
    'sync set_accounts_on_budget budgetStartDate expectedVersion updates',
    'sync set_budget_start_date expectedVersion startDate',
    'sync upsert_budget_envelope expectedVersion input',
    'sync delete_budget_envelope expectedVersion id',
    'sync upsert_project_budget_cap input',
    'sync delete_project_budget_cap currency project',
    'sync upsert_budget_allocation expectedVersion input',
    'sync delete_budget_allocation expectedVersion id',
    'sync create_budget_allocations_batch allocations description expectedVersion',
  ]);
});

test('native picker forwards null, preserves switch outcomes and rejects failures', async () => {
  const bridge = createMockNativeBridge();
  const paths: (string | null | undefined)[] = [];
  let choice: string | null | undefined = null;
  const api = createNativeLedgerClient(
    {
      ...bridge,
      async switchWorkspaceOutcome(path) {
        paths.push(path);
        return bridge.switchWorkspaceOutcome(path);
      },
      async switchWorkspace() {
        throw Error('unexpected legacy switch');
      },
    },
    { pickFolder: async () => choice },
  );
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

test('legacy bridge skips cancellation and maps one boolean switch per selection', async () => {
  const paths: string[] = [];
  let choice: string | null = null;
  const api = createNativeLedgerClient(
    {
      ...createMockNativeBridge(),
      switchWorkspaceOutcome: undefined,
      async switchWorkspace(path) {
        paths.push(path);
        return path === '/tmp/new';
      },
    },
    { pickFolder: async () => choice },
  );
  expect(await api.switchWorkspaceOutcome()).toBe('cancelled');
  expect(await api.switchWorkspace()).toBe(false);
  choice = '/tmp/current';
  expect(await api.switchWorkspaceOutcome()).toBe('same_root');
  expect(await api.switchWorkspace()).toBe(false);
  choice = '/tmp/new';
  expect(await api.switchWorkspaceOutcome()).toBe('switched');
  expect(await api.switchWorkspace()).toBe(true);
  expect(paths).toEqual(['/tmp/current', '/tmp/current', '/tmp/new', '/tmp/new']);
});

test('startup consumes the restore warning once and rejects native failures', async () => {
  let warning: string | null =
    'Could not reopen the last workspace: folder unavailable\nOpened /tmp/data/workspace instead.';
  const alerts: string[] = [];
  const bridge = createMockNativeBridge();
  const api = createNativeLedgerClient(
    {
      ...bridge,
      init(dataDir, configDir) {
        expect([dataDir, configDir]).toEqual(['/tmp/data', '/tmp/data']);
      },
      takeRestoreWarning() {
        const result = warning;
        warning = null;
        return result;
      },
      callSync(cmd, args) {
        if (cmd === 'get_overview') throw Error('read failed');
        return bridge.callSync(cmd, args);
      },
      async callAsync() {
        throw Error('sync failed');
      },
    },
    {
      dataDir: '/tmp/data',
      showAlert: async (_, message) => {
        alerts.push(message);
      },
    },
  );
  await api.getWorkspaceSummary();
  await api.getWorkspaceSummary();
  expect(alerts).toEqual([
    'Could not reopen the last workspace: folder unavailable\nOpened /tmp/data/workspace instead.',
  ]);
  await expect(api.getOverview()).rejects.toThrow('read failed');
  await expect(api.syncLatestFxRates()).rejects.toThrow('sync failed');
});

test('one subscription receives all three event payloads and detaches exactly once', async () => {
  const bridge = createMockNativeBridge();
  const removed: number[] = [];
  const events: unknown[] = [];
  const api = createNativeLedgerClient({
    ...bridge,
    unsubscribe(id) {
      removed.push(id);
      bridge.unsubscribe(id);
    },
  });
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
  const bridge = createMockNativeBridge();
  const removed: number[] = [];
  let release!: (result: string) => void;
  const delayed = new Promise<string>((resolve) => {
    release = resolve;
  });
  let defer = false;
  const api = createNativeLedgerClient(
    {
      ...bridge,
      callAsync(command, json) {
        return defer && command === 'get_git_backup_status'
          ? delayed
          : bridge.callAsync(command, json);
      },
      unsubscribe(id) {
        removed.push(id);
        bridge.unsubscribe(id);
      },
    },
    { register: mockRegisterModule(bridge), pickFolder: async () => '/tmp/second' },
  );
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
  release(JSON.stringify({ ...store.gitBackup, statusVersion: 99, mutationsLocked: true }));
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

test('mock bridge delivers the higher-version A page after the first B page', async () => {
  const bridge = createMockNativeBridge();
  const api = createNativeLedgerClient(bridge, {
    register: mockRegisterModule(bridge),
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

test('typed register reads bypass dispatch and only an explicit page fallback uses JSON', async () => {
  const bridge = createMockNativeBridge();
  const register = mockRegisterModule(bridge);
  let calls = 0;
  const guarded = {
    ...bridge,
    callSync(cmd: string, args: string) {
      if (cmd === 'query_register') {
        calls++;
        throw Error('legacy page disabled');
      }
      return bridge.callSync(cmd, args);
    },
  };
  const req = { filter, offset: 0, limit: 10, sortDirection: 'asc' as const };
  const api = createNativeLedgerClient(guarded, { register });
  const page = await api.queryRegister(req);
  expect(page.rows.length).toBeGreaterThan(0);
  expect((await api.readRegisterWindow!(req)).rows).toEqual(page.rows);
  await expect(api.readRegisterWindow!({ ...req, limit: 601 })).rejects.toThrow();
  expect(calls).toBe(0);
  const legacy = createNativeLedgerClient(guarded, { register, useLegacyRegisterRead: true });
  await expect(legacy.queryRegister(req)).rejects.toThrow('legacy page disabled');
  expect((await legacy.readRegisterWindow!(req)).rows).toEqual(page.rows);
  expect(calls).toBe(1);
  const fallback = createNativeLedgerClient(bridge, { useLegacyRegisterRead: true });
  expect((await fallback.queryRegister(req)).totalCount).toBe(page.totalCount);
});

test('module overrides route reads, writes, background operations and typed events without legacy calls', async () => {
  const fixture = createNativeLedgerClient(createMockNativeBridge());
  const snapshotVersion = 42;
  const health = {
    isValid: true,
    usingLkg: false,
    mutationsLocked: false,
    syncConflictFiles: [],
    diagnostics: [],
  };
  const summary = {
    ...(await fixture.getWorkspaceSummary()),
    hasAutoAllocateRules: false,
    health,
    snapshotVersion,
  };
  const overview = {
    ...(await fixture.getOverview()),
    savingsRatePctExact: '5.0',
    monthlySeries: [],
  };
  const status = await fixture.getGitBackupStatus();
  const history = { applied: true, conflictReason: null, summary };
  const unsupported = (): never => {
    throw Error('Legacy module disabled');
  };
  const lifecycle: string[] = [];
  let emit!: (event: WorkspaceAppEvent) => void;
  const api = createNativeLedgerClient(
    {
      ...createMockNativeBridge(),
      callSync: unsupported,
      callAsync: unsupported,
      subscribe: unsupported,
      unsubscribe: unsupported,
      init: unsupported,
      takeRestoreWarning: unsupported,
      switchWorkspaceOutcome: unsupported,
      switchWorkspace: unsupported,
    },
    {
      pickFolder: async () => null,
      modules: {
        Workspace: {
          ...Workspace,
          init() {
            lifecycle.push('init');
          },
          openAt(root) {
            lifecycle.push(root);
          },
          reset() {
            lifecycle.push('reset');
          },
          getSummary: () => summary,
          getHealth: () => health,
          getWritable: () => true,
          getSnapshotVersion: () => snapshotVersion,
          takeRestoreWarning: () => null,
          reload: () => summary,
          switchOutcome: async (path) => (path === null ? 'cancelled' : 'switched'),
          subscribe(fn) {
            emit = fn;
            return 9;
          },
          unsubscribe(id) {
            lifecycle.push('off ' + id);
          },
        },
        Dashboard: { read: () => ({ snapshotVersion, overview, accountTree: [] }) },
        Catalog: { read: () => ({ snapshotVersion }) },
        Analytics: {
          ...Analytics,
          readFxHistory: (req) => ({
            snapshotVersion,
            data: {
              baseCurrency: req.currency,
              displayCurrency: 'CNY',
              asOfDate: '2026-05-20',
              points: [],
              latestRate: null,
              latestDate: null,
              minRate: null,
              maxRate: null,
              changePct: null,
            },
          }),
        },
        Transactions: { ...Transactions, autoBalancePostings: () => ({ kind: 'noop' }) },
        History: { undo: () => history, redo: () => history },
        Budgets: { ...Budgets, getAllocations: () => [] },
        Projects: { ...Projects, previewClose: () => [] },
        FX: {
          syncLatestRates: async () => ({
            date: '2026-05-20',
            displayCurrency: 'CNY',
            priceFile: 'fx.toml',
            provider: null,
            syncedCount: 0,
            missingCurrencies: [],
            rates: [],
            snapshotVersion,
            summary,
          }),
        },
        GitBackup: { ...GitBackup, getStatus: async () => status },
        Register: mockRegisterModule(),
      },
    },
  );
  api.init();
  api.openAt('/tmp/mock');
  expect(await api.getWorkspaceSummary()).toEqual(summary);
  expect(await api.getWorkspaceHealth()).toEqual(health);
  expect(await api.getWorkspaceWritable()).toBe(true);
  expect(await api.reloadWorkspace()).toEqual(summary);
  expect(await api.switchWorkspaceOutcome()).toBe('cancelled');
  expect((await api.readDashboard()).snapshotVersion).toBe(snapshotVersion);
  expect(await api.getOverview()).toEqual(overview);
  expect((await api.readCatalog()).snapshotVersion).toBe(snapshotVersion);
  expect((await api.getFxHistory({ currency: 'USD' })).baseCurrency).toBe('USD');
  expect(await api.autoBalancePostings({ postings: [], targetIndex: 0, kind: 'standard' })).toEqual(
    { kind: 'noop' },
  );
  expect(await api.undoLastAction()).toEqual(history);
  expect(await api.redoLastAction()).toEqual(history);
  expect(await api.getBudgetAllocations()).toEqual([]);
  expect(await api.previewCloseProject({ name: 'Trip', closeDate: '2026-05-20' })).toEqual([]);
  expect((await api.syncLatestFxRates()).summary).toEqual(summary);
  expect(await api.getGitBackupStatus()).toEqual(status);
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
  off();
  emit({ type: 'validityChanged', payload: health });
  api.reset();
  expect(received).toEqual([snapshotVersion, false, true, status.phase]);
  expect(lifecycle).toEqual(['init', '/tmp/mock', 'off 9', 'reset']);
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
