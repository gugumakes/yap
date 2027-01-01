import { countSummaryReads } from './stores';
import { counted, gate } from './fixture';
import { signal } from 'nsh';
import { expect, test } from 'nsh/test';
import type { LedgerApi } from '../api/nativeClient';
import { createSession as createBudgetSession, type BudgetHost } from '../budgets/session';
import { testStore, createMockLedgerApi, createMockTypedModules } from './mockBridge';

test('dashboard, catalog, analytics and budget reject a different response snapshot', async () => {
  const api = createMockLedgerApi();
  const store = testStore(api);
  await store.init();
  const overview = store.overview;
  const catalog = store.catalog;
  const read = api.readDashboard!.bind(api);
  const catalogRead = api.readCatalog!.bind(api);
  api.readDashboard = async (req) => ({ ...(await read(req)), snapshotVersion: 99999 });
  api.readCatalog = async (req) => ({ ...(await catalogRead(req)), snapshotVersion: 99999 });
  await expect(store.refreshAll()).rejects.toThrow('STALE_SNAPSHOT');
  expect(store.overview).toBe(overview);
  expect(store.catalog).toBe(catalog);
  const cashflow = api.readCashflow!.bind(api);
  api.readCashflow = async (req) => ({
    ...(await cashflow(req)),
    snapshotVersion: 99999,
  });
  await store.navigate('analytics');
  expect(store.analyticsError).toContain('STALE_SNAPSHOT');
  expect(store.cashflowAnalytics).toBe(null);
  const budget = api.getBudgetOverview.bind(api);
  api.getBudgetOverview = async (req) => ({ ...(await budget(req)), snapshotVersion: 99999 });
  const budgets = createBudgetSession(store);
  const stopBudgets = budgets.connect();
  try {
    await store.navigate('budgets');
    expect(budgets.error()).toContain('STALE_SNAPSHOT');
    expect(budgets.overview()).toBe(null);
  } finally {
    stopBudgets();
  }
  api.readCashflow = cashflow;
  await store.navigate('analytics');
  expect(!!store.cashflowAnalytics).toBe(true);
});

test('summary failure still publishes diagnostics and a late subscription is stopped once', async () => {
  const api = createMockLedgerApi();
  const store = testStore(api);
  const health = await api.getWorkspaceHealth();
  api.getWorkspaceHealth = async () => ({ ...health, mutationsLocked: true });
  api.getWorkspaceSummary = async () => {
    throw Error('invalid ledger');
  };
  await store.init();
  expect(store.isMutationsLocked).toBe(true);
  expect(store.refreshError).toContain('invalid ledger');
  let stopped = 0;
  const { pending, release } = gate<() => void>();
  api.subscribeEvents = () => pending;
  const mounting = store.init();
  store.destroy();
  store.destroy();
  release(() => {
    stopped++;
  });
  await mounting;
  expect(stopped).toBe(1);
});

function interceptEvents(api: LedgerApi) {
  const handlers: Parameters<LedgerApi['subscribeEvents']>[0] = {};
  api.subscribeEvents = async (listener) => {
    Object.assign(handlers, listener);
    return () => {};
  };
  return handlers;
}

test('duplicate events coalesce and same-version health updates without refreshing views', async () => {
  const api = createMockLedgerApi();
  const handlers = interceptEvents(api);
  const store = testStore(api);
  const summary = await api.getWorkspaceSummary();
  const reads = countSummaryReads(api);
  await store.init();
  handlers.onSnapshotPublished?.({ snapshotVersion: summary.snapshotVersion });
  handlers.onValidityChanged?.({ ...summary.health, mutationsLocked: true });
  expect(store.isMutationsLocked).toBe(true);
  expect(reads()).toBe(1);
  const event = { snapshotVersion: summary.snapshotVersion + 1 };
  handlers.onSnapshotPublished?.(event);
  handlers.onSnapshotPublished?.(event);
  expect(reads()).toBe(2);
  store.destroy();
  handlers.onValidityChanged?.({ ...summary.health, mutationsLocked: false });
  expect(store.isMutationsLocked).toBe(true);
});

async function mountedBudget() {
  const api = createMockLedgerApi();
  const readOverview = counted(api.getBudgetOverview.bind(api));
  api.getBudgetOverview = readOverview;
  const store = testStore(api);
  await store.init();
  const budgets = createBudgetSession(store);
  return { api, store, budgets, readOverview, stop: budgets.connect() };
}

function budgetTest(
  name: string,
  run: (ctx: Awaited<ReturnType<typeof mountedBudget>>) => Promise<void>,
) {
  test(name, async () => {
    const ctx = await mountedBudget();
    try {
      await run(ctx);
    } finally {
      ctx.stop();
    }
  });
}

budgetTest(
  'six checked writes forward their source version and stale form and close submit do not write',
  async ({ api, store, budgets }) => {
    await budgets.refreshOverview();
    const version = budgets.overview()!.snapshotVersion;
    const seen: (number | undefined)[] = [];
    const reject = async (_input: unknown, v?: number): Promise<never> => {
      seen.push(v);
      throw Error('test write refused');
    };
    api.createBalanceAssertion =
      api.deleteBalanceAssertion =
      api.upsertProject =
      api.upsertProjectWithCaps =
      api.upsertProjectBudgetCap =
      api.closeProject =
        reject;
    api.deleteProjectBudgetCap = (p, _c, v) => reject(p, v);
    const project = { name: 'Trip', status: 'active' as const };
    const date = '2026-11-01';
    const input = { project, caps: [] };
    const close = { name: project.name, status: 'completed' as const, closeDate: date };
    store.openNewBalanceAssertion();
    const assertion = { date, amount: '1', currency: 'USD', account: 'Assets:Bank' };
    await store.saveBalanceAssertion(assertion);
    await store.removeBalanceAssertion(1);
    await budgets.upsertProject(project);
    await budgets.upsertProjectWithCaps(input, undefined, version);
    await budgets.upsertProjectBudgetCap({ project: 'Trip', currency: 'USD', target: '25' });
    await budgets.deleteProjectBudgetCap('Trip', 'USD');
    await budgets.closeProject(close, version);
    expect(seen).toEqual(Array(7).fill(version));
    api.readPreviewCloseProject = async () => ({ data: [], snapshotVersion: version + 1 });
    await expect(budgets.previewCloseProject(close, version)).rejects.toThrow();
    store.summary = { ...store.summary!, snapshotVersion: version + 1 };
    expect(await store.saveBalanceAssertion(assertion)).toBe(false);
    expect(await budgets.closeProject(close, version)).toBe(false);
    expect(await budgets.upsertProjectWithCaps(input, undefined, version)).toBe(false);
    expect(seen.length).toBe(7);
    expect(store.activeModal.kind).toBe('balance');
  },
);

test('a delayed echo cannot repeat the dashboard or catalog reads', async () => {
  const api = createMockLedgerApi();
  const dashboard = counted(api.readDashboard);
  const catalog = counted(api.readCatalog);
  api.readDashboard = dashboard;
  api.readCatalog = catalog;
  const listener = interceptEvents(api);
  const store = testStore(api);
  const calls = countSummaryReads(api);
  await store.init();
  const snapshotVersion = store.summary!.snapshotVersion;
  const reads = [dashboard.calls, catalog.calls];
  listener.onSnapshotPublished?.({ snapshotVersion });
  expect([dashboard.calls, catalog.calls]).toEqual(reads);
  expect(calls()).toBe(1);
  expect(!!store.overview).toBe(true);
});

test('typed modules share one snapshot, reject six stale writes and publish only committed changes', async () => {
  const modules = createMockTypedModules();
  const { Workspace, Projects } = modules;
  const api = createMockLedgerApi(modules);
  const snapshots: number[] = [];
  const stop = await api.subscribeEvents({
    onSnapshotPublished: (event) => snapshots.push(event.snapshotVersion),
  });
  const before = Workspace.getSnapshotVersion();
  const project = { name: 'Typed mock project', status: 'active' as const };
  const cap = { project: project.name, currency: 'CNY', target: '10' };
  const close = { name: project.name, closeDate: '2026-12-26' };
  try {
    const saved = await api.upsertProjectWithCaps({ project, caps: [cap] }, before);
    const version = saved.snapshotVersion;
    expect(version).toBeGreaterThan(before);
    const preview = await api.readPreviewCloseProject(close);
    expect(preview).toEqual({ snapshotVersion: version, data: Projects.previewClose(close) });
    const assertion = {
      date: close.closeDate,
      amount: '1',
      currency: 'CNY',
      account: 'Assets:Bank:CMB',
    };
    const summary = Workspace.getSummary();
    for (const change of [
      () => api.createBalanceAssertion(assertion, before),
      () => api.deleteBalanceAssertion(1, before),
      () => api.upsertProject(project, before),
      () => api.upsertProjectWithCaps({ project, caps: [] }, before),
      () => api.upsertProjectBudgetCap(cap, before),
      () => api.deleteProjectBudgetCap(project.name, cap.currency, before),
    ])
      await expect(change()).rejects.toThrow('STALE_SNAPSHOT');
    expect(Workspace.getSummary()).toEqual(summary);
    expect(snapshots).toEqual([version]);
  } finally {
    stop();
  }
  Workspace.reload();
  expect(snapshots.length).toBe(1);
});

budgetTest(
  'a removed envelope stays closed on refresh and on Back to the cached overview',
  async ({ api, store, budgets }) => {
    await store.navigate('budgets');
    const snapshot = budgets.overview()!;
    budgets.details(snapshot.envelopes[0]!);
    await store.navigate('dashboard');
    const updated = { ...snapshot, envelopes: snapshot.envelopes.slice(1) };
    api.getBudgetOverview = async () => updated;
    await budgets.refreshOverview();
    expect(budgets.opened()).toBe(null);
    await store.goBack();
    expect(store.activePage).toBe('budgets');
    expect(budgets.opened()).toBe(null);
  },
);

test('budget sources cannot cross workspaces even when snapshot versions match', async () => {
  const { api, store, budgets: budgets1, stop: stop1 } = await mountedBudget();
  api.switchWorkspaceOutcome = async () => 'switched';
  await budgets1.refreshOverview();
  const source = budgets1.captureSource(budgets1.overview()!);
  budgets1.details(source.snapshot.envelopes[0]!);
  await store.switchWorkspace();
  stop1();
  const budgets2 = createBudgetSession(store);
  const stop2 = budgets2.connect();
  try {
    await budgets2.refreshOverview();
    expect(budgets2.opened()).toBe(null);
    expect(budgets2.overview()!.snapshotVersion).toBe(source.sourceVersion);
    expect(store.workspaceEpoch === source.workspaceEpoch).toBe(false);
    const writes: (number | undefined)[] = [];
    const reject = async (_: unknown, version?: number): Promise<never> => {
      writes.push(version);
      throw Error('Intercepted write');
    };
    api.deleteBudgetAllocation =
      api.deleteBudgetEnvelope =
      api.upsertBudgetEnvelope =
      api.upsertBudgetAllocation =
      api.createBudgetAllocationsBatch =
      api.setBudgetStartDate =
        reject;
    api.setAccountsOnBudget = (updates, _start, version) => reject(updates, version);
    api.upsertProject = api.upsertProjectWithCaps = api.closeProject = reject;
    const env = source.snapshot.envelopes[0]!;
    const allocation = {
      date: source.snapshot.asOfDate,
      currency: env.currency,
      amount: '1',
      fromEnvelope: null,
      memo: null,
      toEnvelope: env.id,
    };
    expect(await budgets2.deleteBudgetAllocation(1, source)).toBe(false);
    expect(await budgets2.deleteBudgetEnvelope(env.id, source)).toBe(false);
    expect(await budgets2.archiveBudgetEnvelope(env, source)).toBe(false);
    expect(await budgets2.upsertBudgetAllocation(allocation, source)).toBe(false);
    expect(await budgets2.createBudgetAllocationsBatch([allocation], source)).toBe(false);
    expect(await budgets2.setBudgetStartDate(null, source)).toBe(false);
    expect(await budgets2.setAccountsOnBudget([], source)).toBe(false);
    expect(await budgets1.deleteBudgetAllocation(1, source)).toBe(false);
    const project = { name: 'Trip', status: 'active' as const };
    expect(await budgets1.upsertProject(project)).toBe(false);
    expect(
      await budgets1.upsertProjectWithCaps({ project, caps: [] }, undefined, source.sourceVersion),
    ).toBe(false);
    expect(
      await budgets1.closeProject(
        { name: project.name, status: 'completed', closeDate: source.snapshot.asOfDate },
        source.sourceVersion,
      ),
    ).toBe(false);
    expect(writes).toEqual([]);
  } finally {
    stop2();
  }
});

budgetTest(
  'a refresh during budget impact review invalidates the second confirmation',
  async ({ api, store, budgets }) => {
    await budgets.refreshOverview();
    const snapshot = budgets.overview()!;
    const source = budgets.captureSource(snapshot);
    store.summary = { ...store.summary!, hasBudgetResolutions: true };
    const write = counted(async () => {
      throw Error('unexpected write');
    });
    api.setBudgetStartDate = write;
    api.previewBudgetImpact = async (req) => ({
      snapshotVersion: req.expectedVersion,
      asOfDate: req.asOfDate,
      before: snapshot,
      after: snapshot,
      affected: [1],
    });
    const saving = budgets.setBudgetStartDate(null, source);
    await Promise.resolve();
    expect(store.budgetImpact?.snapshotVersion).toBe(source.sourceVersion);
    store.summary = { ...store.summary, snapshotVersion: source.sourceVersion + 1 };
    budgets.overview.set({ ...snapshot, snapshotVersion: source.sourceVersion + 1 });
    store.finishBudgetImpact(true);
    expect(await saving).toBe(false);
    expect(write.calls).toBe(0);
    expect(store.toasts.at(-1)?.message).toContain('STALE_SNAPSHOT');
  },
);

budgetTest(
  'a late overview cannot replace a newer date',
  async ({ api, store, budgets, readOverview }) => {
    expect(readOverview.calls).toBe(0);
    await store.navigate('budgets');
    const late = gate();
    api.getBudgetOverview = async (req) => {
      if (req?.asOfDate === '2026-11-30') await late.pending;
      return readOverview(req);
    };
    const staleLoad = budgets.setAsOfDate('2026-11-30');
    const currentLoad = budgets.setAsOfDate('2026-10-31');
    await currentLoad;
    const settled = budgets.overview();
    expect(settled?.asOfDate).toBe('2026-10-31');
    late.release();
    await staleLoad;
    expect(budgets.overview()).toBe(settled);
    expect(budgets.asOfDate()).toBe('2026-10-31');
  },
);

test('open budget dialog blocks workspace switching until dismissed or unmounted', async () => {
  const { store, budgets, stop: stopBudgets } = await mountedBudget();
  await store.navigate('budgets');
  expect(store.canSwitchWorkspace).toBe(true);
  budgets.open({ kind: 'project' });
  expect(store.hasPageModal).toBe(true);
  expect(store.canSwitchWorkspace).toBe(false);
  budgets.dismiss();
  expect(store.hasPageModal).toBe(false);
  expect(store.canSwitchWorkspace).toBe(true);
  budgets.open({ kind: 'project' });
  expect(store.canSwitchWorkspace).toBe(false);
  stopBudgets();
  expect(store.hasPageModal).toBe(false);
  expect(store.canSwitchWorkspace).toBe(true);
});

test('budget session runs on a narrowed BudgetHost with live reactive deps and no store leak', async () => {
  const api = createMockLedgerApi();
  const refreshSeq = signal(0);
  const name = signal('Alpha');
  let modal = false;
  let boundBridge: Parameters<BudgetHost['bindBudgetPage']>[0] | null = null;
  let staleRefreshes = 0;

  const host = {
    api,
    workspaceEpoch: 1,
    get refreshSeq() {
      return refreshSeq();
    },
    busy: false,
    isMutationsLocked: false,
    activePage: 'budgets' as 'dashboard' | 'budgets',
    snapshotVersion: 1,
    switchingWorkspace: false,
    activeModal: { kind: 'none' },
    get summary() {
      return {
        snapshotVersion: 1,
        displayCurrency: 'CNY',
        hasBudgetResolutions: name() === 'Beta',
      };
    },
    get catalog() {
      const project = {
        name: name(),
        status: 'active' as const,
        usageCount: 1,
        lastUsedDate: null,
      };
      return { accounts: [], projects: [project], currencies: ['CNY'] };
    },
    overview: null,
    errMsg: (err) => (err instanceof Error ? err.message : String(err)),
    readAccountTree: async () => [],
    pushRoute() {},
    goBack: async () => {},
    bindBudgetPage(bridge) {
      boundBridge = bridge;
      return () => {
        boundBridge = null;
      };
    },
    setPageModal(_, open) {
      modal = open;
    },
    async runMutation(execute, _tone, _msg, _prefix, _describe, options) {
      try {
        await execute();
        return true;
      } catch {
        if (options?.refreshOnStale?.()) staleRefreshes++;
        return false;
      }
    },
    reviewBudgetChange: async () => {},
    drillToTransactions: async () => {},
  } satisfies BudgetHost;

  const session = createBudgetSession(host);
  const stop = session.connect();
  try {
    await boundBridge!.activate();
    expect('store' in session).toBe(false);
    expect('store' in session.deps).toBe(false);
    expect(session.deps.catalog.projects[0]?.name).toBe('Alpha');
    expect(session.deps.hasBudgetResolutions).toBe(false);

    // Updating host signals is observed live through session.deps without copying.
    name.set('Beta');
    expect(session.deps.catalog.projects[0]?.name).toBe('Beta');
    expect(session.deps.hasBudgetResolutions).toBe(true);

    // Same-version refreshSeq bump marks the session stale immediately.
    expect(session.isStale()).toBe(false);
    refreshSeq.set(1);
    expect(session.isStale()).toBe(true);

    // Stale error triggers refresh only when active on budgets.
    expect(await session.upsertProject({ name: 'Beta', status: 'active' })).toBe(false);
    expect(staleRefreshes).toBe(1);
    host.activePage = 'dashboard';
    expect(await session.upsertProject({ name: 'Beta', status: 'active' })).toBe(false);
    expect(staleRefreshes).toBe(1);

    // Open modal registers owner cleanly.
    session.open({ kind: 'project' });
    expect(modal).toBe(true);
    session.dismiss();
    expect(modal).toBe(false);
  } finally {
    stop();
  }
  expect(boundBridge).toBe(null);
});

budgetTest(
  'same-version refreshAll invalidates hidden budgets, awaits active refresh, and rejects in-flight payments',
  async ({ api, store, budgets, readOverview }) => {
    await store.navigate('budgets');
    expect(readOverview.calls).toBe(1);
    expect(budgets.isStale()).toBe(false);

    // Active same-version refreshAll bumps refreshSeq and awaits budget reload.
    const seqBefore = store.refreshSeq;
    await store.refreshAll();
    expect(store.refreshSeq).toBeGreaterThan(seqBefore);
    expect(readOverview.calls).toBe(2);
    expect(budgets.isStale()).toBe(false);

    // In-flight payment read spanning a same-version refreshAll is rejected as stale.
    const { pending: paymentGate, release: releasePayment } = gate();
    const readPayments = api.getBudgetResolutionItems.bind(api);
    api.getBudgetResolutionItems = async (req) => {
      await paymentGate;
      return readPayments(req);
    };
    const loadingPayment = budgets.budgetPayments({ asOfDate: budgets.asOfDate(), limit: 1 });
    const refreshing = store.refreshAll();
    releasePayment();
    await expect(loadingPayment).rejects.toThrow('STALE_SNAPSHOT');
    await refreshing;

    // Hidden same-version refreshAll does not request immediately, refreshes on return.
    const callsWhileActive = readOverview.calls;
    await store.navigate('dashboard');
    await store.refreshAll();
    expect(readOverview.calls).toBe(callsWhileActive);
    expect(budgets.isStale()).toBe(true);
    await store.navigate('budgets');
    expect(readOverview.calls).toBe(callsWhileActive + 1);
    expect(budgets.isStale()).toBe(false);

    // destroy() bumps refreshSeq and discards an in-flight overview response.
    const { pending: overviewGate, release: releaseOverview } = gate();
    const snapshot = budgets.overview()!;
    api.getBudgetOverview = async () => {
      await overviewGate;
      return { ...snapshot, asOfDate: '2026-10-01' };
    };
    const staleLoad = budgets.setAsOfDate('2026-10-01');
    const seqBeforeDestroy = store.refreshSeq;
    store.destroy();
    expect(store.refreshSeq).toBeGreaterThan(seqBeforeDestroy);
    releaseOverview();
    await staleLoad;
    expect(budgets.overview()).toBe(snapshot);
  },
);

test('pageModalOwners keeps a new session modal open when an old session unmounts, and New Project works when active', async () => {
  const { store, budgets: session1, stop: stop1, readOverview } = await mountedBudget();
  await store.navigate('budgets');
  session1.open({ kind: 'project' });
  expect(store.hasPageModal).toBe(true);

  const session2 = createBudgetSession(store);
  const stop2 = session2.connect();
  await session2.refreshOverview();
  session2.open({ kind: 'project' });
  stop1();
  // Unmounting session1 must not clear session2's open dialog flag.
  expect(store.hasPageModal).toBe(true);
  session2.dismiss();
  expect(store.hasPageModal).toBe(false);

  // Command palette New Project while already on Budgets opens without double-loading
  // and without overwriting Back history to dashboard.
  const readsBefore = readOverview.calls;
  await store.navigate('budgets', 'project');
  expect(store.activePage).toBe('budgets');
  expect(readOverview.calls).toBe(readsBefore);
  expect(session2.dialog()?.kind).toBe('project');
  session2.dismiss();
  await store.goBack();
  expect(store.activePage).toBe('dashboard');
  stop2();
  expect(store.hasPageModal).toBe(false);
});

test('the native stack caps visits and restores cold filters across multiple pops', async () => {
  const store = testStore(createMockLedgerApi());
  await store.init();
  for (let i = 0; i < 55; i++) {
    store.pushRoute();
    store.filter = { ...store.filter, search: String(i) };
  }
  expect(store.pages.routes()).toHaveLength(50);
  expect(store.mounted().size).toBe(1);
  for (const page of ['transactions', 'accounts', 'analytics', 'budgets'] as const)
    store.pushRoute(page);
  expect([...store.mounted()].map(({ page }) => page)).toEqual([
    'accounts',
    'analytics',
    'budgets',
  ]);
  await store.goBack(4);
  expect(store.activePage).toBe('dashboard');
  expect(store.filter.search).toBe('54');
  await store.goBack(99);
  expect(store.filter.search).toBe('9');
  expect(store.pages.routes()).toHaveLength(1);
  await store.goBack();
  expect(store.filter.search).toBe('9');
});
