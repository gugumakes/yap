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
test('shared budget settlement fixtures preserve each currency and the source digest', async () => {
  expect(fixture.currencies).toEqual(['AUD', 'CNY']);
  expect(fixture.cases.map((c) => c.id)).toEqual(
    Array.from({ length: 14 }, (_, i) => 'F' + String(i + 1).padStart(2, '0')),
  );
  for (const c of fixture.cases) {
    if (!c.paid) continue;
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
        rollover: c.id !== 'F07',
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
    if (c.id === 'F01') expect(hash).toBe(fixture.sourceHash);
    const date = c.id === 'F07' ? '2026-02-02' : '2026-01-04';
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
