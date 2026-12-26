import type { ResolutionItem, ResolutionPart, ResolutionRequest } from '../../src/api/types';
import { isReceiptSplit, positiveAmount, remainder } from '../../src/features/budgets/payment';
import { isZeroWire } from '../../src/lib/decimal';
import { isSettledExpense, paymentPending, pricePart } from '../../src/lib/ledger/budgetSettlement';
import { t } from '../store';
import type { Snapshot } from './session';

export function automatic(item: ResolutionItem) {
  return (
    !paymentPending(item) &&
    !item.history.length &&
    item.statuses.some((s) => s === 'direct' || s === 'settled')
  );
}

export function label(item: ResolutionItem) {
  if (item.statuses.includes('needsReview')) return t('Review');
  if (item.statuses.includes('needsSplit')) return t('Split or link');
  if (item.statuses.includes('needsValue')) return t('Price');
  if (item.statuses.includes('refund')) return t('Refund');
  if (item.statuses.includes('refunded')) return t('Refunded');
  if (item.statuses.every((s) => s === 'unbudgeted')) return t('Unbudgeted');
  return automatic(item) ? t('Auto-settled') : t('Settled');
}

export function paymentName(item: ResolutionItem, memos: Record<number, string>) {
  return (
    memos[item.transactionId]?.trim() ||
    item.expenses[0]?.account.split(':').at(-1) ||
    '#' + item.transactionId
  );
}

export function editParts(item: ResolutionItem) {
  const split = isReceiptSplit(item);
  const [pay] = item.payments;
  return item.parts.map((source) => {
    const part = { ...source };
    if (
      pay &&
      (split ||
        (item.payments.length === 1 && item.parts.length === 1 && part.paymentIndex === null))
    ) {
      part.paymentIndex = pay.index;
      part.paidCurrency = pay.currency;
      if (!split) part.paidAmount = pay.amount.replace(/^-/, '');
      pricePart(part);
    }
    return part;
  });
}

export function balanced(item: ResolutionItem, parts: ResolutionPart[]) {
  if (!parts.length || !item.sourceHash) return false;
  return (
    parts.every(
      (p) =>
        (p.paymentIndex === null ? !p.paidAmount : positiveAmount(p.paidAmount)) &&
        (p.expenseIndex === null ? !p.expenseAmount : positiveAmount(p.expenseAmount)) &&
        (p.kind !== 'expense' || (p.envelopeId && positiveAmount(p.targetAmount))) &&
        (p.kind !== 'refund' ||
          (p.originalTransactionId && positiveAmount(p.reversedPaidAmount))) &&
        (!p.targetAmount || positiveAmount(p.targetAmount)),
    ) &&
    [true, false].every((pay) =>
      (pay ? item.payments : item.expenses).every((leg) => {
        const diff = remainder(parts, pay, leg.index, leg.amount);
        return diff !== null && isZeroWire(diff);
      }),
    )
  );
}

export function linkRefund(part: ResolutionPart, original?: ResolutionItem, index = 0) {
  const source = original?.parts[index];
  part.kind = source ? 'refund' : 'inflow';
  part.originalTransactionId = original?.transactionId ?? null;
  part.originalPartId = source?.id ?? null;
  part.reversedPaidAmount =
    source && source.paidCurrency === part.paidCurrency ? part.paidAmount : null;
  part.envelopeId = source?.envelopeId ?? null;
  part.targetCurrency = source?.targetCurrency ?? null;
  part.targetAmount = !source
    ? null
    : source.targetCurrency === part.expenseCurrency
      ? part.expenseAmount
      : source.targetCurrency === source.paidCurrency
        ? part.reversedPaidAmount
        : null;
  part.valueSource = part.targetAmount ? 'manual' : 'pending';
}

export function settlement(
  snapshot: Snapshot,
  item: ResolutionItem,
  edited: ResolutionPart[],
  effectiveDate: string,
  originals: ResolutionItem[],
): ResolutionRequest {
  const changes: ResolutionRequest['changes'] = [];
  const parts = edited.map((part) => ({ ...part, settled: isSettledExpense(part) }));
  // The original of an automatic payment has no part ID yet. Confirm it in
  // the same mutation, before its refund, so both share one undo step.
  for (const p of parts) {
    if (p.kind !== 'refund' || p.originalPartId || !p.originalTransactionId) continue;
    const src = originals.find((o) => o.transactionId === p.originalTransactionId);
    if (src && !changes.some((c) => c.transactionId === src.transactionId)) {
      changes.push({
        transactionId: src.transactionId,
        sourceHash: src.sourceHash,
        effectiveDate: src.date,
        parts: src.parts,
      });
    }
  }
  changes.push({
    transactionId: item.transactionId,
    sourceHash: item.sourceHash,
    effectiveDate,
    parts,
  });
  return { asOfDate: snapshot.asOfDate, expectedVersion: snapshot.snapshotVersion, changes };
}
