import { expect, test } from 'bun:test';
import fixture from '../../../tests/fixtures/budget-auto-allocation.json';
import { DemoLedgerBackend } from '../../api/mockBackend';
import type { AccountDto, ProjectDto, TransactionDto } from '../../api/types';
import {
  evaluateBudgetsInMemory,
  validateBudgetStateInMemory,
  type StoredBudgetEnvelope,
} from './budget';

const accounts: AccountDto[] = [
  {
    id: 1,
    name: 'Assets:Cash',
    rootType: 'assets',
    onBudget: true,
    openDate: '2025-01-01',
    closeDate: null,
    allowedCurrencies: [],
  },
];
const transactions: TransactionDto[] = fixture.transactions.map((tx) => ({
  ...tx,
  status: 'cleared',
  kind: 'standard',
  project: null,
  tags: [],
  memo: '',
  postings: tx.postings.map((p) => ({
    ...p,
    payee: null,
    memo: null,
    tags: [],
    autoTrading: false,
  })),
}));
const envelopes = fixture.envelopes as StoredBudgetEnvelope[];
const food = envelopes[1]!;
const base = {
  accounts,
  projects: [],
  caps: [],
  hashes: new Map(),
  records: [],
  transactions,
  envelopes,
  allocations: fixture.allocations,
};
const jan = '2026-01-01';
const feb = '2026-02-01';

test('shared replay includes only positive grants, then manual releases and transfers', () => {
  for (const check of fixture.checks) {
    const result = evaluateBudgetsInMemory({ ...base, asOfDate: check.asOf });
    expect(result.pools[0]!.readyToAssign).toBe(check.readyToAssign);
    expect(result.envelopes).toMatchObject(check.envelopes);
  }
});

test('a zero grant waits until next period, while backdating cash recomputes the opening', () => {
  const deposit = transactions[0]!;
  const params = {
    ...base,
    transactions: [{ ...deposit, date: '2026-01-02' }],
    envelopes: [food],
    allocations: [],
    asOfDate: '2026-01-31',
  };
  const snapshot = () => evaluateBudgetsInMemory(params).envelopes[0]!;
  expect(snapshot()).toMatchObject({ autoAllocations: [], autoAllocationShortfall: '100' });
  params.asOfDate = feb;
  expect(snapshot().autoAllocations).toEqual([{ date: feb, amount: '120' }]);
  params.transactions = [deposit];
  expect(snapshot().autoAllocations).toEqual([
    { date: jan, amount: '100' },
    { date: feb, amount: '20' },
  ]);
  params.asOfDate = '2025-12-31';
  expect(snapshot()).toMatchObject({ autoAllocations: [], autoAllocationShortfall: '0' });
});

test('debt does not raise the target or make a partial grant reusable by a second envelope', () => {
  const result = evaluateBudgetsInMemory({
    ...base,
    transactions: [
      { ...transactions[1]!, date: '2025-12-31' }, // food debt 40
      transactions[0]!, // cash 80 after the debt
    ],
    allocations: [],
    asOfDate: jan,
  });
  expect(result.envelopes[0]).toMatchObject({
    autoAllocations: [{ date: jan, amount: '80' }],
    autoAllocationShortfall: '20',
    carryoverIn: '-40',
    periodAssigned: '80',
    periodActivity: '40',
    available: '40',
    reserved: '40',
  });
  expect(result.envelopes[1]).toMatchObject({ autoAllocations: [], autoAllocationShortfall: '80' });
  expect(result.pools[0]!.readyToAssign).toBe('40');
});

test('prior manual reserves constrain only their currency, to the last decimal place', () => {
  const aud = { ...food, id: 40, name: 'Travel', currency: 'AUD', categories: [] };
  const total: StoredBudgetEnvelope = {
    ...food,
    id: 50,
    name: 'Savings',
    categories: [],
    cadence: { kind: 'total' },
    autoAllocateRules: [],
  };
  const deposit = transactions[0]!;
  const result = evaluateBudgetsInMemory({
    ...base,
    envelopes: [total, aud, food],
    transactions: [
      deposit,
      {
        ...deposit,
        id: 5,
        postings: deposit.postings.map((p) => ({ ...p, currency: 'AUD' })),
      },
    ],
    allocations: [
      {
        ...fixture.allocations[0]!,
        date: '2025-12-01',
        fromEnvelope: null,
        toEnvelope: total.id,
        amount: '20.000000000000000001',
      },
    ],
    asOfDate: jan,
  });
  expect(result.envelopes[0]).toMatchObject({
    autoAllocations: [{ date: jan, amount: '99.999999999999999999' }],
    autoAllocationShortfall: '0.000000000000000001',
  });
  expect(result.envelopes[1]!.autoAllocations).toEqual([{ date: jan, amount: '100' }]);
  expect(result.envelopes[2]!.autoAllocations).toEqual([]);
});

const trip: ProjectDto = {
  id: 2,
  name: 'Trip',
  status: 'active',
  startDate: '2026-01-10',
  endDate: '2026-02-28',
  description: null,
};

test('project, budget and archive boundaries clip openings, while mid-period edits wait', () => {
  const envelope: StoredBudgetEnvelope = {
    ...food,
    project: trip.name,
    target: '300',
    autoAllocateRules: [
      { from: jan, target: '40' },
      { from: '2026-01-12', target: '60' },
      { from: '2026-03-01', target: '100' },
    ],
  };
  const evaluate = (budgetStartDate: string | null) =>
    evaluateBudgetsInMemory({
      ...base,
      projects: [trip],
      envelopes: [envelope],
      transactions: [transactions[0]!],
      allocations: [],
      budgetStartDate,
      asOfDate: '2026-05-15',
    }).envelopes[0]!;
  expect(evaluate(null).autoAllocations).toEqual([
    { date: trip.startDate, amount: '40' },
    { date: feb, amount: '20' },
  ]);
  expect(evaluate('2026-01-15').autoAllocations).toEqual([{ date: '2026-01-15', amount: '60' }]);
  envelope.archived = true;
  envelope.archivedAt = trip.startDate;
  expect(evaluate(null).autoAllocations).toEqual([{ date: trip.startDate, amount: '40' }]);
  envelope.archivedAt = null;
  expect(evaluate(null).autoAllocations).toEqual([]);
});

test('zero targets are valid, invalid dates, amounts, ordering and Total rules are rejected', () => {
  const validate = (rules: StoredBudgetEnvelope['autoAllocateRules'], total = false) =>
    validateBudgetStateInMemory({
      ...base,
      envelopes: [
        { ...food, autoAllocateRules: rules, cadence: total ? { kind: 'total' } : food.cadence },
      ],
      allocations: [],
    });
  const off = { from: feb, target: null };
  validate([{ from: jan, target: '0' }, off]);
  validate([], true);
  for (const rules of [
    [off, off],
    [off, { from: jan, target: '1' }],
    [{ from: '2026-02-29', target: '1' }],
    [{ from: jan, target: '-1' }],
    [{ from: jan, target: '1.0000000000000000000' }],
  ])
    expect(() => validate(rules)).toThrow(/Autoallocate/);
  expect(() => validate([off], true)).toThrow(/periodic/);
});

test('demo preview, save and undo keep rules separate from editable allocation history', async () => {
  const api = new DemoLedgerBackend();
  Object.assign(api, {
    accounts,
    transactions: [transactions[0]!],
    projects: [trip],
    projectBudgetCaps: [],
    budgetAllocations: [],
    budgetEnvelopes: [food],
  });
  const version = async () => (await api.getWorkspaceSummary()).snapshotVersion;
  const asOfDate = '2026-01-31';
  const envelope = { ...envelopes[0]!, id: null, project: trip.name };
  const input = {
    kind: 'envelope' as const,
    payload: { envelope },
    asOfDate,
    expectedVersion: await version(),
  };
  const preview = await api.previewBudgetImpact(input);
  expect(preview.after.envelopes[1]!.reserved).toBe('20');
  expect(await version()).toBe(input.expectedVersion);
  const saved = await api.upsertBudgetEnvelope(envelope, input.expectedVersion);
  const overview = () => api.getBudgetOverview({ asOfDate });
  const after = await overview();
  expect(after.envelopes[1]).toMatchObject({
    id: saved.entityId,
    reserved: '20',
    autoAllocateRules: envelope.autoAllocateRules,
    autoAllocations: [{ date: trip.startDate, amount: '20' }],
    autoAllocationShortfall: '60',
  });
  expect(saved.summary.hasAutoAllocateRules).toBe(true);
  expect(await api.getBudgetAllocations()).toEqual([]);
  await api.undoLastAction();
  expect((await overview()).envelopes).toHaveLength(1);
  await api.redoLastAction();
  expect((await overview()).envelopes).toEqual(after.envelopes);
  const close = { name: trip.name, closeDate: asOfDate };
  expect((await api.previewCloseProject(close))[0]!.sweepable).toBe('20');
  await api.closeProject(
    { ...close, status: 'completed', sweepRemainingBalances: true },
    await version(),
  );
  expect((await overview()).envelopes[1]).toMatchObject({
    reserved: '0',
    autoAllocationShortfall: '60',
  });
  expect(await api.getBudgetAllocations()).toMatchObject([
    { fromEnvelope: saved.entityId, amount: '20', toEnvelope: null },
  ]);
});

test('dormant daily cycles skip to the next change or the current shortfall, even at date limits', () => {
  const env: StoredBudgetEnvelope = {
    ...food,
    cadence: { kind: 'days', count: 1, anchor: '0001-01-01' },
    autoAllocateRules: [{ from: '0001-01-01', target: '200' }],
  };
  const result = evaluateBudgetsInMemory({
    ...base,
    transactions: [transactions[0]!],
    envelopes: [env],
    allocations: [],
    asOfDate: '9999-12-31',
  });
  expect(result.envelopes[0]).toMatchObject({
    autoAllocations: [{ date: jan, amount: '120' }],
    autoAllocationShortfall: '80',
    periodAssigned: '120',
  });
});
