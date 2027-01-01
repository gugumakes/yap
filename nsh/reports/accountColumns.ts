import type { AccountTreeNodeDto as Node } from '../api/types';
import { t } from '../i18n';
import { isZeroWire, parseExactDecimal, type ExactDecimal } from '../lib/decimal';
import { isDisplaySignFlipped } from '../lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../lib/ledger/currency';
import { matchesAccountPrefix } from './accountAnalysis';

// Keep every ancestor of a nonzero account, even if siblings cancel each other.
export function nonEmptyAccounts(nodes: Node[]): Node[] {
  return nodes.flatMap((node) => {
    const children = nonEmptyAccounts(node.children);
    if (!children.length && !node.directBalances.some((item) => !isZeroWire(item.amount)))
      return [];
    return children.length ? [{ ...node, children }] : [node];
  });
}

// Unowned paths do not have a second-level owner segment. Group them without
// inventing a ledger prefix that could collide with a real account called Other.
function ownerRows(root: Node, children: Node[], owners: ReadonlySet<string>) {
  const rows = children.filter((child) => owners.has(child.segment));
  const other = children.filter((child) => !owners.has(child.segment));
  if (!other.length) return rows;
  const totals = new Map<string, ExactDecimal>();
  for (const node of other) {
    for (const { currency, amount } of node.rollupBalances) {
      const value = parseExactDecimal(amount);
      if (value) addBalanceMap(totals, currency, value);
    }
  }
  const balances = (negateForDisplay = false) =>
    formatCurrencyMap(totals, {
      negateForDisplay,
      omitZero: true,
      padDisplayDecimals: false,
    });
  rows.push({
    ...root,
    name: '',
    segment: t('Other'),
    children: other,
    rollupBalances: balances(),
    displayRollupBalances: balances(isDisplaySignFlipped(root.rootType)),
  });
  return rows;
}

export interface AccountColumn {
  key: string;
  rows: Node[];
  selected?: Node;
  owners: boolean;
}

export function accountColumns(
  root: Node,
  path: string | undefined,
  hideEmpty: boolean,
  owners: ReadonlySet<string> | null,
) {
  const children = hideEmpty ? nonEmptyAccounts(root.children) : root.children;
  let rows = owners ? ownerRows(root, children, owners) : children;
  const columns: AccountColumn[] = [];
  let key = root.name;
  while (rows.length) {
    const selected = rows.find((row) => {
      if (path === undefined) return row.children.length > 0;
      if (row.name) return matchesAccountPrefix(path, row.name);
      return !path || row.children.some((child) => matchesAccountPrefix(path, child.name));
    });
    columns.push({ key, rows, selected, owners: !!owners && columns.length === 0 });
    if (!selected) break;
    key = selected.name || root.name + '-other';
    rows = selected.children;
  }
  return columns;
}
