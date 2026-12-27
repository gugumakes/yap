import { expect, test } from 'nsh/test';
import { createNativeLedgerClient } from './api/nativeClient';
import type { LedgerStoreApi, UpsertTransactionInput } from './api/types';
import { LedgerStore } from './ledgerStore';
import { createMockNativeBridge } from './testing/mockBridge';

// In-memory only. No real folders, ledger, watcher or Git provider.
const date = '2026-12-26';
const posting = { currency: 'USD', payee: null, tags: [], memo: null };
const input: UpsertTransactionInput = {
  id: null,
  date,
  kind: 'standard',
  status: 'cleared',
  project: null,
  tags: [],
  memo: 'Added during switch',
  postings: [
    { ...posting, account: 'Assets:Bank:USD', amount: '-1' },
    { ...posting, account: 'Expenses:Food:Dining', amount: '1' },
  ],
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean) {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > 2000) throw Error('Expected state was not published');
    await wait(10);
  }
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

function setup() {
  const bridge = createMockNativeBridge();
  const api: LedgerStoreApi = createNativeLedgerClient(bridge, {
    pickFolder: async () => '/tmp/second',
  });
  const store = new LedgerStore(api);
  store.asOfDate = date;
  store.filter = { ...store.filter, dateTo: date };
  store.registerViewPref = 'days';
  return { api, bridge, store };
}

test('switch rollback mock bridge distinguishes all outcomes and keeps the legacy boolean', async () => {
  const { api, bridge } = setup();
  const original = await api.getWorkspaceSummary();
  expect(await bridge.switchWorkspaceOutcome()).toBe('cancelled');
  expect(await bridge.switchWorkspaceOutcome(null)).toBe('cancelled');
  expect(await bridge.switchWorkspaceOutcome(original.workspacePath)).toBe('same_root');
  let rejected = false;
  try {
    await bridge.switchWorkspaceOutcome('  ');
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
  expect(await api.getWorkspaceSummary()).toEqual(original);
  expect(await bridge.switchWorkspaceOutcome('/tmp/second')).toBe('switched');
  expect(await bridge.switchWorkspace('/tmp/second')).toBe(false);
  expect(await bridge.switchWorkspace(original.workspacePath)).toBe(true);
});

test('switch rollback cancellation leaves navigation and reads untouched', async () => {
  const { api, bridge, store } = setup();
  try {
    await store.init();
    await store.navigate('transactions');
    store.selectedRowIndex = 3;
    const rows = store.registerRows;
    const summary = store.summary;
    const git = store.gitBackup;
    api.switchWorkspaceOutcome = () => bridge.switchWorkspaceOutcome(null);
    await store.switchWorkspace();
    expect(store.workspaceEpoch).toBe(0);
    expect(store.activePage).toBe('transactions');
    expect(store.selectedRowIndex).toBe(3);
    expect(store.registerRows).toBe(rows);
    expect(store.summary).toBe(summary);
    expect(store.gitBackup).toBe(git);
    expect(store.toasts.length).toBe(0);
  } finally {
    store.destroy();
  }
});

for (const outcome of ['same_root', 'failure', 'legacy'] as const) {
  test('switch rollback rereads muted ledger, health and Git after ' + outcome, async () => {
    const { api, bridge, store } = setup();
    // All changes take place inside the switch while A's events are muted.
    api.subscribeEvents = async () => () => {};
    const read = api.getWorkspaceSummary.bind(api);
    let mutedChange = false;
    api.getWorkspaceSummary = async () => {
      const summary = await read();
      if (mutedChange)
        summary.health = {
          ...summary.health,
          isValid: false,
          usingLkg: true,
          mutationsLocked: true,
        };
      return summary;
    };
    try {
      await store.init();
      await store.navigate('transactions');
      const version = store.summary!.snapshotVersion;
      const path = store.summary!.workspacePath;
      const count = store.registerTotalCount;
      async function switchDuringChange() {
        await api.upsertTransaction(input, version);
        await api.initGitBackup(true);
        mutedChange = true;
        return bridge.switchWorkspaceOutcome(outcome === 'failure' ? ' ' : path);
      }
      if (outcome === 'legacy') {
        api.switchWorkspaceOutcome = undefined;
        api.switchWorkspace = async () => (await switchDuringChange()) === 'switched';
      } else api.switchWorkspaceOutcome = switchDuringChange;
      await store.switchWorkspace();
      expect(store.workspaceEpoch).toBe(0);
      expect(store.activePage).toBe('transactions');
      expect(store.summary?.snapshotVersion).toBe(version + 1);
      expect(store.health?.mutationsLocked).toBe(true);
      expect(store.gitBackup?.repoInitialized).toBe(true);
      expect(store.registerTotalCount).toBe(count + 1);
      expect(store.getRowAt(0)?.transaction?.memo).toBe(input.memo);
      expect(store.toasts.some((notice) => notice.tone === 'error')).toBe(outcome === 'failure');
      expect(store.switchingWorkspace).toBe(false);
    } finally {
      store.destroy();
    }
  });
}

test('switch rollback new workspace rejects delayed A reads and queued A callbacks', async () => {
  const { api, bridge, store } = setup();
  const delay = gate();
  let callbacks!: Parameters<LedgerStoreApi['subscribeEvents']>[0];
  const subscribe = api.subscribeEvents.bind(api);
  api.subscribeEvents = (handlers) => {
    callbacks = handlers;
    return subscribe(handlers);
  };
  try {
    await store.init();
    await store.reload();
    const a = callbacks;
    const previous = store.summary!;
    const read = api.getWorkspaceSummary.bind(api);
    api.getWorkspaceSummary = async () => {
      await delay.pending;
      return previous;
    };
    const late = store.refreshAll();
    api.getWorkspaceSummary = read;
    api.switchWorkspaceOutcome = () => bridge.switchWorkspaceOutcome('/tmp/second');
    await store.switchWorkspace();
    expect(store.workspaceEpoch).toBe(1);
    const b = store.summary;
    expect(b?.workspacePath).toBe('/tmp/second');
    expect(b!.snapshotVersion < previous.snapshotVersion).toBe(true);
    delay.release();
    await late;
    let reads = 0;
    api.getWorkspaceSummary = () => {
      reads++;
      return read();
    };
    a.onValidityChanged?.({ ...previous.health, mutationsLocked: true });
    a.onGitBackupStatusChanged?.({ ...store.gitBackup!, statusVersion: 99, mutationsLocked: true });
    a.onSnapshotPublished?.({ snapshotVersion: 99 });
    expect(reads).toBe(0);
    expect(store.summary).toBe(b);
    expect(store.isMutationsLocked).toBe(false);
  } finally {
    delay.release();
    store.destroy();
  }
});

function openDraft(store: LedgerStore) {
  store.openNewTransaction(date);
  if (store.activeModal.kind !== 'transaction') throw Error('Expected transaction draft');
  const seq = store.activeModal.seq;
  store.setDraftSync(date, null, seq);
  return seq;
}

test('switch rollback dashboard preview follows watcher, reload and mutation only while visible', async () => {
  const { api, store } = setup();
  const read = api.queryRegister.bind(api);
  let queries = 0;
  api.queryRegister = (request) => {
    queries++;
    return read(request);
  };
  try {
    await store.init();
    expect(store.activePage).toBe('dashboard');
    const seq = openDraft(store);
    await until(() => !!store.draftDatePreview && !store.draftDatePreview.loading);
    const count = store.draftDatePreview!.totalCount;
    const version = store.summary!.snapshotVersion;
    store.setDraftSync(date, null, seq);
    expect(store.draftDatePreview?.loading).toBe(false);
    await api.upsertTransaction(input, version);
    await until(() => store.summary?.snapshotVersion === version + 1);
    expect(store.draftDatePreview?.rows.length).toBe(0);
    await until(() => store.draftDatePreview?.totalCount === count + 1);
    expect(store.draftDatePreview).toMatchObject({
      date,
      workspaceEpoch: 0,
      draftSeq: seq,
      snapshotVersion: version + 1,
    });
    await store.reload();
    await until(() => !store.draftDatePreview?.loading);
    expect(store.draftDatePreview?.snapshotVersion).toBe(version + 2);
    expect(await store.saveTransaction(input)).toBe(true);
    await until(() => store.draftDatePreview?.totalCount === count + 2);
    expect(queries).toBe(4);
    store.setDraftSync(date, null, seq, false);
    await store.reload();
    await wait(180);
    expect(store.draftDatePreview).toBe(null);
    expect(queries).toBe(4);
    store.setDraftSync(date, null, seq);
    store.closeModal(seq);
    await store.reload();
    await wait(180);
    expect(store.draftDatePreview).toBe(null);
    expect(queries).toBe(4);
  } finally {
    store.destroy();
  }
});

test('switch rollback same date in a new draft rejects an old in-flight response', async () => {
  const { api, store } = setup();
  const delay = gate();
  const read = api.queryRegister.bind(api);
  let calls = 0;
  api.queryRegister = async (request) => {
    const page = await read(request);
    if (++calls === 1) {
      await delay.pending;
      return { ...page, totalCount: 999 };
    }
    return page;
  };
  try {
    await store.init();
    await store.navigate('analytics');
    openDraft(store);
    await until(() => calls === 1);
    const seq = openDraft(store);
    delay.release();
    await until(() => !store.draftDatePreview?.loading);
    expect(calls).toBe(2);
    expect(store.draftDatePreview?.draftSeq).toBe(seq);
    expect(store.draftDatePreview!.totalCount < 999).toBe(true);
  } finally {
    delay.release();
    store.destroy();
  }
});

test('switch rollback budgets preview ignores a late older snapshot of the same draft', async () => {
  const { api, store } = setup();
  const delay = gate();
  const read = api.queryRegister.bind(api);
  let calls = 0;
  api.queryRegister = async (request) => {
    const page = await read(request);
    if (++calls === 1) await delay.pending;
    return page;
  };
  try {
    await store.init();
    await store.navigate('budgets');
    const version = store.summary!.snapshotVersion;
    openDraft(store);
    await until(() => calls === 1);
    await api.upsertTransaction(input, version);
    await until(
      () =>
        store.draftDatePreview?.snapshotVersion === version + 1 && !store.draftDatePreview.loading,
    );
    const current = store.draftDatePreview;
    expect(current?.rows[0].transaction?.memo).toBe(input.memo);
    delay.release();
    await wait(0);
    expect(store.draftDatePreview).toBe(current);
    expect(calls).toBe(2);
  } finally {
    delay.release();
    store.destroy();
  }
});

test('switch rollback preview that reads ahead of the watcher waits for the summary to catch up', async () => {
  const { api, store } = setup();
  api.subscribeEvents = async () => () => {};
  const delay = gate();
  try {
    await store.init();
    const version = store.summary!.snapshotVersion;
    const read = api.getWorkspaceSummary.bind(api);
    let refreshing = false;
    api.getWorkspaceSummary = async () => {
      refreshing = true;
      await delay.pending;
      return read();
    };
    await api.upsertTransaction(input, version);
    openDraft(store);
    await until(() => refreshing);
    expect(store.summary!.snapshotVersion).toBe(version);
    expect(store.draftDatePreview!.rows.length).toBe(0);
    delay.release();
    await until(
      () =>
        store.draftDatePreview?.snapshotVersion === version + 1 && !store.draftDatePreview.loading,
    );
    expect(store.summary!.snapshotVersion).toBe(version + 1);
    expect(store.draftDatePreview?.rows[0].transaction?.memo).toBe(input.memo);
  } finally {
    delay.release();
    store.destroy();
  }
});
