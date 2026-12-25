import { currentLocale } from '../../lib/i18n/index.svelte';
import type {
  AccountRootType,
  AccountTreeNodeDto,
  CurrencyAmount,
  PostingDto,
  RegisterFilter,
  RegisterRowDto,
  TransactionDto,
} from '../../api/types';
import {
  addExact,
  defaultDisplayDecimals,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isZeroExact,
  parseExactDecimal,
  parsePostingAmount,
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
  selfNetByCurrency: CurrencyAmount[];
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

export function isMatchingAccountPosting(
  posting: PostingDto,
  prefix: string,
  showAutoTrading = false,
): boolean {
  return (showAutoTrading || !posting.autoTrading) && matchesAccountPrefix(posting.account, prefix);
}

export function countMatchingAccountPostings(
  tx: TransactionDto,
  prefix: string,
  showAutoTrading = false,
): number {
  let count = 0;
  for (const posting of tx.postings) {
    if (isMatchingAccountPosting(posting, prefix, showAutoTrading)) count++;
  }
  return count;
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
  const visiblePostings = showAutoTrading ? tx.postings : tx.postings.filter((p) => !p.autoTrading);
  const analyzed: AnalyzedPosting[] = visiblePostings.map((posting, index) => ({
    posting,
    isSelf:
      typeof selection === 'string'
        ? matchesAccountPrefix(posting.account, selection)
        : selection.has(index),
    exactAmount: parsePostingAmount(posting.amount)?.sum ?? ZERO_DECIMAL,
  }));

  const selfPostings = analyzed.filter((a) => a.isSelf);
  const otherPostings = analyzed.filter((a) => !a.isSelf);
  const sources = analyzed.filter((a) => isNegativeExact(a.exactAmount));
  const allocations = analyzed.filter((a) => isPositiveExact(a.exactAmount));

  const selfNetByCurrency = sumByCurrency(
    selfPostings.map((a) => ({ currency: a.posting.currency, amount: a.exactAmount })),
  );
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
    selfNetByCurrency,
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

export function computeAccountPeriodMetrics(
  rows: RegisterRowDto[],
  accountPrefix: string,
  rootType: AccountRootType,
  showRawSign: boolean,
  openingMap: Map<string, ExactDecimal>,
  includeOpening: boolean,
  node: AccountTreeNodeDto | null,
): AccountPeriodMetrics {
  // Sort chronologically for series computation
  const ordered = [...rows].sort((a, b) => {
    const da =
      a.kind === 'transaction' ? (a.transaction?.date ?? '') : (a.balanceAssertion?.date ?? '');
    const db =
      b.kind === 'transaction' ? (b.transaction?.date ?? '') : (b.balanceAssertion?.date ?? '');
    if (da !== db) return da.localeCompare(db);
    const ka = a.kind === 'transaction' ? 1 : 2;
    const kb = b.kind === 'transaction' ? 1 : 2;
    if (ka !== kb) return ka - kb;
    const ia = a.kind === 'transaction' ? (a.transaction?.id ?? 0) : (a.balanceAssertion?.id ?? 0);
    const ib = b.kind === 'transaction' ? (b.transaction?.id ?? 0) : (b.balanceAssertion?.id ?? 0);
    return ia - ib;
  });

  const inflowMap = new Map<string, ExactDecimal>();
  const outflowMap = new Map<string, ExactDecimal>();
  const netMap = new Map<string, ExactDecimal>();
  const refundMap = new Map<string, ExactDecimal>();
  const currencyCounts = new Map<string, number>();

  let postingCount = 0;
  let txCount = 0;

  for (const row of ordered) {
    if (row.kind !== 'transaction' || !row.transaction) continue;
    let matchedTx = false;
    for (const p of row.transaction.postings) {
      if (p.autoTrading || !matchesAccountPrefix(p.account, accountPrefix)) continue;
      const raw = parsePostingAmount(p.amount)?.sum ?? ZERO_DECIMAL;
      const displayVal = applyAccountSign(raw, rootType, showRawSign);
      matchedTx = true;
      postingCount++;
      currencyCounts.set(p.currency, (currencyCounts.get(p.currency) ?? 0) + 1);

      netMap.set(p.currency, addExact(netMap.get(p.currency) ?? ZERO_DECIMAL, displayVal));
      if (isPositiveExact(displayVal)) {
        inflowMap.set(p.currency, addExact(inflowMap.get(p.currency) ?? ZERO_DECIMAL, displayVal));
      } else if (isNegativeExact(displayVal)) {
        outflowMap.set(
          p.currency,
          addExact(outflowMap.get(p.currency) ?? ZERO_DECIMAL, displayVal),
        );
        if (isFlowAccount(rootType)) {
          refundMap.set(
            p.currency,
            addExact(refundMap.get(p.currency) ?? ZERO_DECIMAL, displayVal),
          );
        }
      }
    }
    if (matchedTx) txCount++;
  }

  let primaryCurrency: string | null = null;
  if (currencyCounts.size > 0) {
    primaryCurrency = [...currencyCounts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0]![0];
  } else if (node && node.rollupBalances.length > 0) {
    primaryCurrency = node.rollupBalances[0]!.currency;
  } else if (node && node.allowedCurrencies.length > 0) {
    primaryCurrency = node.allowedCurrencies[0]!;
  }

  // Top payees (for primary currency)
  const payeeTotals = new Map<string, { sum: ExactDecimal; count: number }>();
  let positivePayeeGrand = ZERO_DECIMAL;
  if (primaryCurrency) {
    for (const row of ordered) {
      if (row.kind !== 'transaction' || !row.transaction) continue;
      for (const p of row.transaction.postings) {
        if (
          p.autoTrading ||
          p.currency !== primaryCurrency ||
          !matchesAccountPrefix(p.account, accountPrefix)
        ) {
          continue;
        }
        const label = p.payee?.trim() || row.transaction.memo.trim();
        const raw = parsePostingAmount(p.amount)?.sum ?? ZERO_DECIMAL;
        const val = applyAccountSign(raw, rootType, showRawSign);
        if (!isPositiveExact(val)) continue;
        const prev = payeeTotals.get(label) ?? { sum: ZERO_DECIMAL, count: 0 };
        payeeTotals.set(label, { sum: addExact(prev.sum, val), count: prev.count + 1 });
        positivePayeeGrand = addExact(positivePayeeGrand, val);
      }
    }
  }

  const grandNum = exactToChartNumber(positivePayeeGrand);
  const topPayees: TopPayeeShare[] = primaryCurrency
    ? [...payeeTotals.entries()]
        .sort((a, b) => exactToChartNumber(b[1].sum) - exactToChartNumber(a[1].sum))
        .slice(0, 3)
        .map(([payee, info]) => {
          const valNum = exactToChartNumber(info.sum);
          return {
            payee,
            currency: primaryCurrency!,
            amount: formatAmountDisplay(formatExactDecimal(info.sum), {
              minDecimals: defaultDisplayDecimals(primaryCurrency!),
            }),
            sharePct: grandNum > 0 ? Math.max(1, Math.round((valNum / grandNum) * 100)) : 0,
            count: info.count,
          };
        })
    : [];

  // Step-balance series (Stock accounts, EOD per active date, primary currency)
  const stepByDate = new Map<string, StepBalancePoint>();
  if (primaryCurrency && !isFlowAccount(rootType)) {
    for (const row of ordered) {
      if (row.kind === 'transaction' && row.transaction) {
        const match = row.runningBalance?.find((rb) => rb.currency === primaryCurrency);
        if (!match) continue;
        const base = parseExactDecimal(match.amount) ?? ZERO_DECIMAL;
        const open = includeOpening
          ? (openingMap.get(primaryCurrency) ?? ZERO_DECIMAL)
          : ZERO_DECIMAL;
        const signed = applyAccountSign(addExact(open, base), rootType, showRawSign);
        const existing = stepByDate.get(row.transaction.date);
        stepByDate.set(row.transaction.date, {
          date: row.transaction.date,
          value: exactToChartNumber(signed),
          formatted: formatAmountDisplay(formatExactDecimal(signed), {
            minDecimals: defaultDisplayDecimals(primaryCurrency),
          }),
          assertion: existing?.assertion ?? null,
        });
      } else if (
        row.kind === 'balance' &&
        row.balanceAssertion &&
        row.balanceAssertion.currency === primaryCurrency
      ) {
        const bal = row.balanceAssertion;
        const actual = parseExactDecimal(bal.actual) ?? ZERO_DECIMAL;
        const signed = applyAccountSign(actual, rootType, showRawSign);
        const prev = stepByDate.get(bal.date);
        stepByDate.set(bal.date, {
          date: bal.date,
          value: prev ? prev.value : exactToChartNumber(signed),
          formatted:
            prev?.formatted ??
            formatAmountDisplay(formatExactDecimal(signed), {
              minDecimals: defaultDisplayDecimals(primaryCurrency),
            }),
          assertion: bal.passed ? (prev?.assertion === 'fail' ? 'fail' : 'pass') : 'fail',
        });
      }
    }
  }

  let stepPoints = [...stepByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (stepPoints.length > 18) {
    // Downsample evenly while always preserving first, last, and every assertion point
    const kept: StepBalancePoint[] = [];
    const stride = Math.ceil(stepPoints.length / 16);
    stepPoints.forEach((pt, idx) => {
      if (
        idx === 0 ||
        idx === stepPoints.length - 1 ||
        pt.assertion !== null ||
        idx % stride === 0
      ) {
        kept.push(pt);
      }
    });
    stepPoints = kept;
  }

  // Monthly flow bars (Flow accounts, primary currency)
  const monthTotals = new Map<string, ExactDecimal>();
  if (primaryCurrency && isFlowAccount(rootType)) {
    for (const row of ordered) {
      if (row.kind !== 'transaction' || !row.transaction) continue;
      const month = row.transaction.date.slice(0, 7);
      for (const p of row.transaction.postings) {
        if (
          p.autoTrading ||
          p.currency !== primaryCurrency ||
          !matchesAccountPrefix(p.account, accountPrefix)
        ) {
          continue;
        }
        const raw = parsePostingAmount(p.amount)?.sum ?? ZERO_DECIMAL;
        const signed = applyAccountSign(raw, rootType, showRawSign);
        monthTotals.set(month, addExact(monthTotals.get(month) ?? ZERO_DECIMAL, signed));
      }
    }
  }

  const monthlyBars: MonthlyFlowBar[] = [...monthTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-8)
    .map(([month, exact]) => ({
      month,
      value: Math.max(0, exactToChartNumber(exact)),
      formatted: formatAmountDisplay(formatExactDecimal(exact), {
        minDecimals: primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
      }),
    }));

  const monthlyAvg =
    monthlyBars.length > 0
      ? monthlyBars.reduce((acc, b) => acc + b.value, 0) / monthlyBars.length
      : 0;
  const monthlyAvgFormatted =
    monthlyBars.length > 0
      ? monthlyAvg.toLocaleString(currentLocale(), {
          minimumFractionDigits: primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
          maximumFractionDigits: primaryCurrency ? defaultDisplayDecimals(primaryCurrency) : 2,
        })
      : '0';

  return {
    primaryCurrency,
    postingCount,
    txCount,
    inflowByCurrency: formatCurrencyMap(inflowMap),
    outflowByCurrency: formatCurrencyMap(outflowMap),
    netByCurrency: formatCurrencyMap(netMap),
    refundByCurrency: formatCurrencyMap(refundMap),
    topPayees,
    stepPoints,
    monthlyBars,
    monthlyAvg,
    monthlyAvgFormatted,
  };
}
