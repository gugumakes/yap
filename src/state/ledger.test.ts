import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildInitialTransactions } from '../api/mockSeed';
import { DemoLedgerBackend } from '../api/mockBackend';
import {
  EMPTY_REGISTER_FILTER,
  type LedgerApi,
  type MutationResultDto,
  type OverviewDto,
  type RegisterPageRequest,
  type RegisterPageResponse,
  type RegisterRowDto,
  type SnapshotPublishedEvent,
  type WorkspaceHealthDto,
  type WorkspaceSummaryDto,
} from '../api/types';
import { LedgerStore } from './ledger.svelte';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('LedgerStore async safety, mutation handling & modal layering (P1.4, P1.5, P1.7)', () => {
  test('classic editors open synchronously and keep their original lock message', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    const tx = buildInitialTransactions()[0];
    store.busy = true;
    store.openEditTransaction(tx);
    expect(store.activeModal).toEqual({ kind: 'transaction', seq: 1, mode: 'edit', initial: tx });
    store.closeModal();
    store.busy = false;
    const summary = await api.getWorkspaceSummary();
    store.summary = { ...summary, health: { ...summary.health, mutationsLocked: true } };
    store.openEditTransaction(tx);
    expect(store.toasts.at(-1)?.message).toBe('Editing is locked while viewing LKG snapshot.');
    store.destroy();
  });

  test('classic balance assertions are independent of newer register snapshots', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    store.summary = await api.getWorkspaceSummary();
    store.openNewBalanceAssertion();
    expect(store.activeModal).toEqual({ kind: 'balance', seq: 1, defaultAccount: null });
    store.summary = await api.reloadWorkspace();
    const input = { date: '2026-12-10', account: 'Assets:Bank:CMB', currency: 'CNY', amount: '0' };
    expect(await store.saveBalanceAssertion(input)).toBe(true);
    store.destroy();
  });

  test('a concurrent change cannot rebase a budget write after preview', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    store.summary = { ...(await api.getWorkspaceSummary()), hasBudgetResolutions: true };
    const preview = api.previewBudgetImpact.bind(api);
    api.previewBudgetImpact = async (input) => {
      const result = await preview(input);
      store.summary = (await api.setBudgetStartDate('2025-01-01', input.expectedVersion)).summary;
      return { ...result, affected: [] };
    };
    expect(await store.setBudgetStartDate(null)).toBe(false);
    expect(store.toasts.at(-1)?.message).toContain('STALE_SNAPSHOT');
    store.destroy();
  });

  test('one-step navigation shares immutable transaction ID filters', async () => {
    const store = new LedgerStore(new DemoLedgerBackend());
    await store.init();
    const txIds = Array.from({ length: 10000 }, (_, i) => i);
    await store.setFilter({ txIds });
    const before = store.filter;
    await store.setFilter({ payee: 'ChinaAMC', txIds: null });
    expect(before.payee).toBeNull();
    await store.goBack();
    expect(store.filter).toBe(before);
    expect(store.filter.txIds).toBe(txIds);
    store.destroy();
  });

  test('back restores the last register view even when the payee query finishes late', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    await store.drillToTransactions({
      ...EMPTY_REGISTER_FILTER,
      kind: 'standard',
      tagScope: 'posting',
    });
    await store.toggleSortDirection();
    store.selectedRowIndex = 3;
    const row = store.getSelectedRow();
    expect(row).toBeTruthy();
    const filter = { ...store.filter };
    const wait = deferred<void>();
    const original = api.queryRegister.bind(api);
    api.queryRegister = async (req) => {
      if (req.filter.payee) await wait.promise;
      return original(req);
    };
    const filtering = store.setFilter({ payee: 'Landlord Chen' });
    await store.goBack();
    wait.resolve();
    await filtering;
    expect(store.filter).toEqual(filter);
    expect(store.sortDirection).toBe('asc');
    expect(store.selectedRowIndex).toBe(3);
    expect(store.getSelectedRow()).toEqual(row);
    expect(store.canGoBack).toBe(false);
    await store.goBack();
    expect(store.activePage).toBe('transactions');
    store.destroy();
  });

  test('back from a statement reloads the previous page only when the page changed', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    const query = api.queryRegister.bind(api);
    const offsets: number[] = [];
    api.queryRegister = async (req) => {
      offsets.push(req.offset);
      const page = await query({ ...req, offset: 0 });
      return { ...page, offset: req.offset, totalCount: 1200 };
    };
    const accountPrefix = 'Assets:Bank:CMB';
    await store.drillToTransactions({ ...EMPTY_REGISTER_FILTER, accountPrefix });
    const selected = store.getSelectedRow();
    expect(selected).toBeTruthy();
    await store.openAccountView(accountPrefix);
    await store.goBack();
    expect(offsets).toEqual([0]);

    await store.openAccountView(accountPrefix);
    await store.setRegisterPage(1);
    expect(store.registerRows.has(0)).toBe(false);
    await store.goBack();
    expect(offsets).toEqual([0, 1000, 0]);
    expect(store.registerPage).toBe(0);
    expect(store.getSelectedRow()).toEqual(selected);
    store.destroy();
  });

  test('back after switching to days does not revive a previously open month', async () => {
    const store = new LedgerStore(new DemoLedgerBackend());
    await store.init();
    await store.drillToTransactions({ ...EMPTY_REGISTER_FILTER, dateTo: '2026-11-30' });
    await store.overrideAutoFlattenToBooks();
    await store.openArchiveMonthBook('2026-11');
    await store.setFilter({ payee: 'ChinaAMC' });
    await store.setRegisterViewPref('days');
    await store.goBack();
    expect(store.filter.payee).toBeNull();
    expect(store.effectiveRegisterViewMode).toBe('days');
    expect(store.openArchiveMonth).toBeNull();
    expect(store.manualBooksOverride).toBe(false);
    expect(store.getSelectedRow()).toBeTruthy();
    store.destroy();
  });

  test('back restores the open book, selection and the original cutoff before a future drill', async () => {
    const store = new LedgerStore(new DemoLedgerBackend());
    await store.init();
    await store.setRegisterViewPref('books');
    await store.drillToTransactions({ ...EMPTY_REGISTER_FILTER, dateTo: '2026-11-30' });
    await store.overrideAutoFlattenToBooks();
    await store.openArchiveMonthBook('2026-11');
    store.archiveMonthSelectedIndex = 2;
    const selected = store.getSelectedRow();
    expect(selected).toBeTruthy();
    await store.openAccountView('Assets:Bank:CMB');
    await store.goBack();
    expect(store.activePage).toBe('transactions');
    expect(store.openArchiveMonth).toBe('2026-11');
    expect(store.manualBooksOverride).toBe(true);
    expect(store.archiveMonthSelectedIndex).toBe(2);
    expect(store.getSelectedRow()).toEqual(selected);

    await store.setAsOfDate('2026-10-01');
    await store.openAnalytics('activity');
    const filter = { ...store.filter };
    await store.drillToFutureMonth('2027-01');
    await store.goBack();
    expect(store.activePage).toBe('analytics');
    expect(store.analyticsTab).toBe('activity');
    expect(store.asOfDate).toBe('2026-10-01');
    expect(store.filter).toEqual(filter);
    expect(store.canGoBack).toBe(false);
    store.destroy();
  });

  test('budget navigation starts the overview before the mount fallback can request it', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    await store.init();
    let calls = 0;
    const getOverview = api.getBudgetOverview.bind(api);
    api.getBudgetOverview = (params) => {
      calls++;
      return getOverview(params);
    };
    const navigation = store.navigate('budgets');
    expect(store.budgetLoading).toBe(true);
    await navigation;
    expect(store.budgetOverview).not.toBeNull();
    await store.navigate('budgets');
    expect(calls).toBe(1);
  });

  test('back waits for the missing budget overview after a filter change', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    await store.init();
    const wait = deferred<void>();
    const getOverview = api.getBudgetOverview.bind(api);
    api.getBudgetOverview = async (params) => {
      await wait.promise;
      return getOverview(params);
    };
    const initial = store.navigate('budgets');
    api.getBudgetOverview = getOverview;
    await store.drillToTransactions({ payee: 'ChinaAMC' });
    expect(store.budgetOverview).toBeNull();
    const back = store.goBack();
    expect(store.restoring).toBe(true);
    await back;
    expect(store.budgetOverview).not.toBeNull();
    expect(store.restoring).toBe(false);
    wait.resolve();
    await initial;
    store.destroy();
  });

  test('clearing a pending row persists the change and supports undo', async () => {
    const api = new DemoLedgerBackend();
    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    await store.drillToTransactions({ ...EMPTY_REGISTER_FILTER, status: 'pending' });
    const tx = store.getSelectedRow()!.transaction!;
    const read = async () =>
      (
        await api.queryRegister({
          filter: { ...EMPTY_REGISTER_FILTER, txIds: [tx.id] },
          offset: 0,
          limit: 1,
          sortDirection: 'desc',
        })
      ).rows[0]!.transaction!;
    await store.clearSelectedTransaction();
    expect(await read()).toMatchObject({ ...tx, status: 'cleared' });
    await store.undo();
    expect(await read()).toMatchObject(tx);
    store.destroy();
  });

  test('P1.4: saveTransaction returns true when write succeeds even if follow-up refresh fails', async () => {
    const inner = new DemoLedgerBackend();
    let failOverview = false;

    const flakyApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (params) => {
        if (failOverview) return Promise.reject(new Error('transient overview IPC error'));
        return inner.getOverview(params);
      },
      getAccountTree: (params) => inner.getAccountTree(params),
      queryRegister: (req) => inner.queryRegister(req),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (input) => inner.createBalanceAssertion(input),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: () => Promise.resolve(() => {}),
    };

    const store = new LedgerStore(flakyApi);
    await store.init();
    const initialTxCount = store.summary!.txCount;

    failOverview = true;
    const saved = await store.saveTransaction({
      id: null,
      date: '2026-11-29',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Persisted before refresh failure',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-50.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '50.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
      ],
    });

    expect(saved).toBe(true);
    expect(store.busy).toBe(false);
    expect(store.summary!.txCount).toBe(initialTxCount + 1);
    // Wait for background refresh failure to surface non-blocking refreshError
    await new Promise((r) => setTimeout(r, 10));
    expect(store.refreshError).toMatch(/refresh failed/i);

    // Retry clears refreshError
    failOverview = false;
    await store.refreshAll();
    expect(store.refreshError).toBeNull();
  });

  test('P1.2 & P2.1: committed save returns immediately while refresh is pending, closeModal(seq) never closes a newer modal, and stale healthy refresh never overrides lkg-invalid', async () => {
    const inner = new DemoLedgerBackend();
    const slowOverview = deferred<OverviewDto>();
    let useSlowOverview = false;
    let validityCb: ((h: import('../api/types').WorkspaceHealthDto) => void) | null = null;

    const controlledApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (params) => (useSlowOverview ? slowOverview.promise : inner.getOverview(params)),
      getAccountTree: (params) => inner.getAccountTree(params),
      queryRegister: (req) => inner.queryRegister(req),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        validityCb = handlers.onValidityChanged ?? null;
        return () => {};
      },
    };

    const store = new LedgerStore(controlledApi);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();

    // Open modal #1, save while background refresh hangs -> saveTransaction resolves IMMEDIATELY!
    store.openNewTransaction();
    const seq1 = store.activeModal.kind === 'transaction' ? store.activeModal.seq : -1;
    useSlowOverview = true;

    const saved = await store.saveTransaction({
      id: null,
      date: '2026-11-29',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Fast save despite slow refresh',
      postings: [
        {
          account: 'Assets:Bank:CMB',
          amount: '-25.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
        {
          account: 'Expenses:Food:Dining',
          amount: '25.00',
          currency: 'CNY',
          payee: null,
          tags: [],
          memo: null,
        },
      ],
    });
    expect(saved).toBe(true);
    expect(store.busy).toBe(false);

    // Suppose user opened modal #2 before a stale closeModal(seq1) ran -> modal #2 MUST stay open!
    store.openNewBalanceAssertion('Assets:Bank:CMB');
    expect(store.activeModal.kind).toBe('balance');
    store.closeModal(seq1);
    expect(store.activeModal.kind).toBe('balance');

    // While slowOverview (from healthy refresh) is still in flight, workspace transitions to lkg-invalid!
    validityCb?.({
      isValid: false,
      usingLkg: true,
      mutationsLocked: true,
      syncConflictFiles: [],
      diagnostics: [
        {
          code: 'TOML_ERR',
          severity: 'error',
          file: 'journals/2026-11.toml',
          message: 'bad',
          entityId: null,
        },
      ],
    });
    expect(store.isMutationsLocked).toBe(true);

    // Now the older healthy refresh resolves — MUST NOT flip isMutationsLocked back to false!
    slowOverview.resolve(await inner.getOverview({ asOfDate: '2026-11-29', month: '2026-11' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.isMutationsLocked).toBe(true);
  });

  test('Round-3 P2.1 & P2.2: startup lkg-invalid event before summary loads is preserved & initial read error populates refreshError', async () => {
    const inner = new DemoLedgerBackend();
    const slowSummary = deferred<import('../api/types').WorkspaceSummaryDto>();
    let validityCb: ((h: import('../api/types').WorkspaceHealthDto) => void) | null = null;

    const startupApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => slowSummary.promise,
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (r) => inner.queryRegister(r),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        validityCb = handlers.onValidityChanged ?? null;
        return () => {};
      },
    };

    const store1 = new LedgerStore(startupApi);
    const initP = store1.init();
    await new Promise((r) => setTimeout(r, 5));

    // Fire startup lkg-invalid while summary is STILL null!
    expect(store1.summary).toBeNull();
    validityCb?.({
      isValid: false,
      usingLkg: true,
      mutationsLocked: true,
      syncConflictFiles: [],
      diagnostics: [
        {
          code: 'TOML_ERR',
          severity: 'error',
          file: 'accounts.toml',
          message: 'broken',
          entityId: null,
        },
      ],
    });

    slowSummary.resolve(await inner.getWorkspaceSummary());
    await initP;
    expect(store1.isMutationsLocked).toBe(true);
    expect(store1.health?.isValid).toBe(false);

    // P2.2: Initial overview failure during init() MUST populate refreshError for the Retry banner!
    const failingInitApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: () => Promise.reject(new Error('initial overview failed')),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (r) => inner.queryRegister(r),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };
    const store2 = new LedgerStore(failingInitApi);
    await store2.init();
    expect(store2.refreshError).toMatch(/initial overview failed/);
  });

  test('P1.5: discards stale async filter and asOfDate responses that resolve out of order', async () => {
    const inner = new DemoLedgerBackend();
    const pendingReg1 = deferred<RegisterPageResponse>();
    const pendingReg2 = deferred<RegisterPageResponse>();
    let regCalls = 0;

    const pendingOv1 = deferred<OverviewDto>();
    const pendingOv2 = deferred<OverviewDto>();
    let ovCalls = 0;

    const controlledApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (params) => {
        ovCalls++;
        if (ovCalls === 1) return pendingOv1.promise;
        if (ovCalls === 2) return pendingOv2.promise;
        return inner.getOverview(params);
      },
      getAccountTree: (params) => inner.getAccountTree(params),
      queryRegister: (req: RegisterPageRequest) => {
        regCalls++;
        if (regCalls === 1) return pendingReg1.promise;
        if (regCalls === 2) return pendingReg2.promise;
        return inner.queryRegister(req);
      },
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: () => Promise.resolve(() => {}),
    };

    const store = new LedgerStore(controlledApi);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';

    // Fire two filter queries back-to-back (global filter triggers both queryRegister AND getOverview)
    const pFilter1 = store.setFilter({ search: 'Costco' });
    const pFilter2 = store.setFilter({ search: 'IKEA' });

    // Newer query (#2) resolves FIRST
    const ikeaRes = await inner.queryRegister({
      filter: { ...store.filter, search: 'IKEA' },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    const costcoRes = await inner.queryRegister({
      filter: { ...store.filter, search: 'Costco' },
      offset: 0,
      limit: 50,
      sortDirection: 'desc',
    });
    const ikeaOv = await inner.getOverview({ filter: { ...store.filter, search: 'IKEA' } });
    const costcoOv = await inner.getOverview({ filter: { ...store.filter, search: 'Costco' } });

    pendingReg2.resolve(ikeaRes);
    pendingOv2.resolve(ikeaOv);
    await pFilter2;
    expect(store.getRowAt(0)?.transaction?.memo).toContain('IKEA'.replace('IKEA', 'Oak desk lamp'));
    expect(store.overview?.matchedTxCount).toBe(ikeaOv.matchedTxCount);

    // Stale query (#1) resolves LATER — must NOT overwrite IKEA results!
    pendingReg1.resolve(costcoRes);
    pendingOv1.resolve(costcoOv);
    await pFilter1;
    expect(store.getRowAt(0)?.transaction?.memo).toContain('Oak desk lamp');
    expect(store.overview?.matchedTxCount).toBe(ikeaOv.matchedTxCount);

    // Fire two setAsOfDate calls back-to-back with fresh deferred overview responses
    const pendingDateOv1 = deferred<OverviewDto>();
    const pendingDateOv2 = deferred<OverviewDto>();
    let dateOvCalls = 0;
    controlledApi.getOverview = (params) => {
      dateOvCalls++;
      if (dateOvCalls === 1) return pendingDateOv1.promise;
      if (dateOvCalls === 2) return pendingDateOv2.promise;
      return inner.getOverview(params);
    };

    const pDate1 = store.setAsOfDate('2026-10-01');
    const pDate2 = store.setAsOfDate('2026-11-29');

    const ovNew = await inner.getOverview({ asOfDate: '2026-11-29', month: '2026-11' });
    const ovOld = await inner.getOverview({ asOfDate: '2026-10-01', month: '2026-10' });

    pendingDateOv2.resolve(ovNew);
    await pDate2;
    expect(store.overview?.asOfDate).toBe('2026-11-29');

    // Stale overview (#1) resolves later — must be discarded!
    pendingDateOv1.resolve(ovOld);
    await pDate1;
    expect(store.overview?.asOfDate).toBe('2026-11-29');
  });

  test('P1.7: opening and closing Command Palette leaves activeModal untouched', () => {
    const store = new LedgerStore(new DemoLedgerBackend());
    store.openNewTransaction();
    expect(store.activeModal.kind).toBe('transaction');

    store.openCommandPalette();
    expect(store.commandPaletteOpen).toBe(true);
    expect(store.activeModal.kind).toBe('transaction');

    store.closeCommandPalette();
    expect(store.commandPaletteOpen).toBe(false);
    expect(store.activeModal.kind).toBe('transaction');
  });

  test('Issue #1: deleting a record triggers only ONE refresh whether snapshot-published arrives before or after IPC resolves', async () => {
    // (A) Event fires synchronously BEFORE IPC resolves (real Tauri & DemoLedgerBackend behavior)
    const innerBefore = new DemoLedgerBackend();
    let overviewCalls = 0;
    let registerCalls = 0;

    const spyBeforeApi: LedgerApi = {
      ...innerBefore,
      mode: 'demo',
      getWorkspaceSummary: () => innerBefore.getWorkspaceSummary(),
      getOverview: (p) => {
        overviewCalls++;
        return innerBefore.getOverview(p);
      },
      getAccountTree: (p) => innerBefore.getAccountTree(p),
      queryRegister: (r) => {
        registerCalls++;
        return innerBefore.queryRegister(r);
      },
      getRegisterFilterOptions: (filter, date) =>
        innerBefore.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => innerBefore.getAutocompleteCatalog(),
      upsertTransaction: innerBefore.upsertTransaction.bind(innerBefore),
      deleteTransaction: innerBefore.deleteTransaction.bind(innerBefore),
      createBalanceAssertion: (i) => innerBefore.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => innerBefore.deleteBalanceAssertion(id),
      undoLastAction: () => innerBefore.undoLastAction(),
      redoLastAction: () => innerBefore.redoLastAction(),
      reloadWorkspace: () => innerBefore.reloadWorkspace(),
      subscribeEvents: (h) => innerBefore.subscribeEvents(h),
    };

    const storeBefore = new LedgerStore(spyBeforeApi);
    storeBefore.registerViewPref = 'days';
    storeBefore.activePage = 'transactions';
    await storeBefore.init();
    overviewCalls = 0;
    registerCalls = 0;

    const txRow = [...storeBefore.registerRows.values()].find((r) => r.kind === 'transaction');
    expect(txRow?.transaction).toBeDefined();
    await storeBefore.removeTransaction(txRow!.transaction!.id);
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(1);
    expect(registerCalls).toBe(1);

    // Same for deleting a balance assertion
    overviewCalls = 0;
    registerCalls = 0;
    const balRow = [...storeBefore.registerRows.values()].find((r) => r.kind === 'balance');
    expect(balRow?.balanceAssertion).toBeDefined();
    await storeBefore.removeBalanceAssertion(balRow!.balanceAssertion!.id);
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(1);
    expect(registerCalls).toBe(1);
    storeBefore.destroy();

    // (B) Event fires AFTER IPC resolves (event queue lag)
    const innerAfter = new DemoLedgerBackend();
    let afterOverviewCalls = 0;
    let snapshotCb: ((evt: SnapshotPublishedEvent) => void) | null = null;

    const spyAfterApi: LedgerApi = {
      ...innerAfter,
      mode: 'demo',
      getWorkspaceSummary: () => innerAfter.getWorkspaceSummary(),
      getOverview: (p) => {
        afterOverviewCalls++;
        return innerAfter.getOverview(p);
      },
      getAccountTree: (p) => innerAfter.getAccountTree(p),
      queryRegister: (r) => innerAfter.queryRegister(r),
      getRegisterFilterOptions: (filter, date) => innerAfter.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => innerAfter.getAutocompleteCatalog(),
      upsertTransaction: innerAfter.upsertTransaction.bind(innerAfter),
      deleteTransaction: innerAfter.deleteTransaction.bind(innerAfter),
      createBalanceAssertion: (i) => innerAfter.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => innerAfter.deleteBalanceAssertion(id),
      undoLastAction: () => innerAfter.undoLastAction(),
      redoLastAction: () => innerAfter.redoLastAction(),
      reloadWorkspace: () => innerAfter.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        snapshotCb = handlers.onSnapshotPublished ?? null;
        return () => {
          snapshotCb = null;
        };
      },
    };

    const storeAfter = new LedgerStore(spyAfterApi);
    storeAfter.registerViewPref = 'days';
    storeAfter.activePage = 'transactions';
    await storeAfter.init();
    afterOverviewCalls = 0;

    const txToDelete = [...storeAfter.registerRows.values()].find((r) => r.kind === 'transaction');
    await storeAfter.removeTransaction(txToDelete!.transaction!.id);
    const versionAfterDelete = storeAfter.summary!.snapshotVersion;
    await new Promise((r) => setTimeout(r, 10));
    expect(afterOverviewCalls).toBe(1);

    // Delayed duplicate event for the same version must NOT trigger a second refresh
    snapshotCb?.({ snapshotVersion: versionAfterDelete });
    await new Promise((r) => setTimeout(r, 10));
    expect(afterOverviewCalls).toBe(1);
    storeAfter.destroy();
  });

  test('Issue #1: external snapshot-published with newer version refreshes & rapid back-to-back mutations never drop the newer version', async () => {
    const inner = new DemoLedgerBackend();
    let overviewCalls = 0;
    let registerCalls = 0;
    let snapshotCb: ((evt: SnapshotPublishedEvent) => void) | null = null;
    const gatedOverviews: Array<ReturnType<typeof deferred<OverviewDto>>> = [];
    let gateOverview = false;

    const controlledApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => {
        overviewCalls++;
        if (gateOverview) {
          const d = deferred<OverviewDto>();
          gatedOverviews.push(d);
          return d.promise;
        }
        return inner.getOverview(p);
      },
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (r) => {
        registerCalls++;
        return inner.queryRegister(r);
      },
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        snapshotCb = handlers.onSnapshotPublished ?? null;
        return () => {
          snapshotCb = null;
        };
      },
    };

    const store = new LedgerStore(controlledApi);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    const baseVersion = store.summary!.snapshotVersion;
    overviewCalls = 0;
    registerCalls = 0;

    const d1 = await inner.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Seed 1',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '-10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      baseVersion,
    );
    const d2 = await inner.upsertTransaction(
      {
        id: null,
        date: '2026-11-29',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: 'Seed 2',
        postings: [
          {
            account: 'Assets:Bank:CMB',
            amount: '-20.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
          {
            account: 'Expenses:Food:Dining',
            amount: '20.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
          },
        ],
      },
      d1.snapshotVersion,
    );

    // External watcher event with strictly newer snapshotVersion triggers a refresh
    snapshotCb?.({ snapshotVersion: d2.snapshotVersion });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.summary?.snapshotVersion).toBe(d2.snapshotVersion);
    expect(overviewCalls).toBe(1);
    expect(registerCalls).toBe(1);

    // Rapid back-to-back mutations: v=N+1 followed by v=N+2 while v=N+1 is still refreshing
    overviewCalls = 0;
    registerCalls = 0;
    gateOverview = true;
    const txs = [...store.registerRows.values()]
      .filter((r) => r.kind === 'transaction' && r.transaction)
      .map((r) => r.transaction!);
    expect(txs.length).toBeGreaterThanOrEqual(2);

    await store.removeTransaction(d1.entityId!);
    const vFirst = store.summary!.snapshotVersion;
    // Duplicate event for vFirst while in flight must be ignored
    snapshotCb?.({ snapshotVersion: vFirst });
    expect(gatedOverviews.length).toBe(1);

    // Second mutation arrives while first refresh is still pending
    await store.removeTransaction(d2.entityId!);
    const vSecond = store.summary!.snapshotVersion;
    expect(vSecond).toBeGreaterThan(vFirst);
    snapshotCb?.({ snapshotVersion: vSecond });
    expect(gatedOverviews.length).toBe(2);

    // Resolve newer refresh FIRST, older refresh SECOND -> superseded first refresh must NOT trigger a redundant queryRegister!
    const ov = await inner.getOverview({ asOfDate: store.asOfDate, month: store.overviewMonth });
    gatedOverviews[1]!.resolve(ov);
    await new Promise((r) => setTimeout(r, 10));
    gatedOverviews[0]!.resolve(ov);
    await new Promise((r) => setTimeout(r, 10));

    expect(overviewCalls).toBe(2);
    expect(registerCalls).toBe(1);
    expect(store.registerLoadedVersion).toBe(vSecond);
    store.destroy();
  });

  test('Issue #1: selectionNavSeq increments on moveSelection and filter/sort resets, but NOT on deletes or refreshAll', async () => {
    const store = new LedgerStore(new DemoLedgerBackend());
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    expect(store.selectionNavSeq).toBe(0);

    // Keyboard navigation increments selectionNavSeq
    store.moveSelection(1);
    expect(store.selectionNavSeq).toBe(1);

    // Filter, resetFilter, and toggleSortDirection increment selectionNavSeq so VirtualRegister scrolls back to row 0
    await store.setFilter({ kind: 'standard' });
    expect(store.selectedRowIndex).toBe(0);
    expect(store.selectionNavSeq).toBe(2);

    await store.resetFilter();
    expect(store.selectedRowIndex).toBe(0);
    expect(store.selectionNavSeq).toBe(3);

    await store.toggleSortDirection();
    expect(store.selectedRowIndex).toBe(0);
    expect(store.selectionNavSeq).toBe(4);

    // Deleting transactions/balance assertions and refreshAll must NOT increment selectionNavSeq (no scroll yank)
    const tx = [...store.registerRows.values()].find((r) => r.kind === 'transaction')!.transaction!;
    await store.removeTransaction(tx.id);
    await new Promise((r) => setTimeout(r, 15));
    expect(store.selectionNavSeq).toBe(4);

    const bal = [...store.registerRows.values()].find(
      (r) => r.kind === 'balance',
    )!.balanceAssertion!;
    await store.removeBalanceAssertion(bal.id);
    await new Promise((r) => setTimeout(r, 15));
    expect(store.selectionNavSeq).toBe(4);

    await store.refreshAll();
    expect(store.selectionNavSeq).toBe(4);
    store.destroy();
  });

  test('Issue #1: deleting a record scrolled past row 200 preserves/reloads the visible window without wiping rows to skeletons', async () => {
    const inner = new DemoLedgerBackend();
    let version = 1;
    let rows: RegisterRowDto[] = Array.from({ length: 250 }, (_, idx) => ({
      kind: 'transaction',
      transaction: {
        id: 2026110100000000 + idx,
        date: '2026-11-01',
        kind: 'standard',
        status: 'cleared',
        project: null,
        tags: [],
        memo: `Row ${idx}`,
        postings: [
          {
            index: 0,
            account: 'Assets:Bank:CMB',
            amount: '-10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            index: 1,
            account: 'Expenses:Food:Dining',
            amount: '10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
        ],
      },
      balanceAssertion: null,
    }));

    const pagedApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: version,
        txCount: rows.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => ({
        snapshotVersion: version,
        totalCount: rows.length,
        offset: req.offset,
        rows: rows.slice(req.offset, req.offset + req.limit),
      }),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: async (id) => {
        rows = rows.filter((r) => r.transaction?.id !== id);
        version++;
        return {
          snapshotVersion: version,
          entityId: id,
          summary: {
            ...(await inner.getWorkspaceSummary()),
            snapshotVersion: version,
            txCount: rows.length,
          },
        };
      },
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(pagedApi);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    expect(store.registerTotalCount).toBe(250);

    // User scrolls past row 200 (page 1) and selects row 220
    await store.ensureRangeLoaded(210, 235);
    store.selectedRowIndex = 220;
    const row220Id = store.getRowAt(220)!.transaction!.id;
    expect(store.getRowAt(220)?.transaction?.memo).toBe('Row 220');

    // Delete row 220 -> refresh must reload page 1 in place without wiping rows 210..235 to null
    await store.removeTransaction(row220Id);
    await new Promise((r) => setTimeout(r, 15));

    expect(store.registerTotalCount).toBe(249);
    expect(store.registerLoadedVersion).toBe(version);
    for (let idx = 210; idx <= 235; idx++) {
      expect(store.getRowAt(idx)).not.toBeNull();
    }
    expect(store.getRowAt(220)?.transaction?.memo).toBe('Row 221');

    // Edge case: shrink to 201 rows, view row 200 (only row on page 1), and delete row 200 -> safely clamps to row 199 on page 0
    rows = rows.slice(0, 201);
    version++;
    await store.refreshAll();
    await store.ensureRangeLoaded(200, 200);
    store.selectedRowIndex = 200;
    const lastId = store.getRowAt(200)!.transaction!.id;

    await store.removeTransaction(lastId);
    await new Promise((r) => setTimeout(r, 15));

    expect(store.registerTotalCount).toBe(200);
    expect(store.selectedRowIndex).toBe(199);
    expect(store.getRowAt(199)).not.toBeNull();
    store.destroy();
  });

  test('Issue #1: vite.config.ts ignores runtime workspace/db files and src/app.css restricts Tailwind scanning', () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    const viteConfig = readFileSync(resolve(repoRoot, 'vite.config.ts'), 'utf8');
    // The scanner paths are significant, either CSS string delimiter is valid.
    const appCss = readFileSync(resolve(repoRoot, 'src/app.css'), 'utf8').replaceAll("'", '"');

    expect(viteConfig).toContain('**/workspace/**');
    expect(viteConfig).toContain('**/.ledger-state/**');
    expect(viteConfig).toContain('**/*.db');
    expect(viteConfig).toContain('**/*.db-*');

    expect(appCss).toContain('@import "tailwindcss" source("../src");');
    expect(appCss).toContain('@source "../index.html";');
  });

  test('Issue #1 PR#3 P1: delayed mutation reply never reverts newer snapshot summary or clears newer write lock', async () => {
    const inner = new DemoLedgerBackend();
    const delayedDelete1 = deferred<MutationResultDto>();
    const delayedDelete2 = deferred<MutationResultDto>();
    let deleteCall = 0;
    let validityCb: ((h: WorkspaceHealthDto) => void) | null = null;
    let currentVersion = 1;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: currentVersion,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: async (r) => ({
        ...(await inner.queryRegister(r)),
        snapshotVersion: currentVersion,
      }),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: () => {
        deleteCall++;
        return deleteCall === 1 ? delayedDelete1.promise : delayedDelete2.promise;
      },
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        validityCb = handlers.onValidityChanged ?? null;
        return () => {
          validityCb = null;
        };
      },
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    const baseSummary = await inner.getWorkspaceSummary();
    const lockedHealth: WorkspaceHealthDto = {
      isValid: false,
      usingLkg: true,
      mutationsLocked: true,
      syncConflictFiles: [],
      diagnostics: [
        {
          code: 'TOML_ERR',
          severity: 'error',
          file: 'journals/2026-11.toml',
          message: 'external syntax error',
          entityId: null,
        },
      ],
    };

    // Case A: delayed v2 delete reply arrives AFTER workspace advanced to v3 and locked mutations
    const tx = [...store.registerRows.values()].find((r) => r.kind === 'transaction')!.transaction!;
    const pDel1 = store.removeTransaction(tx.id);

    currentVersion = 3;
    await store.refreshAll();
    validityCb?.(lockedHealth);
    expect(store.summary!.snapshotVersion).toBe(3);
    expect(store.isMutationsLocked).toBe(true);

    delayedDelete1.resolve({
      snapshotVersion: 2,
      entityId: tx.id,
      summary: { ...baseSummary, snapshotVersion: 2 },
    });
    await pDel1;
    expect(store.summary!.snapshotVersion).toBe(3);
    expect(store.isMutationsLocked).toBe(true);

    // Case B: delayed v4 delete reply arrives AFTER an intervening validity lock (no newer snapshot yet)
    validityCb?.({
      isValid: true,
      usingLkg: false,
      mutationsLocked: false,
      syncConflictFiles: [],
      diagnostics: [],
    });
    expect(store.isMutationsLocked).toBe(false);

    const pDel2 = store.removeTransaction(tx.id);
    validityCb?.(lockedHealth);
    expect(store.isMutationsLocked).toBe(true);

    delayedDelete2.resolve({
      snapshotVersion: 4,
      entityId: tx.id,
      summary: { ...baseSummary, snapshotVersion: 4 },
    });
    await pDel2;
    expect(store.isMutationsLocked).toBe(true);
    expect(store.health?.isValid).toBe(false);
    store.destroy();
  });

  test('Issue #1 PR#3 P2: failed overview read rolls back dedupe watermark, applies summary/health independently, and summary-ahead version never suppresses newer event', async () => {
    const inner = new DemoLedgerBackend();
    let failOverview = false;
    let summaryVersionOverride: number | null = null;
    let registerVersionOverride: number | null = null;
    let syncConflictFiles: string[] = ['journals/2026-11 (conflicted copy).toml'];
    let overviewCalls = 0;
    let snapshotCb: ((evt: SnapshotPublishedEvent) => void) | null = null;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => {
        const s = await inner.getWorkspaceSummary();
        return {
          ...s,
          snapshotVersion: summaryVersionOverride ?? s.snapshotVersion,
          health: {
            ...s.health,
            syncConflictFiles: [...syncConflictFiles],
          },
        };
      },
      getOverview: (p) => {
        overviewCalls++;
        if (failOverview) return Promise.reject(new Error('overview transient failure'));
        return inner.getOverview(p);
      },
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: async (r) => {
        const res = await inner.queryRegister(r);
        return {
          ...res,
          snapshotVersion: registerVersionOverride ?? res.snapshotVersion,
        };
      },
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        snapshotCb = handlers.onSnapshotPublished ?? null;
        return () => {
          snapshotCb = null;
        };
      },
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    expect(store.health?.syncConflictFiles).toEqual(['journals/2026-11 (conflicted copy).toml']);

    // Scenario A & C: delete succeeds (v2), sync conflict clears, but overview fails transiently
    // -> summary/health & register still update independently, AND subsequent v2 event is NOT suppressed!
    const tx = [...store.registerRows.values()].find((r) => r.kind === 'transaction')!.transaction!;
    const beforeCount = store.registerTotalCount;
    failOverview = true;
    syncConflictFiles = [];
    overviewCalls = 0;

    await store.removeTransaction(tx.id);
    const v2 = store.summary!.snapshotVersion;
    await new Promise((r) => setTimeout(r, 15));

    expect(overviewCalls).toBe(1);
    expect(store.refreshError).toMatch(/overview transient failure/);
    expect(store.health?.syncConflictFiles).toEqual([]);
    expect(store.registerTotalCount).toBe(beforeCount - 1);

    // Overview recovers; subsequent v2 snapshot-published event MUST trigger retry (watermark was not advanced on failure)
    failOverview = false;
    snapshotCb?.({ snapshotVersion: v2 });
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(2);
    expect(store.refreshError).toBeNull();

    // Scenario B: during v3 refresh, getWorkspaceSummary sees v4 while overview/register saw v3
    // -> appliedRefreshVersion must stay at v3, so subsequent v4 watcher event is NOT suppressed!
    const v3 = v2 + 1;
    const v4 = v2 + 2;
    overviewCalls = 0;
    summaryVersionOverride = v4;
    registerVersionOverride = v3;

    snapshotCb?.({ snapshotVersion: v3 });
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(1);

    // Now v4 event arrives -> MUST still run a refresh!
    registerVersionOverride = v4;
    snapshotCb?.({ snapshotVersion: v4 });
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(2);
    expect(store.registerLoadedVersion).toBe(v4);
    store.destroy();
  });

  test('Issue #1 PR#3 P2: multi-page version skew (v2/v3 -> v4) and scrolling during refresh never wipe visible rows to skeletons', async () => {
    const inner = new DemoLedgerBackend();
    const makeRows = (count: number, tag: string): RegisterRowDto[] =>
      Array.from({ length: count }, (_, idx) => ({
        kind: 'transaction',
        transaction: {
          id: 2026110100000000 + idx,
          date: '2026-11-01',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: `${tag}-Row-${idx}`,
          postings: [
            {
              index: 0,
              account: 'Assets:Bank:CMB',
              amount: '-10.00',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              index: 1,
              account: 'Expenses:Food:Dining',
              amount: '10.00',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        balanceAssertion: null,
      }));

    // Scenario A: page 0 returns v2, page 1 returns v3, retry page 0 returns v4 -> loop converges page 1 to v4!
    let scenarioAMode = false;
    let page0Attempts = 0;
    let page1Attempts = 0;
    const rowsA = makeRows(250, 'A');

    const apiA: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: 4,
        txCount: rowsA.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        let ver = 1;
        if (scenarioAMode) {
          if (req.offset === 0) {
            page0Attempts++;
            ver = page0Attempts === 1 ? 2 : 4;
          } else {
            page1Attempts++;
            ver = page1Attempts === 1 ? 3 : 4;
          }
        }
        return {
          snapshotVersion: ver,
          totalCount: rowsA.length,
          offset: req.offset,
          rows: rowsA.slice(req.offset, req.offset + req.limit),
        };
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const storeA = new LedgerStore(apiA);
    storeA.registerViewPref = 'days';
    storeA.activePage = 'transactions';
    await storeA.init();
    await storeA.ensureRangeLoaded(205, 235);
    storeA.selectedRowIndex = 0; // Require both page 0 and page 1

    scenarioAMode = true;
    await storeA.refreshAll();
    expect(storeA.registerLoadedVersion).toBe(4);
    for (let idx = 205; idx <= 235; idx++) {
      expect(storeA.getRowAt(idx)).not.toBeNull();
    }
    expect(storeA.getRowAt(220)?.transaction?.memo).toBe('A-Row-220');
    storeA.destroy();

    // Scenario B: user scrolls to page 2 (410..440) WHILE refreshAll() is awaiting page 1 -> page 2 is fetched before swap!
    const rowsB = makeRows(600, 'B');
    let verB = 1;
    let gatePage1 = false;
    const gatedPage1 = deferred<RegisterPageResponse>();

    const apiB: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: verB,
        txCount: rowsB.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        if (gatePage1 && req.offset === 200) {
          gatePage1 = false;
          return gatedPage1.promise;
        }
        return {
          snapshotVersion: verB,
          totalCount: rowsB.length,
          offset: req.offset,
          rows: rowsB.slice(req.offset, req.offset + req.limit),
        };
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const storeB = new LedgerStore(apiB);
    storeB.registerViewPref = 'days';
    storeB.activePage = 'transactions';
    await storeB.init();
    await storeB.ensureRangeLoaded(205, 235);
    storeB.selectedRowIndex = 220;

    verB = 2;
    gatePage1 = true;
    const refreshP = storeB.refreshAll();
    await new Promise((r) => setTimeout(r, 10));

    // User scrolls down to page 2 while page 1 fetch is still in flight
    const scrollP = storeB.ensureRangeLoaded(410, 440);
    gatedPage1.resolve({
      snapshotVersion: verB,
      totalCount: rowsB.length,
      offset: 200,
      rows: rowsB.slice(200, 400),
    });

    await Promise.all([refreshP, scrollP]);
    expect(storeB.registerLoadedVersion).toBe(2);
    for (let idx = 410; idx <= 440; idx++) {
      expect(storeB.getRowAt(idx)).not.toBeNull();
    }
    storeB.destroy();
  });

  test('Issue #1 PR#3 P2: background refresh superseding toggleSortDirection still delivers scroll-to-row-0 reset', async () => {
    const inner = new DemoLedgerBackend();
    const rows = Array.from({ length: 500 }, (_, idx) => ({
      kind: 'transaction' as const,
      transaction: {
        id: 2026110100000000 + idx,
        date: '2026-11-01',
        kind: 'standard' as const,
        status: 'cleared' as const,
        project: null,
        tags: [],
        memo: `Row-${idx}`,
        postings: [
          {
            index: 0,
            account: 'Assets:Bank:CMB',
            amount: '-10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
          {
            index: 1,
            account: 'Expenses:Food:Dining',
            amount: '10.00',
            currency: 'CNY',
            payee: null,
            tags: [],
            memo: null,
            autoTrading: false,
          },
        ],
      },
      balanceAssertion: null,
    }));

    let snapshotCb: ((evt: SnapshotPublishedEvent) => void) | null = null;
    let ver = 1;
    let gateOverview = false;
    const bgOverview = deferred<OverviewDto>();
    let gateSortQuery = false;
    const sortQuery = deferred<RegisterPageResponse>();
    let bgQuerySeen = false;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: ver,
        txCount: rows.length,
      }),
      getOverview: (p) => {
        if (gateOverview) {
          gateOverview = false;
          return bgOverview.promise;
        }
        return inner.getOverview(p);
      },
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        const ordered = req.sortDirection === 'asc' ? [...rows].reverse() : rows;
        const page: RegisterPageResponse = {
          snapshotVersion: ver,
          totalCount: ordered.length,
          offset: req.offset,
          rows: ordered.slice(req.offset, req.offset + req.limit),
        };
        if (gateSortQuery && req.sortDirection === 'asc') {
          gateSortQuery = false;
          return sortQuery.promise;
        }
        if (req.sortDirection === 'asc') {
          bgQuerySeen = true;
        }
        return page;
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (handlers) => {
        snapshotCb = handlers.onSnapshotPublished ?? null;
        return () => {
          snapshotCb = null;
        };
      },
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    await store.init();
    await store.ensureRangeLoaded(410, 440);
    store.selectedRowIndex = 421;
    const navSeqBeforeSort = store.selectionNavSeq;

    // 1. Background snapshot refresh starts and pauses at getOverview
    ver = 2;
    gateOverview = true;
    snapshotCb?.({ snapshotVersion: 2 });
    await new Promise((r) => setTimeout(r, 10));

    // 2. While background refresh is pending, user toggles sort direction -> pauses at sort queryRegister
    gateSortQuery = true;
    const sortP = store.toggleSortDirection();
    await new Promise((r) => setTimeout(r, 10));
    expect(store.sortDirection).toBe('asc');
    expect(store.selectedRowIndex).toBe(0);

    // 3. Background refresh completes overview and supersedes sort's reloadRegisterFromStart()!
    bgOverview.resolve(
      await inner.getOverview({ asOfDate: store.asOfDate, month: store.overviewMonth }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(bgQuerySeen).toBe(true);

    // 4. Stale sort query resolves after being superseded
    const ascRows = [...rows].reverse();
    sortQuery.resolve({
      snapshotVersion: 2,
      totalCount: ascRows.length,
      offset: 0,
      rows: ascRows.slice(0, 200),
    });
    await sortP;

    // Scroll-to-row-0 reset MUST have been delivered despite superseding background refresh!
    expect(store.selectedRowIndex).toBe(0);
    expect(store.selectionNavSeq).toBe(navSeqBeforeSort + 1);
    expect(store.getRowAt(0)?.transaction?.memo).toBe('Row-499');
    store.destroy();
  });

  test('Issue #1 PR#3 Round-2 P1: delayed reload() v2 reply never clears v3 lock & startup lock before failed summary blocks modal open', async () => {
    const inner = new DemoLedgerBackend();
    const lockedHealth: WorkspaceHealthDto = {
      isValid: false,
      usingLkg: true,
      mutationsLocked: true,
      syncConflictFiles: [],
      diagnostics: [
        {
          code: 'TOML_ERR',
          severity: 'error',
          file: 'journals/2026-11.toml',
          message: 'broken toml',
          entityId: null,
        },
      ],
    };

    // Part A: startup lock arrives before initial summary read fails -> UI MUST remain locked!
    const startupSummary = deferred<WorkspaceSummaryDto>();
    let startupValidityCb: ((h: WorkspaceHealthDto) => void) | null = null;
    const startupApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => startupSummary.promise,
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (r) => inner.queryRegister(r),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (h) => {
        startupValidityCb = h.onValidityChanged ?? null;
        return () => {
          startupValidityCb = null;
        };
      },
    };

    const startupStore = new LedgerStore(startupApi);
    const initP = startupStore.init();
    await new Promise((r) => setTimeout(r, 5));

    startupValidityCb?.(lockedHealth);
    startupSummary.reject(new Error('initial summary failed'));
    await initP;

    expect(startupStore.summary).toBeNull();
    expect(startupStore.isMutationsLocked).toBe(true);
    expect(startupStore.health?.isValid).toBe(false);
    startupStore.openNewTransaction();
    expect(startupStore.activeModal.kind).toBe('none');
    startupStore.destroy();

    // Part B: explicit reload() delayed v2 healthy reply arrives AFTER v3 lock (followed by failed summary read)
    const delayedReload = deferred<WorkspaceSummaryDto>();
    let validityCb: ((h: WorkspaceHealthDto) => void) | null = null;
    let ver = 1;
    let failSummary = false;

    const reloadApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => {
        if (failSummary) throw new Error('summary read failed');
        return { ...(await inner.getWorkspaceSummary()), snapshotVersion: ver };
      },
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: async (r) => ({ ...(await inner.queryRegister(r)), snapshotVersion: ver }),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => delayedReload.promise,
      subscribeEvents: async (h) => {
        validityCb = h.onValidityChanged ?? null;
        return () => {
          validityCb = null;
        };
      },
    };

    const reloadStore = new LedgerStore(reloadApi);
    reloadStore.registerViewPref = 'days';
    reloadStore.activePage = 'transactions';
    await reloadStore.init();
    const healthyV2 = { ...(await inner.getWorkspaceSummary()), snapshotVersion: 2 };

    const reloadP = reloadStore.reload();
    ver = 3;
    await reloadStore.refreshAll();
    validityCb?.(lockedHealth);
    expect(reloadStore.registerLoadedVersion).toBe(3);
    expect(reloadStore.isMutationsLocked).toBe(true);

    failSummary = true;
    delayedReload.resolve(healthyV2);
    await reloadP;

    expect(reloadStore.registerLoadedVersion).toBe(3);
    expect(reloadStore.summary!.snapshotVersion).toBe(3);
    expect(reloadStore.isMutationsLocked).toBe(true);
    reloadStore.destroy();
  });

  test('Issue #1 PR#3 Round-2 P2: untargeted Retry does not suppress v4 watcher event & reload() does not discard queued v2 event on transient account-tree failure', async () => {
    const inner = new DemoLedgerBackend();
    let overviewCalls = 0;
    let summaryVer = 3;
    let registerVer = 3;
    let failTree = false;
    let snapshotCb: ((evt: SnapshotPublishedEvent) => void) | null = null;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: summaryVer,
      }),
      getOverview: (p) => {
        overviewCalls++;
        return inner.getOverview(p);
      },
      getAccountTree: (p) => {
        if (failTree) return Promise.reject(new Error('transient account-tree error'));
        return inner.getAccountTree(p);
      },
      queryRegister: async (r) => ({
        ...(await inner.queryRegister(r)),
        snapshotVersion: registerVer,
      }),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: async () => {
        const s = { ...(await inner.getWorkspaceSummary()), snapshotVersion: summaryVer };
        // Backend synchronously emits snapshot-published during reloadWorkspace()
        snapshotCb?.({ snapshotVersion: summaryVer });
        return s;
      },
      subscribeEvents: async (h) => {
        snapshotCb = h.onSnapshotPublished ?? null;
        return () => {
          snapshotCb = null;
        };
      },
    };

    const store = new LedgerStore(api);
    await store.init();
    expect(store.summary!.snapshotVersion).toBe(3);

    // Part A: Untargeted Retry (refreshAll()) while backend advances v3 -> v4 mid-flight
    // (overview ran at v3, summary+register read v4) -> v4 watcher event MUST NOT be suppressed!
    overviewCalls = 0;
    summaryVer = 4;
    registerVer = 4;
    await store.refreshAll();
    expect(overviewCalls).toBe(1);

    snapshotCb?.({ snapshotVersion: 4 });
    await new Promise((r) => setTimeout(r, 15));
    expect(overviewCalls).toBe(2);

    // Part B: Explicit reload() at v5 encounters transient account-tree failure
    // -> queued v5 event MUST NOT be discarded in reload()'s finally block!
    summaryVer = 5;
    registerVer = 5;
    overviewCalls = 0;
    let treeCalls = 0;
    api.getAccountTree = (p) => {
      treeCalls++;
      if (treeCalls === 1) return Promise.reject(new Error('transient account-tree error'));
      return inner.getAccountTree(p);
    };

    await store.reload();
    await new Promise((r) => setTimeout(r, 20));

    // 1st call from reload()'s refreshAll (failed on tree), 2nd call from queued v5 event retry (succeeded!)
    expect(treeCalls).toBe(2);
    expect(overviewCalls).toBe(2);
    expect(store.refreshError).toBeNull();
    store.destroy();
  });

  test('Issue #1 PR#3 Round-2 P2: rapid scrolling past 6 convergence passes still fetches latest visible row 1420 at v2 & continuous version churn surfaces Retry error', async () => {
    const inner = new DemoLedgerBackend();
    const makeRows = (count: number): RegisterRowDto[] =>
      Array.from({ length: count }, (_, idx) => ({
        kind: 'transaction',
        transaction: {
          id: 2026110100000000 + idx,
          date: '2026-11-01',
          kind: 'standard',
          status: 'cleared',
          project: null,
          tags: [],
          memo: `Deep-${idx}`,
          postings: [
            {
              index: 0,
              account: 'Assets:Bank:CMB',
              amount: '-10.00',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
            {
              index: 1,
              account: 'Expenses:Food:Dining',
              amount: '10.00',
              currency: 'CNY',
              payee: null,
              tags: [],
              memo: null,
              autoTrading: false,
            },
          ],
        },
        balanceAssertion: null,
      }));

    // Part A: 6 rapid viewport moves during stable v2 refresh, ending at row 1420
    const rows = makeRows(1600);
    let ver = 1;
    let rapidScrollActive = false;
    let scrollMoves = 0;
    let storeRef: LedgerStore | null = null;

    const stableScrollApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: ver,
        txCount: rows.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        const res: RegisterPageResponse = {
          snapshotVersion: ver,
          totalCount: rows.length,
          offset: req.offset,
          rows: rows.slice(req.offset, req.offset + req.limit),
        };
        if (rapidScrollActive && scrollMoves < 6) {
          scrollMoves++;
          const nextStart = 200 + scrollMoves * 200; // Moves through 400, 600, 800, 1000, 1200, 1400
          void storeRef?.ensureRangeLoaded(nextStart, nextStart + 30);
        }
        return res;
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(stableScrollApi);
    store.registerViewPref = 'days';
    store.activePage = 'transactions';
    storeRef = store;
    await store.init();
    await store.ensureRangeLoaded(205, 235);
    store.selectedRowIndex = 220;

    ver = 2;
    rapidScrollActive = true;
    await store.refreshAll();
    rapidScrollActive = false;

    expect(store.registerLoadedVersion).toBe(2);
    expect(store.getRowAt(1420)?.transaction?.memo).toBe('Deep-1420');
    expect(store.refreshError).toBeNull();
    store.destroy();

    // Part B: Continuous backend version churn across every pass -> surfaces refreshError (Retry)
    let churnVer = 1;
    let churnActive = false;
    const churnRows = makeRows(400);

    const churnApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: churnVer,
        txCount: churnRows.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        if (churnActive) {
          churnVer++;
        }
        return {
          snapshotVersion: churnVer,
          totalCount: churnRows.length,
          offset: req.offset,
          rows: churnRows.slice(req.offset, req.offset + req.limit),
        };
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const churnStore = new LedgerStore(churnApi);
    churnStore.registerViewPref = 'days';
    churnStore.activePage = 'transactions';
    await churnStore.init();
    await churnStore.ensureRangeLoaded(205, 235);
    churnStore.selectedRowIndex = 0; // Require both page 0 and page 1

    churnActive = true;
    await expect(churnStore.refreshAll()).rejects.toThrow(/kept changing/i);
    // Register rows at v1 were NOT wiped to a skewed partial map
    expect(churnStore.registerLoadedVersion).toBe(1);
    expect(churnStore.getRowAt(220)?.transaction?.memo).toBe('Deep-220');
    churnStore.destroy();

    // Part C: 6 viewport moves (one per convergence pass) on stable v2 -> completes all 6
    // convergence passes cleanly, enters the post-convergence fallback ensureRangeLoaded(..., true)
    // for page 1400, and fails THAT fallback fetch -> must surface refreshError, keep
    // appliedRefreshVersion < 2, and retry on subsequent v2 watcher event!
    let verC = 1;
    let rapidMovesC = 0;
    let rapidActiveC = false;
    let inViewportMoveC = false;
    let failPage1400 = false;
    let retryPhaseC = false;
    const convergenceOffsetsC: number[] = [];
    let fallbackPage1400Throws = 0;
    let retryPage1400Calls = 0;
    let snapshotCbC: ((evt: SnapshotPublishedEvent) => void) | null = null;
    let storeCRef: LedgerStore | null = null;

    const failFallbackApi: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: verC,
        txCount: rows.length,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (filter, date) => inner.getRegisterFilterOptions(filter, date),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: async (req) => {
        if (retryPhaseC && req.offset === 1400) {
          retryPage1400Calls++;
        }
        // Fail ONLY the post-convergence fallback fetch for page 1400 (never the scroll gesture itself)
        if (failPage1400 && !inViewportMoveC && req.offset === 1400) {
          fallbackPage1400Throws++;
          throw new Error('page 1400 fallback network error');
        }
        const res: RegisterPageResponse = {
          snapshotVersion: verC,
          totalCount: rows.length,
          offset: req.offset,
          rows: rows.slice(req.offset, req.offset + req.limit),
        };
        // Advance viewport ONCE per convergence pass (200 -> 400 -> 600 -> 800 -> 1000 -> 1200 -> 1400),
        // without recursively triggering inside the nested ensureRangeLoaded call.
        if (
          rapidActiveC &&
          !inViewportMoveC &&
          rapidMovesC < 6 &&
          req.offset === 200 + rapidMovesC * 200
        ) {
          convergenceOffsetsC.push(req.offset);
          rapidMovesC++;
          const nextStart = 200 + rapidMovesC * 200 + 5; // 405, 605, 805, 1005, 1205, 1405
          inViewportMoveC = true;
          try {
            void storeCRef?.ensureRangeLoaded(nextStart, nextStart + 30);
          } finally {
            inViewportMoveC = false;
          }
        }
        return res;
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async (h) => {
        snapshotCbC = h.onSnapshotPublished ?? null;
        return () => {
          snapshotCbC = null;
        };
      },
    };

    const storeC = new LedgerStore(failFallbackApi);
    storeC.registerViewPref = 'days';
    storeC.activePage = 'transactions';
    storeCRef = storeC;
    await storeC.init();
    await storeC.ensureRangeLoaded(205, 235);
    storeC.selectedRowIndex = 220;

    verC = 2;
    rapidActiveC = true;
    failPage1400 = true;
    snapshotCbC?.({ snapshotVersion: 2 });
    await new Promise((r) => setTimeout(r, 25));

    // Prove all 6 convergence passes ran cleanly AND the post-convergence fallback for page 1400 was entered & failed!
    expect(convergenceOffsetsC).toEqual([200, 400, 600, 800, 1000, 1200]);
    expect(fallbackPage1400Throws).toBe(1);
    expect(storeC.refreshError).toMatch(/page 1400 fallback network error/);
    expect(storeC.getRowAt(1420)).toBeNull();

    // Subsequent v2 watcher event MUST NOT be suppressed (appliedRefreshVersion < 2) -> retries and loads row 1420!
    rapidActiveC = false;
    failPage1400 = false;
    retryPhaseC = true;
    snapshotCbC?.({ snapshotVersion: 2 });
    await new Promise((r) => setTimeout(r, 25));

    expect(retryPage1400Calls).toBeGreaterThanOrEqual(1);
    expect(storeC.refreshError).toBeNull();
    expect(storeC.registerLoadedVersion).toBe(2);
    expect(storeC.getRowAt(1420)?.transaction?.memo).toBe('Deep-1420');
    storeC.destroy();
  });

  test('POS draft date sync: moveSelectionByDay preserves ordinal index, out-of-filter preview debounces with previewGen guard and never mutates filter, and stale clearDraftSync(seq) is ignored', async () => {
    const inner = new DemoLedgerBackend();
    const previewRequests: RegisterPageRequest[] = [];
    const pendingByDate = new Map<string, ReturnType<typeof deferred<RegisterPageResponse>>>();

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      queryRegister: (req) => {
        if (req.limit === 50 && req.filter.dateFrom && req.filter.dateFrom === req.filter.dateTo) {
          previewRequests.push(req);
          const d = pendingByDate.get(req.filter.dateFrom);
          if (d) return d.promise;
        }
        return inner.queryRegister(req);
      },
      upsertTransaction: inner.upsertTransaction.bind(inner),
      createTransactionsBatch: inner.createTransactionsBatch.bind(inner),
      autoBalancePostings: (r) => inner.autoBalancePostings(r),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: () => Promise.resolve(() => {}),
    };

    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    await store.navigate('transactions');

    // Seed synthetic rows across 3 distinct days: Day A (2 rows), Day B (1 row), Day C (2 rows)
    const sample = store.getRowAt(0)!;
    const cloneOnDate = (idx: number, date: string): RegisterRowDto =>
      sample.kind === 'transaction' && sample.transaction
        ? {
            kind: 'transaction',
            transaction: { ...sample.transaction, id: 8000 + idx, date },
            balanceAssertion: null,
          }
        : {
            kind: 'balance',
            transaction: null,
            balanceAssertion: { ...sample.balanceAssertion!, id: 8000 + idx, date },
          };
    store.registerRows = new Map([
      [0, cloneOnDate(0, '2026-11-20')],
      [1, cloneOnDate(1, '2026-11-20')],
      [2, cloneOnDate(2, '2026-11-18')],
      [3, cloneOnDate(3, '2026-11-15')],
      [4, cloneOnDate(4, '2026-11-15')],
    ]);
    store.registerTotalCount = 5;
    store.selectedRowIndex = 1; // 2nd item of Day A

    // Jump right to Day B (only 1 item -> clamps to index 2)
    store.moveSelectionByDay(1);
    expect(store.selectedRowIndex).toBe(2);
    // Jump right to Day C (from 1st item of Day B -> 1st item of Day C, index 3)
    store.moveSelectionByDay(1);
    expect(store.selectedRowIndex).toBe(3);
    // Select 2nd item of Day C (index 4) and jump left twice -> lands on 1st/2nd item cleanly
    store.selectedRowIndex = 4;
    store.moveSelectionByDay(-1);
    expect(store.selectedRowIndex).toBe(2);

    // State A / State B on Transactions page: no preview query fired
    const filterBefore = { ...store.filter };
    store.setDraftSync('2026-11-20', 8000, 10, true);
    store.setDraftSync('2026-11-19', null, 10, true);
    await new Promise((r) => setTimeout(r, 150));
    expect(previewRequests).toHaveLength(0);
    expect(store.filter).toEqual(filterBefore);

    // State C (future date past default dateTo): debounces 120ms and guards out-of-order replies via previewGen
    const slowD1 = deferred<RegisterPageResponse>();
    const fastD2 = deferred<RegisterPageResponse>();
    pendingByDate.set('2028-01-10', slowD1);
    pendingByDate.set('2028-02-15', fastD2);

    store.setDraftSync('2028-01-10', null, 10, true);
    await new Promise((r) => setTimeout(r, 140));
    expect(previewRequests).toHaveLength(1);

    // Rapidly switch to 2028-02-15 before 2028-01-10 resolves
    store.setDraftSync('2028-02-15', null, 10, true);
    await new Promise((r) => setTimeout(r, 140));
    expect(previewRequests).toHaveLength(2);

    fastD2.resolve({
      snapshotVersion: 1,
      totalCount: 1,
      offset: 0,
      rows: [cloneOnDate(99, '2028-02-15')],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.draftDatePreview?.date).toBe('2028-02-15');
    expect(store.draftDatePreview?.totalCount).toBe(1);

    // Stale reply for 2028-01-10 arrives late -> must be discarded!
    slowD1.resolve({
      snapshotVersion: 1,
      totalCount: 4,
      offset: 0,
      rows: [cloneOnDate(98, '2028-01-10')],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.draftDatePreview?.date).toBe('2028-02-15');
    expect(store.draftDatePreview?.totalCount).toBe(1);
    expect(store.filter).toEqual(filterBefore);

    // Stale clearDraftSync from an older modal seq (9) must NOT wipe seq 10
    store.clearDraftSync(9);
    expect(store.activeDraftDate).toBe('2028-02-15');
    store.clearDraftSync(10);
    expect(store.activeDraftDate).toBeNull();
    expect(store.draftDatePreview).toBeNull();

    // Rejected preview IPC sets explicit error instead of reporting a clean zero-entry day
    const failDef = deferred<RegisterPageResponse>();
    pendingByDate.set('2029-05-01', failDef);
    store.setDraftSync('2029-05-01', null, 11, true);
    await new Promise((r) => setTimeout(r, 140));
    failDef.reject(new Error('Preview backend unavailable'));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.draftDatePreview?.date).toBe('2029-05-01');
    expect(store.draftDatePreview?.loading).toBe(false);
    expect(store.draftDatePreview?.error).toContain('Preview backend unavailable');

    store.destroy();
  });

  test('partially loaded 1,000-row page resolves unloaded chunks for draft alignment and day-arrow navigation', async () => {
    const inner = new DemoLedgerBackend();
    const basePage = await inner.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 10,
      sortDirection: 'desc',
    });
    const template = basePage.rows[0]!;
    const makeRow = (idx: number, date: string): RegisterRowDto =>
      template.kind === 'transaction'
        ? {
            kind: 'transaction',
            transaction: { ...template.transaction!, id: 90000 + idx, date },
            balanceAssertion: null,
          }
        : {
            kind: 'balance',
            transaction: null,
            balanceAssertion: { ...template.balanceAssertion!, id: 90000 + idx, date },
          };

    // 1,400 rows total across 2 pages:
    // rows 0..197: 2026-11-20, rows 198..204: 2026-10-05 (crosses 199->200 chunk boundary!), rows 205..999: 2026-09-15, rows 1000..1399: 2026-05-01
    const allRows: RegisterRowDto[] = [];
    for (let i = 0; i < 1400; i++) {
      const d =
        i < 198 ? '2026-11-20' : i < 205 ? '2026-10-05' : i < 1000 ? '2026-09-15' : '2026-05-01';
      allRows.push(makeRow(i, d));
    }

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: async (req) => {
        if (req.filter.dateFrom && req.filter.dateFrom === req.filter.dateTo) {
          const matched = allRows.filter(
            (r) =>
              (r.kind === 'transaction' ? r.transaction?.date : r.balanceAssertion?.date) ===
              req.filter.dateFrom,
          );
          return {
            snapshotVersion: 1,
            totalCount: matched.length,
            offset: 0,
            rows: matched.slice(0, req.limit),
          };
        }
        return {
          snapshotVersion: 1,
          totalCount: allRows.length,
          offset: req.offset,
          rows: allRows.slice(req.offset, req.offset + req.limit),
        };
      },
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    await store.navigate('transactions');
    expect(store.registerTotalCount).toBe(1400);
    expect(store.registerRows.has(250)).toBe(false);

    // 1. row 250 ('2026-09-15') is on Page 1, NOT out-of-page, even while only 0..199 are initially loaded
    expect(store.isDraftDateOutOfRegisterSpan('2026-09-15')).toBe(false);

    // 2. Day-arrow navigation from row 198 ('2026-10-05', spanning 198..204 across chunk 0->1) loads chunk 1 and lands on row 205 ('2026-09-15')
    store.selectedRowIndex = 198;
    store.moveSelectionByDay(1);
    await new Promise((r) => setTimeout(r, 25));
    expect(store.selectedRowIndex).toBe(205);
    expect(store.getSelectedRowDate()).toBe('2026-09-15');

    // 3. Setting draft sync to '2026-05-01' (on Page 2, row 1000+) resolves Page 1 tail and triggers out-of-page preview
    store.setDraftSync('2026-05-01', null, 1, true);
    await new Promise((r) => setTimeout(r, 170));
    expect(store.isDraftDateOutOfRegisterSpan('2026-05-01')).toBe(true);
    expect(store.draftDatePreview?.date).toBe('2026-05-01');
    expect(store.draftDatePreview?.totalCount).toBe(400);

    store.destroy();
  });

  test('Pass-2 edge cases: slice-filtered unloaded Page 1 row resolves in place, ArrowLeft never stalls on long day, and failed chunk load never retries in a loop', async () => {
    const inner = new DemoLedgerBackend();
    const basePage = await inner.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 10,
      sortDirection: 'desc',
    });
    const template = basePage.rows[0]!;
    const makeTxRow = (idx: number, date: string): RegisterRowDto => ({
      kind: 'transaction',
      transaction: { ...template.transaction!, id: 95000 + idx, date, status: 'cleared' },
      balanceAssertion: null,
    });

    // 600 cleared rows: rows 0..197 = 2026-11-20, rows 198..449 = 2026-10-05 (long 252-row day!), rows 450..599 = 2026-09-15
    const rows600: RegisterRowDto[] = [];
    for (let i = 0; i < 600; i++) {
      rows600.push(makeTxRow(i, i < 198 ? '2026-11-20' : i < 450 ? '2026-10-05' : '2026-09-15'));
    }

    let failChunkRequests = false;
    let chunkRequestCount = 0;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: async (req) => {
        if (req.offset > 0) {
          chunkRequestCount++;
          if (failChunkRequests) {
            throw new Error('Chunk read failure');
          }
        }
        if (req.filter.dateFrom && req.filter.dateFrom === req.filter.dateTo) {
          const matched = rows600.filter((r) => r.transaction?.date === req.filter.dateFrom);
          return {
            snapshotVersion: 1,
            totalCount: matched.length,
            offset: 0,
            rows: matched.slice(0, req.limit),
          };
        }
        return {
          snapshotVersion: 1,
          totalCount: rows600.length,
          offset: req.offset,
          rows: rows600.slice(req.offset, req.offset + req.limit),
        };
      },
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    await store.init();
    await store.setRegisterViewPref('days');
    await store.navigate('transactions');
    await store.setFilter({ status: 'cleared' });
    expect(store.registerRows.has(250)).toBe(false);

    // 1. ArrowLeft from row 198 (start of 252-row Day 2, with rows 200..599 still unloaded) jumps immediately to row 0 with ZERO chunk fetches!
    chunkRequestCount = 0;
    store.selectedRowIndex = 198;
    store.moveSelectionByDay(-1);
    expect(store.selectedRowIndex).toBe(0);
    expect(chunkRequestCount).toBe(0);

    // 2. Rejected chunk load during draft resolution rejects ONCE (no retry loop!) and falls back to State C preview
    failChunkRequests = true;
    chunkRequestCount = 0;
    store.setDraftSync('2026-09-15', null, 1, true);
    await new Promise((r) => setTimeout(r, 170));
    expect(chunkRequestCount).toBe(1);
    expect(store.isDraftDateOutOfRegisterSpan('2026-09-15')).toBe(true);
    expect(store.draftDatePreview?.date).toBe('2026-09-15');

    // 3. Re-filter with healthy chunk IPC and status='cleared' -> unloaded matching row 460 ('2026-09-15') resolves into Page 1 (NOT out-of-filter!)
    failChunkRequests = false;
    store.clearDraftSync(1);
    await store.setFilter({ status: 'cleared', search: null });
    // Force fresh reload so only 0..199 are loaded under status='cleared'
    await store.refreshAll();
    expect(store.registerRows.has(460)).toBe(false);
    store.setDraftSync('2026-09-15', null, 2, true);
    await new Promise((r) => setTimeout(r, 40));
    expect(store.registerRows.has(460)).toBe(true);
    expect(store.isDraftDateOutOfRegisterSpan('2026-09-15')).toBe(false);
    expect(store.draftDatePreview).toBeNull();

    store.destroy();
  });

  test('Bookshelf mode: single open month accordion evicts prior rows, yearly pagination switches cleanly, smart auto-flatten activates on narrow filters, and draft date flips books', async () => {
    const inner = new DemoLedgerBackend();
    const monthQueries: RegisterPageRequest[] = [];

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (req) => {
        monthQueries.push(req);
        return inner.queryRegister(req);
      },
      getRegisterArchiveIndex: (req) => inner.getRegisterArchiveIndex(req),
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      createTransactionsBatch: inner.createTransactionsBatch.bind(inner),
      autoBalancePostings: (r) => inner.autoBalancePostings(r),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    await store.setRegisterViewPref('books');
    await store.init();
    await store.navigate('transactions');

    // Default unfiltered Bookshelf: closed monthly spines, zero open-month rows loaded in memory
    expect(store.effectiveRegisterViewMode).toBe('books');
    expect(store.isBookshelfActive).toBe(true);
    expect(store.activeArchiveYear).toBe(2026);
    expect(store.activeArchiveYearMonths.map((m) => m.yearMonth)).toEqual([
      '2026-11',
      '2026-10',
      '2026-09',
    ]);
    expect(store.openArchiveMonth).toBeNull();
    expect(store.archiveMonthRows.size).toBe(0);
    expect(store.getSelectedRow()).toBeNull();

    // Opening 2026-11 lazily queries ONLY 2026-11-01..2026-11-30
    monthQueries.length = 0;
    await store.toggleArchiveMonth('2026-11');
    expect(store.openArchiveMonth).toBe('2026-11');
    expect(store.archiveMonthRows.size).toBeGreaterThan(0);
    expect(monthQueries).toHaveLength(1);
    expect(monthQueries[0]!.filter.dateFrom).toBe('2026-11-01');
    expect(monthQueries[0]!.filter.dateTo).toBe('2026-11-30');
    for (const r of store.archiveMonthRows.values()) {
      const d = r.kind === 'transaction' ? r.transaction!.date : r.balanceAssertion!.date;
      expect(d.startsWith('2026-11')).toBe(true);
    }

    // Opening 2026-10 closes 2026-11 (single-month accordion) and replaces archiveMonthRows with ONLY 2026-10
    await store.toggleArchiveMonth('2026-10');
    expect(store.openArchiveMonth).toBe('2026-10');
    expect(store.archiveMonthRows.size).toBeGreaterThan(0);
    for (const r of store.archiveMonthRows.values()) {
      const d = r.kind === 'transaction' ? r.transaction!.date : r.balanceAssertion!.date;
      expect(d.startsWith('2026-10')).toBe(true);
    }

    // Draft date changing to another existing month while a book is open auto-flips the open book!
    store.setDraftSync('2026-09-01', null, 1, true);
    await new Promise((r) => setTimeout(r, 20));
    expect(store.openArchiveMonth).toBe('2026-09');
    store.clearDraftSync(1);

    // Folding closed immediately frees all archiveMonthRows
    store.closeArchiveMonth();
    expect(store.openArchiveMonth).toBeNull();
    expect(store.archiveMonthRows.size).toBe(0);

    // Smart Auto-Flatten: filtering a specific Project narrows to <=30 rows -> auto-flattens to Days
    await store.setFilter({ project: 'Tokyo Autumn Trip' });
    expect(store.isArchiveAutoFlattened).toBe(true);
    expect(store.effectiveRegisterViewMode).toBe('days');

    // Manual override returns to Bookshelf mode while filter stays active
    store.overrideAutoFlattenToBooks();
    expect(store.isArchiveAutoFlattened).toBe(false);
    expect(store.effectiveRegisterViewMode).toBe('books');

    // Changing filter resets manualBooksOverride
    await store.setFilter({ project: 'Home Renovation 2026' });
    expect(store.isArchiveAutoFlattened).toBe(true);
    expect(store.effectiveRegisterViewMode).toBe('days');

    // Resetting filter restores unfiltered Bookshelf mode
    await store.resetFilter();
    expect(store.isArchiveAutoFlattened).toBe(false);
    expect(store.effectiveRegisterViewMode).toBe('books');

    store.destroy();
  });

  test('Review P1 #2: consumer-driven reads skip flat rows on Dashboard/closed Books and release hidden book in Days', async () => {
    const inner = new DemoLedgerBackend();
    let queryCalls = 0;
    let archiveCalls = 0;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      queryRegister: (r) => {
        queryCalls++;
        return inner.queryRegister(r);
      },
      getRegisterArchiveIndex: (r) => {
        archiveCalls++;
        return inner.getRegisterArchiveIndex(r);
      },
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'books';

    // 1. Cold startup on Dashboard issues 0 queryRegister & 0 getRegisterArchiveIndex calls and retains 0 rows
    await store.init();
    expect(queryCalls).toBe(0);
    expect(archiveCalls).toBe(0);
    expect(store.registerRows.size).toBe(0);

    // 2. Navigating to Transactions in closed Bookshelf mode fetches ONLY the archive index (0 detail row queries)
    await store.navigate('transactions');
    expect(archiveCalls).toBe(1);
    expect(queryCalls).toBe(0);
    expect(store.registerRows.size).toBe(0);

    // 3. Opening a month fetches ONLY that month; switching to Days closes the hidden book & loads flat rows
    await store.toggleArchiveMonth('2026-11');
    expect(store.openArchiveMonth).toBe('2026-11');
    expect(queryCalls).toBe(1);

    queryCalls = 0;
    archiveCalls = 0;
    await store.setRegisterViewPref('days');
    expect(store.openArchiveMonth).toBeNull();
    expect(store.archiveMonthRows.size).toBe(0);
    expect(queryCalls).toBe(1);
    expect(store.registerRows.size).toBeGreaterThan(0);

    // 4. Subsequent refresh in Days mode refreshes ONLY flat rows (never reloads archive index or closed book)
    queryCalls = 0;
    archiveCalls = 0;
    await store.refreshAll();
    expect(queryCalls).toBe(1);
    expect(archiveCalls).toBe(0);

    // 5. Switching back to Books clears flat registerRows and loads archive index only
    queryCalls = 0;
    archiveCalls = 0;
    await store.setRegisterViewPref('books');
    expect(store.registerRows.size).toBe(0);
    expect(archiveCalls).toBe(1);
    expect(queryCalls).toBe(0);

    store.destroy();
  });

  test('Review P2 #3, #4, #5: archive converges index+month snapshotVersion, preserves selected chunk on refresh, and steps across chunk boundary on first keystroke', async () => {
    const inner = new DemoLedgerBackend();
    const basePage = await inner.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 5,
      sortDirection: 'desc',
    });
    const sample = basePage.rows.find((r) => r.kind === 'transaction')!;

    // 320 rows in 2026-11: rows 0..199 on 2026-11-20, rows 200..319 on 2026-11-18
    const monthRows: RegisterRowDto[] = Array.from({ length: 320 }, (_, i) => ({
      kind: 'transaction',
      transaction: {
        ...sample.transaction!,
        id: 70000 + i,
        date: i < 200 ? '2026-11-20' : '2026-11-18',
        memo: `Nov-${i}`,
      },
      balanceAssertion: null,
    }));

    let indexVersion = 1;
    let monthVersion = 1;
    let skewOnce = false;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: async () => ({
        ...(await inner.getWorkspaceSummary()),
        snapshotVersion: monthVersion,
      }),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterArchiveIndex: async () => {
        const ver = indexVersion;
        if (skewOnce && ver === 1) {
          indexVersion = 2;
        }
        return {
          snapshotVersion: ver,
          totalCount: monthRows.length,
          years: [2026],
          months: [
            {
              year: 2026,
              month: 11,
              yearMonth: '2026-11',
              txCount: monthRows.length,
              balanceCount: 0,
              dayCount: 2,
              pendingCount: 0,
              failedAssertionCount: 0,
            },
          ],
        };
      },
      queryRegister: async (req) => ({
        snapshotVersion: monthVersion,
        totalCount: monthRows.length,
        offset: req.offset,
        rows: monthRows.slice(req.offset, req.offset + req.limit),
      }),
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'books';
    await store.init();
    await store.navigate('transactions');
    await store.toggleArchiveMonth('2026-11');

    // P2 #5: row 0 is on 2026-11-20 (rows 0..199); first Right arrow loads row 200 (2026-11-18) AND moves selection immediately
    store.archiveMonthSelectedIndex = 0;
    expect(store.archiveMonthRows.has(200)).toBe(false);
    store.moveSelectionByDay(1);
    await new Promise((r) => setTimeout(r, 25));
    expect(store.archiveMonthSelectedIndex).toBe(200);
    expect(store.getSelectedRow()?.transaction?.memo).toBe('Nov-200');

    // P2 #4 + P2 #3: select row 299, skew index v1 vs month v2 on refresh -> converges BOTH to v2 AND preserves page 1 (200..319)!
    store.archiveMonthSelectedIndex = 299;
    skewOnce = true;
    indexVersion = 1;
    monthVersion = 2;
    await store.refreshArchiveState(true);
    expect(store.archiveIndexLoadedVersion).toBe(2);
    expect(store.archiveMonthLoadedVersion).toBe(2);
    expect(store.archiveIndex?.snapshotVersion).toBe(2);
    expect(store.archiveMonthSelectedIndex).toBe(299);
    expect(store.getSelectedRow()?.transaction?.memo).toBe('Nov-299');

    store.destroy();
  });

  test('Review P2 #6, #8, #9: draft temporary year & filtered closed book membership, first-page open error, and explicit Books toggle override', async () => {
    const inner = new DemoLedgerBackend();
    let failMonthRead = false;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => inner.getOverview(p),
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterArchiveIndex: (r) => inner.getRegisterArchiveIndex(r),
      queryRegister: (r) => {
        if (failMonthRead) return Promise.reject(new Error('Month shard unreadable'));
        return inner.queryRegister(r);
      },
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    store.registerViewPref = 'books';
    await store.init();
    await store.navigate('transactions');

    // P2 #6 (Case 1): On 2026 shelf, in-range draft dated 2025-03-15 creates temporary draft year 2025
    store.setDraftSync('2025-03-15', null, 1, true);
    expect(store.isDraftDateOutOfRegisterSpan('2025-03-15')).toBe(false);
    expect(store.activeArchiveYear).toBe(2025);
    expect(store.archiveYearsForPager).toContain(2025);
    store.clearDraftSync(1);
    expect(store.activeArchiveYear).toBe(2026);
    expect(store.archiveYearsForPager).not.toContain(2025);

    // P2 #8: Failed first month read sets archiveMonthError & refreshError without unhandled rejection
    failMonthRead = true;
    await store.toggleArchiveMonth('2026-11');
    expect(store.openArchiveMonth).toBe('2026-11');
    expect(store.archiveMonthError).toContain('Month shard unreadable');
    expect(store.refreshError).toContain('Month shard unreadable');

    // Retry succeeds cleanly once backend recovers
    failMonthRead = false;
    await store.reloadOpenArchiveMonth();
    expect(store.archiveMonthError).toBeNull();
    expect(store.archiveMonthRows.size).toBeGreaterThan(0);
    store.closeArchiveMonth();

    // P2 #9: Clicking Books button directly (setRegisterViewPref('books')) while auto-flattened overrides back to Books
    await store.setFilter({ project: 'Tokyo Autumn Trip' });
    expect(store.isArchiveAutoFlattened).toBe(true);
    expect(store.effectiveRegisterViewMode).toBe('days');
    await store.setRegisterViewPref('books');
    expect(store.effectiveRegisterViewMode).toBe('books');
    expect(store.isArchiveAutoFlattened).toBe(false);

    // P2 #6 (Case 2): Under project filter with closed Books manually selected, matching month 2026-10 is NOT classified out-of-filter
    expect(store.isDraftDateOutOfRegisterSpan('2026-10-12')).toBe(false);
    expect(store.isDraftDateOutOfRegisterSpan('2026-01-05')).toBe(true);

    store.destroy();
  });

  test('Analytics lazy loading, stale async discard, dashboard range window, and future/single-date drills', async () => {
    const inner = new DemoLedgerBackend();
    const calls = {
      cashflow: 0,
      breakdown: 0,
      networth: 0,
      activity: 0,
      overviewRanges: [] as Array<number | undefined>,
    };

    let holdFirstCashflow = false;
    let releaseHeldCashflow: (() => void) | null = null;

    const api: LedgerApi = {
      ...inner,
      mode: 'demo',
      getWorkspaceSummary: () => inner.getWorkspaceSummary(),
      getOverview: (p) => {
        calls.overviewRanges.push(p?.rangeMonths);
        return inner.getOverview(p);
      },
      getAccountTree: (p) => inner.getAccountTree(p),
      getRegisterArchiveIndex: (r) => inner.getRegisterArchiveIndex(r),
      queryRegister: (r) => inner.queryRegister(r),
      getRegisterFilterOptions: (f, d) => inner.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => inner.getAutocompleteCatalog(),
      getCashflowAnalytics: async (p) => {
        calls.cashflow++;
        if (holdFirstCashflow) {
          holdFirstCashflow = false;
          await new Promise<void>((resolve) => {
            releaseHeldCashflow = resolve;
          });
        }
        return inner.getCashflowAnalytics(p);
      },
      getHierarchyBreakdown: (p) => {
        calls.breakdown++;
        return inner.getHierarchyBreakdown(p);
      },
      getNetWorthAnalytics: (p) => {
        calls.networth++;
        return inner.getNetWorthAnalytics(p);
      },
      getActivityAnalytics: (p) => {
        calls.activity++;
        return inner.getActivityAnalytics(p);
      },
      getFxHistory: (p) => inner.getFxHistory(p),
      upsertTransaction: inner.upsertTransaction.bind(inner),
      deleteTransaction: inner.deleteTransaction.bind(inner),
      createBalanceAssertion: (i) => inner.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => inner.deleteBalanceAssertion(id),
      undoLastAction: () => inner.undoLastAction(),
      redoLastAction: () => inner.redoLastAction(),
      reloadWorkspace: () => inner.reloadWorkspace(),
      syncLatestFxRates: () => inner.syncLatestFxRates(),
      subscribeEvents: async () => () => {},
    };

    const store = new LedgerStore(api);
    await store.init();

    // 1. Cold start on Dashboard issues ZERO analytics calls
    expect(calls).toMatchObject({ cashflow: 0, breakdown: 0, networth: 0, activity: 0 });

    // 2. Dashboard range selector passes rangeMonths when 12 or 60
    calls.overviewRanges.length = 0;
    await store.setDashboardRangeMonths(12);
    expect(store.dashboardRangeMonths).toBe(12);
    expect(calls.overviewRanges).toEqual([12]);
    expect(store.overview?.monthlySeries).toHaveLength(12);

    // 3. Navigating to Analytics lazily loads ONLY the active sub-tab (cashflow)
    await store.navigate('analytics');
    expect(calls).toMatchObject({ cashflow: 1, breakdown: 0, networth: 0, activity: 0 });
    expect(store.cashflowAnalytics).not.toBeNull();

    // 4. Switching sub-tabs lazily loads ONLY the newly selected tab
    await store.setAnalyticsTab('breakdown');
    expect(calls).toMatchObject({ cashflow: 1, breakdown: 1, networth: 0, activity: 0 });
    expect(store.hierarchyBreakdown?.root.account).toBe('Expenses');

    await store.setAnalyticsTab('networth');
    expect(calls).toMatchObject({ cashflow: 1, breakdown: 1, networth: 1, activity: 0 });
    expect(store.netWorthAnalytics).not.toBeNull();

    await store.setAnalyticsTab('activity');
    expect(calls).toMatchObject({ cashflow: 1, breakdown: 1, networth: 1, activity: 1 });
    expect(store.activityAnalytics).not.toBeNull();

    // 5. Stale async response protection via analyticsGen
    await store.setAnalyticsTab('cashflow');
    holdFirstCashflow = true;
    const stalePromise = store.setAnalyticsCashflowMonths(6);
    const freshPromise = store.setAnalyticsCashflowMonths(36);
    await freshPromise;
    expect(store.cashflowAnalytics?.monthlySeries).toHaveLength(36);
    releaseHeldCashflow?.();
    await stalePromise;
    expect(store.cashflowAnalytics?.monthlySeries).toHaveLength(36);

    holdFirstCashflow = true;
    const abandoned = store.setAnalyticsCashflowMonths(6);
    await store.navigate('dashboard');
    await store.setFilter({ project: 'Tokyo Autumn Trip' });
    releaseHeldCashflow?.();
    await abandoned;
    expect(store.cashflowAnalytics?.monthlySeries).toHaveLength(36);
    expect(store.analyticsLoading).toBe(false);

    // 6. Future month and single-date drill helpers navigate to transactions with exact bounds
    await store.drillToFutureMonth('2027-02');
    expect(store.activePage).toBe('transactions');
    expect(store.filter.dateFrom).toBe('2027-02-01');
    expect(store.filter.dateTo).toBe('2027-02-28');

    await store.drillToSingleDate('2026-11-15');
    expect(store.activePage).toBe('transactions');
    expect(store.filter.dateFrom).toBe('2026-11-15');
    expect(store.filter.dateTo).toBe('2026-11-15');

    store.destroy();
  });

  test('Analytics tab caching, openAccountView cancellation, drillToFutureMonth filterResetSeq, activity year clamping & ownerMode refreshAll', async () => {
    const inner = new DemoLedgerBackend();
    const calls = {
      cashflow: 0,
      breakdown: 0,
      networth: 0,
      activity: 0,
    };
    const requestedYears: Array<number | null | undefined> = [];
    const requestedGroupBys: Array<string | undefined> = [];
    let holdCashflow = false;
    let releaseCashflow: (() => void) | null = null;
    let flipOwnerModeOnNextSummary = false;

    const wrapDemoBackend = (base: DemoLedgerBackend): LedgerApi => ({
      mode: 'demo',
      getWorkspaceSummary: async () => {
        if (flipOwnerModeOnNextSummary) {
          Object.assign(base, { ownerMode: true });
        }
        return base.getWorkspaceSummary();
      },
      getOverview: (p) => base.getOverview(p),
      getAccountTree: (p) => base.getAccountTree(p),
      getRegisterArchiveIndex: (r) => base.getRegisterArchiveIndex(r),
      queryRegister: (r) => base.queryRegister(r),
      getRegisterFilterOptions: (f, d) => base.getRegisterFilterOptions(f, d),
      getAutocompleteCatalog: () => base.getAutocompleteCatalog(),
      autoBalancePostings: (req) => base.autoBalancePostings(req),
      getCashflowAnalytics: async (p) => {
        calls.cashflow++;
        if (holdCashflow) {
          holdCashflow = false;
          await new Promise<void>((resolve) => {
            releaseCashflow = resolve;
          });
        }
        return base.getCashflowAnalytics(p);
      },
      getHierarchyBreakdown: (p) => {
        calls.breakdown++;
        return base.getHierarchyBreakdown(p);
      },
      getNetWorthAnalytics: (p) => {
        calls.networth++;
        requestedGroupBys.push(p?.groupBy);
        return base.getNetWorthAnalytics(p);
      },
      getActivityAnalytics: (p) => {
        calls.activity++;
        requestedYears.push(p?.year);
        return base.getActivityAnalytics(p);
      },
      getFxHistory: (p) => base.getFxHistory(p),
      upsertTransaction: base.upsertTransaction.bind(base),
      createTransactionsBatch: base.createTransactionsBatch.bind(base),
      deleteTransaction: base.deleteTransaction.bind(base),
      createBalanceAssertion: (i) => base.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => base.deleteBalanceAssertion(id),
      undoLastAction: () => base.undoLastAction(),
      redoLastAction: () => base.redoLastAction(),
      reloadWorkspace: () => base.reloadWorkspace(),
      syncLatestFxRates: () => base.syncLatestFxRates(),
      subscribeEvents: (h) => base.subscribeEvents(h),
    });

    const store = new LedgerStore(wrapDemoBackend(inner));
    await store.init();

    // 1. setAnalyticsTab caches clean loaded tabs without re-fetching
    await store.navigate('analytics');
    expect(calls.cashflow).toBe(1);
    await store.setAnalyticsTab('breakdown');
    expect(calls.breakdown).toBe(1);
    await store.setAnalyticsTab('cashflow');
    expect(calls.cashflow).toBe(1);

    // 2. openAccountView cancels in-flight analytics request even when accountPrefix is unchanged
    await store.setFilter({ accountPrefix: 'Assets:Bank:CMB' });
    await store.navigate('analytics');
    const baselineCashflow = store.cashflowAnalytics;
    holdCashflow = true;
    const inflightAnalytics = store.setAnalyticsCashflowMonths(36);
    expect(store.analyticsLoading).toBe(true);
    await store.openAccountView('Assets:Bank:CMB');
    expect(store.activePage).toBe('accounts');
    expect(store.analyticsLoading).toBe(false);
    releaseCashflow?.();
    await inflightAnalytics;
    expect(store.cashflowAnalytics).toBe(baselineCashflow);

    // 3. drillToFutureMonth bumps filterResetSeq; drillToFutureDate preserves active slice filters while releasing historical cutoff
    const seqBefore = store.filterResetSeq;
    await store.drillToFutureMonth('2027-02');
    expect(store.filterResetSeq).toBe(seqBefore + 1);
    expect(store.activePage).toBe('transactions');
    expect(store.filter.dateFrom).toBe('2027-02-01');
    expect(store.filter.dateTo).toBe('2027-02-28');

    await store.setAsOfDate('2026-10-15');
    await store.setFilter({ payee: 'Landlord Chen', project: 'Home Renovation 2026' });
    const seqBeforeDateDrill = store.filterResetSeq;
    await store.drillToFutureDate('2027-01-05');
    expect(store.filterResetSeq).toBe(seqBeforeDateDrill + 1);
    expect(store.activePage).toBe('transactions');
    expect(store.registerCutoff).toBeNull();
    expect(store.filter.dateFrom).toBe('2027-01-05');
    expect(store.filter.dateTo).toBe('2027-01-05');
    expect(store.filter.payee).toBe('Landlord Chen');
    expect(store.filter.project).toBe('Home Renovation 2026');
    await store.resetFilter();

    // 4. analyticsActivityYear is clamped when asOfDate moves to an earlier year
    await store.navigate('analytics');
    await store.setAnalyticsTab('activity');
    await store.setAnalyticsActivityYear(2026);
    expect(store.analyticsActivityYear).toBe(2026);
    await store.setAsOfDate('2025-06-15');
    expect(store.analyticsActivityYear).toBe(2025);
    expect(requestedYears[requestedYears.length - 1]).toBe(2025);

    // 5. refreshAll refreshes networth with updated ownerMode when ownerMode flips
    await store.setAsOfDate('2026-11-29');
    await store.setAnalyticsTab('networth');
    await store.setAnalyticsNetWorthGroupBy('owner');
    requestedGroupBys.length = 0;
    flipOwnerModeOnNextSummary = true;
    await store.refreshAll();
    expect(store.ownerMode).toBe(true);
    expect(requestedGroupBys[requestedGroupBys.length - 1]).toBe('owner');
    expect(store.netWorthAnalytics?.ownerModeEnabled).toBe(true);

    store.destroy();
  });

  test('Git Backup state, event propagation, mutation lock guard, and resolution actions', async () => {
    const inner = new DemoLedgerBackend();
    let terminalOpened = 0;
    let folderOpened = 0;
    const origTerm = inner.openWorkspaceInTerminal.bind(inner);
    const origFolder = inner.openWorkspaceInFolder.bind(inner);
    inner.openWorkspaceInTerminal = async () => {
      terminalOpened += 1;
      return origTerm();
    };
    inner.openWorkspaceInFolder = async () => {
      folderOpened += 1;
      return origFolder();
    };

    const store = new LedgerStore(inner);
    await store.init();

    expect(store.gitBackup?.phase).toBe('disabled');
    expect(store.isMutationsLocked).toBe(false);

    // Initialize Git backup and update adjustable timers
    const inited = await store.initGitBackup(false);
    expect(inited?.repoInitialized).toBe(true);
    expect(store.gitBackup?.settings.enabled).toBe(true);

    const updated = await store.updateGitBackupSettings({
      enabled: true,
      autoCommitDebounceSeconds: 15,
      autoSyncIntervalMinutes: 5,
    });
    expect(updated?.settings.autoCommitDebounceSeconds).toBe(15);
    expect(updated?.settings.autoSyncIntervalMinutes).toBe(5);

    const synced = await store.syncGitBackupNow();
    expect(synced?.phase).toBe('local-only');
    expect(store.isMutationsLocked).toBe(false);

    // Event transition into diverged-mergeable locks mutations and notifies user
    inner.setDemoGitDivergence('diverged-mergeable');
    expect(store.gitBackup?.phase).toBe('diverged-mergeable');
    expect(store.isMutationsLocked).toBe(true);
    expect(store.toasts.at(-1)?.tone).toBe('warning');
    expect(store.toasts.at(-1)?.message).toContain('Git history diverged');

    // Guarded actions are blocked while Git divergence lock is active
    store.openNewTransaction();
    expect(store.activeModal.kind).toBe('none');
    expect(store.toasts.at(-1)?.message).toContain('Git divergence');

    // One-Click Merge resolves divergence and unlocks mutations
    const resolved = await store.resolveGitConflict('merge');
    expect(resolved?.mutationsLocked).toBe(false);
    expect(store.isMutationsLocked).toBe(false);
    expect(store.gitBackup?.lastBackupBranch).toMatch(/^yap-backup\/local-/);

    // Event transition into diverged-conflict refuses merge and unlocks on keep-local
    inner.setDemoGitDivergence('diverged-conflict');
    expect(store.gitBackup?.phase).toBe('diverged-conflict');
    expect(store.isMutationsLocked).toBe(true);
    expect(store.toasts.at(-1)?.tone).toBe('error');

    const refusedMerge = await store.resolveGitConflict('merge');
    expect(refusedMerge).toBeNull();
    expect(store.isMutationsLocked).toBe(true);
    expect(store.gitBackupError).toContain('refused');

    const keptLocal = await store.resolveGitConflict('keep-local');
    expect(keptLocal?.mutationsLocked).toBe(false);
    expect(store.isMutationsLocked).toBe(false);
    expect(store.gitBackup?.lastBackupBranch).toMatch(/^yap-backup\/remote-/);

    await store.openWorkspaceInTerminal();
    await store.openWorkspaceInFolder();
    expect(terminalOpened).toBe(1);
    expect(folderOpened).toBe(1);

    store.destroy();
  });

  test('Git Backup ignores out-of-order statusVersion updates, resets on init, and warns when push fails after conflict resolution', async () => {
    const base = new DemoLedgerBackend();
    let emitGitEvent: ((s: NonNullable<typeof store.gitBackup>) => void) | undefined;
    let nextStatusOverride: NonNullable<typeof store.gitBackup> | null = null;
    let resolveOverride: NonNullable<typeof store.gitBackup> | null = null;

    const api: LedgerApi = {
      mode: 'tauri',
      getWorkspaceSummary: () => base.getWorkspaceSummary(),
      getOverview: (p) => base.getOverview(p),
      getAccountTree: (p) => base.getAccountTree(p),
      getCashflowAnalytics: (p) => base.getCashflowAnalytics(p),
      getHierarchyBreakdown: (p) => base.getHierarchyBreakdown(p),
      getNetWorthAnalytics: (p) => base.getNetWorthAnalytics(p),
      getActivityAnalytics: (p) => base.getActivityAnalytics(p),
      getFxHistory: (p) => base.getFxHistory(p),
      queryRegister: (r) => base.queryRegister(r),
      getRegisterArchiveIndex: (r) => base.getRegisterArchiveIndex(r),
      getRegisterFilterOptions: (f, a) => base.getRegisterFilterOptions(f, a),
      getAutocompleteCatalog: () => base.getAutocompleteCatalog(),
      upsertTransaction: base.upsertTransaction.bind(base),
      createTransactionsBatch: base.createTransactionsBatch.bind(base),
      deleteTransaction: base.deleteTransaction.bind(base),
      createBalanceAssertion: (i) => base.createBalanceAssertion(i),
      deleteBalanceAssertion: (id) => base.deleteBalanceAssertion(id),
      undoLastAction: () => base.undoLastAction(),
      redoLastAction: () => base.redoLastAction(),
      reloadWorkspace: () => base.reloadWorkspace(),
      autoBalancePostings: (r) => base.autoBalancePostings(r),
      syncLatestFxRates: () => base.syncLatestFxRates(),
      getGitBackupStatus: async () => nextStatusOverride ?? base.getGitBackupStatus(),
      initGitBackup: (n) => base.initGitBackup(n),
      updateGitBackupSettings: (s) => base.updateGitBackupSettings(s),
      syncGitBackupNow: () => base.syncGitBackupNow(),
      resolveGitConflict: async (a) => resolveOverride ?? base.resolveGitConflict(a),
      openWorkspaceInTerminal: () => base.openWorkspaceInTerminal(),
      openWorkspaceInFolder: () => base.openWorkspaceInFolder(),
      subscribeEvents: async (handlers) => {
        emitGitEvent = handlers.onGitBackupStatusChanged;
        return base.subscribeEvents(handlers);
      },
    };

    const store = new LedgerStore(api);
    await store.init();
    await store.initGitBackup(false);
    const baseline = store.gitBackup!;

    // Apply newer statusVersion = 10 (`idle`, unlocked)
    const newerIdle = {
      ...baseline,
      statusVersion: 10,
      phase: 'idle' as const,
      mutationsLocked: false,
      remoteName: 'origin',
      upstreamRef: 'origin/main',
    };
    emitGitEvent?.(newerIdle);
    expect(store.gitBackup?.statusVersion).toBe(10);
    expect(store.isMutationsLocked).toBe(false);

    // Out-of-order stale event (`statusVersion: 7`, locked) MUST be ignored!
    emitGitEvent?.({
      ...newerIdle,
      statusVersion: 7,
      phase: 'diverged-conflict',
      mutationsLocked: true,
    });
    expect(store.gitBackup?.statusVersion).toBe(10);
    expect(store.gitBackup?.phase).toBe('idle');
    expect(store.isMutationsLocked).toBe(false);

    // Out-of-order stale RPC response (`statusVersion: 8`, locked) MUST ALSO be ignored!
    nextStatusOverride = {
      ...newerIdle,
      statusVersion: 8,
      phase: 'diverged-conflict',
      mutationsLocked: true,
    };
    await store.refreshGitBackupStatus();
    expect(store.gitBackup?.statusVersion).toBe(10);
    expect(store.isMutationsLocked).toBe(false);
    nextStatusOverride = null;

    // Post-resolution failed push (`auth-required` / `sync-error`) emits a warning toast, NOT success!
    emitGitEvent?.({
      ...newerIdle,
      statusVersion: 11,
      phase: 'diverged-mergeable',
      mutationsLocked: true,
    });
    expect(store.isMutationsLocked).toBe(true);

    resolveOverride = {
      ...newerIdle,
      statusVersion: 12,
      phase: 'auth-required',
      mutationsLocked: false,
      ahead: 2,
      behind: 0,
      lastError: 'Permission denied (publickey).',
      lastBackupBranch: 'yap-backup/local-20261211-120000',
      divergence: null,
    };
    store.toasts = [];
    const postResolve = await store.resolveGitConflict('merge');
    expect(postResolve?.phase).toBe('auth-required');
    expect(store.isMutationsLocked).toBe(false);
    expect(store.toasts).toHaveLength(1);
    expect(store.toasts[0]?.tone).toBe('warning');
    expect(store.toasts[0]?.message).toContain('Resolved Git conflict locally');
    expect(store.toasts[0]?.message).toContain('pushing to remote failed');

    // Stale resolution response (older statusVersion than an already-arrived newer conflict event)
    // MUST NOT emit a misleading success toast!
    emitGitEvent?.({
      ...newerIdle,
      statusVersion: 20,
      phase: 'diverged-conflict',
      mutationsLocked: true,
    });
    resolveOverride = {
      ...newerIdle,
      statusVersion: 15,
      phase: 'idle',
      mutationsLocked: false,
    };
    store.toasts = [];
    const staleResolve = await store.resolveGitConflict('merge');
    expect(staleResolve?.statusVersion).toBe(20);
    expect(store.gitBackup?.phase).toBe('diverged-conflict');
    expect(store.isMutationsLocked).toBe(true);
    expect(store.toasts).toHaveLength(0);

    // Re-initializing workspace resets `appliedGitStatusVersion` so a fresh session's version 1 is accepted
    resolveOverride = null;
    nextStatusOverride = {
      ...baseline,
      statusVersion: 1,
      phase: 'disabled',
      mutationsLocked: false,
    };
    store.destroy();
    await store.init();
    expect(store.gitBackup?.statusVersion).toBe(1);
    expect(store.gitBackup?.phase).toBe('disabled');

    store.destroy();
  });
});
