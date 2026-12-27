import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'fs/promises';
import { expect, open, test } from 'nsh/test';
import process from 'process';
import { LedgerBridge } from 'yap-native';
import type { AppEvent } from './api/bridge';
import { createNativeLedgerClient } from './api/nativeClient';
import { EMPTY_REGISTER_FILTER } from './api/types';

const page = {
  filter: EMPTY_REGISTER_FILTER,
  offset: 0,
  limit: 10,
  sortDirection: 'desc',
} as const;
const api = createNativeLedgerClient(LedgerBridge);
const journal = '/journals/2026-05.toml';

async function removeTree(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = path + '/' + entry.name;
    if (entry.isDirectory()) await removeTree(child);
    else await unlink(child);
  }
  await rmdir(path);
}

async function copyFixture(source: string, target: string) {
  await mkdir(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = source + '/' + entry.name;
    const to = target + '/' + entry.name;
    if (entry.isDirectory()) await copyFixture(from, to);
    else await writeFile(to, await readFile(from));
  }
}

function workspaceTest(
  name: string,
  run: (root: string, dir: string) => Promise<void>,
  fixture?: 'baseline',
) {
  test(name, async () => {
    const dir = process.env.YAP_TEST_DIR;
    if (!dir) throw Error('Run with bun run test:nsh to create an isolated ledger');
    const root = dir + '/first';
    const data = dir + '/data';
    await mkdir(dir);
    try {
      await mkdir(data);
      if (fixture === 'baseline') await copyFixture(dir + '-fixture', root);
      LedgerBridge.openAt(root, 'CNY', data + '/last-workspace.json');
      await run(root, data);
    } finally {
      LedgerBridge.reset();
      await removeTree(dir);
    }
  });
}

async function save(memo = 'Coffee') {
  const { snapshotVersion } = await api.getWorkspaceSummary();
  const posting = (account: string, amount: string) => ({
    account,
    amount,
    currency: 'CNY',
    tags: [],
    payee: null,
    memo: null,
  });
  return api.upsertTransaction(
    {
      id: null,
      date: '2026-05-14',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo,
      postings: [posting('Assets:Cash', '-10.50'), posting('Expenses:Food', '10.50')],
    },
    snapshotVersion,
  );
}

workspaceTest('QuickJS reads the native workspace and mounts it in App', async (root, data) => {
  const summary = await api.getWorkspaceSummary();
  expect(summary).toMatchObject({ workspacePath: root, displayCurrency: 'CNY', txCount: 0 });
  expect(summary.health.isValid).toBe(true);
  expect((await api.getOverview()).displayCurrency).toBe('CNY');
  expect(await api.queryRegister(page)).toMatchObject({
    snapshotVersion: summary.snapshotVersion,
    rows: [],
  });

  await save('Native coffee');
  // The launcher pins Rust's workspace override to this same temporary root.
  const app = await open('./App.tsx', {
    width: 1360,
    height: 860,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date('2026-05-20T12:00:00Z') },
    modules: { process: { default: { dataDir: data } } },
  });
  try {
    await app.waitFor('id:dashboard-total');
    expect(app.texts('id:workspace-menu-trigger')).toContain('first');
    await app.press('id:nav-transactions');
    await app.press('id:month-2026-05');
    await app.waitFor('Native coffee');
  } finally {
    app.dispose();
  }
});

workspaceTest('a balanced write advances the snapshot and persists the journal', async (root) => {
  const before = await api.getWorkspaceSummary();
  const saved = await save();
  expect(saved.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
  const register = await api.queryRegister(page);
  expect(register.snapshotVersion).toBe(saved.snapshotVersion);
  expect(register.rows[0]?.transaction).toMatchObject({ id: saved.entityId, memo: 'Coffee' });
  expect(await readFile(root + journal, 'utf8')).toContain('Coffee');
});

workspaceTest('undo and redo publish new versions and restore the same transaction', async () => {
  const saved = await save();
  const undo = await api.undoLastAction();
  expect(undo.applied).toBe(true);
  expect(undo.summary.snapshotVersion).toBeGreaterThan(saved.snapshotVersion);
  expect(await api.queryRegister(page)).toMatchObject({
    snapshotVersion: undo.summary.snapshotVersion,
    rows: [],
  });
  const redo = await api.redoLastAction();
  expect(redo.applied).toBe(true);
  expect(redo.summary.snapshotVersion).toBeGreaterThan(undo.summary.snapshotVersion);
  const register = await api.queryRegister(page);
  expect(register.snapshotVersion).toBe(redo.summary.snapshotVersion);
  expect(register.rows[0]?.transaction?.id).toBe(saved.entityId);
});

workspaceTest(
  'the Rust watcher delivers external changes only to live subscribers',
  async (root) => {
    const saved = await save();
    const path = root + journal;
    const content = await readFile(path, 'utf8');
    const versions: number[] = [];
    const removed: number[] = [];
    function listen(target: number[]) {
      return LedgerBridge.subscribe((json) => {
        const event: AppEvent = JSON.parse(json);
        if (event.type === 'snapshotPublished') target.push(event.payload.snapshotVersion);
      });
    }
    async function edit(memo: string, previous: number) {
      await writeFile(path, content.replace('Coffee', memo));
      const start = Date.now();
      while (!versions.some((v) => v > previous) && Date.now() - start < 5000)
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      const register = await api.queryRegister(page);
      expect(register.rows[0]?.transaction?.memo).toBe(memo);
      expect(register.snapshotVersion).toBeGreaterThan(previous);
      expect(versions).toContain(register.snapshotVersion);
      return register.snapshotVersion;
    }
    const id = listen(removed);
    const observer = listen(versions);
    try {
      let version: number;
      try {
        version = await edit('Tea', saved.snapshotVersion);
        expect(removed).toContain(version);
      } finally {
        LedgerBridge.unsubscribe(id);
      }
      const count = removed.length;
      await edit('Juice', version);
      expect(removed).toHaveLength(count);
    } finally {
      LedgerBridge.unsubscribe(observer);
    }
  },
);

workspaceTest('Tokio returns Git backup status for an unconfigured ledger', async () => {
  const status = await api.getGitBackupStatus();
  expect(status).toMatchObject({
    phase: 'disabled',
    repoInitialized: false,
    settings: { enabled: false },
  });
  expect(status.statusVersion).toBeGreaterThan(0);
  expect(typeof status.gitAvailable).toBe('boolean');
});

workspaceTest(
  'switching workspaces replaces data without reloading the client',
  async (root, data) => {
    const second = data + '/second';
    const pref = data + '/last-workspace.json';
    await save();
    LedgerBridge.openAt(second, 'USD', pref);
    LedgerBridge.openAt(root, 'CNY', pref);
    const client = createNativeLedgerClient(LedgerBridge, { pickFolder: async () => second });
    expect((await client.queryRegister(page)).rows[0]?.transaction?.memo).toBe('Coffee');
    expect(await client.switchWorkspace()).toBe(true);
    expect(await client.getWorkspaceSummary()).toMatchObject({
      workspacePath: second,
      displayCurrency: 'USD',
      txCount: 0,
    });
    expect((await client.queryRegister(page)).rows).toEqual([]);
    expect(JSON.parse(await readFile(pref, 'utf8'))).toBe(second);
  },
);

workspaceTest(
  'baseline QuickJS reads, TSX month and lower-version workspace B',
  async (root, data) => {
    const a = await api.reloadWorkspace();
    expect(a).toMatchObject({ txCount: 4, health: { isValid: true } });
    const result = await api.queryRegister({ ...page, sortDirection: 'asc' });
    expect(result.snapshotVersion).toBe(a.snapshotVersion);
    expect(result.rows.map((r) => r.transaction?.id ?? null)).toEqual([3, 2, 1, null, 7]);
    expect(result.rows[0]?.transaction?.postings[0]?.currency).toBe('USD');
    expect(result.rows[1]?.transaction).toMatchObject({ seq: 10, memo: 'First deposit' });
    expect(result.rows[2]?.transaction).toMatchObject({ seq: 20, memo: 'Second deposit' });
    expect(result.rows[3]?.balanceAssertion).toMatchObject({ actual: '30', passed: true });
    expect(result.rows[4]?.transaction?.postings.map((p) => p.payee)).toEqual(['A', 'B', null]);
    const budget = await api.getBudgetOverview({ asOfDate: '2026-05-20' });
    expect(budget.envelopes[0]).toMatchObject({ name: 'Meals', project: 'Trip' });
    expect((await api.getBudgetAllocations())[0]).toMatchObject({ toEnvelope: 5, amount: '30' });

    const app = await open('./App.tsx', {
      width: 1360,
      height: 860,
      platform: 'linux',
      reducedMotion: true,
      clock: { time: new Date('2026-05-20T12:00:00Z') },
      modules: { process: { default: { dataDir: data } } },
    });
    try {
      await app.waitFor('id:dashboard-total');
      await app.press('id:nav-transactions');
      await app.press('id:month-2026-05');
      await app.waitFor('First deposit');
      await app.waitFor('Second deposit');
    } finally {
      app.dispose();
    }

    // App.init can re-open the same root. Compare versions within the new session.
    const second = data + '/second';
    await mkdir(second);
    const client = createNativeLedgerClient(LedgerBridge, { pickFolder: async () => second });
    const before = await client.reloadWorkspace();
    expect(await client.switchWorkspace()).toBe(true);
    const b = await client.getWorkspaceSummary();
    expect(b.workspacePath).toBe(second);
    expect(b.snapshotVersion).toBeLessThan(before.snapshotVersion);
    expect((await client.queryRegister(page)).rows).toEqual([]);
    expect(await readFile(root + journal, 'utf8')).toContain('Second deposit');
  },
  'baseline',
);
