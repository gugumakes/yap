import { expect } from 'nsh/test';
import { counted, gate } from './fixture';
import type { LedgerStoreApi } from '../api/types';
import { LedgerStore } from '../ledgerStore';

// Tear down even when an assertion fails, before releasing the native session.
const stores: LedgerStore[] = [];
export function testStore(api: LedgerStoreApi) {
  const store = new LedgerStore(api);
  stores.push(store);
  return store;
}
export function destroyStores() {
  for (const store of stores.splice(0)) store.destroy();
}

export function countSummaryReads(api: LedgerStoreApi) {
  const read = counted(api.getWorkspaceSummary.bind(api));
  api.getWorkspaceSummary = read;
  return () => read.calls;
}

export async function checkCancelledSwitch(store: LedgerStore, index: number) {
  await store.init();
  await store.navigate('transactions');
  store.selectedRowIndex = index;
  const { registerRows, summary, gitBackup } = store;
  await store.switchWorkspace();
  expect(store.workspaceEpoch).toBe(0);
  expect(store.activePage).toBe('transactions');
  expect(store.selectedRowIndex).toBe(index);
  expect(store.registerRows).toBe(registerRows);
  expect(store.summary).toBe(summary);
  expect(store.gitBackup).toBe(gitBackup);
  expect(store.toasts).toHaveLength(0);
}

// Delay the response after the native read has released its session. Neither
// it nor the old subscription may overwrite the new, lower-version workspace.
export async function checkLateSwitch(
  store: LedgerStore,
  destination: string,
  previousVersion: number,
  deliver: () => void,
) {
  const api = store.api;
  const read = api.getWorkspaceSummary.bind(api);
  const { hold, release } = gate();
  try {
    api.getWorkspaceSummary = () => hold(read());
    const late = store.refreshAll();
    api.getWorkspaceSummary = read;
    await store.switchWorkspace();
    const next = store.summary!;
    expect(store.workspaceEpoch).toBe(1);
    expect(next.workspacePath).toBe(destination);
    expect(next.snapshotVersion).toBeLessThan(previousVersion);
    release();
    await late;
    const calls = countSummaryReads(api);
    deliver();
    expect(calls()).toBe(0);
    expect(store.summary).toBe(next);
    expect(store.isMutationsLocked).toBe(false);
  } finally {
    api.getWorkspaceSummary = read;
    release();
  }
}
