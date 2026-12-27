import { expect, test } from 'nsh/test';
import type { LedgerStoreApi } from '../api/types';
import { LedgerStore } from '../ledgerStore';
import { createMockLedgerApi, createMockTypedModules } from './mockBridge';

test('dashboard, catalog, analytics and budget reject a different response snapshot', async () => {
  const api = createMockLedgerApi();
  const store = new LedgerStore(api);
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
  const cashflow = api.readCashflowAnalyticsVersioned!.bind(api);
  api.readCashflowAnalyticsVersioned = async (req) => ({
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
  api.readCashflowAnalyticsVersioned = cashflow;
  await store.navigate('analytics');
  expect(!!store.cashflowAnalytics).toBe(true);
  store.destroy();
});

test('summary failure still publishes diagnostics and a late subscription is stopped once', async () => {
  const api = createMockLedgerApi();
  const store = new LedgerStore(api);
  const health = await api.getWorkspaceHealth!();
  api.getWorkspaceHealth = async () => ({ ...health, mutationsLocked: true });
  api.getWorkspaceSummary = async () => {
    throw Error('invalid ledger');
  };
  await store.init();
  expect(store.isMutationsLocked).toBe(true);
  expect(store.refreshError).toContain('invalid ledger');
  let stopped = 0;
  let release!: () => void;
  api.subscribeEvents = () =>
    new Promise((resolve) => {
      release = () =>
        resolve(() => {
          stopped++;
        });
    });
  const mounting = store.init();
  store.destroy();
  store.destroy();
  release();
  await mounting;
  expect(stopped).toBe(1);
});

test('duplicate events coalesce and same-version health updates without refreshing views', async () => {
  const api = createMockLedgerApi();
  let handlers!: Parameters<LedgerStoreApi['subscribeEvents']>[0];
  api.subscribeEvents = async (h) => {
    handlers = h;
    return () => {};
  };
  const store = new LedgerStore(api);
  const summary = await api.getWorkspaceSummary();
  let reads = 0;
  api.getWorkspaceSummary = async () => {
    reads++;
    return summary;
  };
  await store.init();
  handlers.onSnapshotPublished?.({ snapshotVersion: summary.snapshotVersion });
  handlers.onValidityChanged?.({ ...summary.health, mutationsLocked: true });
  expect(store.isMutationsLocked).toBe(true);
  expect(reads).toBe(1);
  const event = { snapshotVersion: summary.snapshotVersion + 1 };
  handlers.onSnapshotPublished?.(event);
  handlers.onSnapshotPublished?.(event);
  expect(reads).toBe(2);
  store.destroy();
  handlers.onValidityChanged?.({ ...summary.health, mutationsLocked: false });
  expect(store.isMutationsLocked).toBe(true);
});

test('six checked writes forward their source version and stale form and close submit do not write', async () => {
  const api = createMockLedgerApi();
  const store = new LedgerStore(api);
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
  store.destroy();
});

test('a delayed echo cannot repeat individual reads without composite API support', async () => {
  const modules = createMockTypedModules();
  const api = createMockLedgerApi(modules);
  // Simulate a consumer with only individual reads. The regular client
  // implements these by delegating to its own composite methods.
  api.readCatalog = undefined;
  api.readDashboard = undefined;
  api.getOverview = async (req) => modules.Dashboard.read(req).overview;
  api.getAutocompleteCatalog = async () =>
    modules.Catalog.read({ includeAutocompleteCatalog: true }).autocompleteCatalog!;
  api.getRegisterFilterOptions = async (filter, asOfDate) =>
    modules.Catalog.read({ filter, asOfDate, includeFilterOptions: true }).filterOptions!;
  let listener!: Parameters<LedgerStoreApi['subscribeEvents']>[0];
  api.subscribeEvents = async (handlers) => {
    listener = handlers;
    return () => {};
  };
  const store = new LedgerStore(api);
  const read = api.getWorkspaceSummary.bind(api);
  let calls = 0;
  api.getWorkspaceSummary = () => {
    calls++;
    return read();
  };
  await store.init();
  const snapshotVersion = store.summary!.snapshotVersion;
  listener.onSnapshotPublished?.({ snapshotVersion });
  expect(calls).toBe(1);
  expect(!!store.overview).toBe(true);
  store.destroy();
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
    const preview = await api.readPreviewCloseProject!(close);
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
