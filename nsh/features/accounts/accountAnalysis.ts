import type {
  AccountRootType,
  AccountTreeNodeDto,
  CurrencyAmount,
  PostingDto,
  RegisterFilter,
  RegisterAccountStatsDto,
  TransactionDto,
} from '../../api/types';
import {
  addExact,
  defaultDisplayDecimals,
  computeReadOnlyRatio,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isZeroExact,
  parseExactDecimal,
  parsePostingAmount,
  roundDisplayDecimal,
  subExact,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../../lib/decimal';
import { accountRootType, applyAccountSign, isDisplaySignFlipped } from '../../lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../../lib/ledger/currency';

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

export interface AnalyzedAccountTx {
  topology: AccountTxTopology;
  visiblePostings: PostingDto[];
  selfPostings: AnalyzedPosting[];
  otherPostings: AnalyzedPosting[];
  sources: AnalyzedPosting[];
  allocations: AnalyzedPosting[];
  coSideCount: number;
  oppositeCount: number;
  sourceTotalsByCurrency: CurrencyAmount[];
  allocationTotalsByCurrency: CurrencyAmount[];
  isBalancedSingleCurrency: boolean;
}

export interface TopPayeeShare {
  payee: string;
  currency: string;
  amount: string;
  sharePct: number;
  count: number;
}

export interface StepBalancePoint {
  date: string;
  value: number;
  formatted: string;
  assertion: 'pass' | 'fail' | null;
}

export interface MonthlyFlowBar {
  month: string;
  value: number;
  formatted: string;
}

export interface AccountPeriodMetrics {
  primaryCurrency: string | null;
  postingCount: number;
  txCount: number;
  inflowByCurrency: CurrencyAmount[];
  outflowByCurrency: CurrencyAmount[];
  netByCurrency: CurrencyAmount[];
  refundByCurrency: CurrencyAmount[];
  topPayees: TopPayeeShare[];
  stepPoints: StepBalancePoint[];
  monthlyBars: MonthlyFlowBar[];
  monthlyAvg: number;
  monthlyAvgFormatted: string;
}

export function isFlowAccount(rootType: AccountRootType): boolean {
  return rootType === 'expenses' || rootType === 'income';
}

export function matchesAccountPrefix(account: string, prefix: string): boolean {
  return account === prefix || account.startsWith(`${prefix}:`);
}

export function getFlowCounterpartyAccounts(
  analyzed: AnalyzedAccountTx,
  rootType: AccountRootType = 'expenses',
): string[] {
  const preferred =
    rootType === 'expenses'
      ? analyzed.otherPostings.filter((o) => isNegativeExact(o.exactAmount))
      : analyzed.otherPostings.filter((o) => isPositiveExact(o.exactAmount));
  const list = preferred.length > 0 ? preferred : analyzed.otherPostings;
  const seen = new Set<string>();
  const accounts: string[] = [];
  for (const item of list) {
    if (!seen.has(item.posting.account)) {
      seen.add(item.posting.account);
      accounts.push(item.posting.account);
    }
  }
  return accounts;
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

function sumByCurrency(items: { currency: string; amount: ExactDecimal }[]): CurrencyAmount[] {
  const map = new Map<string, ExactDecimal>();
  for (const item of items) {
    addBalanceMap(map, item.currency, item.amount);
  }
  return formatCurrencyMap(map);
}

export function analyzeTransactionForAccount(
  tx: TransactionDto,
  selection: string | ReadonlySet<number>,
  showAutoTrading = false,
): AnalyzedAccountTx {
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
  const visiblePostings = analyzed.map(({ posting }) => posting);

  const selfPostings = analyzed.filter((a) => a.isSelf);
  const otherPostings = analyzed.filter((a) => !a.isSelf);
  const sources = analyzed.filter((a) => isNegativeExact(a.exactAmount));
  const allocations = analyzed.filter((a) => isPositiveExact(a.exactAmount));

  const sourceTotalsByCurrency = sumByCurrency(
    sources.map((a) => ({ currency: a.posting.currency, amount: a.exactAmount })),
  );
  const allocationTotalsByCurrency = sumByCurrency(
    allocations.map((a) => ({ currency: a.posting.currency, amount: a.exactAmount })),
  );

  const currencies = new Set(analyzed.map((a) => a.posting.currency));
  const isBalancedSingleCurrency = currencies.size === 1 && tx.kind !== 'exchange';

  const selfNegCount = selfPostings.filter((a) => isNegativeExact(a.exactAmount)).length;
  const selfPosCount = selfPostings.filter((a) => isPositiveExact(a.exactAmount)).length;
  const selfPrimarySign: -1 | 1 | 0 =
    selfNegCount > 0 && selfPosCount === 0 ? -1 : selfPosCount > 0 && selfNegCount === 0 ? 1 : 0;

  let coSideCount = 0;
  let oppositeCount = 0;
  for (const o of otherPostings) {
    if (selfPrimarySign === -1) {
      if (isNegativeExact(o.exactAmount)) coSideCount++;
      else if (isPositiveExact(o.exactAmount)) oppositeCount++;
    } else if (selfPrimarySign === 1) {
      if (isPositiveExact(o.exactAmount)) coSideCount++;
      else if (isNegativeExact(o.exactAmount)) oppositeCount++;
    } else {
      oppositeCount++;
    }
  }

  let topology: AccountTxTopology;
  if (tx.kind === 'exchange' || currencies.size > 1) {
    topology = 'fx-exchange';
  } else if (selfPostings.length === 1 && otherPostings.length === 1) {
    topology = 'simple-1-1';
  } else if (selfPostings.length > 1 && otherPostings.length === 1 && coSideCount === 0) {
    topology = 'multi-self-1-other';
  } else if (coSideCount === 0 && oppositeCount >= 2) {
    topology = 'star-1-n';
  } else {
    topology = 'pool-m-n';
  }

  return {
    topology,
    visiblePostings,
    selfPostings,
    otherPostings,
    sources,
    allocations,
    coSideCount,
    oppositeCount,
    sourceTotalsByCurrency,
    allocationTotalsByCurrency,
    isBalancedSingleCurrency,
  };
}

export function canComputeExactOpeningBalance(
  filter: RegisterFilter,
  asOfDate: string,
  node: AccountTreeNodeDto | null,
): boolean {
  if (!node) return false;
  if (
    filter.project ||
    filter.tag ||
    filter.payee ||
    filter.link ||
    filter.status ||
    filter.kind ||
    (filter.search && filter.search.trim().length > 0)
  ) {
    return false;
  }
  if (filter.dateTo && filter.dateTo !== asOfDate) {
    return false;
  }
  return true;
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

function exactToChartNumber(val: ExactDecimal): number {
  const n = Number(formatExactDecimal(val));
  return Number.isFinite(n) ? n : 0;
}

/** Full-period facts are independent of the virtualized register window. */
export function computeAccountPeriodMetrics(
  stats: RegisterAccountStatsDto | undefined,
  rootType: AccountRootType,
  showRawSign: boolean,
  openingMap: Map<string, ExactDecimal>,
  includeOpening: boolean,
): AccountPeriodMetrics {
  const currencies = stats?.currencies ?? [];
  // Rust supplies currencies in code order, the first wins equal counts.
  const primary = currencies.reduce<(typeof currencies)[number] | undefined>(
    (best, c) => (!best || c.postingCount > best.postingCount ? c : best),
    undefined,
  );
  const primaryCurrency = primary?.currency ?? null;
  const signed = (amount: string, opening = ZERO_DECIMAL) =>
    applyAccountSign(addExact(parseExactDecimal(amount)!, opening), rootType, showRawSign);
  const display = (value: ExactDecimal) =>
    formatAmountDisplay(formatExactDecimal(value), {
      minDecimals: primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
    });
  function amounts(field: 'net' | 'inflow' | 'outflow' | 'refund') {
    const map = new Map<string, ExactDecimal>();
    for (const c of currencies) {
      const value = signed(c[field]);
      if (field === 'net' ? c.postingCount > 0 : !isZeroExact(value)) map.set(c.currency, value);
    }
    return formatCurrencyMap(map);
  }

  const topPayees =
    primary?.topPayees.map(({ payee, amount, count }) => {
      const ratio = computeReadOnlyRatio(primary.inflow, amount, 2);
      return {
        payee,
        currency: primary.currency,
        count,
        amount: display(signed(amount)),
        sharePct: ratio ? Math.max(1, Math.round(Number(ratio) * 100)) : 0,
      };
    }) ?? [];

  // The ledger already resolved same-day order and assertion semantics.
  // Keep endpoints and every assertion when reducing the chart to screen size.
  const flow = isFlowAccount(rootType);
  const days = !flow && primary ? primary.eod : [];
  const stride = Math.ceil(days.length / 16);
  const stepPoints = days
    .filter(
      (day, i) =>
        days.length <= 18 ||
        i === days.length - 1 ||
        day.assertionPassed != null ||
        i % stride === 0,
    )
    .map((day): StepBalancePoint => {
      const opening =
        includeOpening && !day.assertionOnly && primary
          ? openingMap.get(primary.currency)
          : undefined;
      const value = signed(day.balance, opening);
      return {
        date: day.date,
        value: exactToChartNumber(value),
        formatted: display(value),
        assertion: day.assertionPassed == null ? null : day.assertionPassed ? 'pass' : 'fail',
      };
    });
  const monthlyBars =
    flow && primary
      ? primary.months.slice(-8).map(({ month, net }) => {
          const value = signed(net);
          return { month, value: exactToChartNumber(value), formatted: display(value) };
        })
      : [];
  // The eight visible bars are a presentation window, not the averaging period.
  const average = primary ? signed(primary.monthlyAverage) : ZERO_DECIMAL;
  // Keep the existing currency precision in the compact header, except
  // when rounding would hide a nonzero average.
  const label = roundDisplayDecimal(
    average,
    primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
  );
  return {
    primaryCurrency,
    postingCount: stats?.postingCount ?? 0,
    txCount: stats?.txCount ?? 0,
    inflowByCurrency: amounts('inflow'),
    outflowByCurrency: amounts('outflow'),
    netByCurrency: amounts('net'),
    refundByCurrency: amounts('refund'),
    topPayees,
    stepPoints,
    monthlyBars,
    monthlyAvg: exactToChartNumber(average),
    monthlyAvgFormatted: primary ? display(isZeroExact(label) ? average : label) : '—',
  };
}
