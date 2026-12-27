import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'fs/promises';
import { expect, open, test } from 'nsh/test';
import process from 'process';
import { LedgerBridge } from 'yap-native';
import { Register, Workspace, Transactions } from './api/bridge';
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
      api.openAt(root, 'CNY', data + '/last-workspace.json');
      await run(root, data);
    } finally {
      api.reset();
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
      return Workspace.subscribe((event) => {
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
        Workspace.unsubscribe(id);
      }
      const count = removed.length;
      await edit('Juice', version);
      expect(removed).toHaveLength(count);
    } finally {
      Workspace.unsubscribe(observer);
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
    api.openAt(second, 'USD', pref);
    api.openAt(root, 'CNY', pref);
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
    async function preview(exchangePreflight: import('./api/bridge').PostingInput[]) {
      const result = await Transactions.autoBalancePostings({ exchangePreflight });
      if (result.kind !== 'exchange-preview') throw Error('Expected exchange preview');
      return result;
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
    const typed = createNativeLedgerClient(
      {
        ...LedgerBridge,
        callSync(command, args) {
          if (command === 'query_register') {
            legacyCalls++;
            throw Error('legacy register disabled');
          }
          return LedgerBridge.callSync(command, args);
        },
      },
      { modules: { Register } },
    );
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
      api.readRegisterWindow!({ ...page, selectedId: Number.MAX_SAFE_INTEGER + 1 }),
    ).rejects.toThrow('safe');
    await expect(api.readRegisterWindow!({ ...page, limit: 601 })).rejects.toThrow('600');
  },
);

workspaceTest(
  'one typed window resolves selection, archive and statistics on the same snapshot',
  async () => {
    const client = createNativeLedgerClient(
      {
        ...LedgerBridge,
        callSync() {
          throw Error('unexpected JSON command');
        },
      },
      { modules: { Register } },
    );
    const result = await client.readRegisterWindow!({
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
    expect(
      await client.getRegisterArchiveIndex({
        filter: { ...page.filter, accountPrefix: 'Assets:Cash' },
        sortDirection: 'asc',
      }),
    ).toEqual(result.archiveIndex);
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

workspaceTest(
  'dashboard, catalog, analytics and budget return the actual read version through LKG',
  async (root) => {
    const asOfDate = '2026-05-20';
    const version = await api.getWorkspaceSnapshotVersion();
    expect(api.takeRestoreWarning()).toBe(null);
    const dashboard = await api.readDashboard({ asOfDate, includeAccountTree: true });
    expect(dashboard.accountTree).toEqual(await api.getAccountTree({ asOfDate }));
    expect(dashboard.overview).toEqual(await api.getOverview({ asOfDate }));
    const catalog = await api.readCatalog({
      asOfDate,
      includeFilterOptions: true,
      includeAutocompleteCatalog: true,
    });
    expect(catalog.filterOptions).toEqual(
      await api.getRegisterFilterOptions(page.filter, asOfDate),
    );
    expect(catalog.autocompleteCatalog).toEqual(await api.getAutocompleteCatalog());
    const reads = [
      dashboard,
      catalog,
      await api.readCashflowAnalyticsVersioned({ asOfDate }),
      await api.readHierarchyBreakdownVersioned({ asOfDate, rootType: 'expenses' }),
      await api.readNetWorthAnalyticsVersioned({ asOfDate, groupBy: 'currency' }),
      await api.readActivityAnalyticsVersioned({ asOfDate, dimension: 'project', year: 2026 }),
      await api.readFxHistoryVersioned({ asOfDate, currency: 'USD' }),
      await api.getBudgetOverview({ asOfDate }),
    ];
    for (const result of reads) expect(result.snapshotVersion).toBe(version);
    const path = root + journal;
    const content = await readFile(path, 'utf8');
    const events: boolean[] = [];
    const published: number[] = [];
    const off = await api.subscribeEvents({
      onValidityChanged: (health) => events.push(health.isValid),
      onSnapshotPublished: (event) => published.push(event.snapshotVersion),
    });
    try {
      await writeFile(path, '[[broken');
      const invalid = await api.reloadWorkspace();
      await until(() => events.includes(false));
      // Invalid reloads advance the state version without publishing a new ledger.
      expect(published).toEqual([]);
      expect(invalid.snapshotVersion).toBeGreaterThan(version);
      expect((await api.readDashboard({ asOfDate })).snapshotVersion).toBe(
        await api.getWorkspaceSnapshotVersion(),
      );
      expect(await api.getWorkspaceHealth()).toMatchObject({
        isValid: false,
        usingLkg: true,
        mutationsLocked: true,
      });
      expect((await api.getWorkspaceHealth()).diagnostics.length).toBeGreaterThan(0);
      expect(await api.getWorkspaceWritable()).toBe(false);
      expect((await api.readDashboard({ asOfDate })).overview).toEqual(dashboard.overview);
      // Invalid workspace fails before provider lookup or any network request.
      await expect(api.syncLatestFxRates()).rejects.toThrow('invalid');
      off();
      const count = events.length;
      // Recovery publishes both a snapshot and a health transition for the
      // same version. A listener must receive both, even after seeing the version.
      let currentVersion = 0;
      let recoveredAt = 0;
      const stop = await api.subscribeEvents({
        onSnapshotPublished: (event) => {
          currentVersion = event.snapshotVersion;
        },
        onValidityChanged: (health) => {
          if (health.isValid) recoveredAt = currentVersion;
        },
      });
      try {
        await writeFile(path, content + externalTransaction);
        const fresh = await api.reloadWorkspace();
        await until(() => recoveredAt > 0);
        expect(recoveredAt).toBe(fresh.snapshotVersion);
        expect(fresh.snapshotVersion).toBeGreaterThan(invalid.snapshotVersion);
        expect(await api.getWorkspaceWritable()).toBe(true);
        expect((await api.readCashflowAnalyticsVersioned({ asOfDate })).snapshotVersion).toBe(
          fresh.snapshotVersion,
        );
        expect(dashboard.snapshotVersion).toBe(version);
        expect(events).toHaveLength(count);
      } finally {
        stop();
      }
    } finally {
      off();
    }
  },
  'baseline',
);

workspaceTest(
  'typed edits, deletions and assertions respect history and stale versions',
  async (root) => {
    const created = await save();
    const tx = (await api.queryRegister(page)).rows[0].transaction!;
    const edited = await api.upsertTransaction({ ...tx, memo: 'Edited' }, created.snapshotVersion);
    const text = await readFile(root + journal, 'utf8');
    await expect(api.upsertTransaction(tx, created.snapshotVersion)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    await expect(api.deleteTransaction(tx.id, created.snapshotVersion)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    expect(await readFile(root + journal, 'utf8')).toBe(text);
    expect((await api.deleteTransaction(tx.id, edited.snapshotVersion)).summary.txCount).toBe(0);
    expect((await api.undoLastAction()).summary.txCount).toBe(1);
    expect((await api.queryRegister(page)).rows[0].transaction?.memo).toBe('Edited');
    expect((await api.redoLastAction()).summary.txCount).toBe(0);
    const assertion = await api.createBalanceAssertion({
      account: 'Assets:Cash',
      date: '2026-05-20',
      currency: 'CNY',
      amount: '0',
    });
    expect(assertion.summary.balanceAssertionCount).toBe(1);
    expect(
      (await api.deleteBalanceAssertion(assertion.entityId!)).summary.balanceAssertionCount,
    ).toBe(0);
  },
);

const asOfDate = '2026-05-20';
const envelope = {
  name: 'Coffee',
  project: null,
  currency: 'CNY',
  categories: ['Expenses:Food'],
  matchAllOutflows: false,
  cadence: { kind: 'months' as const, count: 1, anchor: '2026-05-01' },
  target: '100.00',
  archived: false,
};

workspaceTest(
  'typed budget settings, cash reports, impact, allocations, envelope and project lifecycle',
  async () => {
    const expectedVersion = await api.getWorkspaceSnapshotVersion();
    const forecast = { asOfDate, expectedVersion, horizon: 30 };
    expect((await api.getBudgetCashFlow(forecast)).snapshotVersion).toBe(expectedVersion);
    expect(
      (await api.getBudgetCashActivity({ ...forecast, currency: 'CNY', offset: 0, limit: 20 }))
        .snapshotVersion,
    ).toBe(expectedVersion);
    const impact = await api.previewBudgetImpact({
      asOfDate,
      expectedVersion,
      kind: 'startDate',
      payload: { startDate: '2026-05-01' },
    });
    expect(impact.snapshotVersion).toBe(expectedVersion);
    const start = await api.setBudgetStartDate('2026-04-01', impact.snapshotVersion);
    const accounts = await api.setAccountsOnBudget(
      [{ name: 'Assets:Cash', onBudget: true }],
      '2026-04-01',
      start.snapshotVersion,
    );
    const created = await api.upsertBudgetEnvelope(envelope, accounts.snapshotVersion);
    const edited = await api.upsertBudgetEnvelope(
      { ...envelope, id: created.entityId, name: 'Tea' },
      created.snapshotVersion,
    );
    const allocation = {
      date: '2026-05-15',
      currency: 'CNY',
      toEnvelope: created.entityId,
      fromEnvelope: null,
      amount: '25.00',
      memo: 'Coffee',
    };
    const funded = await api.upsertBudgetAllocation(allocation, edited.snapshotVersion);
    const batch = await api.createBudgetAllocationsBatch(
      { allocations: [{ ...allocation, amount: '1' }] },
      funded.snapshotVersion,
    );
    expect((await api.getBudgetAllocations({ envelopeId: created.entityId! })).length).toBe(2);
    const removed = await api.deleteBudgetAllocation(funded.entityId!, batch.snapshotVersion);
    const last = await api.deleteBudgetAllocation(batch.entityIds[0], removed.snapshotVersion);
    await api.deleteBudgetEnvelope(created.entityId!, last.snapshotVersion);
    expect((await api.getBudgetOverview({ asOfDate })).envelopes.map((e) => e.id)).toEqual([5]);
    const project = { name: 'Remodel', status: 'active' as const, startDate: '2026-05-01' };
    await api.upsertProject(project);
    const cap = { project: project.name, currency: 'CNY', target: '500' };
    await api.upsertProjectWithCaps({ project, caps: [cap] });
    await api.upsertProjectBudgetCap({ ...cap, currency: 'USD' });
    expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toHaveLength(2);
    await api.deleteProjectBudgetCap(project.name, 'USD');
    const close = { name: project.name, closeDate: asOfDate, status: 'completed' as const };
    const { snapshotVersion: source, data } = await api.readPreviewCloseProject(close);
    expect(data).toEqual([]);
    expect((await api.closeProject(close, source)).snapshotVersion).toBeGreaterThan(source);
  },
  'baseline',
);

workspaceTest(
  'typed resolution preview and apply keep the source hash and reject replays',
  async () => {
    const coffee = await api.upsertBudgetEnvelope(
      envelope,
      await api.getWorkspaceSnapshotVersion(),
    );
    const receipt = await save('To settle');
    const items = await api.getBudgetResolutionItems({ asOfDate, transactionId: receipt.entityId });
    const item = items.items[0];
    expect(item.transactionId).toBe(receipt.entityId);
    const [expense] = item.expenses;
    const [payment] = item.payments;
    expect(expense.candidates).toContain(coffee.entityId);
    const request = {
      asOfDate,
      expectedVersion: items.snapshotVersion,
      changes: [
        {
          transactionId: item.transactionId,
          sourceHash: item.sourceHash,
          effectiveDate: item.date,
          parts: [
            {
              id: null,
              kind: 'expense' as const,
              envelopeId: coffee.entityId,
              paymentIndex: payment.index,
              expenseIndex: expense.index,
              paidCurrency: payment.currency,
              paidAmount: '10.50',
              expenseCurrency: expense.currency,
              expenseAmount: '10.50',
              targetCurrency: expense.currency,
              targetAmount: '10.50',
              valueSource: 'payment' as const,
              settled: false,
              originalTransactionId: null,
              originalPartId: null,
              reversedPaidAmount: null,
            },
          ],
        },
      ],
    };
    expect((await api.previewBudgetResolution(request)).snapshotVersion).toBe(
      items.snapshotVersion,
    );
    expect((await api.applyBudgetResolution(request)).snapshotVersion).toBeGreaterThan(
      items.snapshotVersion,
    );
    await expect(api.applyBudgetResolution(request)).rejects.toThrow('STALE_SNAPSHOT');
  },
  'baseline',
);

workspaceTest(
  'Git backup sync detects a local bare peer conflict and preserves the working file',
  async (root, data) => {
    const git = root + '/.git';
    const path = root + journal;
    const original = await readFile(path, 'utf8');
    const settings = { enabled: true, autoCommitDebounceSeconds: 0, autoSyncIntervalMinutes: 0 };
    expect((await api.getGitBackupStatus()).phase).toBe('disabled');
    expect((await api.initGitBackup()).repoInitialized).toBe(true);
    expect((await api.updateGitBackupSettings(settings)).settings).toEqual(settings);
    const config = `[core]
  repositoryformatversion = 0
  bare = false
  hooksPath = /dev/null
[user]
  name = Backup Fixture
  email = backup@example.invalid
[commit]
  gpgsign = false
[credential]
  helper =
`;
    await writeFile(git + '/config', config);
    // Build two histories with local-only native commits. QuickJS needs no shell
    // capability, and the bare fixture can only be fetched from, never pushed to.
    await writeFile(git + '/HEAD', 'ref: refs/heads/peer\n');
    expect((await api.syncGitBackupNow()).phase).toBe('local-only');
    const base = await readFile(git + '/refs/heads/peer', 'utf8');
    const commitEdit = async (memo: string) => {
      await writeFile(path, original.replace('Trip meals', memo));
      await api.reloadWorkspace();
      expect((await api.syncGitBackupNow()).phase).toBe('local-only');
    };
    await commitEdit('Peer edit');
    const peer = await readFile(git + '/refs/heads/peer', 'utf8');
    expect(peer).not.toBe(base);
    const bare = data + '/peer.git';
    await mkdir(bare + '/refs/heads', { recursive: true });
    await copyFixture(git + '/objects', bare + '/objects');
    await writeFile(bare + '/config', '[core]\n repositoryformatversion = 0\n bare = true\n');
    await writeFile(bare + '/HEAD', 'ref: refs/heads/peer\n');
    await writeFile(bare + '/refs/heads/peer', peer);
    await writeFile(git + '/refs/heads/local', base);
    await writeFile(git + '/HEAD', 'ref: refs/heads/local\n');
    await commitEdit('Local edit');
    await mkdir(git + '/refs/remotes/fixture', { recursive: true });
    await writeFile(git + '/refs/remotes/fixture/peer', peer);
    await writeFile(
      git + '/config',
      config +
        `[remote "fixture"]
  url = "${bare}"
  pushurl = "${data}/no-push"
  fetch = +refs/heads/*:refs/remotes/fixture/*
[branch "local"]
  remote = fixture
  merge = refs/heads/peer
`,
    );
    const phases: string[] = [];
    const off = await api.subscribeEvents({
      onGitBackupStatusChanged: (status) => phases.push(status.phase),
    });
    try {
      const conflict = await api.syncGitBackupNow();
      expect(conflict).toMatchObject({
        phase: 'diverged-conflict',
        mutationsLocked: true,
        divergence: { canAutoMerge: false, conflictKind: 'git-conflict' },
      });
      await until(() => phases.includes('diverged-conflict'));
    } finally {
      off();
    }
    await expect(api.resolveGitConflict('merge')).rejects.toThrow('conflict');
    await expect(save()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(original.replace('Trip meals', 'Local edit'));
    expect(await readFile(bare + '/refs/heads/peer', 'utf8')).toBe(peer);
  },
  'baseline',
);

workspaceTest(
  'stale assertion create and delete cannot change the journal or undo history',
  async (root) => {
    const input = { account: 'Assets:Cash', date: '2026-05-20', currency: 'CNY', amount: '0' };
    const old = await api.getWorkspaceSnapshotVersion();
    const created = await api.createBalanceAssertion(input, old);
    const file = await readFile(root + journal, 'utf8');
    await expect(api.createBalanceAssertion({ ...input, date: '2026-05-21' }, old)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    await expect(api.deleteBalanceAssertion(created.entityId!, old)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    expect(await api.getWorkspaceSummary()).toEqual(created.summary);
    expect(await readFile(root + journal, 'utf8')).toBe(file);
    expect((await api.undoLastAction()).summary.balanceAssertionCount).toBe(0);
    const redo = await api.redoLastAction();
    expect(
      (await api.deleteBalanceAssertion(created.entityId!, redo.summary.snapshotVersion)).summary
        .balanceAssertionCount,
    ).toBe(0);
  },
);

workspaceTest(
  'stale project drafts preserve concurrent metadata and every currency cap',
  async (root) => {
    const project = {
      name: 'Trip',
      status: 'active' as const,
      startDate: '2026-04-01',
      description: 'Original',
    };
    const cap = { project: project.name, currency: 'CNY', target: '100' };
    const draft = { project, caps: [cap] };
    const old = (await api.upsertProjectWithCaps(draft, await api.getWorkspaceSnapshotVersion()))
      .snapshotVersion;
    const edit = await api.upsertProject({ ...project, description: 'Another editor' }, old);
    const latest = await api.upsertProjectBudgetCap(
      { ...cap, currency: 'USD' },
      edit.snapshotVersion,
    );
    const files = async () =>
      Promise.all(
        ['/metadata/projects.toml', '/budgets/envelopes.toml'].map((file) =>
          readFile(root + file, 'utf8'),
        ),
      );
    const before = await files();
    expect(before[0]).toContain('Another editor');
    await expect(api.upsertProject(project, old)).rejects.toThrow('STALE_SNAPSHOT');
    await expect(api.upsertProjectWithCaps(draft, old)).rejects.toThrow('STALE_SNAPSHOT');
    await expect(api.upsertProjectBudgetCap({ ...cap, target: '50' }, old)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    await expect(api.deleteProjectBudgetCap(project.name, 'USD', old)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    expect(await files()).toEqual(before);
    expect(await api.getWorkspaceSummary()).toEqual(latest.summary);
    expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toEqual([
      cap,
      { ...cap, currency: 'USD' },
    ]);
    await api.deleteProjectBudgetCap(project.name, 'USD', latest.snapshotVersion);
    expect((await api.getBudgetOverview({ asOfDate })).projectCaps).toEqual([cap]);
  },
  'baseline',
);

workspaceTest(
  'closing a project requires a fresh preview after external edits',
  async (root) => {
    const input = {
      name: 'Trip',
      closeDate: asOfDate,
      status: 'completed' as const,
      sweepRemainingBalances: true,
    };
    const preview = await api.readPreviewCloseProject(input);
    expect(preview.snapshotVersion).toBe(await api.getWorkspaceSnapshotVersion());
    expect(preview.data).toEqual(await api.previewCloseProject(input));
    expect(preview.data.length).toBeGreaterThan(0);
    const path = root + '/metadata/projects.toml';
    const changed = (await readFile(path, 'utf8')) + '\ndescription = "External edit"\n';
    await writeFile(path, changed);
    await until(() => Workspace.getSnapshotVersion() > preview.snapshotVersion);
    const fresh = await api.readPreviewCloseProject(input);
    await expect(api.closeProject(input, preview.snapshotVersion)).rejects.toThrow(
      'STALE_SNAPSHOT',
    );
    expect(await readFile(path, 'utf8')).toBe(changed);
    expect(await api.getWorkspaceSnapshotVersion()).toBe(fresh.snapshotVersion);
    expect((await api.closeProject(input, fresh.snapshotVersion)).snapshotVersion).toBeGreaterThan(
      fresh.snapshotVersion,
    );
  },
  'baseline',
);
