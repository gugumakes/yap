import { t } from '../i18n';
import type { AccountRootType, AccountTreeNodeDto } from '../api/types';
import { parseExactDecimal, type ExactDecimal } from '../lib/decimal';
import {
  detectKnownOwners,
  isDisplaySignFlipped,
  OWNER_TAB_ALL,
  OWNER_TAB_OTHER,
} from '../lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../lib/ledger/currency';

export { OWNER_TAB_ALL, OWNER_TAB_OTHER };

export interface OwnerTabItem {
  id: string;
  label: string;
  emoji: string | null;
}

export const LEFT_COLUMN_ROOTS: readonly AccountRootType[] = ['assets', 'liabilities', 'equity'];
export const RIGHT_COLUMN_ROOTS: readonly AccountRootType[] = ['income', 'expenses'];

export function visitAccounts(
  nodes: readonly AccountTreeNodeDto[],
  visit: (node: AccountTreeNodeDto) => void,
) {
  for (const node of nodes) {
    visit(node);
    visitAccounts(node.children, visit);
  }
}

export function buildOwnerTabs(
  accountTree: readonly AccountTreeNodeDto[],
  catalogAccounts: readonly { name: string }[],
  ownerEmojis: Readonly<Record<string, string>>,
): { tabs: OwnerTabItem[]; knownOwners: Set<string> } {
  const combined: { name: string }[] = [...catalogAccounts];
  visitAccounts(accountTree, (node) => {
    if (!node.isVirtual || !node.children.length) combined.push(node);
  });
  const knownOwners = detectKnownOwners(combined, ownerEmojis);
  const tabs: OwnerTabItem[] = [{ id: OWNER_TAB_ALL, label: t('All'), emoji: null }];
  if (!knownOwners.size) return { tabs, knownOwners };

  // Configured owners keep their order, followed by inferred owners by name.
  const ordered = new Set(
    Object.keys(ownerEmojis)
      .map((key) => key.trim())
      .filter((key) => knownOwners.has(key)),
  );
  for (const owner of [...knownOwners].sort((a, b) => a.localeCompare(b))) ordered.add(owner);
  for (const id of ordered) tabs.push({ id, label: id, emoji: ownerEmojis[id] ?? null });
  if (accountTree.some((root) => root.children.some((child) => !knownOwners.has(child.segment))))
    tabs.push({ id: OWNER_TAB_OTHER, label: t('Other'), emoji: null });
  return { tabs, knownOwners };
}

export function sliceAccountTreeForOwner(
  accountTree: readonly AccountTreeNodeDto[],
  ownerTabId: string,
  knownOwners: ReadonlySet<string>,
): AccountTreeNodeDto[] {
  if (ownerTabId === OWNER_TAB_ALL || !knownOwners.size) return [...accountTree];
  return accountTree.map((root) => {
    if (ownerTabId === OWNER_TAB_OTHER) {
      const children = root.children.filter((child) => !knownOwners.has(child.segment));
      const totals = new Map<string, ExactDecimal>();
      for (const child of children) {
        for (const { amount, currency } of child.rollupBalances) {
          const value = parseExactDecimal(amount);
          if (value) addBalanceMap(totals, currency, value);
        }
      }
      const balances = (negateForDisplay = false) =>
        formatCurrencyMap(totals, { negateForDisplay, omitZero: true, padDisplayDecimals: false });
      return {
        ...root,
        children,
        rollupBalances: balances(),
        displayRollupBalances: balances(isDisplaySignFlipped(root.rootType)),
      };
    }
    const owner = root.children.find((c) => c.segment === ownerTabId);
    // Keep the owner itself when it holds direct postings.
    return {
      ...root,
      rollupBalances: owner?.rollupBalances ?? [],
      displayRollupBalances: owner?.displayRollupBalances ?? [],
      children: !owner
        ? []
        : owner.children.length && !owner.directBalances.length
          ? owner.children
          : [owner],
    };
  });
}

export function filterAccountRootsByQuery(roots: readonly AccountTreeNodeDto[], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return [...roots];
  function filtered(node: AccountTreeNodeDto): AccountTreeNodeDto {
    const children: AccountTreeNodeDto[] = [];
    for (const child of node.children) {
      if (child.name.toLowerCase().includes(q)) children.push(child);
      else if (child.children.length) {
        const branch = filtered(child);
        if (branch.children.length) children.push(branch);
      }
    }
    return { ...node, children };
  }
  // Keep even empty root buckets so the two account columns stay aligned.
  return roots.map(filtered);
}
