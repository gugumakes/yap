/**
 * Pure exact helpers for the Transaction Entry Form:
 * - Single consistent empty-row predicate (P2.3)
 * - Exact auto-balance preserving manually entered Exchange legs (P1.2) and surfacing i128 overflow (P1.3)
 */

import type { AutoBalanceOutcome, AutoBalanceRequest, TxKind } from '../../api/types';
import {
  addExact,
  DecimalOverflowError,
  formatExactDecimal,
  isValidCurrencyCode,
  isZeroExact,
  negExact,
  parsePostingAmountResult,
  type ExactDecimal,
} from '../../lib/decimal';

export type { AutoBalanceOutcome };

export interface DraftPostingLike {
  account: string;
  amount: string;
  currency: string;
  payee: string;
  tagsInput: string;
  memo: string;
}

export type PostingFieldKey = keyof DraftPostingLike;

export const POSTING_FIELD_ORDER: readonly PostingFieldKey[] = [
  'account',
  'amount',
  'currency',
  'payee',
  'tagsInput',
  'memo',
];

/**
 * Returns the first empty field in left-to-right posting order, falling back to `account`
 * if every field in the posting already has content.
 */
export function findFirstEmptyPostingField(row: DraftPostingLike): PostingFieldKey {
  for (const field of POSTING_FIELD_ORDER) {
    if (!row[field].trim()) {
      return field;
    }
  }
  return 'account';
}

/**
 * Finds the first empty field across all posting rows in top-to-bottom, left-to-right order,
 * falling back to row 0 `account` if every posting field is filled.
 */
export function findFirstEmptyPostingTarget(
  postings: readonly DraftPostingLike[],
): { rowIndex: number; field: PostingFieldKey } | null {
  if (postings.length === 0) return null;
  for (let rowIndex = 0; rowIndex < postings.length; rowIndex++) {
    const row = postings[rowIndex]!;
    for (const field of POSTING_FIELD_ORDER) {
      if (!row[field].trim()) {
        return { rowIndex, field };
      }
    }
  }
  return { rowIndex: 0, field: 'account' };
}

/**
 * Single consistent definition of an empty/untouched posting row.
 * A row with payee, tags, or memo is NOT empty and will neither be silently dropped on save
 * nor deleted by `Cmd+Backspace`.
 */
export function isPostingRowEmpty(row: DraftPostingLike): boolean {
  return (
    !row.account.trim() &&
    !row.amount.trim() &&
    !row.payee.trim() &&
    !row.tagsInput.trim() &&
    !row.memo.trim()
  );
}

/**
 * Builds the typed backend IPC payload for `auto_balance_postings` from form draft rows.
 */
export function buildAutoBalanceRequest(
  postings: readonly Pick<DraftPostingLike, 'amount' | 'currency'>[],
  targetIndex: number,
  kind: TxKind,
): AutoBalanceRequest {
  return {
    postings: postings.map((p) => ({
      amount: p.amount,
      currency: p.currency,
    })),
    targetIndex,
    kind,
  };
}

/**
 * Pure mirror of Rust `ledger_core::auto_balance_draft` used by `DemoLedgerBackend`
 * (browser demo mode). Production desktop mode executes this logic in Rust over Tauri IPC.
 *
 * P1.2 invariant:
 * - Inspects ALL business rows first. If multiple distinct currencies have populated amounts
 *   across the business rows (e.g., `-100 USD` and `720.50 CNY`), NEVER overwrites the target
 *   row's amount or currency — instead returns `{ kind: 'switch-exchange' }` so both legs are
 *   preserved and symmetric `Equity:Trading:<CCY>` legs are previewed.
 * - Supports `+` and `-` posting expressions and preserves natural exact scale (zero rounding)
 *   with strict signed i128 overflow checks.
 */
export function evaluateAutoBalanceDraft(request: AutoBalanceRequest): AutoBalanceOutcome {
  const { postings, targetIndex, kind } = request;
  const target = postings[targetIndex];
  if (!target) return { kind: 'noop' };

  const allPopulatedCurrencies = new Set<string>();
  const otherSums = new Map<string, ExactDecimal>();
  let otherEmptyCcyRow: number | null = null;

  for (let i = 0; i < postings.length; i++) {
    const p = postings[i]!;
    const raw = p.amount.trim();
    if (!raw) continue;

    const parsedRes = parsePostingAmountResult(raw);
    if (!parsedRes.ok) {
      return {
        kind: 'error',
        message: `Cannot auto-balance: row #${i + 1} — ${parsedRes.message}`,
      };
    }

    const ccy = p.currency.trim().toUpperCase();
    if (ccy) {
      if (!isValidCurrencyCode(ccy)) {
        return {
          kind: 'error',
          message: `Cannot auto-balance: row #${i + 1} has invalid currency '${p.currency.trim()}'`,
        };
      }
      allPopulatedCurrencies.add(ccy);
    } else if (i !== targetIndex && otherEmptyCcyRow === null) {
      otherEmptyCcyRow = i + 1;
    }

    if (i !== targetIndex) {
      try {
        const prev = otherSums.get(ccy);
        otherSums.set(
          ccy,
          prev === undefined ? parsedRes.value.sum : addExact(prev, parsedRes.value.sum),
        );
      } catch (err) {
        if (err instanceof DecimalOverflowError) {
          return { kind: 'error', message: `Cannot auto-balance: ${err.message}` };
        }
        throw err;
      }
    }
  }

  if (allPopulatedCurrencies.size >= 2) {
    return { kind: 'switch-exchange' };
  }

  if (otherEmptyCcyRow !== null && allPopulatedCurrencies.size > 0) {
    return {
      kind: 'error',
      message: `Cannot auto-balance: row #${otherEmptyCcyRow} is missing a currency.`,
    };
  }

  const nonZeroOther = [...otherSums.entries()].filter(([, v]) => !isZeroExact(v));
  if (nonZeroOther.length === 0) {
    return { kind: 'noop' };
  }

  if (nonZeroOther.length >= 2) {
    return { kind: 'switch-exchange' };
  }

  const [onlyCcy, sumVal] = nonZeroOther[0]!;
  const targetCcy = target.currency.trim().toUpperCase();
  if (targetCcy && !isValidCurrencyCode(targetCcy)) {
    return {
      kind: 'error',
      message: `Cannot auto-balance: row #${targetIndex + 1} has invalid currency '${target.currency.trim()}'`,
    };
  }

  if (kind === 'exchange' && onlyCcy && targetCcy && targetCcy !== onlyCcy) {
    return { kind: 'switch-exchange' };
  }

  try {
    const balanced = negExact(sumVal);
    return {
      kind: 'filled',
      currency: onlyCcy || targetCcy,
      amount: formatExactDecimal(balanced),
    };
  } catch (err) {
    if (err instanceof DecimalOverflowError) {
      return { kind: 'error', message: `Cannot auto-balance: ${err.message}` };
    }
    throw err;
  }
}
