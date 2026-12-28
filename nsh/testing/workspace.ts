import { mkdir, readdir, rmdir, unlink } from 'fs/promises';
import { test } from 'nsh/test';
import process from 'process';
import * as native from 'yap-native';
import { NativeLedgerClient, type NativeClientOptions } from '../api/nativeClient';
import type { LedgerStore } from '../ledgerStore';
import { destroyStores, testStore } from './stores';
import { copyFixture } from './fixture';

// workspaceTest owns the native session. Other clients must reuse its
// explicit temporary root and preference path without reinitializing it.
export function openedClient(options: NativeClientOptions = {}) {
  return new NativeLedgerClient({ ...native, ...options.modules }, options);
}
export const api = openedClient();

async function removeTree(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = path + '/' + entry.name;
    if (entry.isDirectory()) await removeTree(child);
    else await unlink(child);
  }
  await rmdir(path);
}

type WorkspaceTest = (root: string, data: string) => Promise<void>;
export function workspaceTest(name: string, run: WorkspaceTest, fixture?: 'baseline' | 'store') {
  test(name, async () => {
    const base = process.env.YAP_TEST_DIR;
    if (!base) throw Error('Run with bun run test:nsh to create an isolated ledger');
    // Store tests can run alongside the App VM, which owns the fixed override.
    const dir = fixture === 'store' ? base + '-' + crypto.randomUUID() : base;
    const root = dir + '/first';
    const data = dir + '/data';
    await mkdir(dir);
    try {
      await mkdir(data);
      if (fixture) await copyFixture(base + '-fixture', root);
      api.openAt(root, 'CNY', data + '/last-workspace.json');
      await run(root, data);
    } finally {
      destroyStores();
      api.reset();
      await removeTree(dir);
    }
  });
}

export function baselineTest(name: string, run: WorkspaceTest) {
  workspaceTest(name, run, 'baseline');
}

export function baselineStore(client: typeof api) {
  const store = testStore(client);
  store.asOfDate = '2026-05-20';
  store.filter = { ...store.filter, dateTo: store.asOfDate };
  store.registerViewPref = 'days';
  return store;
}

export function storeTest(
  name: string,
  run: (store: LedgerStore, client: typeof api, root: string) => Promise<void>,
) {
  workspaceTest(
    name,
    (root) => {
      const client = openedClient();
      return run(baselineStore(client), client, root);
    },
    'store',
  );
}
