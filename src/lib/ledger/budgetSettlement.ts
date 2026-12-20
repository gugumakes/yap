import { t } from '../i18n/index.svelte';
import type {
  BudgetLeg,
  BudgetResolution,
  ResolutionItem,
  ResolutionPart,
  TransactionDto,
  ResolutionStatus,
} from '../../api/types';
import type { StoredBudgetEnvelope } from './budget';
import {
  addWireDecimals as add,
  subWireDecimals as sub,
  isNegativeWire,
  isZeroWire,
  parseExactDecimal,
  formatExactDecimal,
  absExact,
  parsePostingAmount,
  compareExact,
  isWithinI128,
} from '../decimal';

function exact(value: string) {
  const parsed = parseExactDecimal(value);
  if (!parsed) throw Error(t('INVALID_SPLIT Invalid decimal amount'));
  return parsed;
}
const eq = (a: string, b: string) => compareExact(exact(a), exact(b)) === 0;
const abs = (a: string) => formatExactDecimal(absExact(exact(a)));

export function rateAmount(paid: string, rate: string) {
  const a = exact(paid),
    b = exact(rate);
  let mantissa = a.mantissa * b.mantissa,
    scale = a.scale + b.scale;
  while (scale > 0 && mantissa % 10n === 0n) {
    mantissa /= 10n;
    scale--;
  }
  if (scale > 18 || !isWithinI128(mantissa) || mantissa <= 0n)
    throw Error(t('Enter the final target amount exactly.'));
  return formatExactDecimal({ mantissa, scale });
}

export async function sourceHash(tx: TransactionDto, on: Set<string>) {
  const posts = tx.postings.filter((p) => !p.autoTrading);
  const fields = [
    'yap-budget-source-v1',
    String(tx.id),
    tx.date,
    tx.kind,
    tx.project ?? '',
    String(posts.length),
  ];
  for (const p of posts) {
    const raw = formatExactDecimal(parsePostingAmount(p.amount)!.sum);
    fields.push(
      p.account,
      p.currency,
      raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw,
      on.has(p.account) ? '1' : '0',
    );
  }
  const encoder = new TextEncoder();
  const buffers = fields.map((v) => encoder.encode(v));
  const data = new Uint8Array(buffers.reduce((n, b) => n + 4 + b.length, 0));
  let pos = 0;
  for (const b of buffers) {
    new DataView(data.buffer).setUint32(pos, b.length);
    data.set(b, pos + 4);
    pos += 4 + b.length;
  }
  if (!globalThis.crypto?.subtle)
    throw Error(t('Web Crypto is required to verify budget payments.'));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
}

function validate(item: ResolutionItem, envs: Map<number, StoredBudgetEnvelope>) {
  if (!item.parts.length) throw Error(t('INVALID_SPLIT Missing parts'));
  for (const pay of [true, false]) {
    const legs = pay ? item.payments : item.expenses;
    const used = new Map<number, string>();
    const ids = new Set<number>();
    for (const p of item.parts) {
      if (!p.id || !Number.isSafeInteger(p.id) || p.id < 1 || ids.has(p.id))
        throw Error(t('INVALID_SPLIT Invalid part ID'));
      ids.add(p.id);
      const idx = pay ? p.paymentIndex : p.expenseIndex,
        amount = pay ? p.paidAmount : p.expenseAmount,
        currency = pay ? p.paidCurrency : p.expenseCurrency;
      const refund = p.kind === 'refund';
      if (
        typeof p.settled !== 'boolean' ||
        !['pending', 'manual', 'payment', 'expense'].includes(p.valueSource) ||
        !['expense', 'unbudgeted', 'inflow', 'refund', 'excluded'].includes(p.kind)
      )
        throw Error(t('INVALID_SPLIT Missing or invalid resolution fields'));
      if (
        [p.paidAmount, p.expenseAmount, p.reversedPaidAmount, p.targetAmount].some(
          (v) => v != null && exact(v).mantissa <= 0n,
        )
      )
        throw Error(t('INVALID_SPLIT Amounts must be positive'));
      if (
        p.settled &&
        (!p.targetAmount || p.targetCurrency === p.paidCurrency || p.kind !== 'expense')
      )
        throw Error(t('VALUE_REQUIRED Only priced foreign payments can be settled'));
      if (!p.settled && isSettledExpense(p))
        throw Error(t('INVALID_SPLIT Priced foreign payments must be settled'));
      if (
        (p.paymentIndex == null && p.expenseIndex == null) ||
        [p.originalPartId, p.originalTransactionId, p.reversedPaidAmount].some(
          (v) => refund !== (v != null),
        ) ||
        !p.targetAmount !== (p.valueSource === 'pending')
      )
        throw Error(t('INVALID_SPLIT Invalid refund'));
      if (
        (p.kind === 'excluded' && p.expenseIndex != null) ||
        (p.kind === 'unbudgeted' &&
          p.paidCurrency === p.expenseCurrency &&
          p.paidAmount &&
          p.expenseAmount &&
          !eq(p.paidAmount, p.expenseAmount))
      )
        throw Error(t('INVALID_SPLIT Invalid residual'));
      if (p.kind === 'expense' || refund) {
        if (
          p.paymentIndex == null ||
          p.expenseIndex == null ||
          !p.envelopeId ||
          !p.targetCurrency ||
          envs.get(p.envelopeId)?.currency !== p.targetCurrency
        )
          throw Error(t('SOURCE_CHANGED Invalid envelope'));
      } else if (p.targetAmount || p.targetCurrency || p.envelopeId)
        throw Error(t('INVALID_SPLIT Unexpected target'));
      if (idx == null && !amount && !currency) continue;
      const leg = legs.find((l) => l.index === idx && l.currency === currency);
      if (!leg || !amount || idx == null) throw Error(t('INVALID_SPLIT Unknown posting'));
      if (
        p.kind !== 'excluded' &&
        isNegativeWire(leg.amount) !== (pay !== (refund || p.kind === 'inflow'))
      )
        throw Error(t('INVALID_SPLIT Wrong direction'));
      used.set(idx, add(used.get(idx) ?? '0', amount));
      if (!pay && p.kind === 'expense') {
        if (!leg.candidates.includes(p.envelopeId!))
          throw Error(t('SOURCE_CHANGED Envelope no longer eligible'));
        const source =
          p.targetCurrency === p.paidCurrency
            ? 'payment'
            : p.targetCurrency === p.expenseCurrency
              ? 'expense'
              : p.targetAmount
                ? 'manual'
                : 'pending';
        if (
          source !== p.valueSource ||
          (source === 'payment' && !eq(p.targetAmount!, p.paidAmount!)) ||
          (p.targetCurrency === p.expenseCurrency && !eq(p.targetAmount!, p.expenseAmount!)) ||
          (p.paidCurrency === p.expenseCurrency && !eq(p.paidAmount!, p.expenseAmount!))
        )
          throw Error(t('INVALID_SPLIT Transaction consideration is locked'));
      }
    }
    for (const leg of legs)
      if (!eq(used.get(leg.index) ?? '0', abs(leg.amount)))
        throw Error('INVALID_SPLIT ' + leg.account + t(' does not balance'));
  }
}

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

function infer(
  ambiguous: boolean,
  payments: BudgetLeg[],
  expenses: BudgetLeg[],
  envs: Map<number, StoredBudgetEnvelope>,
) {
  const parts: ResolutionPart[] = [];
  const simple =
    payments.every((p) => p.currency === payments[0]?.currency) &&
    expenses.every((e) => !payments.length || e.currency === payments[0]?.currency);
  const left = payments.map((p) => abs(p.amount));
  for (const e of expenses) {
    const envelopeId = e.candidates.length === 1 ? e.candidates[0]! : null;
    const part: ResolutionPart = {
      id: null,
      kind: e.candidates.length ? 'expense' : 'unbudgeted',
      envelopeId,
      paymentIndex: null,
      expenseIndex: e.index,
      paidCurrency: null,
      paidAmount: null,
      expenseCurrency: e.currency,
      expenseAmount: abs(e.amount),
      targetCurrency: envs.get(envelopeId!)?.currency ?? null,
      targetAmount: null,
      valueSource: 'pending',
      settled: false,
      originalTransactionId: null,
      originalPartId: null,
      reversedPaidAmount: null,
    };
    pricePart(part);
    if (isNegativeWire(e.amount)) {
      part.kind = 'refund';
      if (payments.length === 1 && expenses.length === 1) {
        part.paymentIndex = payments[0]!.index;
        part.paidAmount = left[0]!;
        part.paidCurrency = payments[0]!.currency;
      }
      parts.push(part);
      continue;
    }
    if (!payments.length) {
      part.paidCurrency = e.currency;
      part.paidAmount = part.expenseAmount;
      parts.push(part);
      continue;
    }
    if (
      ambiguous ||
      (!simple && (expenses.length !== 1 || payments.length !== 1)) ||
      e.candidates.length > 1
    ) {
      parts.push(part);
      continue;
    }
    let rest = e.amount;
    for (const [i, p] of payments.entries()) {
      if (isZeroWire(left[i]!) || isZeroWire(rest)) continue;
      const paid = simple && compareExact(exact(rest), exact(left[i]!)) < 0 ? rest : left[i]!;
      const slice = {
        ...part,
        paymentIndex: p.index,
        paidCurrency: p.currency,
        paidAmount: paid,
        expenseAmount: simple ? paid : rest,
      };
      pricePart(slice);
      parts.push(slice);
      rest = sub(rest, slice.expenseAmount);
      left[i] = sub(left[i]!, paid);
    }
    if (!isZeroWire(rest)) {
      part.expenseAmount = rest;
      pricePart(part);
      parts.push(part);
    }
  }
  if (
    simple &&
    expenses.every((e) => !isNegativeWire(e.amount)) &&
    parts.every((p) => p.paymentIndex != null)
  ) {
    payments.forEach((p, i) => {
      if (!isZeroWire(left[i]!)) parts.push(excludedPart(p, left[i]!));
    });
  }
  return parts;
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

export function resolveItems(
  txs: TransactionDto[],
  on: Set<string>,
  envelopes: StoredBudgetEnvelope[],
  asOf: string,
  start: string | null,
  records: BudgetResolution[],
  hashes: Map<number, string>,
  match: (tx: TransactionDto, account: string, ccy: string) => number[],
) {
  const envs = new Map(envelopes.map((e) => [e.id, e]));
  const histories = new Map<number, BudgetResolution[]>();
  for (const r of records
    .filter((r) => r.date <= asOf)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
    const list = histories.get(r.transactionId) ?? [];
    list.push(r);
    histories.set(r.transactionId, list);
  }
  const items: ResolutionItem[] = [];
  for (const tx of txs) {
    if ((start && tx.date < start) || (tx.date > asOf && histories.has(tx.id))) continue;
    const history = histories.get(tx.id) ?? [];
    histories.delete(tx.id);
    const posts: BudgetLeg[] = tx.postings
      .filter((p) => !p.autoTrading)
      .map((p, index) => ({
        index,
        account: p.account,
        currency: p.currency,
        amount: formatExactDecimal(parsePostingAmount(p.amount)!.sum),
        links: p.links ?? [],
        candidates: [],
      }))
      .filter((p) => !isZeroWire(p.amount));
    let payments = posts.filter((p) => on.has(p.account));
    const traded = new Set(
      posts
        .map((p) => p.currency)
        .filter(
          (c) =>
            tx.kind === 'exchange' &&
            !isZeroWire(
              posts.filter((p) => p.currency === c).reduce((a, p) => add(a, p.amount), '0'),
            ),
        ),
    );
    const expenses = posts.filter((e) => {
      if (on.has(e.account) || !/^(Assets|Liabilities|Expenses):/.test(e.account)) return false;
      if (
        e.account.startsWith('Expenses:') &&
        payments.some((p) => p.currency === e.currency) &&
        posts.some((p) => p.currency === e.currency && p.account.startsWith('Income:'))
      )
        return true;
      if (!e.account.startsWith('Expenses:')) {
        const equity = posts
          .filter((p) => p.currency === e.currency && p.account.startsWith('Equity:'))
          .reduce((s, p) => add(s, p.amount), '0');
        if (
          isNegativeWire(equity) !== isNegativeWire(e.amount) &&
          compareExact(exact(abs(equity)), exact(abs(e.amount))) >= 0
        )
          return false;
      }
      return payments.some(
        (p) =>
          isNegativeWire(e.amount) !== isNegativeWire(p.amount) &&
          (p.currency === e.currency || (traded.has(e.currency) && traded.has(p.currency))),
      );
    });
    if (!expenses.length && !history.length) continue;
    const hasTransfer = payments.some((p) => !isNegativeWire(p.amount));
    if (expenses.length && expenses.every((e) => !isNegativeWire(e.amount)))
      payments = payments.filter((p) => isNegativeWire(p.amount));
    for (const e of expenses) e.candidates = match(tx, e.account, e.currency);
    const ambiguous =
      hasTransfer &&
      tx.kind === 'exchange' &&
      payments.length > 0 &&
      expenses.some((e) => !payments.some((p) => p.currency === e.currency));
    const parts = infer(ambiguous, payments, expenses, envs);
    const item: ResolutionItem = {
      transactionId: tx.id,
      date: tx.date,
      sourceHash: hashes.get(tx.id) ?? '',
      payments,
      expenses,
      parts,
      statuses: [],
      history,
      conflict: null,
      refunded: {},
    };
    const latest = history.at(-1);
    if (latest) {
      try {
        if (latest.sourceHash !== item.sourceHash || latest.date < tx.date)
          throw Error(t('SOURCE_CHANGED Transaction changed'));
        item.parts = latest.parts;
        validate(item, envs);
      } catch (e) {
        item.conflict = (e as Error).message;
        item.parts = parts;
      }
    }
    items.push(item);
  }
  for (const [transactionId, history] of histories)
    items.push({
      transactionId,
      date: history[0]!.date,
      sourceHash: '',
      payments: [],
      expenses: [],
      parts: [],
      history,
      statuses: ['needsReview'],
      conflict: t('SOURCE_CHANGED Source missing'),
      refunded: {},
    });
  items.sort((a, b) => a.date.localeCompare(b.date) || a.transactionId - b.transactionId);
  const originals = new Map<
    number,
    { item: ResolutionItem; part: ResolutionPart; paid: string; expense: string; target: string }
  >();
  for (const item of items)
    if (!item.conflict)
      for (const p of item.parts)
        if (p.id && p.kind === 'expense')
          originals.set(p.id, {
            item,
            part: p,
            paid: p.paidAmount!,
            expense: p.expenseAmount!,
            target: p.targetAmount ?? '0',
          });
  for (const item of items) {
    if (item.conflict || !item.history.length) continue;
    const updates = new Map<number, ReturnType<typeof originals.get>>();
    for (const p of item.parts.filter((p) => p.kind === 'refund')) {
      const id = p.originalPartId!;
      const o = updates.get(id) ?? originals.get(id);
      if (
        !o ||
        o.item.date > item.date ||
        o.item.transactionId !== p.originalTransactionId ||
        p.envelopeId !== o.part.envelopeId ||
        p.targetCurrency !== o.part.targetCurrency ||
        p.expenseCurrency !== o.part.expenseCurrency ||
        Boolean(p.targetAmount) !== Boolean(o.part.targetAmount)
      ) {
        item.conflict = t('SOURCE_CHANGED Refund mismatch');
        break;
      }
      const paid = sub(o.paid, p.reversedPaidAmount!),
        expense = sub(o.expense, p.expenseAmount!),
        target = sub(o.target, p.targetAmount ?? '0');
      if (
        [paid, expense, target].some(isNegativeWire) ||
        isZeroWire(paid) !== isZeroWire(expense) ||
        (o.part.targetAmount && isZeroWire(target) !== isZeroWire(paid)) ||
        (o.part.targetCurrency === o.part.paidCurrency && !eq(target, paid)) ||
        (o.part.targetCurrency === o.part.expenseCurrency && !eq(target, expense)) ||
        (o.part.paidCurrency === o.part.expenseCurrency && !eq(paid, expense))
      ) {
        item.conflict = t('REFUND_EXCEEDS_REMAINDER Invalid refund');
        break;
      }
      updates.set(id, { ...o, paid, expense, target });
    }
    if (!item.conflict) for (const [id, o] of updates) originals.set(id, o!);
  }
  for (const [id, o] of originals) o.item.refunded[id] = sub(o.part.paidAmount!, o.paid);
  for (const item of items) {
    item.statuses = item.conflict
      ? ['needsReview']
      : item.parts.map((p): ResolutionStatus => {
          if (p.kind === 'unbudgeted') return 'unbudgeted';
          if (p.kind === 'excluded' || p.kind === 'inflow') return 'direct';
          if (!p.paidCurrency || !p.envelopeId) return 'needsSplit';
          if (p.kind === 'refund') return p.originalPartId ? 'refund' : 'needsSplit';
          if (p.id && isZeroWire(originals.get(p.id)!.paid)) return 'refunded';
          return !p.targetAmount
            ? 'needsValue'
            : p.paidCurrency === p.targetCurrency
              ? 'direct'
              : 'settled';
        });
  }
  return { items: items.reverse(), originals };
}

export function paymentPending(item: ResolutionItem) {
  return item.statuses.some((s) => s === 'needsSplit' || s === 'needsValue' || s === 'needsReview');
}

export function countPending(items: ResolutionItem[]) {
  const counts: Record<string, number> = {};
  for (const { statuses } of items)
    for (const s of ['needsSplit', 'needsValue', 'needsReview'] as const) {
      const count = statuses.filter((status) => status === s).length;
      if (count) counts[s] = (counts[s] ?? 0) + (s === 'needsSplit' ? 1 : count);
    }
  return counts;
}
