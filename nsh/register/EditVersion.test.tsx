import { keyAndWait, pressAll, pressAndWait, replaceInput } from '../testing/actions';
import { openDemo } from '../testing/app';
import { counted, until, transaction } from '../testing/fixture';
import { readFile, writeFile } from 'fs/promises';
import { expect, test } from 'nsh/test';
import { storeTest } from '../testing/workspace';
import { preflightExchange } from './exchange';
import { buildTransactionInput } from '../lib/ledger/links';
import { testStore, createMockLedgerApi, mockLedgerModule } from '../testing/mockBridge';

for (const view of ['days', 'books', 'refund'] as const) {
  storeTest('edit version real watcher protects ' + view, async (store, api, root) => {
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
    if (view === 'refund')
      expect(draft.refund).toEqual({
        sourceId: tx.id,
        sourcePostingIndex: 0,
        refundPostingIndex: 0,
      });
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
              refund: draft.refund,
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
  });
}

async function mockApp(configure: (bridge: ReturnType<typeof mockLedgerModule>) => void) {
  const bridge = mockLedgerModule();
  configure(bridge);
  const app = await openDemo({ bridge, date: '2026-12-26' });
  await app.press('id:nav-transactions');
  return app;
}

test('edit version keyboard shortcut refuses a stale selected row', async () => {
  const app = await mockApp((bridge) => {
    // Only the selected row is stale. Startup and catalog reads must agree.
    const query = bridge['Register.queryRegister'];
    bridge['Register.queryRegister'] = (request) => {
      const page = query(request);
      return { ...page, snapshotVersion: page.snapshotVersion - 1 };
    };
  });
  await pressAndWait(app, 'id:view-days', 'id:register-row-3');
  await app.press('id:register-row-3');
  await app.keyboard.press('e');
  expect(app.texts().join(' ')).toContain('SOURCE_CHANGED');
  expect(app.shows('id:transaction-form')).toBe(false);
  await app.keyboard.press('r');
  expect(app.shows('id:posting-actions-modal')).toBe(false);
});

test('edit version conflict leaves the typed memo in the receipt', async () => {
  const save = counted(() => {
    throw Error('STALE_SNAPSHOT refresh before saving');
  });
  const app = await mockApp((bridge) => {
    bridge['Transactions.upsert'] = save;
  });
  await pressAll(app, 'id:month-2026-11', 'id:register-row-3', 'id:edit-transaction');
  await replaceInput(app, 'id:transaction-memo', 'Keep this text');
  await app.press('id:entry-submit');
  expect(app.value('id:transaction-memo')).toBe('Keep this text');
  expect(app.texts().join(' ')).toContain('Reload');
  expect(save.calls).toBe(1);
});

test('edit version save and continue starts a fresh create after editing', async () => {
  const writes: { id: number | null; version: number }[] = [];
  const app = await mockApp((bridge) => {
    const upsert = bridge['Transactions.upsert'];
    bridge['Transactions.upsert'] = (request) => {
      writes.push({ id: request.input.id ?? null, version: request.expectedVersion });
      return upsert(request);
    };
  });
  await pressAll(app, 'id:month-2026-11', 'id:register-row-3', 'id:edit-transaction');
  await app.type('id:transaction-memo', 'Edited');
  await app.press('id:tx-save-next');
  await app.waitUntil(() => app.value('id:transaction-memo') === '');
  await app.type('id:posting-1-account', 'Bank:USD');
  await app.keyboard.press('enter');
  await app.type('id:posting-1-amount', '-123.45');
  await app.type('id:posting-2-account', 'Dining');
  await app.keyboard.press('enter');
  await pressAll(app, 'id:posting-2-balance', 'id:entry-submit');
  await app.waitFor('id:transaction-form', { state: 'gone' });
  expect(writes.length).toBe(2);
  expect(writes[0].id !== null).toBe(true);
  expect(writes[1]).toEqual({ id: null, version: writes[0].version + 1 });
});

async function mockRegister() {
  const api = createMockLedgerApi(undefined, { pickFolder: async () => '/tmp/second' });
  const store = testStore(api);
  store.registerViewPref = 'days';
  store.filter = { ...store.filter, dateTo: '2026-12-26' };
  await store.init();
  await store.navigate('transactions');
  const tx = store.getRowAt(3)!.transaction!;
  return { api, store, tx };
}

test('edit version rereads detached data by ID, and refuses an old workspace object', async () => {
  const { store, tx } = await mockRegister();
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
});

test('edit version double submit commits once even when the following read fails', async () => {
  const { api, store, tx } = await mockRegister();
  store.openEditTransaction(tx);
  const input = buildTransactionInput(tx);
  const save = counted(api.upsertTransaction.bind(api));
  api.upsertTransaction = save;
  api.readCatalog = async () => {
    throw Error('Read unavailable');
  };
  const first = store.saveTransaction(input, store.transactionSource(tx));
  const second = store.saveTransaction(input, store.transactionSource(tx));
  expect(await first).toBe(true);
  expect(await second).toBe(false);
  await until(() => !!store.refreshError);
  expect(store.refreshError).toContain('Read unavailable');
  expect(save.calls).toBe(1);
});

test('edit version batch preview, cancellation and confirmation use the posting source', async () => {
  const { api, store, tx } = await mockRegister();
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
});

test('T04 refund sends only source coordinates and preserves rejected draft', async () => {
  let batch;
  let version;
  const app = await mockApp((bridge) => {
    version = bridge['Workspace.getSnapshotVersion']();
    bridge['Transactions.createBatch'] = (request) => {
      batch = request;
      throw Error('Refund rejected');
    };
  });
  await app.press('id:month-2026-11');
  await app.press('id:register-row-3');
  await pressAll(app, 'id:posting-actions', 'id:posting-refund-btn-0', 'id:entry-submit');
  await app.waitFor('Refund rejected');
  expect(app.value('id:posting-1-amount')).toBe('145.00');
  expect(batch).toMatchObject({
    expectedVersion: version,
    input: { refund: { sourcePostingIndex: 0, refundPostingIndex: 0 } },
  });
  expect(JSON.stringify(batch)).not.toContain('sourceTxUpdate');
  expect(JSON.stringify(batch)).not.toContain('rf-');
});

test('T04 exchange replaces the preview and preflights again before writing', async () => {
  let previews = 0;
  let writes = 0;
  const app = await mockApp((bridge) => {
    const balance = bridge['Transactions.autoBalancePostings'];
    bridge['Transactions.autoBalancePostings'] = (request) => {
      if ('exchangePreflight' in request && ++previews > 1)
        throw Error('reserved Equity:Trading:USD');
      return balance(request);
    };
    const upsert = bridge['Transactions.upsert'];
    bridge['Transactions.upsert'] = (request) => {
      writes++;
      return upsert(request);
    };
  });
  await app.type('id:global-filter-search', 'conversion via Wise');
  await keyAndWait(app, 'enter', '1 entry');
  await pressAndWait(app, 'id:edit-transaction', 'Equity:Trading:USD');
  expect(previews).toBe(1);
  await pressAndWait(app, 'id:entry-submit', 'reserved Equity:Trading:USD');
  expect(previews).toBe(2);
  expect(writes).toBe(0);
  expect(app.value('id:posting-1-currency')).toBe('USD');
});

test('T04 mock exchange rejects reserved and malformed legs and previews idempotently', async () => {
  const store = testStore(createMockLedgerApi());
  const preview = (exchangePreflight: import('../api/types').PostingDto[]) =>
    store.api.autoBalancePostings({ exchangePreflight });
  const legs = ['USD', 'CNY'].map((currency, i) => ({
    account: 'Assets:' + currency,
    amount: i ? '70' : '-10',
    currency,
    autoTrading: false,
    links: [],
    payee: null,
    memo: null,
    tags: [],
  }));
  const result = await preview(legs);
  if (result.kind !== 'exchange-preview') throw Error('expected exchange preview');
  expect(result.postings).toHaveLength(4);
  expect(await preview(result.postings)).toEqual(result);
  await expect(preview([{ ...legs[0], account: 'Equity:Trading:USD' }, legs[1]])).rejects.toThrow(
    'reserved',
  );
  await expect(preview([...result.postings, result.postings[2]])).rejects.toThrow('invalid');
});

storeTest(
  'T04 native failed refund leaves no history and a complete FX preview saves once',
  async (store, api, root) => {
    const before = await api.getWorkspaceSummary();
    const path = root + '/journals/2026-05.toml';
    const original = await readFile(path, 'utf8');
    const draft = transaction(
      '2026-05-19',
      'test',
      ['Expenses:Food', '10'],
      ['Assets:Cash', '-10'],
    );
    const input = { ...draft, postings: draft.postings.map((p) => ({ ...p, autoTrading: false })) };
    await expect(
      api.createTransactionsBatch(
        {
          refund: { sourceId: 7, sourcePostingIndex: 0, refundPostingIndex: 0 },
          transactions: [input],
        },
        before.snapshotVersion,
      ),
    ).rejects.toThrow('reverse');
    expect(await readFile(path, 'utf8')).toBe(original);
    expect(await api.getWorkspaceSummary()).toEqual(before);
    const result = await api.autoBalancePostings({
      exchangePreflight: [
        { ...input.postings[0], account: 'Assets:USD', currency: 'USD' },
        input.postings[1],
      ],
    });
    if (result.kind !== 'exchange-preview') throw Error('expected FX preview');
    const saved = await api.upsertTransaction(
      { ...input, kind: 'exchange', postings: result.postings },
      before.snapshotVersion,
    );
    const page = await api.queryRegister({
      filter: { ...store.filter, txIds: [saved.entityId!], dateTo: null },
      offset: 0,
      limit: 1,
      sortDirection: 'desc',
    });
    expect(page.rows[0].transaction!.postings).toHaveLength(4);
    expect(page.rows[0].transaction!.postings.filter((p) => p.autoTrading)).toHaveLength(2);
  },
);

test('T04 a changed draft discards late FX results and rejections', async () => {
  let generation = 1;
  const current = () => generation === 1;
  const preview = preflightExchange(
    { autoBalancePostings: async () => ({ kind: 'exchange-preview', postings: [] }) },
    [],
    current,
  );
  const rejected = preflightExchange(
    {
      autoBalancePostings: async () => {
        throw Error('old preview');
      },
    },
    [],
    current,
  );
  generation++;
  expect(await preview).toBe(null);
  expect(await rejected).toBe(null);
});
