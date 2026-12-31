import type {
  AccountRootType,
  AccountTreeNodeDto,
  CurrencyAmount,
  PostingDto,
  RegisterFilter,
  TransactionDto,
} from '../api/types';
import {
  addExact,
  defaultDisplayDecimals,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isZeroExact,
  parseExactDecimal,
  parsePostingAmount,
  subExact,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../lib/decimal';
import {
  accountRootType,
  applyAccountSign,
  hasTransactionFilter,
  isDisplaySignFlipped,
} from '../lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../lib/ledger/currency';

export { applyAccountSign, isDisplaySignFlipped };

export type AccountTxTopology =
  | 'simple-1-1'
  | 'multi-self-1-other'
  | 'star-1-n'
  | 'pool-m-n'
  | 'fx-exchange';

export interface AnalyzedPosting {
  posting: PostingDto;
  isSelf: boolean;
  exactAmount: ExactDecimal;
}

export function isFlowAccount(rootType: AccountRootType): boolean {
  return rootType === 'expenses' || rootType === 'income';
}

export function matchesAccountPrefix(account: string, prefix: string): boolean {
  return account === prefix || account.startsWith(`${prefix}:`);
}

export function findAccountTreeNode(
  nodes: AccountTreeNodeDto[],
  targetName: string,
): AccountTreeNodeDto | null {
  for (const node of nodes) {
    if (node.name === targetName) return node;
    if (targetName.startsWith(`${node.name}:`)) {
      const found = findAccountTreeNode(node.children, targetName);
      if (found) return found;
    }
  }
  return null;
}

export function inferRootTypeFromName(accountName: string): AccountRootType {
  return accountRootType(accountName, 'expenses');
}

function sumByCurrency(items: AnalyzedPosting[]) {
  const totals = new Map<string, ExactDecimal>();
  for (const { posting, exactAmount } of items)
    addBalanceMap(totals, posting.currency, exactAmount);
  return formatCurrencyMap(totals);
}

export function analyzeTransactionForAccount(
  tx: TransactionDto,
  selection: string | ReadonlySet<number>,
  showAutoTrading = false,
) {
  // Match against original offsets before applying the visibility preference.
  const analyzed: AnalyzedPosting[] = tx.postings
    .map((posting, index) => ({
      posting,
      isSelf:
        typeof selection === 'string'
          ? matchesAccountPrefix(posting.account, selection)
          : selection.has(index),
      exactAmount: parsePostingAmount(posting.amount)?.sum ?? ZERO_DECIMAL,
    }))
    .filter(({ posting }) => showAutoTrading || !posting.autoTrading);
  const selfPostings = analyzed.filter((a) => a.isSelf);
  const others = analyzed.length - selfPostings.length;
  const sources = analyzed.filter((a) => isNegativeExact(a.exactAmount));
  const allocations = analyzed.filter((a) => isPositiveExact(a.exactAmount));
  const currencies = new Set(analyzed.map((a) => a.posting.currency));

  // With mixed or zero self amounts there is no single side to compare against.
  const pays = sources.some((a) => a.isSelf);
  const receives = allocations.some((a) => a.isSelf);
  const countOthers = (items: AnalyzedPosting[]) => items.filter((a) => !a.isSelf).length;
  const coSideCount = pays === receives ? 0 : countOthers(pays ? sources : allocations);
  const oppositeCount = pays === receives ? others : countOthers(pays ? allocations : sources);

  let topology: AccountTxTopology;
  if (tx.kind === 'exchange' || currencies.size > 1) {
    topology = 'fx-exchange';
  } else if (selfPostings.length === 1 && others === 1) {
    topology = 'simple-1-1';
  } else if (selfPostings.length > 1 && others === 1 && coSideCount === 0) {
    topology = 'multi-self-1-other';
  } else if (coSideCount === 0 && oppositeCount >= 2) {
    topology = 'star-1-n';
  } else {
    topology = 'pool-m-n';
  }

  return {
    topology,
    visiblePostings: analyzed.map((a) => a.posting),
    selfPostings,
    coSideCount,
    oppositeCount,
    selfNetByCurrency: sumByCurrency(selfPostings),
    sourceTotalsByCurrency: sumByCurrency(sources),
    allocationTotalsByCurrency: sumByCurrency(allocations),
  };
}

export function canComputeExactOpeningBalance(
  filter: RegisterFilter,
  asOfDate: string,
  node: AccountTreeNodeDto | null,
): boolean {
  return !!node && !hasTransactionFilter(filter) && (!filter.dateTo || filter.dateTo === asOfDate);
}

export function computeOpeningBalanceMap(
  node: AccountTreeNodeDto | null,
  finalBalance: CurrencyAmount[] | undefined,
  exactOpeningAllowed: boolean,
): Map<string, ExactDecimal> {
  const result = new Map<string, ExactDecimal>();
  if (!exactOpeningAllowed || !node) return result;

  const rollupMap = new Map<string, ExactDecimal>();
  for (const item of node.rollupBalances) {
    const parsed = parseExactDecimal(item.amount);
    if (parsed) rollupMap.set(item.currency, parsed);
  }

  const periodMap = new Map<string, ExactDecimal>();
  for (const item of finalBalance ?? []) {
    const parsed = parseExactDecimal(item.amount);
    if (parsed) periodMap.set(item.currency, parsed);
  }

  const currencies = new Set([...rollupMap.keys(), ...periodMap.keys()]);
  for (const ccy of currencies) {
    const rollup = rollupMap.get(ccy) ?? ZERO_DECIMAL;
    const period = periodMap.get(ccy) ?? ZERO_DECIMAL;
    const opening = subExact(rollup, period);
    if (!isZeroExact(opening) || rollupMap.has(ccy)) {
      result.set(ccy, opening);
    }
  }
  return result;
}

export function computeRowDisplayRunningBalance(
  rawRunning: CurrencyAmount[] | undefined,
  openingMap: Map<string, ExactDecimal>,
  includeOpening: boolean,
  rootType: AccountRootType,
  showRawSign: boolean,
): CurrencyAmount[] {
  if (!rawRunning || rawRunning.length === 0) return [];
  return rawRunning.map((entry) => {
    const base = parseExactDecimal(entry.amount) ?? ZERO_DECIMAL;
    const opening = includeOpening
      ? (openingMap.get(entry.currency) ?? ZERO_DECIMAL)
      : ZERO_DECIMAL;
    const rawTotal = addExact(opening, base);
    const signed = applyAccountSign(rawTotal, rootType, showRawSign);
    return {
      currency: entry.currency,
      amount: formatExactDecimal(
        signed,
        Math.max(signed.scale, defaultDisplayDecimals(entry.currency)),
      ),
    };
  });
}
