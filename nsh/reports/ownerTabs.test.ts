import { describe, expect, test } from 'nsh/test';
import { accountRootType, isDisplaySignFlipped } from '../lib/ledger/account';
import type { AccountTreeNodeDto } from '../api/types';
import {
  buildOwnerTabs,
  filterAccountRootsByQuery,
  OWNER_TAB_ALL,
  OWNER_TAB_OTHER,
  sliceAccountTreeForOwner,
} from './ownerTabs';

function makeNode(
  name: string,
  amount: string,
  ...children: AccountTreeNodeDto[]
): AccountTreeNodeDto {
  const rootType = accountRootType(name);
  const balances = [{ currency: 'CNY', amount }];
  const display = isDisplaySignFlipped(rootType)
    ? [{ currency: 'CNY', amount: amount.slice(1) }]
    : balances;
  return {
    name,
    segment: name.split(':').at(-1)!,
    rootType,
    isVirtual: children.length > 0,
    isClosed: false,
    openDate: null,
    closeDate: null,
    allowedCurrencies: [],
    onBudget: false,
    directBalances: children.length ? [] : balances,
    rollupBalances: balances,
    displayRollupBalances: display,
    latestAssertion: null,
    children,
  };
}

describe('ownerTabs — owner subtabs & two-column account slicing', () => {
  function branch(owner: string, leaf: string, amount: string) {
    return makeNode(owner, amount, makeNode(owner + ':' + leaf, amount));
  }
  const tree = [
    makeNode(
      'Assets',
      '1500.00',
      branch('Assets:Bohan', 'Bank', '1000.00'),
      branch('Assets:Family', 'Joint', '500.00'),
    ),
    makeNode('Liabilities', '-200.00', branch('Liabilities:Bohan', 'Card', '-200.00')),
    makeNode('Equity', '-1300.00', makeNode('Equity:OpeningBalances', '-1300.00')),
    makeNode('Income', '-3000.00', branch('Income:Bohan', 'Salary', '-3000.00')),
    makeNode('Expenses', '400.00', branch('Expenses:Family', 'Food', '400.00')),
  ];
  const { tabs, knownOwners } = buildOwnerTabs(tree, [], { Bohan: '🧑‍💻', Family: '🏠' });

  test('detects owner tabs with emojis and Other bucket for unowned accounts', () => {
    expect([...knownOwners].sort()).toEqual(['Bohan', 'Family']);
    expect(tabs.map((t) => t.id)).toEqual([OWNER_TAB_ALL, 'Bohan', 'Family', OWNER_TAB_OTHER]);
    expect(tabs[1]?.emoji).toBe('🧑‍💻');
    expect(tabs[2]?.emoji).toBe('🏠');
  });

  test('slices tree for a single owner, unwraps owner container, and recalculates root totals', () => {
    const bohanRoots = sliceAccountTreeForOwner(tree, 'Bohan', knownOwners);

    const assets = bohanRoots.find((r) => r.rootType === 'assets')!;
    expect(assets.displayRollupBalances).toEqual([{ currency: 'CNY', amount: '1000.00' }]);
    expect(assets.children.map((c) => c.name)).toEqual(['Assets:Bohan:Bank']);

    const expenses = bohanRoots.find((r) => r.rootType === 'expenses')!;
    expect(expenses.children).toEqual([]);
    expect(expenses.displayRollupBalances).toEqual([]);
  });

  test('slices Other tab with exact BigInt rollup for unowned accounts', () => {
    const otherRoots = sliceAccountTreeForOwner(tree, OWNER_TAB_OTHER, knownOwners);

    const equity = otherRoots.find((r) => r.rootType === 'equity')!;
    expect(equity.children.map((c) => c.name)).toEqual(['Equity:OpeningBalances']);
    expect(equity.displayRollupBalances).toEqual([{ currency: 'CNY', amount: '1300.00' }]);

    const assets = otherRoots.find((r) => r.rootType === 'assets')!;
    expect(assets.children).toEqual([]);
    expect(assets.displayRollupBalances).toEqual([]);
  });

  test('filters children by search query while preserving all 5 root containers', () => {
    const filtered = filterAccountRootsByQuery(tree, 'salary');
    expect(filtered.length).toBe(5);
    expect(filtered.find((r) => r.rootType === 'income')?.children.length).toBe(1);
    expect(filtered.find((r) => r.rootType === 'assets')?.children.length).toBe(0);
  });
});
