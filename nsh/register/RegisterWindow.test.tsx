import { expect, test } from 'nsh/test';
import {
  EMPTY_REGISTER_FILTER,
  type LedgerStoreApi,
  type RegisterWindowRequest,
  type RegisterRowDto,
} from '../api/types';
import { LedgerStore } from '../ledgerStore';
import {
  createMockNativeBridge,
  createMockLedgerApi,
  mockRegisterModule,
} from '../testing/mockBridge';

function fixture(count: number) {
  const api: LedgerStoreApi = createMockLedgerApi();
  const state = { count, version: 1 };
  const windows: RegisterWindowRequest[] = [];
  let pages = 0;
  function page(request: RegisterWindowRequest) {
    const { sortDirection, limit, selectedId } = request;
    const { count: totalCount, version: snapshotVersion } = state;
    const offset =
      (request.offset ?? 0) >= totalCount
        ? Math.floor(Math.max(0, totalCount - 1) / limit) * limit
        : (request.offset ?? 0);
    const row = (index: number): RegisterRowDto => ({
      kind: 'transaction',
      balanceAssertion: null,
      transaction: {
        id: sortDirection === 'asc' ? index + 1 : totalCount - index,
        date: '2026-11-01',
        status: 'cleared',
        kind: 'standard',
        memo: String(snapshotVersion),
        tags: [],
        project: null,
        postings: [],
      },
    });
    const index =
      selectedId == null ? -1 : sortDirection === 'asc' ? selectedId - 1 : totalCount - selectedId;
    return {
      totalCount,
      snapshotVersion,
      offset,
      rows: Array.from({ length: Math.min(limit, totalCount - offset) }, (_, i) => row(offset + i)),
      months: [],
      selected: index >= 0 && index < totalCount ? { index, row: row(index) } : undefined,
    };
  }
  api.queryRegister = async (request) => {
    pages++;
    return page(request);
  };
  api.readRegisterWindow = async (request) => {
    windows.push(request);
    return page(request);
  };
  const store = new LedgerStore(api);
  store.activePage = 'transactions';
  store.registerViewPref = 'days';
  store.sortDirection = 'desc';
  return { store, api, state, windows, pages: () => pages };
}

test('T06 static windows read once for empty, page edges, both directions and tail deletion', async () => {
  for (const count of [0, 199, 200, 201, 1001]) {
    const { store, state, windows, pages } = fixture(count);
    expect(await store.reloadRegisterPreservingWindow()).toBe(true);
    expect(windows.length).toBe(1);
    expect(pages()).toBe(0);
    expect(store.registerTotalCount).toBe(count);
    expect(store.registerRows.size).toBe(Math.min(200, count));
    expect(store.getRowAt(0)?.transaction?.id).toBe(count || undefined);
    if (count === 1001) {
      await store.setRegisterPage(1);
      expect(store.getSelectedRow()?.transaction?.id).toBe(1);
      state.count = 1000;
      state.version++;
      await store.reloadRegisterPreservingWindow();
      expect(store.registerPage).toBe(0);
      expect(store.selectedRowIndex).toBe(999);
      expect(store.getSelectedRow()?.transaction?.id).toBe(1);
    }
    store.sortDirection = 'asc';
    await store.reloadRegisterPreservingWindow();
    expect(store.getSelectedRow()?.transaction?.id).toBe(count === 1001 ? 1 : count || undefined);
    expect(windows.every((r) => r.limit <= 600)).toBe(true);
    store.destroy();
  }
});

test('T06 append version change replaces the bounded window and retains the selected entity', async () => {
  const { store, windows, state, pages } = fixture(1001);
  await store.reloadRegisterFromStart();
  store.selectedRowIndex = 30;
  const id = store.getSelectedRow()!.transaction!.id;
  state.version++;
  state.count++;
  await store.ensureRangeLoaded(799, 820);
  expect(windows.length).toBe(1);
  expect(windows[0].selectedId).toBe(id);
  expect(windows[0].limit <= 600).toBe(true);
  expect(pages()).toBe(2);
  expect(store.registerLoadedVersion).toBe(2);
  expect(store.selectedRowIndex).toBe(31);
  expect(store.getSelectedRow()?.transaction?.id).toBe(id);
  expect(store.transactionSource(store.getSelectedRow()!.transaction!)?.sourceVersion).toBe(2);
  expect(store.getRowAt(820)?.transaction?.memo).toBe('2');
  expect([...store.registerRows.values()].every((r) => r.transaction?.memo === '2')).toBe(true);
  store.destroy();
});

test('T06 superseded query, filter and workspace replies cannot publish', async () => {
  const { store, api, state } = fixture(201);
  await store.init();
  const read = api.readRegisterWindow!;
  let release!: () => void;
  const wait = new Promise<void>((done) => {
    release = done;
  });
  api.readRegisterWindow = async (request) => {
    const result = await read(request);
    await wait;
    return result;
  };
  const old = store.reloadRegisterPreservingWindow();
  store.filter = { ...store.filter, search: 'new' };
  state.count = 199;
  api.readRegisterWindow = read;
  expect(await store.reloadRegisterPreservingWindow()).toBe(true);
  release();
  expect(await old).toBe(false);
  expect(store.registerTotalCount).toBe(199);
  const rows = store.registerRows;
  const pending = store.reloadRegisterPreservingWindow();
  store.filter = { ...store.filter, search: 'newer' };
  expect(await pending).toBe(false);
  expect(store.registerRows).toBe(rows);
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  api.readRegisterWindow = async (req) => {
    const result = await read(req);
    await blocked;
    return result;
  };
  const previous = store.reloadRegisterPreservingWindow();
  api.readRegisterWindow = read;
  api.switchWorkspaceOutcome = async () => 'switched';
  await store.switchWorkspace();
  expect(store.workspaceEpoch).toBe(1);
  finish();
  expect(await previous).toBe(false);
  expect(store.registerRows.size).toBe(0);
  store.destroy();
});

test('T06 mock archive resolves global selection to a local row across months in one call', async () => {
  const bridge = createMockNativeBridge();
  const api: LedgerStoreApi = createMockLedgerApi(bridge);
  const store = new LedgerStore(api);
  store.activePage = 'transactions';
  store.registerViewPref = 'books';
  store.manualBooksOverride = true;
  store.filter = { ...EMPTY_REGISTER_FILTER, dateTo: '2026-12-26' };
  store.openArchiveMonth = '2026-11';
  let calls = 0;
  api.readRegisterWindow = async (req) => {
    calls++;
    expect(req.limit).toBe(0);
    expect(req.includeArchiveIndex).toBe(true);
    return mockRegisterModule(bridge).readWindow(req);
  };
  for (const direction of ['desc', 'asc'] as const) {
    store.sortDirection = direction;
    const selected = store.getSelectedRow()?.transaction?.id;
    expect(await store.refreshArchiveState()).toBe(true);
    expect(store.archiveIndex!.months.length > 1).toBe(true);
    expect(store.archiveIndex!.snapshotVersion).toBe(store.archiveMonthLoadedVersion);
    if (selected) expect(store.getSelectedRow()?.transaction?.id).toBe(selected);
    store.archiveMonthSelectedIndex = 3;
  }
  expect(calls).toBe(2);
  store.destroy();
});

test('T05 T06 strict mock validates requests and includes statistics only when requested', () => {
  const module = mockRegisterModule();
  const request = { filter: { accountPrefix: 'Assets' }, limit: 1, sortDirection: 'asc' as const };
  const first = module.queryRegister({ ...request, offset: 0 });
  const window = module.readWindow({
    ...request,
    includeAccountStats: true,
    expandedMonths: [
      { yearMonth: '2026-11', limit: 1 },
      { yearMonth: '2026-12', limit: 1 },
    ],
  });
  expect(window.accountStats).toEqual(first.accountStats);
  expect(window.rows).toEqual(first.rows);
  expect(
    window.months.every(
      (m) => m.page.snapshotVersion === window.snapshotVersion && !m.page.accountStats,
    ),
  ).toBe(true);
  expect(module.readWindow(request).accountStats).toBe(undefined);
  expect(module.queryRegister({ ...request, offset: 0, filter: { txIds: [] } }).totalCount).toBe(0);
  for (const invalid of [
    { limit: 601 },
    { offset: -1 },
    { selectedId: 0 },
    { filter: { txIds: [Number.MAX_SAFE_INTEGER + 1] } },
    { expandedMonths: null },
    { includeAccountStats: null },
    { selectedId: Number.MAX_SAFE_INTEGER + 1 },
    { extra: true },
    { filter: { unknown: true } },
    { filter: { tagScope: null } },
    { filter: { dateFrom: '2026-02-30' } },
    { sortDirection: 'sideways' },
    { expandedMonths: [{ yearMonth: '2026-13', limit: 1 }] },
    { expandedMonths: [{ yearMonth: '2026-11', limit: 600 }] },
    { expandedMonths: Array(2).fill({ yearMonth: '2026-11', limit: 1 }) },
    { expandedMonths: [10, 11, 12, 13].map((n) => ({ yearMonth: '2026-' + n, limit: 1 })) },
  ])
    expect(() => Reflect.apply(module.readWindow, module, [{ ...request, ...invalid }])).toThrow();
});

test('T06 a detached page-start selection is not a loaded page', async () => {
  const { store, windows, pages } = fixture(1001);
  await store.reloadRegisterFromStart();
  const id = store.getSelectedRow()?.transaction?.id;
  await store.ensureRangeLoaded(610, 870);
  await store.reloadRegisterPreservingWindow();
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({ offset: 600, limit: 400, selectedId: id });
  expect(store.getSelectedRow()?.transaction?.id).toBe(id);
  expect(store.getRowAt(1)).toBe(null);
  const before = pages();
  await store.ensureRangeLoaded(1, 5);
  expect(pages()).toBe(before + 1);
  expect(store.getRowAt(1)?.transaction?.id).toBe(1000);
  store.destroy();
});

test('T06 failed replacement reports once without publishing or retrying', async () => {
  const { store, state, api } = fixture(1001);
  await store.reloadRegisterFromStart();
  const original = store.registerRows;
  state.version++;
  let attempts = 0;
  api.readRegisterWindow = async (request) => {
    attempts++;
    expect(request.limit).toBe(600);
    throw Error('Window unavailable');
  };
  await store.ensureRangeLoaded(201, 999);
  expect(store.refreshError).toContain('Window unavailable');
  expect(attempts).toBe(1);
  expect(store.registerRows).toBe(original);
  expect(store.registerLoadedVersion).toBe(1);
  store.destroy();
});

test('T06 archive version change replaces the month and rejects a mismatched response atomically', async () => {
  const api = createMockLedgerApi();
  const store = new LedgerStore(api);
  store.activePage = 'transactions';
  store.registerViewPref = 'books';
  store.manualBooksOverride = true;
  store.openArchiveMonth = '2026-11';
  const read = api.readRegisterWindow!;
  let calls = 0;
  api.readRegisterWindow = async (request) => {
    calls++;
    const result = await read(request);
    if (calls === 3) result.months[0].page.snapshotVersion++;
    return result;
  };
  await store.refreshArchiveState();
  const old = store.archiveMonthLoadedVersion;
  await api.reloadWorkspace();
  // Simulate an unloaded chunk from a previously visible month.
  store.archiveMonthRows = new Map();
  await store.ensureArchiveMonthRangeLoaded(0, 2);
  expect(calls).toBe(2);
  expect(store.archiveMonthLoadedVersion).toBe(old + 1);
  const rows = store.archiveMonthRows;
  const index = store.archiveIndex;
  await expect(store.refreshArchiveState()).rejects.toThrow('snapshot');
  expect(calls).toBe(3);
  expect(store.archiveMonthRows).toBe(rows);
  expect(store.archiveIndex).toBe(index);
  store.destroy();
});

test('T06 account window requests and publishes full statistics with its rows', async () => {
  const api = createMockLedgerApi();
  const store = new LedgerStore(api);
  store.activePage = 'accounts';
  store.filter = { ...EMPTY_REGISTER_FILTER, accountPrefix: 'Assets' };
  const expected = await api.queryRegister({
    filter: store.filter,
    sortDirection: store.sortDirection,
    limit: 200,
    offset: 0,
  });
  api.queryRegister = async () => {
    throw Error('unexpected standalone read');
  };
  expect(await store.reloadRegisterPreservingWindow()).toBe(true);
  expect(store.registerAccountStats?.txCount).toBeGreaterThan(0);
  expect(store.registerAccountStats).toEqual(expected.accountStats);
  expect(store.registerFinalBalance).toEqual(expected.finalBalance);
  expect([...store.registerRows.values()]).toEqual(expected.rows);
  store.destroy();
});

test('T06 oversized scroll callbacks remain lazy and cannot request a ledger-sized window', async () => {
  const { store, pages, windows } = fixture(10001);
  await store.reloadRegisterFromStart();
  await store.ensureRangeLoaded(0, 10000);
  expect(pages()).toBe(3);
  expect(store.registerRows.size).toBe(600);
  await store.reloadRegisterPreservingWindow();
  expect(windows).toHaveLength(1);
  expect(windows[0].limit).toBe(600);
  expect(store.registerRows.size).toBe(600);
  store.destroy();
});
