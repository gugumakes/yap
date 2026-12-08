import type { AccountRootType, AccountTreeNodeDto, CurrencyAmount } from '../../api/types';
import {
  addExact,
  formatExactDecimal,
  isZeroExact,
  negExact,
  parseExactDecimal,
  type ExactDecimal,
} from '../../lib/decimal';
import { detectKnownOwners } from '../register/registerLayout';

export const OWNER_TAB_ALL = '__all__';
export const OWNER_TAB_OTHER = '__other__';

export interface OwnerTabItem {
  id: string;
  label: string;
  emoji: string | null;
}

export const LEFT_COLUMN_ROOTS: readonly AccountRootType[] = ['assets', 'liabilities', 'equity'];
export const RIGHT_COLUMN_ROOTS: readonly AccountRootType[] = ['income', 'expenses'];

const DISPLAY_NEGATED_ROOTS = new Set<AccountRootType>(['liabilities', 'equity', 'income']);

function collectAccountNames(nodes: readonly AccountTreeNodeDto[], out: { name: string }[]): void {
  for (const node of nodes) {
    if (!node.isVirtual || node.children.length === 0) {
      out.push({ name: node.name });
    }
    if (node.children.length > 0) {
      collectAccountNames(node.children, out);
    }
  }
}

function sumRollupBalances(
  children: readonly AccountTreeNodeDto[],
  negateForDisplay: boolean,
): { rollup: CurrencyAmount[]; displayRollup: CurrencyAmount[] } {
  const map = new Map<string, ExactDecimal>();
  for (const child of children) {
    for (const bal of child.rollupBalances) {
      const parsed = parseExactDecimal(bal.amount);
      if (!parsed) continue;
      const prev = map.get(bal.currency);
      map.set(bal.currency, prev ? addExact(prev, parsed) : parsed);
    }
  }

  const currencies = [...map.keys()].sort();
  const rollup: CurrencyAmount[] = [];
  const displayRollup: CurrencyAmount[] = [];
  for (const currency of currencies) {
    const val = map.get(currency)!;
    if (isZeroExact(val)) continue;
    rollup.push({ currency, amount: formatExactDecimal(val) });
    const disp = negateForDisplay ? negExact(val) : val;
    displayRollup.push({ currency, amount: formatExactDecimal(disp) });
  }
  return { rollup, displayRollup };
}

/**
 * Builds owner subtabs from the current workspace account catalog, account tree, and configured
 * `ownerEmojis`. Returns `[All]` when no owners exist, or `[All, <Owner1>, ..., (Other)]`.
 */
export function buildOwnerTabs(
  accountTree: readonly AccountTreeNodeDto[],
  catalogAccounts: readonly { name: string }[],
  ownerEmojis: Readonly<Record<string, string>>,
): { tabs: OwnerTabItem[]; knownOwners: Set<string> } {
  const combined: { name: string }[] = [...catalogAccounts];
  collectAccountNames(accountTree, combined);

  const knownOwners = detectKnownOwners(combined, ownerEmojis);
  if (knownOwners.size === 0) {
    return {
      tabs: [{ id: OWNER_TAB_ALL, label: 'All', emoji: null }],
      knownOwners,
    };
  }

  // Order owners: configured ownerEmojis keys first (preserving config order), then remaining alphabetically.
  const orderedOwners: string[] = [];
  const seen = new Set<string>();
  for (const rawKey of Object.keys(ownerEmojis)) {
    const key = rawKey.trim();
    if (key && knownOwners.has(key) && !seen.has(key)) {
      orderedOwners.push(key);
      seen.add(key);
    }
  }
  const remaining = [...knownOwners].filter((o) => !seen.has(o)).sort((a, b) => a.localeCompare(b));
  orderedOwners.push(...remaining);

  // Check if any root has children outside knownOwners (e.g. Equity:OpeningBalances or unowned accounts).
  let hasUnowned = false;
  for (const root of accountTree) {
    if (root.children.some((child) => !knownOwners.has(child.segment))) {
      hasUnowned = true;
      break;
    }
  }

  const tabs: OwnerTabItem[] = [{ id: OWNER_TAB_ALL, label: 'All', emoji: null }];
  for (const owner of orderedOwners) {
    tabs.push({
      id: owner,
      label: owner,
      emoji: ownerEmojis[owner] ?? null,
    });
  }
  if (hasUnowned) {
    tabs.push({ id: OWNER_TAB_OTHER, label: 'Other', emoji: null });
  }

  return { tabs, knownOwners };
}

/**
 * Slices each of the 5 canonical root nodes for the selected owner tab, recalculating exact
 * root rollup balances so each tab shows strictly that owner's accounts and totals.
 */
export function sliceAccountTreeForOwner(
  accountTree: readonly AccountTreeNodeDto[],
  ownerTabId: string,
  knownOwners: ReadonlySet<string>,
): AccountTreeNodeDto[] {
  if (ownerTabId === OWNER_TAB_ALL || knownOwners.size === 0) {
    return [...accountTree];
  }

  return accountTree.map((root) => {
    const negate = DISPLAY_NEGATED_ROOTS.has(root.rootType);

    if (ownerTabId === OWNER_TAB_OTHER) {
      const otherChildren = root.children.filter((c) => !knownOwners.has(c.segment));
      const { rollup, displayRollup } = sumRollupBalances(otherChildren, negate);
      return {
        ...root,
        rollupBalances: rollup,
        displayRollupBalances: displayRollup,
        children: otherChildren,
      };
    }

    const ownerNode = root.children.find((c) => c.segment === ownerTabId);
    if (!ownerNode) {
      return {
        ...root,
        rollupBalances: [],
        displayRollupBalances: [],
        children: [],
      };
    }

    // Unwrap redundant owner container when it has children and no direct postings of its own
    // (child.name retains the full canonical path e.g. `Assets:Bohan:Bank:CMB`).
    const unwrappedChildren =
      ownerNode.children.length > 0 && ownerNode.directBalances.length === 0
        ? ownerNode.children
        : [ownerNode];

    return {
      ...root,
      rollupBalances: ownerNode.rollupBalances,
      displayRollupBalances: ownerNode.displayRollupBalances,
      children: unwrappedChildren,
    };
  });
}

function filterNodeByQuery(node: AccountTreeNodeDto, q: string): AccountTreeNodeDto | null {
  const matchedChildren = node.children
    .map((child) => filterNodeByQuery(child, q))
    .filter((child): child is AccountTreeNodeDto => child !== null);

  if (node.name.toLowerCase().includes(q) || matchedChildren.length > 0) {
    return { ...node, children: matchedChildren };
  }
  return null;
}

/**
 * Filters children beneath the 5 canonical roots by search query while preserving the 5 root
 * buckets so the two-column Balance Sheet / Flow layout remains stable.
 */
export function filterAccountRootsByQuery(
  roots: readonly AccountTreeNodeDto[],
  query: string,
): AccountTreeNodeDto[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...roots];
  return roots.map((root) => ({
    ...root,
    children: root.children
      .map((child) => filterNodeByQuery(child, q))
      .filter((child): child is AccountTreeNodeDto => child !== null),
  }));
}
