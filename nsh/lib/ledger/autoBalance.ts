import type { AutoBalanceRequest, TxKind } from '../../api/types';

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
