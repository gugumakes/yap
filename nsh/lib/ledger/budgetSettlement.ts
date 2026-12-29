import type { BudgetLeg, ResolutionItem, ResolutionPart } from '../../api/types';

export function isSettledExpense(p: ResolutionPart): boolean {
  return Boolean(
    p.kind === 'expense' &&
    p.envelopeId &&
    p.paidCurrency &&
    p.paidAmount &&
    p.targetCurrency &&
    p.targetAmount &&
    p.paidCurrency !== p.targetCurrency,
  );
}

export function pricePart(p: ResolutionPart) {
  if (p.kind !== 'expense') return;
  if (p.targetCurrency && p.targetCurrency === p.paidCurrency) {
    p.valueSource = 'payment';
    p.targetAmount = p.paidAmount;
  } else if (p.targetCurrency && p.targetCurrency === p.expenseCurrency) {
    p.valueSource = 'expense';
    p.targetAmount = p.expenseAmount;
  } else if (p.valueSource !== 'manual') {
    p.valueSource = 'pending';
    p.targetAmount = null;
  }
  p.settled = isSettledExpense(p);
}

export function excludedPart(leg: BudgetLeg, amount: string): ResolutionPart {
  return {
    kind: 'excluded',
    paymentIndex: leg.index,
    paidCurrency: leg.currency,
    paidAmount: amount,
    id: null,
    envelopeId: null,
    expenseIndex: null,
    expenseAmount: null,
    expenseCurrency: null,
    targetAmount: null,
    targetCurrency: null,
    settled: false,
    valueSource: 'pending',
    originalPartId: null,
    originalTransactionId: null,
    reversedPaidAmount: null,
  };
}

export function paymentPending(item: ResolutionItem) {
  return item.statuses.some((s) => s === 'needsSplit' || s === 'needsValue' || s === 'needsReview');
}
