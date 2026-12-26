import type { RegisterPageResponse, TransactionDto } from '../../src/api/types';
import { accountRootType } from '../../src/lib/ledger/account';
import { addBalanceMap, formatCurrencyMap } from '../../src/lib/ledger/currency';
import { getBusinessPostings } from '../../src/lib/ledger/links';
import {
  parsePostingAmount,
  parseExactDecimal,
  pow10,
  divRoundHalfToEven,
  formatExactDecimal,
  type ExactDecimal,
} from '../../src/lib/decimal';

export function savingsRate(net: string | null, income: string | null) {
  const value = net !== null ? parseExactDecimal(net) : null;
  const base = income !== null ? parseExactDecimal(income) : null;
  if (!value || !base || base.mantissa <= 0n) return null;
  // A tenth of a percent is one thousandth of the unscaled ratio.
  const mantissa = divRoundHalfToEven(
    value.mantissa * pow10(base.scale + 3),
    base.mantissa * pow10(value.scale),
  );
  return formatExactDecimal({ mantissa, scale: 1 }) + '%';
}

// Register pages also contain balance assertions. A month-end reconciliation
// may put an entire page of them before the first actual transaction.
export async function recentTransactions(
  load: (offset: number) => Promise<RegisterPageResponse>,
  version: number,
  matched: number,
  current: () => boolean,
) {
  const result: TransactionDto[] = [];
  let offset = 0;
  const count = Math.min(5, matched);
  while (result.length < count && current()) {
    const page = await load(offset);
    if (page.snapshotVersion !== version || !current()) return [];
    for (const row of page.rows) {
      if (row.transaction) result.push(row.transaction);
      if (result.length === count) return result;
    }
    offset += page.rows.length;
    if (!page.rows.length || offset >= page.totalCount) break;
  }
  return result;
}

export function recentAmounts(transaction: TransactionDto) {
  const postings = getBusinessPostings(transaction);
  const flows = postings.filter(({ account }) => {
    const root = accountRootType(account);
    return root === 'income' || root === 'expenses';
  });
  const first = flows[0] ?? postings[0];
  if (!flows.length) {
    // A transfer has no net spending. Show its first leg in the original currency.
    return { first, transfer: true, amounts: first ? [first] : [] };
  }
  // The cash movement is the inverse of the income and expense postings.
  // Add split receipts exactly and keep different currencies separate.
  const totals = new Map<string, ExactDecimal>();
  for (const row of flows) {
    const parsed = parsePostingAmount(row.amount);
    if (parsed) addBalanceMap(totals, row.currency, parsed.sum);
  }
  return {
    first,
    transfer: false,
    amounts: formatCurrencyMap(totals, { negateForDisplay: true, padDisplayDecimals: true }),
  };
}
