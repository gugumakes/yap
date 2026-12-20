import { t } from '../../lib/i18n/index.svelte';
import type {
  BudgetEnvelopeEvaluationDto,
  BudgetOverviewDto,
  LedgerApi,
  ResolutionItem,
  ResolutionPart,
} from '../../api/types';
import {
  addWireDecimals as add,
  subWireDecimals as sub,
  type ExactDecimal,
  equalsExact,
  parseExactDecimal,
  formatExactDecimal,
  isValidCurrencyCode,
  isNegativeWire,
  isZeroWire,
  defaultDisplayDecimals,
  pow10,
  isWithinI128,
  computeReadOnlyRatio,
} from '../../lib/decimal';
import { pricePart } from '../../lib/ledger/budgetSettlement';

export function isReceiptSplit(item: ResolutionItem) {
  const [source] = item.payments;
  return (
    source &&
    item.payments.length === 1 &&
    isNegativeWire(source.amount) &&
    item.expenses.length > 1 &&
    item.expenses.length === item.parts.length &&
    item.expenses.every(
      (e) =>
        e.currency !== source.currency &&
        !isNegativeWire(e.amount) &&
        item.parts.some(
          (p) => (p.kind === 'expense' || p.kind === 'unbudgeted') && p.expenseIndex === e.index,
        ),
    )
  );
}

export function setShare(p: ResolutionPart, amount: string | null) {
  p.paidAmount = amount;
  pricePart(p);
}

export function positiveAmount(value: string | null) {
  return (parseExactDecimal(value ?? '')?.mantissa ?? 0n) > 0n;
}

export function exchangeRate(p: ResolutionPart) {
  if (!positiveAmount(p.paidAmount) || !positiveAmount(p.targetAmount)) return null;
  const rate = computeReadOnlyRatio(p.paidAmount!, p.targetAmount!, 8);
  return rate && !isZeroWire(rate) ? rate.replace(/\.?0+$/, '') : null;
}

// Work in integer payment units. Give leftover units to the largest fractional
// remainders, with receipt order as the tie-breaker.
export function proportionalShares(item: ResolutionItem): string[] | null {
  if (!isReceiptSplit(item)) return null;
  const source = item.payments[0]!;
  const currency = item.expenses[0]!.currency;
  if (!isValidCurrencyCode(source.currency) || !isValidCurrencyCode(currency)) return null;
  const receipt = new Map(item.expenses.map((leg, order) => [leg.index, { leg, order }]));
  const costs: { amount: ExactDecimal; order: number }[] = [];
  for (const part of item.parts) {
    if (part.expenseIndex === null) return null;
    const row = receipt.get(part.expenseIndex);
    if (!row || row.leg.currency !== currency || part.expenseCurrency !== currency) return null;
    const amount = parseExactDecimal(part.expenseAmount ?? '');
    const original = parseExactDecimal(row.leg.amount);
    if (!amount || amount.mantissa <= 0n || !original || !equalsExact(amount, original))
      return null;
    costs.push({ amount, order: row.order });
    receipt.delete(part.expenseIndex);
  }

  const paid = parseExactDecimal(source.amount)!;
  const scale = Math.max(paid.scale, defaultDisplayDecimals(source.currency));
  const units = -paid.mantissa * pow10(scale - paid.scale);
  const costScale = costs.reduce((max, c) => Math.max(max, c.amount.scale), 0);
  const weights = costs.map(({ amount }) => amount.mantissa * pow10(costScale - amount.scale));
  const total = weights.reduce((s, w) => s + w, 0n);
  const shares = weights.map((w, index) => ({
    order: costs[index]!.order,
    units: (units * w) / total,
    remainder: (units * w) % total,
  }));
  const left = units - shares.reduce((s, v) => s + v.units, 0n);
  const ranked = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? a.order - b.order : a.remainder > b.remainder ? -1 : 1,
  );
  for (let i = 0; i < Number(left); i++) ranked[i]!.units++;
  if (shares.some((s) => s.units <= 0n || !isWithinI128(s.units))) return null;
  return shares.map((s) => formatExactDecimal({ mantissa: s.units, scale }));
}

export function remainder(parts: ResolutionPart[], pay: boolean, index: number, amount: string) {
  try {
    return parts
      .filter((p) => (pay ? p.paymentIndex : p.expenseIndex) === index)
      .reduce(
        (n, p) => sub(n, (pay ? p.paidAmount : p.expenseAmount) || '0'),
        amount.replace(/^-/, ''),
      );
  } catch {
    return null;
  }
}

// Undo activity newer than the selected payment, keeping the selected snapshot's
// settlement versions. Allocations apply before payments on the same day.
export async function paymentBalance(
  api: LedgerApi,
  overview: BudgetOverviewDto,
  env: BudgetEnvelopeEvaluationDto,
  item: ResolutionItem,
  signal: AbortSignal,
) {
  if (env.cumulativeActivity === null) return null;
  let balance = sub(env.cumulativeAssigned, env.cumulativeActivity);
  const allocations = await api.getBudgetAllocations({
    envelopeId: env.id,
    dateFrom: item.date,
    dateTo: overview.asOfDate,
  });
  for (const a of allocations) {
    if (a.date > item.date)
      balance = a.toEnvelope === env.id ? sub(balance, a.amount) : add(balance, a.amount);
  }
  let offset = 0;
  while (true) {
    signal.throwIfAborted();
    const page = await api.getBudgetResolutionItems({
      envelopeId: env.id,
      asOfDate: overview.asOfDate,
      offset,
      limit: 200,
    });
    if (page.snapshotVersion !== overview.snapshotVersion) throw Error(t('Refresh payments'));
    for (const row of page.items) {
      const after = balance;
      if (row.conflict) return null;
      for (const p of row.parts) {
        if (p.envelopeId !== env.id || !p.targetAmount) continue;
        balance = p.kind === 'refund' ? sub(balance, p.targetAmount) : add(balance, p.targetAmount);
      }
      if (row.transactionId === item.transactionId) return { before: balance, after };
    }
    offset += page.items.length;
    if (offset >= page.total || !page.items.length) return null;
  }
}

export function chooseEnvelope(p: ResolutionPart, env?: BudgetEnvelopeEvaluationDto) {
  p.envelopeId = env?.id ?? null;
  p.targetCurrency = env?.currency ?? null;
  p.kind = env ? 'expense' : 'unbudgeted';
  p.targetAmount = null;
  p.valueSource = 'pending';
  p.settled = false;
  pricePart(p);
}
