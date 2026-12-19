import { expect, test } from 'bun:test';
import fixture from '../../../tests/fixtures/budget-settlement.json';
import { DemoLedgerBackend } from '../../api/mockBackend';
import type {
  TransactionDto,
  AccountDto,
  BudgetResolution,
  ResolutionRequest,
} from '../../api/types';
import { evaluateBudgetsInMemory, type StoredBudgetEnvelope } from './budget';
import { rateAmount, sourceHash } from './budgetSettlement';

const cash = 'Assets:现金',
  food = 'Expenses:Food',
  eq = 'Equity:Opening';
function tx(id: number, legs: string[][], exchange = false): TransactionDto {
  return {
    id,
    date: '2026-01-0' + id,
    kind: exchange ? 'exchange' : 'standard',
    project: null,
    tags: [],
    memo: '',
    status: 'cleared',
    postings: legs.map(([account, amount, currency]) => ({
      account: account!,
      amount: amount!,
      currency: currency!,
      payee: null,
      memo: null,
      tags: [],
      autoTrading: false,
    })),
  };
}
async function setupCase(c: (typeof fixture.cases)[number]) {
  const accounts: AccountDto[] = [
    {
      id: 1,
      name: cash,
      rootType: 'assets',
      allowedCurrencies: [],
      onBudget: true,
      openDate: '2025-01-01',
      closeDate: null,
    },
  ];
  const payment = tx(
    3,
    [
      [cash, '-' + c.paid, c.paidCurrency!],
      [food, c.expense!, c.expenseCurrency!],
    ],
    c.paidCurrency !== c.expenseCurrency,
  );
  const transactions = [
    tx(1, [
      [cash, '100', 'AUD'],
      [eq, '-100', 'AUD'],
      [cash, '200', 'CNY'],
      [eq, '-200', 'CNY'],
    ]),
    payment,
  ];
  if (c.direct !== '0')
    transactions.push(
      tx(2, [
        [cash, '-' + c.direct, 'CNY'],
        [food, c.direct!, 'CNY'],
      ]),
    );
  const envelopes: StoredBudgetEnvelope[] = [
    {
      id: 7,
      name: 'Food',
      categories: [food],
      project: null,
      currency: 'CNY',
      matchAllOutflows: false,
      cadence: { kind: 'months', count: 1, anchor: '2026-01-01' },
      target: '100',
      archived: false,
    },
  ];
  if (c.id === 'F05')
    envelopes.push({ ...envelopes[0]!, id: 8, name: 'Travel', currency: 'AUD', categories: [] });
  const allocations = envelopes.map((e) => ({
    id: e.id + 10,
    date: '2026-01-01',
    currency: e.currency,
    amount: e.id === 7 ? c.assigned! : '100',
    fromEnvelope: null,
    toEnvelope: e.id,
    memo: null,
  }));
  const hash = await sourceHash(payment, new Set([cash]));
  const records: BudgetResolution[] = [];
  const hashes = new Map([[3, hash]]);
  const evaluate = (asOfDate: string) =>
    evaluateBudgetsInMemory({
      accounts,
      asOfDate,
      envelopes,
      caps: [],
      projects: [],
      transactions,
      allocations,
      records,
      hashes,
    });
  return { hash, hashes, evaluate, records, transactions, payment, allocations, envelopes };
}

test('a known AUD payment settles on the transaction date and only the net CNY balance carries forward', async () => {
  for (const [direct, openingAssigned, openingSpent, available] of [
    ['100', '60', '0', '60'],
    ['160', '0', '0', '0'],
    ['210', '0', '50', '0'],
  ] as const) {
    const { evaluate, envelopes, allocations, transactions } = await setupCase({
      ...fixture.cases[0]!,
      direct,
      assigned: '200',
    });
    envelopes[0]!.target = '200';
    const jan = evaluate('2026-01-03');
    expect(jan.items[0]!.statuses).toEqual(['settled']);
    expect(jan.items[0]!.history).toHaveLength(0);
    expect(jan.pendingCounts).toEqual({});
    expect(jan.envelopes[0]!.trueBalances.find((b) => b.currency === 'AUD')).toMatchObject({
      assigned: '10',
      spent: '10',
      available: '0',
    });
    if (direct === '100') {
      expect(jan.envelopes[0]!).toMatchObject({
        periodAssigned: '200',
        periodActivity: '140',
        reserved: '60',
      });
      expect(jan.pools.map((p) => p.readyToAssign)).toEqual(['90', '40']);
    }
    const feb = evaluate('2026-02-01');
    expect(feb.envelopes[0]!).toMatchObject({
      periodAssigned: openingAssigned,
      periodActivity: openingSpent,
      target: '200',
      available,
      reserved: available,
      periodActivityTxIds: [],
    });
    expect(feb.pendingCounts).toEqual({});
    allocations.push({ ...allocations[0]!, id: 18, date: '2026-02-02', amount: '150' });
    if (direct === '100')
      expect(evaluate('2026-02-02').envelopes[0]!).toMatchObject({
        periodAssigned: '210',
        periodActivity: '0',
        available: '200',
        reserved: '210',
      });
    transactions.push({
      ...tx(4, [
        [cash, '-20', 'CNY'],
        [food, '20', 'CNY'],
      ]),
      date: '2026-02-03',
    });
    const mid = evaluate('2026-02-03').envelopes[0]!;
    expect(mid.periodActivityTxIds).toEqual([4]);
    if (direct === '210')
      expect(mid).toMatchObject({
        periodAssigned: '150',
        periodActivity: '70',
        available: '80',
        underfunded: '50',
      });
    if (direct === '100')
      expect(mid).toMatchObject({
        periodAssigned: '210',
        periodActivity: '20',
        available: '180',
        reserved: '190',
      });
    expect(evaluate('2026-04-01').envelopes[0]!.periodAssigned).toBe(mid.reserved);
  }
});

test('same-day foreign settlement frees target reserves before other envelopes autoallocate', async () => {
  const { evaluate, envelopes, allocations } = await setupCase({
    ...fixture.cases[0]!,
    direct: '0',
  });
  allocations.length = 0;
  const first = envelopes[0]!;
  first.autoAllocateRules = [{ from: '2026-01-01', target: '200' }];
  envelopes.push({
    ...first,
    id: 8,
    name: 'Travel',
    categories: [],
    cadence: { kind: 'months', count: 1, anchor: '2026-01-03' },
  });
  const jan = evaluate('2026-01-03');
  expect(jan.envelopes[0]).toMatchObject({
    reserved: '160',
    trueBalances: [
      { currency: 'CNY', assigned: '160', spent: '0', available: '160' },
      { currency: 'AUD', assigned: '10', spent: '10', available: '0' },
    ],
  });
  expect(jan.envelopes[1]).toMatchObject({
    autoAllocations: [{ date: '2026-01-03', amount: '40' }],
    autoAllocationShortfall: '160',
  });
  expect(jan.pools.map((p) => p.readyToAssign)).toEqual(['90', '0']);
  expect(evaluate('2026-02-01').envelopes[0]).toMatchObject({
    carryoverIn: '160',
    autoAllocationShortfall: '40',
  });
});

test('a positive periodic target caps spending without changing reserves or the funding gap', async () => {
  for (const [target, direct, available, reserved, underfunded] of [
    ['200', '100', '60', '60', '0'],
    ['150', '100', '10', '60', '0'],
    ['140', '100', '0', '60', '0'],
    ['100', '100', '0', '60', '0'],
    ['0', '100', '60', '60', '0'],
    ['100', '180', '0', '0', '20'],
    ['300', '180', '0', '0', '100'],
  ] as const) {
    const { evaluate, envelopes } = await setupCase({
      ...fixture.cases[0]!,
      direct,
      assigned: '200',
    });
    envelopes[0]!.target = target;
    expect(evaluate('2026-01-31').envelopes[0]!).toMatchObject({
      available,
      reserved,
      underfunded,
    });
  }
});

test('shared budget settlement fixtures preserve each currency and the source digest', async () => {
  expect(fixture.currencies).toEqual(['AUD', 'CNY']);
  expect(fixture.cases.map((c) => c.id)).toEqual(
    Array.from({ length: 14 }, (_, i) => 'F' + String(i + 1).padStart(2, '0')),
  );
  for (const c of fixture.cases) {
    if (!c.paid) continue;
    const { hash, evaluate, records, transactions, hashes, payment } = await setupCase(c);
    if (c.id === 'F01') expect(hash).toBe(fixture.sourceHash);
    const date = c.id === 'F07' ? '2026-02-02' : '2026-01-04';
    const before = evaluate(date);
    const part = before.items[0]!.parts[0]!;
    expect(before.envelopes[0]!.reserved).toBe(c.before!);
    if (!part.targetAmount) {
      expect(before.envelopes[0]!.available).toBeNull();
      part.valueSource = 'manual';
      part.targetAmount = c.value!;
    }
    records.push({
      id: 11,
      date,
      transactionId: 3,
      sourceHash: hash,
      parts: [{ ...part, id: 12, settled: part.paidCurrency !== part.targetCurrency }],
    });
    const after = evaluate(date);
    expect(after.envelopes[0]!.reserved).toBe(c.reserved!);
    expect(after.pools.map((p) => p.readyToAssign)).toEqual(c.ready!);
    expect(evaluate('2026-01-03').items[0]!.history).toHaveLength(0);
    if (c.id === 'F08') {
      for (const [id, amount, remaining] of [
        [5, 4, 24],
        [6, 6, 0],
      ] as const) {
        const refund = tx(
          id,
          [
            [cash, String(amount), 'AUD'],
            [food, String(-amount * 4), 'CNY'],
          ],
          true,
        );
        transactions.push(refund);
        const digest = await sourceHash(refund, new Set([cash]));
        hashes.set(id, digest);
        const reversal = evaluate(refund.date).items[0]!.parts[0]!;
        records.push({
          id: 20 + id,
          date: refund.date,
          transactionId: id,
          sourceHash: digest,
          parts: [
            {
              ...reversal,
              id: 30 + id,
              originalTransactionId: 3,
              originalPartId: 12,
              reversedPaidAmount: String(amount),
            },
          ],
        });
        const current = evaluate(refund.date);
        expect(current.envelopes[0]!.reserved).toBe(String(100 - remaining));
        expect(current.envelopes[0]!.cumulativeActivity).toBe(String(remaining));
        expect(current.items[0]!.statuses).toEqual(['refund']);
      }
      expect(evaluate('2026-01-05').envelopes[0]!.reserved).toBe('76');
      payment.memo = 'Only a memo';
      expect(await sourceHash(payment, new Set([cash]))).toBe(hash);
      payment.postings.reverse();
      hashes.set(3, await sourceHash(payment, new Set([cash])));
      expect(evaluate('2026-01-06').items.map((i) => i.statuses)).toEqual([
        ['needsReview'],
        ['needsReview'],
        ['needsReview'],
      ]);
    }
  }
  expect(rateAmount('10', '4.5')).toBe('45');
  expect(() => rateAmount('0.000000000000000001', '0.5')).toThrow();
});

test('the latest effective revision wins even when its source is stale', async () => {
  const { evaluate, records, hash, payment } = await setupCase(fixture.cases[1]!);
  const part = evaluate(payment.date).items[0]!.parts[0]!;
  for (const revision of fixture.revisionHistory.records) {
    records.push({
      id: revision.id,
      date: revision.date,
      transactionId: payment.id,
      sourceHash: revision.stale ? '0'.repeat(64) : hash,
      parts: [
        { ...part, id: 30, targetAmount: revision.amount, valueSource: 'manual', settled: true },
      ],
    });
  }
  for (const view of fixture.revisionHistory.views) {
    const snapshot = evaluate(view.date);
    const item = snapshot.items[0]!;
    const envelope = snapshot.envelopes[0]!;
    expect(item.history.map((r) => r.id)).toEqual(view.ids);
    expect(item.statuses).toEqual([view.status]);
    expect(envelope.reserved).toBe(view.reserved);
    if (view.status === 'settled') {
      expect(envelope.periodAssigned).toBe(view.reserved);
      expect(envelope.periodActivity).toBe('0');
    } else {
      expect(envelope.periodActivity).toBeNull();
      expect(envelope.available).toBeNull();
    }
  }
});

test('demo confirms one payment atomically, rejects stale previews and replays history', async () => {
  const api = new DemoLedgerBackend();
  const asOfDate = '2026-11-30';
  const page = await api.getBudgetResolutionItems({ asOfDate, status: 'needsValue' });
  const item = page.items[0]!;
  const p = item.parts[0]!;
  p.valueSource = 'manual';
  p.targetAmount = '280.000000000000000001';
  p.settled = true;
  const input: ResolutionRequest = {
    expectedVersion: page.snapshotVersion,
    asOfDate,
    changes: [
      {
        transactionId: item.transactionId,
        sourceHash: item.sourceHash,
        effectiveDate: asOfDate,
        parts: item.parts,
      },
    ],
  };
  const unconfirmed = structuredClone(input);
  unconfirmed.changes[0]!.parts[0]!.settled = false;
  await expect(api.previewBudgetResolution(unconfirmed)).rejects.toThrow('INVALID_SPLIT');
  const preview = await api.previewBudgetResolution(input);
  const res = await api.applyBudgetResolution(input);
  const after = await api.getBudgetOverview({ asOfDate });
  expect(after.envelopes).toEqual(preview.after.envelopes);
  const history = await api.getBudgetResolutionItems({
    asOfDate,
    historyEnvelopeIds: [p.envelopeId!],
  });
  expect(history.items.map((i) => i.transactionId)).toEqual([item.transactionId]);
  expect((await api.getBudgetResolutionItems({ asOfDate, historyEnvelopeIds: [] })).total).toBe(0);
  expect(after.pools.find((p) => p.currency === 'USD')!.readyToAssign).toBe(
    preview.before.pools.find((p) => p.currency === 'USD')!.readyToAssign,
  );
  expect(after.pendingCounts.needsValue).toBeUndefined();
  await expect(api.applyBudgetResolution(input)).rejects.toThrow('STALE_SNAPSHOT');
  input.expectedVersion = res.snapshotVersion;
  expect((await api.applyBudgetResolution(input)).snapshotVersion).toBe(res.snapshotVersion);
  expect((await api.getBudgetOverview({ asOfDate: '2026-11-29' })).pendingCounts.needsValue).toBe(
    1,
  );
  await api.undoLastAction();
  expect((await api.getBudgetOverview({ asOfDate })).envelopes).toEqual(preview.before.envelopes);
  await api.redoLastAction();
  expect((await api.getBudgetOverview({ asOfDate })).envelopes).toEqual(after.envelopes);
});

test('demo rejects writes without a version and incomplete settlement requests', async () => {
  const api = new DemoLedgerBackend();
  const before = await api.getWorkspaceSummary();
  // Simulate an untyped caller so the runtime guard is exercised too.
  await expect(Reflect.apply(api.setBudgetStartDate, api, [null])).rejects.toThrow(
    'STALE_SNAPSHOT',
  );
  await expect(api.setBudgetStartDate(null, before.snapshotVersion - 1)).rejects.toThrow(
    'STALE_SNAPSHOT',
  );
  const asOfDate = '2026-11-30';
  const page = await api.getBudgetResolutionItems({ asOfDate, status: 'needsValue' });
  const item = page.items[0]!;
  for (const field of ['kind', 'valueSource', 'settled'] as const) {
    const parts = structuredClone(item.parts);
    Reflect.deleteProperty(parts[0]!, field);
    await expect(
      api.applyBudgetResolution({
        asOfDate,
        expectedVersion: page.snapshotVersion,
        changes: [
          {
            transactionId: item.transactionId,
            sourceHash: item.sourceHash,
            effectiveDate: asOfDate,
            parts,
          },
        ],
      }),
    ).rejects.toThrow('INVALID_SPLIT');
  }
  expect(await api.getWorkspaceSummary()).toEqual(before);
});
