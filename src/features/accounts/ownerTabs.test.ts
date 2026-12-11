import { describe, expect, test } from 'bun:test';
import type { AccountTreeNodeDto } from '../../api/types';
import {
  buildOwnerTabs,
  filterAccountRootsByQuery,
  OWNER_TAB_ALL,
  OWNER_TAB_OTHER,
  sliceAccountTreeForOwner,
} from './ownerTabs';

function makeNode(
  name: string,
  rootType: AccountTreeNodeDto['rootType'],
  rollup: [string, string][] = [],
  children: AccountTreeNodeDto[] = [],
  direct: [string, string][] = [],
): AccountTreeNodeDto {
  const segments = name.split(':');
  const negate = rootType === 'liabilities' || rootType === 'equity' || rootType === 'income';
  const toAmounts = (pairs: [string, string][], flip = false) =>
    pairs.map(([currency, amount]) => ({
      currency,
      amount:
        flip && amount !== '0' ? (amount.startsWith('-') ? amount.slice(1) : `-${amount}`) : amount,
    }));
  return {
    name,
    segment: segments[segments.length - 1]!,
    rootType,
    isVirtual: children.length > 0 && direct.length === 0,
    isClosed: false,
    openDate: null,
    closeDate: null,
    allowedCurrencies: [],
    onBudget: false,
    directBalances: toAmounts(direct),
    rollupBalances: toAmounts(rollup),
    displayRollupBalances: toAmounts(rollup, negate),
    latestAssertion: null,
    children,
  };
}

describe('ownerTabs — owner subtabs & two-column account slicing', () => {
  const tree: AccountTreeNodeDto[] = [
    makeNode(
      'Assets',
      'assets',
      [['CNY', '1500.00']],
      [
        makeNode(
          'Assets:Bohan',
          'assets',
          [['CNY', '1000.00']],
          [makeNode('Assets:Bohan:Bank', 'assets', [['CNY', '1000.00']], [], [['CNY', '1000.00']])],
        ),
        makeNode(
          'Assets:Family',
          'assets',
          [['CNY', '500.00']],
          [makeNode('Assets:Family:Joint', 'assets', [['CNY', '500.00']], [], [['CNY', '500.00']])],
        ),
      ],
    ),
    makeNode(
      'Liabilities',
      'liabilities',
      [['CNY', '-200.00']],
      [
        makeNode(
          'Liabilities:Bohan',
          'liabilities',
          [['CNY', '-200.00']],
          [
            makeNode(
              'Liabilities:Bohan:Card',
              'liabilities',
              [['CNY', '-200.00']],
              [],
              [['CNY', '-200.00']],
            ),
          ],
        ),
      ],
    ),
    makeNode(
      'Equity',
      'equity',
      [['CNY', '-1300.00']],
      [
        makeNode(
          'Equity:OpeningBalances',
          'equity',
          [['CNY', '-1300.00']],
          [],
          [['CNY', '-1300.00']],
        ),
      ],
    ),
    makeNode(
      'Income',
      'income',
      [['CNY', '-3000.00']],
      [
        makeNode(
          'Income:Bohan',
          'income',
          [['CNY', '-3000.00']],
          [
            makeNode(
              'Income:Bohan:Salary',
              'income',
              [['CNY', '-3000.00']],
              [],
              [['CNY', '-3000.00']],
            ),
          ],
        ),
      ],
    ),
    makeNode(
      'Expenses',
      'expenses',
      [['CNY', '400.00']],
      [
        makeNode(
          'Expenses:Family',
          'expenses',
          [['CNY', '400.00']],
          [
            makeNode(
              'Expenses:Family:Food',
              'expenses',
              [['CNY', '400.00']],
              [],
              [['CNY', '400.00']],
            ),
          ],
        ),
      ],
    ),
  ];

  test('detects owner tabs with emojis and Other bucket for unowned accounts', () => {
    const { tabs, knownOwners } = buildOwnerTabs(tree, [], { Bohan: '🧑‍💻', Family: '🏠' });
    expect([...knownOwners].sort()).toEqual(['Bohan', 'Family']);
    expect(tabs.map((t) => t.id)).toEqual([OWNER_TAB_ALL, 'Bohan', 'Family', OWNER_TAB_OTHER]);
    expect(tabs[1]?.emoji).toBe('🧑‍💻');
    expect(tabs[2]?.emoji).toBe('🏠');
  });

  test('slices tree for a single owner, unwraps owner container, and recalculates root totals', () => {
    const { knownOwners } = buildOwnerTabs(tree, [], { Bohan: '🧑‍💻', Family: '🏠' });
    const bohanRoots = sliceAccountTreeForOwner(tree, 'Bohan', knownOwners);

    const assets = bohanRoots.find((r) => r.rootType === 'assets')!;
    expect(assets.displayRollupBalances).toEqual([{ currency: 'CNY', amount: '1000.00' }]);
    expect(assets.children.map((c) => c.name)).toEqual(['Assets:Bohan:Bank']);

    const expenses = bohanRoots.find((r) => r.rootType === 'expenses')!;
    expect(expenses.children).toEqual([]);
    expect(expenses.displayRollupBalances).toEqual([]);
  });

  test('slices Other tab with exact BigInt rollup for unowned accounts', () => {
    const { knownOwners } = buildOwnerTabs(tree, [], { Bohan: '🧑‍💻', Family: '🏠' });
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
