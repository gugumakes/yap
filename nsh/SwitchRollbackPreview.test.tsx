import { checkCancelledSwitch, checkLateSwitch } from './testing/stores';
import { counted, transaction, gate, until as waitUntil } from './testing/fixture';
import { expect, test } from 'nsh/test';
import type { LedgerStoreApi } from './api/types';
import type { LedgerStore } from './ledgerStore';
import { testStore, createMockLedgerApi, createMockTypedModules } from './testing/mockBridge';

// Picker names and Git are simulated. All ledger IO stays inside the test directory.
const date = '2026-12-26';
const input = transaction(
  date,
  'Added during switch',
  ['Assets:Bank:USD', '-1', 'USD'],
  ['Expenses:Food:Dining', '1', 'USD'],
);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = (done: () => boolean) => waitUntil(done, 2000, 10);

function setup() {
  const bridge = createMockTypedModules();
  const api: LedgerStoreApi = createMockLedgerApi(bridge, {
    pickFolder: async () => '/tmp/second',
  });
  const store = testStore(api);
  store.asOfDate = date;
  store.filter = { ...store.filter, dateTo: date };
  store.registerViewPref = 'days';
  return { api, bridge, store };
}

test('switch rollback mock bridge distinguishes all outcomes and keeps the legacy boolean', async () => {
  const { api, bridge } = setup();
  const original = await api.getWorkspaceSummary();
  expect(await bridge.Workspace.switchOutcome()).toBe('cancelled');
  expect(await bridge.Workspace.switchOutcome(null)).toBe('cancelled');
  expect(await bridge.Workspace.switchOutcome(original.workspacePath)).toBe('same_root');
  await expect(bridge.Workspace.switchOutcome('  ')).rejects.toThrow('cannot be empty');
  expect(await api.getWorkspaceSummary()).toEqual(original);
  expect(await bridge.Workspace.switchOutcome('/tmp/second')).toBe('switched');
  expect(await api.switchWorkspace()).toBe(false);
  await bridge.Workspace.switchOutcome(original.workspacePath);
  expect(await api.switchWorkspace()).toBe(true);
});

test('switch rollback cancellation leaves navigation and reads untouched', async () => {
  const { api, bridge, store } = setup();
  api.switchWorkspaceOutcome = () => bridge.Workspace.switchOutcome(null);
  await checkCancelledSwitch(store, 3);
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
    await store.init();
    await store.navigate('transactions');
    const version = store.summary!.snapshotVersion;
    const path = store.summary!.workspacePath;
    const count = store.registerTotalCount;
    async function switchDuringChange() {
      await api.upsertTransaction(input, version);
      await api.initGitBackup(true);
      mutedChange = true;
      return bridge.Workspace.switchOutcome(outcome === 'failure' ? ' ' : path);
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
  });
}

test('switch rollback new workspace rejects delayed A reads and queued A callbacks', async () => {
  const { api, bridge, store } = setup();
  let callbacks!: Parameters<LedgerStoreApi['subscribeEvents']>[0];
  const subscribe = api.subscribeEvents.bind(api);
  api.subscribeEvents = (handlers) => {
    callbacks = handlers;
    return subscribe(handlers);
  };
  await store.init();
  await store.reload();
  const old = callbacks;
  const previous = store.summary!;
  api.switchWorkspaceOutcome = () => bridge.Workspace.switchOutcome('/tmp/second');
  await checkLateSwitch(store, '/tmp/second', previous.snapshotVersion, () => {
    old.onValidityChanged?.({ ...previous.health, mutationsLocked: true });
    old.onGitBackupStatusChanged?.({
      ...store.gitBackup!,
      statusVersion: 99,
      mutationsLocked: true,
    });
    old.onSnapshotPublished?.({ snapshotVersion: 99 });
  });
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
  const read = counted(api.queryRegister.bind(api));
  api.queryRegister = read;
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
  expect(read.calls).toBe(4);
  store.setDraftSync(date, null, seq, false);
  await store.reload();
  await wait(180);
  expect(store.draftDatePreview).toBe(null);
  expect(read.calls).toBe(4);
  store.setDraftSync(date, null, seq);
  store.closeModal(seq);
  await store.reload();
  await wait(180);
  expect(store.draftDatePreview).toBe(null);
  expect(read.calls).toBe(4);
});

function previewAt(store: LedgerStore, version: number) {
  return until(
    () => store.draftDatePreview?.snapshotVersion === version && !store.draftDatePreview.loading,
  );
}

for (const page of ['analytics', 'budgets'] as const) {
  const description =
    page === 'analytics'
      ? 'same date in a new draft rejects an old in-flight response'
      : 'budgets preview ignores a late older snapshot of the same draft';
  test('switch rollback ' + description, async () => {
    const { api, store } = setup();
    const { pending, release } = gate();
    const read = api.queryRegister.bind(api);
    let calls = 0;
    api.queryRegister = async (request) => {
      const result = await read(request);
      if (++calls > 1) return result;
      await pending;
      return { ...result, totalCount: 999 };
    };
    try {
      await store.init();
      await store.navigate(page);
      let version = store.summary!.snapshotVersion;
      let seq = openDraft(store);
      await until(() => calls === 1);
      if (page === 'analytics') seq = openDraft(store);
      else version = (await api.upsertTransaction(input, version)).snapshotVersion;
      await previewAt(store, version);
      const current = store.draftDatePreview!;
      expect(current.draftSeq).toBe(seq);
      if (page === 'budgets') expect(current.rows[0].transaction?.memo).toBe(input.memo);
      release();
      await wait(0);
      expect(store.draftDatePreview).toBe(current);
      expect(current.totalCount < 999).toBe(true);
      expect(calls).toBe(2);
    } finally {
      release();
    }
  });
}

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
    await previewAt(store, version + 1);
    expect(store.summary!.snapshotVersion).toBe(version + 1);
    expect(store.draftDatePreview?.rows[0].transaction?.memo).toBe(input.memo);
  } finally {
    delay.release();
  }
});
