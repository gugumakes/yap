import { t } from '#yap-i18n';
import type {
  IsoDate,
  PostingDto,
  PostingInput,
  TransactionDto,
  UpsertTransactionInput,
} from '../../api/types';
import {
  defaultDisplayDecimals,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  negExact,
  parsePostingAmountResult,
} from '../decimal';

export type PostingLinkKind = 'rf' | 'inst' | 'rep' | 'generic';

export function classifyPostingLink(link: string): PostingLinkKind {
  const normalized = link.trim().replace(/^\^+/, '');
  if (normalized.startsWith('rf-')) return 'rf';
  if (normalized.startsWith('inst-')) return 'inst';
  if (normalized.startsWith('rep-')) return 'rep';
  return 'generic';
}

/**
 * Compact display label for a posting link inside dense register cards.
 * Keeps short links verbatim (`rf-412`) and shortens 16-digit entity IDs (`rf-2026120351234829` -> `^rf·4829`).
 */
export function formatPostingLinkLabel(link: string): string {
  const clean = link.trim().replace(/^\^+/, '');
  const m = /^(rf|inst|rep)-(\d+)(-\d+)?$/.exec(clean);
  if (!m) return `^${clean}`;
  const [, prefix, digits, suffix] = m;
  const shortDigits = digits!.length > 6 ? digits!.slice(-4) : digits!;
  return `^${prefix}·${shortDigits}${suffix ?? ''}`;
}

export function getLinkVisualMeta(
  kind: PostingLinkKind,
  active = false,
): { icon: 'refund' | 'repeat' | 'link'; badgeClass: string } {
  if (kind === 'rf') {
    return {
      icon: 'refund',
      badgeClass: active
        ? 'border-exchange bg-exchange text-slip'
        : 'border-exchange/50 bg-exchange-soft text-exchange hover:border-exchange',
    };
  }
  if (kind === 'rep') {
    return {
      icon: 'repeat',
      badgeClass: active
        ? 'border-positive bg-positive text-slip'
        : 'border-positive/50 bg-positive-soft text-positive hover:border-positive',
    };
  }
  return {
    icon: 'link',
    badgeClass: active
      ? 'border-accent bg-accent text-slip'
      : 'border-accent/50 bg-accent-soft text-accent hover:border-accent',
  };
}

export function getBusinessPostings(tx: TransactionDto): PostingDto[] {
  return tx.postings.filter((p) => !p.autoTrading);
}

/**
 * Resolve or generate a deterministic causal link ID (`rf-<txId>`, `inst-<txId>`, or `rep-<txId>`) for a posting.
 * Reuses an existing link of the same kind on the target posting (e.g. multiple partial refunds);
 * disambiguates with `-<idx>` if another posting in the same transaction already owns the base ID.
 */
export function resolvePostingActionLink(
  tx: TransactionDto,
  businessPostingIndex: number,
  kind: 'rf' | 'inst' | 'rep',
): string {
  const business = getBusinessPostings(tx);
  const target = business[businessPostingIndex];
  const prefix = `${kind}-`;

  const existingOwn = (target?.links ?? []).find((l) => l.startsWith(prefix));
  if (existingOwn) return existingOwn;

  const base = `${kind}-${tx.id}`;
  const usedElsewhere = new Set<string>();
  business.forEach((p, idx) => {
    if (idx === businessPostingIndex) return;
    for (const l of p.links ?? []) {
      usedElsewhere.add(l);
    }
  });

  if (!usedElsewhere.has(base)) {
    return base;
  }

  let seq = 2;
  while (usedElsewhere.has(`${base}-${seq}`)) {
    seq++;
  }
  return `${base}-${seq}`;
}

/**
 * Build an `UpsertTransactionInput` for the source transaction with `link` attached to `businessPostingIndex`.
 * Returns `null` if the posting already carries `link`.
 */
export function buildSourceTxWithLink(
  tx: TransactionDto,
  businessPostingIndex: number,
  link: string,
): UpsertTransactionInput | null {
  const input = buildTransactionInput(tx);
  const target = input.postings[businessPostingIndex];
  if (!target || target.links?.includes(link)) return null;
  target.links = [...(target.links ?? []), link];
  return input;
}

export function buildTransactionInput(tx: TransactionDto): UpsertTransactionInput {
  const postings: PostingInput[] = getBusinessPostings(tx).map((p) => {
    return {
      account: p.account,
      amount: p.amount,
      currency: p.currency,
      payee: p.payee,
      tags: [...p.tags],
      links: [...(p.links ?? [])],
      memo: p.memo,
    };
  });

  return {
    id: tx.id,
    date: tx.date,
    kind: tx.kind,
    status: tx.status,
    project: tx.project,
    tags: [...tx.tags],
    memo: tx.memo,
    postings,
  };
}

export interface RefundDraftPayload {
  link: string;
  sourceTxUpdate: UpsertTransactionInput | null;
  draft: TransactionDto;
}

/** Suggest the counterparty and link without committing changes to either posting. */
export function draftRefund(tx: TransactionDto, businessPostingIndex: number, today: IsoDate) {
  const business = getBusinessPostings(tx);
  const target = business[businessPostingIndex];
  if (!target) {
    throw new Error(t('Selected posting not found.'));
  }

  const parsedTarget = parsePostingAmountResult(target.amount);
  if (!parsedTarget.ok) {
    throw new Error(t('Invalid posting amount: {0}', parsedTarget.message));
  }

  const originalSum = parsedTarget.value.sum;
  const invertedSum = negExact(originalSum);
  const link = resolvePostingActionLink(tx, businessPostingIndex, 'rf');

  // Infer counterparty from other business postings of the same currency with opposite sign,
  // preferring funding accounts (Assets / Liabilities).
  let counterparty: PostingDto | null = null;
  let bestScore = -1;
  business.forEach((p, idx) => {
    if (idx === businessPostingIndex || p.currency !== target.currency) return;
    const parsed = parsePostingAmountResult(p.amount);
    if (!parsed.ok) return;
    const opposite =
      (isPositiveExact(originalSum) && isNegativeExact(parsed.value.sum)) ||
      (isNegativeExact(originalSum) && isPositiveExact(parsed.value.sum));
    if (!opposite) return;
    const root = p.account.split(':')[0]?.toLowerCase();
    const score = root === 'assets' || root === 'liabilities' ? 2 : 1;
    if (score > bestScore) {
      bestScore = score;
      counterparty = p;
    }
  });

  const minDecimals = defaultDisplayDecimals(target.currency);

  const refundPostings: PostingDto[] = [
    {
      account: target.account,
      amount: formatExactDecimal(invertedSum, minDecimals),
      currency: target.currency,
      payee: target.payee,
      tags: [...target.tags],
      links: [],
      memo: target.memo,
      autoTrading: false,
    },
    {
      account: counterparty ? (counterparty as PostingDto).account : '',
      amount: formatExactDecimal(originalSum, minDecimals),
      currency: target.currency,
      payee: null,
      tags: [],
      links: [],
      memo: null,
      autoTrading: false,
    },
  ];

  const draft: TransactionDto = {
    id: 0,
    date: today,
    kind: 'standard',
    status: 'cleared',
    project: tx.project,
    tags: [...tx.tags],
    memo: tx.memo ? t('Refund: {0}', tx.memo) : t('Refund'),
    postings: refundPostings,
  };

  return { link, draft };
}

// Tauri submits the source update. The native host links both postings atomically.
export function buildRefundDraft(
  tx: TransactionDto,
  businessPostingIndex: number,
  today: IsoDate,
): RefundDraftPayload {
  const { link, draft } = draftRefund(tx, businessPostingIndex, today);
  draft.postings[0]!.links = [link];
  return { link, draft, sourceTxUpdate: buildSourceTxWithLink(tx, businessPostingIndex, link) };
}
