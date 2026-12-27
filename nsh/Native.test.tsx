import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'fs/promises';
import { expect, open, test } from 'nsh/test';
import process from 'process';
import { LedgerBridge } from 'yap-native';
import { Register, type AppEvent } from './api/bridge';
import { createNativeLedgerClient } from './api/nativeClient';
import { EMPTY_REGISTER_FILTER } from './api/types';
import { LedgerStore } from './ledgerStore';

const page = {
  filter: EMPTY_REGISTER_FILTER,
  offset: 0,
  limit: 10,
  sortDirection: 'desc',
} as const;
const api = createNativeLedgerClient(LedgerBridge);
const journal = '/journals/2026-05.toml';

async function until(done: () => boolean) {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > 5000) throw Error('Expected native update was not published');
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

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
      await until(() => versions.some((v) => v > previous));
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

const externalTransaction = `
[[tx]]
id = 8
date = 2026-05-16
status = "cleared"
memo = "External lunch"
postings = [
  { account = "Expenses:Food", amount = "5", currency = "CNY" },
  { account = "Assets:Cash", amount = "-5", currency = "CNY" },
]
`;

function baselineStore(client: typeof api) {
  const store = new LedgerStore(client);
  store.asOfDate = '2026-05-20';
  store.filter = { ...store.filter, dateTo: store.asOfDate };
  store.registerViewPref = 'days';
  return store;
}

workspaceTest(
  'native picker cancellation leaves the current register and selection intact',
  async (root) => {
    const client = createNativeLedgerClient(LedgerBridge, { pickFolder: async () => null });
    const store = baselineStore(client);
    try {
      await store.init();
      await store.navigate('transactions');
      store.selectedRowIndex = 1;
      const rows = store.registerRows;
      const summary = store.summary;
      const git = store.gitBackup;
      expect(await client.switchWorkspaceOutcome()).toBe('cancelled');
      await store.switchWorkspace();
      expect(store.activePage).toBe('transactions');
      expect(store.workspaceEpoch).toBe(0);
      expect(store.selectedRowIndex).toBe(1);
      expect(store.registerRows).toBe(rows);
      expect(store.summary).toBe(summary);
      expect(store.gitBackup).toBe(git);
      expect(store.toasts).toHaveLength(0);
      expect((await client.getWorkspaceSummary()).workspacePath).toBe(root);
    } finally {
      store.destroy();
    }
  },
  'baseline',
);

for (const outcome of ['same_root', 'failure'] as const) {
  workspaceTest(
    'native rollback rereads disk, validity and Git after ' + outcome,
    async (root, data) => {
      const path = root + journal;
      const original = await readFile(path, 'utf8');
      let repair = false;
      const client = createNativeLedgerClient(LedgerBridge, {
        async pickFolder() {
          // Change A inside the store's switch, just before Rust takes the guard.
          // Disabled backup checks only the presence of .git on disk.
          if (repair) await rmdir(root + '/.git');
          else await mkdir(root + '/.git');
          await writeFile(path, repair ? original + externalTransaction : '[[tx');
          return outcome === 'same_root' ? root + '/.' : data + '/missing';
        },
      });
      // Keep watcher callbacks out of the store so only rollback reads can update it.
      client.subscribeEvents = () => api.subscribeEvents({});
      const store = baselineStore(client);
      try {
        await store.init();
        await store.navigate('transactions');
        const before = store.summary!;
        const gitVersion = store.gitBackup!.statusVersion;
        expect(before.txCount).toBe(4);
        expect(store.gitBackup?.repoInitialized).toBe(false);
        await store.switchWorkspace();
        expect(store.health).toMatchObject({
          isValid: false,
          usingLkg: true,
          mutationsLocked: true,
        });
        expect(store.gitBackup?.repoInitialized).toBe(true);
        expect(store.gitBackup!.statusVersion).toBeGreaterThan(gitVersion);
        expect(store.toasts.some((toast) => toast.tone === 'error')).toBe(outcome === 'failure');

        repair = true;
        await store.switchWorkspace();
        expect(store.workspaceEpoch).toBe(0);
        expect(store.activePage).toBe('transactions');
        expect(store.summary).toMatchObject({ workspacePath: root, txCount: 5 });
        expect(store.summary!.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
        expect(store.health).toMatchObject({
          isValid: true,
          usingLkg: false,
          mutationsLocked: false,
        });
        expect(store.gitBackup?.repoInitialized).toBe(false);
        expect(store.getRowAt(0)?.transaction?.memo).toBe('External lunch');
      } finally {
        store.destroy();
      }
    },
    'baseline',
  );
}

workspaceTest(
  'native switch ignores a higher-version A response and event delivered after B',
  async (root, data) => {
    const second = data + '/second';
    await mkdir(second);
    const client = createNativeLedgerClient(LedgerBridge, { pickFolder: async () => second });
    const store = baselineStore(client);
    const subscribe = client.subscribeEvents.bind(client);
    const queued: (() => void)[] = [];
    client.subscribeEvents = (handlers) =>
      subscribe({
        ...handlers,
        onSnapshotPublished: (event) => queued.push(() => handlers.onSnapshotPublished?.(event)),
      });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await store.init();
      client.subscribeEvents = subscribe;
      const a = await client.reloadWorkspace();
      expect(a.workspacePath).toBe(root);
      await until(() => queued.length > 0);

      // Delay only JS delivery, after the real native read has released its session.
      const read = client.getWorkspaceSummary.bind(client);
      client.getWorkspaceSummary = async () => {
        const summary = await read();
        await pending;
        return summary;
      };
      const late = store.refreshAll();
      client.getWorkspaceSummary = read;
      await store.switchWorkspace();
      const b = store.summary!;
      expect(store.workspaceEpoch).toBe(1);
      expect(b).toMatchObject({ workspacePath: second, txCount: 0 });
      expect(b.snapshotVersion).toBeLessThan(a.snapshotVersion);
      release();
      await late;
      let reads = 0;
      client.getWorkspaceSummary = () => {
        reads++;
        return read();
      };
      for (const deliver of queued) deliver();
      expect(reads).toBe(0);
      expect(store.summary).toBe(b);
      const updated = await client.reloadWorkspace();
      await until(() => store.summary?.snapshotVersion === updated.snapshotVersion);
      expect(store.summary?.workspacePath).toBe(second);
    } finally {
      release();
      store.destroy();
    }
  },
  'baseline',
);

workspaceTest(
  'native watcher refreshes the open dashboard draft after an external same-day transaction',
  async (root) => {
    const store = baselineStore(api);
    try {
      await store.init();
      const version = store.summary!.snapshotVersion;
      const date = '2026-05-16';
      store.openNewTransaction(date);
      if (store.activeModal.kind !== 'transaction') throw Error('Expected a transaction draft');
      const draft = store.activeModal;
      store.setDraftSync(date, null, draft.seq);
      await until(() => store.draftDatePreview?.totalCount === 1);
      expect(store.draftDatePreview?.snapshotVersion).toBe(version);

      const path = root + journal;
      await writeFile(path, (await readFile(path, 'utf8')) + externalTransaction);
      await until(() => store.draftDatePreview?.totalCount === 2);
      expect(store.activePage).toBe('dashboard');
      expect(store.activeModal).toBe(draft);
      expect(store.summary!.snapshotVersion).toBeGreaterThan(version);
      expect(store.draftDatePreview).toMatchObject({
        date,
        draftSeq: draft.seq,
        snapshotVersion: store.summary!.snapshotVersion,
        loading: false,
      });
      expect(store.draftDatePreview?.rows.map((row) => row.transaction?.memo)).toContain(
        'External lunch',
      );
    } finally {
      store.destroy();
    }
  },
  'baseline',
);

workspaceTest(
  'native account register keeps original legs and chronological full-period totals',
  async () => {
    const food = await api.queryRegister({
      ...page,
      filter: { ...page.filter, accountPrefix: 'Expenses:Food', payee: 'A' },
    });
    const ten = [{ currency: 'CNY', amount: '10' }];
    expect(food.rows[0]?.transaction?.postings).toHaveLength(3);
    expect(food.rows[0]).toMatchObject({
      matchedPostingIndices: [0],
      matchedNet: ten,
      runningBalance: ten,
    });
    expect(food.finalBalance).toEqual(ten);
    expect(food).toMatchObject({
      accountStats: {
        txCount: 1,
        postingCount: 1,
        currencies: [{ currency: 'CNY', net: '10', months: [{ month: '2026-05', net: '10' }] }],
      },
    });

    const date = '2026-05-14';
    for (const sortDirection of ['asc', 'desc'] as const) {
      const cash = await api.queryRegister({
        ...page,
        filter: { ...page.filter, accountPrefix: 'Assets:Cash', dateFrom: date, dateTo: date },
        sortDirection,
        limit: 1,
      });
      expect(cash.rows).toHaveLength(1);
      expect(cash.rows[0]?.transaction).toMatchObject(
        sortDirection === 'asc' ? { id: 2, seq: 10 } : { id: 1, seq: 20 },
      );
      expect(cash).toMatchObject({
        totalCount: 2,
        accountStats: {
          txCount: 2,
          currencies: [{ currency: 'CNY', net: '30', eod: [{ date, balance: '30' }] }],
        },
      });
    }
  },
  'baseline',
);

workspaceTest('native dashboard and cashflow share a half-even savings rate', async () => {
  const posting = (account: string, amount: string) => ({
    account,
    amount,
    currency: 'CNY',
    payee: null,
    tags: [],
    memo: null,
  });
  await api.upsertTransaction(
    {
      id: null,
      date: '2026-05-14',
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo: 'Savings',
      postings: [
        posting('Income:Salary', '-16'),
        posting('Assets:Cash', '1'),
        posting('Expenses:Food', '15'),
      ],
    },
    (await api.getWorkspaceSummary()).snapshotVersion,
  );
  const period = { asOfDate: '2026-05-31', rangeMonths: 1 };
  const overview = await api.getOverview({ ...period, month: '2026-05' });
  const cashflow = await api.getCashflowAnalytics(period);
  for (const result of [overview, cashflow]) {
    expect(result).toMatchObject({ savingsRatePctExact: '6.2' });
    expect(result.monthlySeries.at(-1)).toMatchObject({ savingsRatePctExact: '6.2' });
  }
  expect(cashflow.savingsRatePct).toBe(6.2);
});

workspaceTest(
  'native exchange preview rejects manual trading accounts and replaces generated legs',
  async () => {
    async function preview(exchangePreflight: unknown[]) {
      const args = JSON.stringify({ request: { exchangePreflight } });
      return JSON.parse(await LedgerBridge.callSync('auto_balance_postings', args));
    }
    const legs = [
      { account: 'Assets:Cash', amount: '-70', currency: 'CNY' },
      { account: 'Assets:USD', amount: '10', currency: 'USD' },
    ];
    const result = await preview(legs);
    expect(result.kind).toBe('exchange-preview');
    expect(result.postings).toHaveLength(4);
    expect(result.postings[3]).toMatchObject({
      account: 'Equity:Trading:USD',
      amount: '-10',
      autoTrading: true,
    });
    expect(await preview(result.postings)).toEqual(result);
    await expect(preview([legs[0], { ...legs[1], account: 'Equity:Trading:USD' }])).rejects.toThrow(
      'reserved',
    );
  },
);

workspaceTest(
  'native refund links both transactions in one undoable write',
  async (root) => {
    const before = await api.getWorkspaceSummary();
    const original = await readFile(root + journal, 'utf8');
    const posting = (account: string, amount: string) => ({
      account,
      amount,
      currency: 'CNY',
      payee: null,
      tags: [],
      memo: null,
    });
    const batch = {
      refund: { sourceId: 7, sourcePostingIndex: 0, refundPostingIndex: 0 },
      transactions: [
        {
          id: null,
          date: '2026-05-17',
          kind: 'standard' as const,
          status: 'cleared' as const,
          project: null,
          tags: [],
          memo: 'Refund',
          postings: [posting('Expenses:Food', '-3'), posting('Assets:Cash', '3')],
        },
      ],
    };
    const result = await api.createTransactionsBatch(batch, before.snapshotVersion);
    expect(result.updatedSourceId).toBe(7);
    const linked = await api.queryRegister({ ...page, filter: { ...page.filter, link: 'rf-7' } });
    expect(linked.rows.map((row) => row.transaction?.id)).toEqual([result.entityIds[0], 7]);
    expect((await api.undoLastAction()).applied).toBe(true);
    expect(await readFile(root + journal, 'utf8')).toBe(original);
  },
  'baseline',
);

workspaceTest(
  'typed register matches JSON on the baseline and its read-only LKG',
  async (root) => {
    let legacyCalls = 0;
    const typed = createNativeLedgerClient({
      ...LedgerBridge,
      callSync(command, args) {
        if (command === 'query_register') {
          legacyCalls++;
          throw Error('legacy register disabled');
        }
        return LedgerBridge.callSync(command, args);
      },
    });
    const legacy = createNativeLedgerClient(LedgerBridge, { useLegacyRegisterRead: true });
    const cash = { ...page, filter: { ...page.filter, accountPrefix: 'Assets:Cash' } };
    const result = await typed.queryRegister(cash);
    expect(result).toEqual(await legacy.queryRegister(cash));
    expect(result.rows[0].transaction?.postings).toHaveLength(3);
    expect(result.rows[0].matchedNet).toEqual([{ currency: 'CNY', amount: '-30' }]);
    expect(result.rows[1].balanceAssertion?.passed).toBe(true);
    expect(result.accountStats?.currencies.map((c) => c.currency)).toEqual(['CNY', 'USD']);
    expect(await Register.queryRegister({ ...page, filter: {} })).toEqual(
      await legacy.queryRegister(page),
    );
    expect((await typed.queryRegister({ ...page, offset: 100 })).rows).toEqual([]);
    const path = root + '/journals/2026-04.toml';
    const original = await readFile(path, 'utf8');
    await writeFile(path, original.replaceAll('5"', '9007199254740993.01"'));
    const updated = await api.reloadWorkspace();
    expect(updated.health.isValid).toBe(true);
    const large = await typed.queryRegister(cash);
    expect(large).toEqual(await legacy.queryRegister(cash));
    expect(large.rows.at(-1)?.matchedNet?.[0].amount).toBe('9007199254740993.01');
    await writeFile(path, '[[invalid');
    const lkg = await api.reloadWorkspace();
    expect(lkg.health).toMatchObject({ isValid: false, usingLkg: true });
    const fallback = await typed.queryRegister(cash);
    expect(fallback).toEqual(await legacy.queryRegister(cash));
    expect(fallback.rows).toEqual(large.rows);
    expect(fallback.snapshotVersion).toBe(lkg.snapshotVersion);
    expect(legacyCalls).toBe(0);
  },
  'baseline',
);

workspaceTest(
  'typed register validates keys, enum values and safe IDs at the native boundary',
  async () => {
    // @ts-expect-error Also check the runtime behavior for untyped callers.
    await expect(api.queryRegister({ ...page, sortDirection: 'reverse' })).rejects.toThrow();
    // @ts-expect-error Unknown input keys must fail at both boundaries.
    await expect(api.queryRegister({ ...page, stray: true })).rejects.toThrow('stray');
    await expect(
      api.queryRegister({
        ...page,
        filter: { ...page.filter, txIds: [Number.MAX_SAFE_INTEGER + 1] },
      }),
    ).rejects.toThrow('safe');
    expect(
      (
        await api.queryRegister({
          ...page,
          filter: { ...page.filter, txIds: [Number.MAX_SAFE_INTEGER] },
        })
      ).rows,
    ).toEqual([]);
    await expect(
      api.readRegisterWindow({ ...page, selectedId: Number.MAX_SAFE_INTEGER + 1 }),
    ).rejects.toThrow('safe');
    await expect(api.readRegisterWindow({ ...page, limit: 601 })).rejects.toThrow('600');
  },
);

workspaceTest(
  'one typed window resolves selection, archive and statistics on the same snapshot',
  async () => {
    const client = createNativeLedgerClient({
      ...LedgerBridge,
      callSync() {
        throw Error('unexpected JSON command');
      },
    });
    const result = await client.readRegisterWindow({
      filter: { accountPrefix: 'Assets:Cash' },
      sortDirection: 'asc',
      limit: 1,
      selectedId: 7,
      includeAccountStats: true,
      includeArchiveIndex: true,
      expandedMonths: [
        { yearMonth: '2026-04', limit: 10 },
        { yearMonth: '2026-05', limit: 10 },
      ],
    });
    expect(result.snapshotVersion).toBe((await api.getWorkspaceSummary()).snapshotVersion);
    expect(result.totalCount).toBe(5);
    expect(result.rows[0].transaction?.id).toBe(3);
    expect(result.selected).toMatchObject({
      index: 4,
      row: { transaction: { id: 7 }, matchedPostingIndices: [2] },
    });
    expect(result.archiveIndex).toMatchObject({
      snapshotVersion: result.snapshotVersion,
      totalCount: 5,
    });
    expect(result.months.map((m) => m.page.snapshotVersion)).toEqual([
      result.snapshotVersion,
      result.snapshotVersion,
    ]);
    expect(result.months.map((m) => m.page.rows.length)).toEqual([1, 4]);
    expect(result.accountStats?.txCount).toBe(4);
    expect(
      result.accountStats?.currencies.map((c) => ({ currency: c.currency, amount: c.net })),
    ).toEqual(result.finalBalance);
  },
  'baseline',
);

workspaceTest(
  'a static refresh reads one window and scrolling across an external edit replaces stale rows',
  async (root) => {
    const path = root + journal;
    const original = await readFile(path, 'utf8');
    const additions = Array.from(
      { length: 201 },
      (_, i) => `
[[tx]]
id = ${100 + i}
date = 2026-05-19
status = "cleared"
memo = "Before ${i}"
postings = [
 {account="Assets:Cash",amount="1",currency="CNY"},
 {account="Income:Salary",amount="-1",currency="CNY"},
]
`,
    ).join('');
    await writeFile(path, original + additions);
    const before = await api.reloadWorkspace();
    if (!before.health.isValid) throw Error(JSON.stringify(before.health.diagnostics[0]));
    let windows = 0;
    let pages = 0;
    const client = createNativeLedgerClient(LedgerBridge, {
      register: {
        queryRegister(req) {
          pages++;
          return Register.queryRegister(req);
        },
        readWindow(req) {
          windows++;
          return Register.readWindow(req);
        },
      },
    });
    // Drive the scroll ourselves without a watcher subscription racing the page read.
    const store = baselineStore(client);
    try {
      await store.reloadRegisterFromStart();
      expect(store.registerTotalCount).toBe(206);
      const id = store.getRowAt(0)?.transaction?.id;
      expect(store.getRowAt(0)?.transaction?.memo).toContain('Before');
      expect(store.getRowAt(200)).toBe(null);
      pages = 0;
      await store.reloadRegisterPreservingWindow();
      expect([pages, windows]).toEqual([0, 1]);
      expect(store.registerLoadedVersion).toBe(before.snapshotVersion);
      await writeFile(path, original + additions.replaceAll('Before', 'After'));
      const after = await api.reloadWorkspace();
      expect(after.snapshotVersion).toBeGreaterThan(before.snapshotVersion);
      await store.ensureRangeLoaded(199, 201, true);
      expect([pages, windows]).toEqual([1, 2]);
      expect(store.registerLoadedVersion).toBe(after.snapshotVersion);
      expect(store.getRowAt(0)?.transaction?.id).toBe(id);
      expect(store.getRowAt(200)?.transaction?.memo).toContain('After');
      expect(
        [...store.registerRows.values()].some((r) => r.transaction?.memo.startsWith('Before')),
      ).toBe(false);
    } finally {
      store.destroy();
    }
  },
  'baseline',
);
