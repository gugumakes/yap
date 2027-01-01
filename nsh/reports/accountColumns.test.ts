import { describe, expect, test } from 'nsh/test';
import { accountRootType, isDisplaySignFlipped } from '../lib/ledger/account';
import type { AccountTreeNodeDto } from '../api/types';
import { accountColumns, nonEmptyAccounts } from './accountColumns';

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

describe('account columns', () => {
  const bank = makeNode('Assets:Family:Bank', '10', makeNode('Assets:Family:Bank:Cash', '10'));
  const family = makeNode('Assets:Family', '10', bank);
  const root = makeNode(
    'Assets',
    '10',
    family,
    makeNode('Assets:Other', '-10'),
    makeNode('Assets:Card', '10'),
  );
  const owners = new Set(['Family']);

  test('owner column isolates unowned accounts with a real Other account and exact cancelling totals', () => {
    const cols = accountColumns(root, 'Assets:Other', false, owners);
    expect(cols[0].selected?.name).toBe('');
    expect(cols[0].selected?.rollupBalances).toEqual([]);
    expect(cols[1].selected?.name).toBe('Assets:Other');
    expect(accountColumns(root, 'Assets:Other', false, null)).toHaveLength(1);
  });

  test('jump selects one path, with no invented accounts or partial segment matches', () => {
    const path = 'Assets:Family:Bank:Cash';
    const cols = accountColumns(root, path, false, owners);
    expect(cols.map((c) => c.selected?.name)).toEqual([family.name, bank.name, path]);
    expect(
      accountColumns(root, 'Assets:Family:Banking', false, owners)[1].selected,
    ).toBeUndefined();
    expect(accountColumns(root, undefined, false, null)[2].rows[0].name).toBe(path);
  });

  test('hide empty retains a zero-net parent with nonempty descendants', () => {
    const zero = makeNode('Assets:Zero', '0.000');
    const parent = makeNode(
      'Assets:Net',
      '0',
      makeNode('Assets:Net:A', '1'),
      makeNode('Assets:Net:B', '-1'),
    );
    expect(nonEmptyAccounts([zero, parent])).toEqual([parent]);
  });
});
