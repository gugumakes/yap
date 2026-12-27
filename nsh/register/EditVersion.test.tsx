import { mkdir, readFile, readdir, writeFile } from 'fs/promises';
import { expect, open, test } from 'nsh/test';
import process from 'process';
import { LedgerBridge } from 'yap-native';
import { createNativeLedgerClient } from '../api/nativeClient';
import { LedgerStore } from '../ledgerStore';
import { buildTransactionInput } from '../lib/ledger/links';
import { createMockNativeBridge, mockLedgerModule } from '../testing/mockBridge';

async function until(condition: () => boolean) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 5000) throw Error('Expected state was not published');
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

// The launcher owns and removes the entire temporary files tree.
async function copyFixture(source: string, target: string) {
  await mkdir(target, { recursive: true });
  for (const file of await readdir(source, { withFileTypes: true })) {
    const from = source + '/' + file.name;
    const to = target + '/' + file.name;
    if (file.isDirectory()) await copyFixture(from, to);
    else await writeFile(to, await readFile(from));
  }
}

for (const view of ['days', 'books', 'refund'] as const) {
  test('edit version real watcher protects ' + view, async () => {
    const dir = process.env.YAP_TEST_DIR;
    if (!dir) throw Error('Use bun run test:nsh for the temporary ledger');
    const root = dir + '-' + view;
    await copyFixture(dir + '-fixture', root);
    const api = createNativeLedgerClient(LedgerBridge);
    const store = new LedgerStore(api);
    try {
      LedgerBridge.openAt(root, 'CNY', dir + '-' + view + '-prefs.json');
      store.asOfDate = '2026-05-20';
      store.filter = { ...store.filter, dateTo: store.asOfDate };
      store.registerViewPref = view === 'books' ? 'books' : 'days';
      await store.init();
      await store.navigate('transactions');
      if (view === 'books') await store.openArchiveMonthBook('2026-05');
      const tx = store.getSelectedRow()!.transaction!;
      expect(tx.memo).toBe('Trip meals');
      const version = store.summary!.snapshotVersion;
      if (view === 'refund') {
        store.openPostingActions(tx);
        store.openRefundTransaction(tx, 0);
      } else store.openEditTransaction(tx);
      const draft = store.activeModal;
      if (draft.kind !== 'transaction') throw Error('Expected editor');
      expect(draft.source).toEqual({
        workspaceEpoch: store.workspaceEpoch,
        entityId: tx.id,
        sourceVersion: version,
      });
      if (view === 'refund') expect(draft.sourceTxUpdate?.id).toBe(tx.id);
      store.setDraftDirty(true, draft.seq);
      const input = { ...buildTransactionInput(draft.initial!), memo: 'My unsaved change' };
      const path = root + '/journals/2026-05.toml';
      const external = (await readFile(path, 'utf8')).replace('Trip meals', 'External edit');
      await writeFile(path, external);
      await until(
        () =>
          store.summary!.snapshotVersion > version &&
          store.getSelectedRow()?.transaction?.memo === 'External edit',
      );
      const before = await api.getWorkspaceSummary();
      expect(before.snapshotVersion).toBe(version + 1);
      const saved =
        view === 'refund'
          ? await store.saveTransactionsBatch(
              {
                sourceTxUpdate: draft.sourceTxUpdate,
                transactions: [{ ...input, id: null, date: '2026-05-20' }],
              },
              undefined,
              draft.source,
            )
          : await store.saveTransaction(input, draft.source);
      expect(saved).toBe(false);
      expect(store.toasts.at(-1)?.message).toContain('STALE_SNAPSHOT');
      expect(store.toasts.at(-1)?.message).toContain('Reload');
      expect(store.activeModal).toBe(draft);
      expect(store.isDraftDirty).toBe(true);
      expect(await readFile(path, 'utf8')).toBe(external);
      expect(await api.getWorkspaceSummary()).toEqual(before);
      expect(before.canUndo).toBe(false);
      expect(before.txCount).toBe(4);
    } finally {
      store.destroy();
      LedgerBridge.reset();
    }
  });
}

async function mockApp(intercept: (cmd: string, json: string, run: () => string) => string) {
  const bridge = mockLedgerModule();
  const app = await open('../App.tsx', {
    width: 1360,
    height: 860,
    platform: 'linux',
    reducedMotion: true,
    clock: { time: new Date('2026-12-26T12:00:00Z') },
    modules: {
      'yap-native': {
        ...bridge,
        'LedgerBridge.callSync'(cmd: string, json: string) {
          return intercept(cmd, json, () => bridge['LedgerBridge.callSync'](cmd, json));
        },
      },
    },
  });
  await app.press('id:nav-transactions');
  return app;
}

test('edit version keyboard shortcut refuses a stale selected row', async () => {
  const app = await mockApp((cmd, _, run) =>
    cmd === 'get_workspace_summary'
      ? JSON.stringify({ ...JSON.parse(run()), snapshotVersion: 2 })
      : run(),
  );
  await app.press('id:view-days');
  await app.press('id:register-row-3');
  await app.keyboard.press('e');
  expect(app.shows('id:transaction-form')).toBe(false);
  await app.keyboard.press('r');
  expect(app.shows('id:posting-actions-modal')).toBe(false);
});

test('edit version conflict leaves the typed memo in the receipt', async () => {
  let writes = 0;
  const app = await mockApp((cmd, _, run) => {
    if (cmd === 'upsert_transaction') {
      writes++;
      throw Error('STALE_SNAPSHOT refresh before saving');
    }
    return run();
  });
  await app.press('id:month-2026-11');
  await app.press('id:register-row-3');
  await app.press('id:edit-transaction');
  await app.clear('id:transaction-memo');
  await app.type('id:transaction-memo', 'Keep this text');
  await app.press('id:entry-submit');
  expect(app.value('id:transaction-memo')).toBe('Keep this text');
  expect(app.texts().join(' ')).toContain('Reload');
  expect(writes).toBe(1);
});

test('edit version save and continue starts a fresh create after editing', async () => {
  const writes: { id: number | null; version: number }[] = [];
  const app = await mockApp((cmd, json, run) => {
    if (cmd === 'upsert_transaction') {
      const { input, expectedVersion } = JSON.parse(json);
      writes.push({ id: input.id, version: expectedVersion });
    }
    return run();
  });
  await app.press('id:month-2026-11');
  await app.press('id:register-row-3');
  await app.press('id:edit-transaction');
  await app.type('id:transaction-memo', 'Edited');
  await app.press('id:tx-save-next');
  await app.waitUntil(() => app.value('id:transaction-memo') === '');
  await app.type('id:posting-1-account', 'Bank:USD');
  await app.keyboard.press('enter');
  await app.type('id:posting-1-amount', '-123.45');
  await app.type('id:posting-2-account', 'Dining');
  await app.keyboard.press('enter');
  await app.press('id:posting-2-balance');
  await app.press('id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  expect(writes.length).toBe(2);
  expect(writes[0].id !== null).toBe(true);
  expect(writes[1]).toEqual({ id: null, version: writes[0].version + 1 });
});

async function mockRegister() {
  const bridge = createMockNativeBridge();
  const api = createNativeLedgerClient(bridge, { pickFolder: async () => '/tmp/second' });
  const store = new LedgerStore(api);
  store.registerViewPref = 'days';
  store.filter = { ...store.filter, dateTo: '2026-12-26' };
  await store.init();
  await store.navigate('transactions');
  const tx = store.getRowAt(3)!.transaction!;
  return { api, store, tx };
}

test('edit version rereads detached data by ID, and refuses an old workspace object', async () => {
  const { store, tx } = await mockRegister();
  try {
    await store.openEditTransaction({ ...tx, memo: 'Detached stale copy' });
    expect(store.activeModal).toMatchObject({ kind: 'transaction', initial: { memo: tx.memo } });
    store.closeModal();
    const input = buildTransactionInput(tx);
    const source = store.transactionSource(tx);
    expect(await store.saveTransaction({ ...input, id: tx.id + 1 }, source)).toBe(false);
    expect(store.toasts.at(-1)?.message).toContain('SOURCE_CHANGED');
    await store.switchWorkspace();
    expect(store.workspaceEpoch).toBe(1);
    await store.openEditTransaction(tx);
    expect(store.activeModal.kind).toBe('none');
    expect(await store.saveTransaction(input, source)).toBe(false);
    expect(store.toasts.at(-1)?.message).toContain('SOURCE_CHANGED');
  } finally {
    store.destroy();
  }
});

test('edit version double submit commits once even when the following read fails', async () => {
  const { api, store, tx } = await mockRegister();
  try {
    store.openEditTransaction(tx);
    const input = buildTransactionInput(tx);
    const save = api.upsertTransaction.bind(api);
    let writes = 0;
    api.upsertTransaction = (payload, version) => {
      writes++;
      return save(payload, version);
    };
    api.getOverview = async () => {
      throw Error('Read unavailable');
    };
    const first = store.saveTransaction(input, store.transactionSource(tx));
    const second = store.saveTransaction(input, store.transactionSource(tx));
    expect(await first).toBe(true);
    expect(await second).toBe(false);
    await until(() => !!store.refreshError);
    expect(store.refreshError).toContain('Read unavailable');
    expect(writes).toBe(1);
  } finally {
    store.destroy();
  }
});

test('edit version batch preview, cancellation and confirmation use the posting source', async () => {
  const { api, store, tx } = await mockRegister();
  try {
    const version = store.summary!.snapshotVersion;
    store.openPostingActions(tx);
    store.openRepeatTransaction(tx, 0);
    const draft = store.activeModal;
    if (draft.kind !== 'repeat') throw Error('Expected repeat editor');
    const sourceTxUpdate = buildTransactionInput(tx);
    const batch = { sourceTxUpdate, transactions: [{ ...sourceTxUpdate, id: null }] };
    const previews: number[] = [];
    const writes: number[] = [];
    const overview = await api.getBudgetOverview();
    const page = await api.getBudgetResolutionItems({ asOfDate: '2026-12-26' });
    api.getBudgetResolutionItems = async () => ({
      ...page,
      items: [
        {
          ...page.items[0],
          history: [
            { id: 1, transactionId: tx.id, date: tx.date, sourceHash: 'original', parts: [] },
          ],
        },
      ],
    });
    api.previewBudgetImpact = async (request) => {
      previews.push(request.expectedVersion);
      return {
        before: overview,
        after: overview,
        affected: [1],
        snapshotVersion: version,
        asOfDate: request.asOfDate,
      };
    };
    api.createTransactionsBatch = async (_, expected) => {
      writes.push(expected);
      throw Error('STALE_SNAPSHOT refresh before saving');
    };
    store.summary = { ...store.summary!, hasBudgetResolutions: true, snapshotVersion: version + 1 };
    for (const accept of [false, true]) {
      const pending = store.saveTransactionsBatch(batch, undefined, draft.source);
      await until(() => !!store.budgetImpact);
      if (accept) store.summary = { ...store.summary!, snapshotVersion: version + 2 };
      store.finishBudgetImpact(accept);
      expect(await pending).toBe(false);
      expect(writes.length).toBe(accept ? 1 : 0);
    }
    // A resolution read that has already advanced cannot be used for this draft.
    api.getBudgetResolutionItems = async () => ({
      ...page,
      snapshotVersion: version + 1,
      items: [],
    });
    expect(await store.saveTransactionsBatch(batch, undefined, draft.source)).toBe(false);
    expect(store.toasts.at(-1)?.message).toContain('SOURCE_CHANGED');
    expect(previews).toEqual([version, version]);
    expect(writes).toEqual([version]);
    expect(store.activeModal.kind).toBe('repeat');
  } finally {
    store.destroy();
  }
});
