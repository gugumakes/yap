import { countSummaryReads } from './stores';
import { counted, gate } from './fixture';
import { expect, test } from 'nsh/test';
import type { LedgerApi } from '../api/nativeClient';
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
  await store.navigate('budgets');
  expect(store.budgetError).toContain('STALE_SNAPSHOT');
  expect(store.budgetOverview).toBe(null);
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

test('six checked writes forward their source version and stale form and close submit do not write', async () => {
  const api = createMockLedgerApi();
  const store = testStore(api);
  await store.init();
  await store.refreshBudgetOverview();
  const version = store.budgetOverview!.snapshotVersion;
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
  await store.upsertProject(project);
  await store.upsertProjectWithCaps(input, undefined, version);
  await store.upsertProjectBudgetCap({ project: 'Trip', currency: 'USD', target: '25' });
  await store.deleteProjectBudgetCap('Trip', 'USD');
  await store.closeProject(close, version);
  expect(seen).toEqual(Array(7).fill(version));
  api.readPreviewCloseProject = async () => ({ data: [], snapshotVersion: version + 1 });
  await expect(store.previewCloseProject(close, version)).rejects.toThrow();
  store.summary = { ...store.summary!, snapshotVersion: version + 1 };
  expect(await store.saveBalanceAssertion(assertion)).toBe(false);
  expect(await store.closeProject(close, version)).toBe(false);
  expect(await store.upsertProjectWithCaps(input, undefined, version)).toBe(false);
  expect(seen.length).toBe(7);
  expect(store.activeModal.kind).toBe('balance');
});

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

test('a removed envelope stays closed on refresh and on Back to the cached overview', async () => {
  const api = createMockLedgerApi();
  const store = testStore(api);
  await store.init();
  await store.navigate('budgets');
  const snapshot = store.budgetOverview!;
  store.openBudgetEnvelope = snapshot.envelopes[0]!.id;
  await store.navigate('dashboard');
  const updated = { ...snapshot, envelopes: snapshot.envelopes.slice(1) };
  api.getBudgetOverview = async () => updated;
  await store.refreshBudgetOverview();
  expect(store.openBudgetEnvelope).toBe(null);
  await store.goBack();
  expect(store.activePage).toBe('budgets');
  expect(store.openBudgetEnvelope).toBe(null);
});

test('budget sources cannot cross workspaces even when snapshot versions match', async () => {
  const api = createMockLedgerApi();
  api.switchWorkspaceOutcome = async () => 'switched';
  const store = testStore(api);
  await store.init();
  await store.refreshBudgetOverview();
  const source = store.captureSource(store.budgetOverview!);
  store.openBudgetEnvelope = source.snapshot.envelopes[0]!.id;
  await store.switchWorkspace();
  await store.refreshBudgetOverview();
  expect(store.openBudgetEnvelope).toBe(null);
  expect(store.budgetOverview!.snapshotVersion).toBe(source.sourceVersion);
  expect(store.workspaceEpoch === source.workspaceEpoch).toBe(false);
  const writes: number[] = [];
  const reject = async (_: unknown, version: number): Promise<never> => {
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
  const env = source.snapshot.envelopes[0]!;
  const allocation = {
    date: source.snapshot.asOfDate,
    currency: env.currency,
    amount: '1',
    fromEnvelope: null,
    memo: null,
    toEnvelope: env.id,
  };
  expect(await store.deleteBudgetAllocation(1, source)).toBe(false);
  expect(await store.deleteBudgetEnvelope(env.id, source)).toBe(false);
  expect(await store.archiveBudgetEnvelope(env, source)).toBe(false);
  expect(await store.upsertBudgetAllocation(allocation, source)).toBe(false);
  expect(await store.createBudgetAllocationsBatch([allocation], source)).toBe(false);
  expect(await store.setBudgetStartDate(null, source)).toBe(false);
  expect(await store.setAccountsOnBudget([], source)).toBe(false);
  expect(writes).toEqual([]);
});

test('a refresh during budget impact review invalidates the second confirmation', async () => {
  const api = createMockLedgerApi();
  const store = testStore(api);
  await store.init();
  await store.refreshBudgetOverview();
  const snapshot = store.budgetOverview!;
  const source = store.captureSource(snapshot);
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
  const saving = store.setBudgetStartDate(null, source);
  await Promise.resolve();
  expect(store.budgetImpact?.snapshotVersion).toBe(source.sourceVersion);
  store.summary = { ...store.summary, snapshotVersion: source.sourceVersion + 1 };
  store.budgetOverview = { ...snapshot, snapshotVersion: source.sourceVersion + 1 };
  store.finishBudgetImpact(true);
  expect(await saving).toBe(false);
  expect(write.calls).toBe(0);
  expect(store.toasts.at(-1)?.message).toContain('STALE_SNAPSHOT');
});
