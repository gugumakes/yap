import { t, type Message } from '../../lib/i18n/index.svelte';
import type {
  CreateTransactionsBatchInput,
  IsoDate,
  PostingInput,
  TransactionDto,
  TxStatus,
  UpsertTransactionInput,
} from '../../api/types';
import { isValidIsoDate, nudgeIsoDate, nudgeIsoDateMonths } from '../../lib/date';
import {
  absExact,
  addExact,
  defaultDisplayDecimals,
  formatExactDecimal,
  isNegativeExact,
  isZeroExact,
  negExact,
  parseExactDecimal,
  parsePostingAmountResult,
  pow10,
  type ExactDecimal,
} from '../../lib/decimal';
import {
  buildSourceTxWithLink,
  getBusinessPostings,
  resolvePostingActionLink,
} from '../../lib/ledger/links';

export {
  buildRefundDraft,
  buildSourceTxWithLink,
  classifyPostingLink,
  formatPostingLinkLabel,
  getBusinessPostings,
  resolvePostingActionLink,
  type PostingLinkKind,
  type RefundDraftPayload,
} from '../../lib/ledger/links';

/**
 * Match `<prefix>:Unbilled` (case-insensitive) to an existing `<prefix>:billed` account in catalog.
 */
export function matchUnbilledCounterparty(
  sourceAccount: string,
  catalogAccounts: readonly { name: string }[],
): string | null {
  const m = /^(.*):unbilled$/i.exec(sourceAccount.trim());
  if (!m) return null;
  const targetLower = `${m[1]}:billed`.toLowerCase();
  const found = catalogAccounts.find((a) => a.name.toLowerCase() === targetLower);
  return found ? found.name : null;
}

export type PayPeriodPreset =
  | 'weekly'
  | 'fortnightly'
  | 'monthly'
  | 'quarterly'
  | 'yearly'
  | 'custom';
export type PayPeriodUnit = 'days' | 'weeks' | 'months';

export interface PayPeriodConfig {
  preset: PayPeriodPreset;
  customEvery: number;
  customUnit: PayPeriodUnit;
}

export const PAY_PERIOD_OPTIONS: { value: PayPeriodPreset; label: Message }[] = [
  { value: 'weekly', label: 'Weekly (1w)' },
  { value: 'fortnightly', label: 'Fortnightly (2w)' },
  { value: 'monthly', label: 'Monthly (1m)' },
  { value: 'quarterly', label: 'Quarterly (3m)' },
  { value: 'yearly', label: 'Yearly (1y)' },
  { value: 'custom', label: 'Custom...' },
];

export function resolvePayPeriodStep(cfg: PayPeriodConfig): { every: number; unit: PayPeriodUnit } {
  switch (cfg.preset) {
    case 'weekly':
      return { every: 1, unit: 'weeks' };
    case 'fortnightly':
      return { every: 2, unit: 'weeks' };
    case 'monthly':
      return { every: 1, unit: 'months' };
    case 'quarterly':
      return { every: 3, unit: 'months' };
    case 'yearly':
      return { every: 12, unit: 'months' };
    case 'custom': {
      const safeEvery =
        Number.isInteger(cfg.customEvery) && cfg.customEvery >= 1 ? cfg.customEvery : 1;
      return { every: safeEvery, unit: cfg.customUnit };
    }
  }
}

export function addCalendarDays(iso: IsoDate, daysToAdd: number): IsoDate {
  const trimmed = iso.trim();
  return isValidIsoDate(trimmed) ? nudgeIsoDate(trimmed, daysToAdd) : iso;
}

export function addCalendarMonths(iso: IsoDate, monthsToAdd: number): IsoDate {
  const trimmed = iso.trim();
  return isValidIsoDate(trimmed) ? nudgeIsoDateMonths(trimmed, monthsToAdd) : iso;
}

/**
 * Advance an ISO date by `stepIndex` pay periods (e.g. weekly, fortnightly, monthly, or custom).
 */
export function advanceDateByPayPeriod(
  startIso: IsoDate,
  cfg: PayPeriodConfig,
  stepIndex: number,
): IsoDate {
  if (stepIndex === 0) return startIso;
  const { every, unit } = resolvePayPeriodStep(cfg);
  const delta = every * stepIndex;
  switch (unit) {
    case 'days':
      return addCalendarDays(startIso, delta);
    case 'weeks':
      return addCalendarDays(startIso, delta * 7);
    case 'months':
      return addCalendarMonths(startIso, delta);
  }
}

/**
 * Split a total exact amount into `periods` exact positive shares using BigInt integer division,
 * placing any remainder into the FIRST period (余数留在前面).
 */
export function splitPrincipalExact(
  totalAmount: ExactDecimal,
  periods: number,
  currency: string,
): ExactDecimal[] {
  if (!Number.isInteger(periods) || periods < 1) {
    throw new Error(t('Periods must be a positive integer.'));
  }
  const absTotal = absExact(totalAmount);
  const targetScale = Math.max(absTotal.scale, defaultDisplayDecimals(currency));
  const scaledMantissa = absTotal.mantissa * pow10(targetScale - absTotal.scale);

  const divisor = BigInt(periods);
  const base = scaledMantissa / divisor;
  const remainder = scaledMantissa - base * divisor;

  const shares: ExactDecimal[] = [];
  for (let i = 0; i < periods; i++) {
    const mantissa = i === 0 ? base + remainder : base;
    shares.push({ mantissa, scale: targetScale });
  }
  return shares;
}

export function formatFixedExact(dec: ExactDecimal, minScale: number): string {
  return formatExactDecimal(dec, minScale > 0 ? minScale : undefined);
}

export interface InstallmentRowDraft {
  date: IsoDate;
  memo: string;
  principal: string;
  interest: string;
}

export interface BuildInstallmentBatchArgs {
  sourceTx: TransactionDto;
  businessPostingIndex: number;
  counterpartyAccount: string;
  interestAccount: string;
  project: string | null;
  tags: string[];
  rows: readonly InstallmentRowDraft[];
}

/**
 * Build a `CreateTransactionsBatchInput` for an installment plan that strictly offsets
 * the selected posting's sign, validates exact principal sum, and links both source & generated postings.
 */
export function buildInstallmentBatch(args: BuildInstallmentBatchArgs): {
  link: string;
  batch: CreateTransactionsBatchInput;
} {
  const {
    sourceTx,
    businessPostingIndex,
    counterpartyAccount,
    interestAccount,
    project,
    tags,
    rows,
  } = args;

  const business = getBusinessPostings(sourceTx);
  const target = business[businessPostingIndex];
  if (!target) {
    throw new Error(t('Selected posting not found.'));
  }

  const parsedTarget = parsePostingAmountResult(target.amount);
  if (!parsedTarget.ok) {
    throw new Error(t('Invalid source posting amount: {0}', parsedTarget.message));
  }
  const sourceSum = parsedTarget.value.sum;
  if (isZeroExact(sourceSum)) {
    throw new Error(t('Cannot create installment plan for a zero-amount posting.'));
  }

  const counterAcc = counterpartyAccount.trim();
  if (!counterAcc) {
    throw new Error(t('Counterparty account is required.'));
  }
  if (rows.length < 2) {
    throw new Error(t('Installment plan requires at least 2 periods.'));
  }

  // Offset sign: opposite of source posting sign!
  // Source < 0 (e.g. Liabilities:Unbilled -300) -> offset is +principal, interest is +interest, counterparty is -(principal+interest)
  // Source > 0 (e.g. Assets:Prepaid +300) -> offset is -principal, interest is -interest, counterparty is +(principal+interest)
  const offsetPositive = isNegativeExact(sourceSum);
  const absTarget = absExact(sourceSum);
  const minDecimals = defaultDisplayDecimals(target.currency);

  const link = resolvePostingActionLink(sourceTx, businessPostingIndex, 'inst');
  const sourceTxUpdate = buildSourceTxWithLink(sourceTx, businessPostingIndex, link);

  const cleanTags = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  const cleanProject = project?.trim() || null;

  let principalTotal: ExactDecimal = { mantissa: 0n, scale: 0 };
  const transactions: UpsertTransactionInput[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const principalMag = parseExactDecimal(row.principal.trim());
    if (!principalMag || isNegativeExact(principalMag) || isZeroExact(principalMag)) {
      throw new Error(t('Period {0}: principal must be greater than zero.', i + 1));
    }
    const rawInt = row.interest.trim();
    const interestMag = rawInt ? parseExactDecimal(rawInt) : { mantissa: 0n, scale: 0 };
    if (!interestMag || isNegativeExact(interestMag)) {
      throw new Error(t('Period {0}: interest must be a valid non-negative number.', i + 1));
    }
    if (!isZeroExact(interestMag) && !interestAccount.trim()) {
      throw new Error(t('Interest account is required when interest is non-zero.'));
    }

    principalTotal = addExact(principalTotal, principalMag);
    const totalMag = addExact(principalMag, interestMag);

    const fixedAmount = offsetPositive ? principalMag : negExact(principalMag);
    const counterAmount = offsetPositive ? negExact(totalMag) : totalMag;

    const postings: PostingInput[] = [
      {
        account: target.account,
        amount: formatFixedExact(fixedAmount, minDecimals),
        currency: target.currency,
        payee: target.payee,
        tags: [...target.tags],
        links: [link],
        memo: target.memo,
      },
    ];

    if (!isZeroExact(interestMag)) {
      const interestSigned = offsetPositive ? interestMag : negExact(interestMag);
      postings.push({
        account: interestAccount.trim(),
        amount: formatFixedExact(interestSigned, minDecimals),
        currency: target.currency,
        payee: target.payee,
        tags: [],
        links: [],
        memo: null,
      });
    }

    postings.push({
      account: counterAcc,
      amount: formatFixedExact(counterAmount, minDecimals),
      currency: target.currency,
      payee: null,
      tags: [],
      links: [],
      memo: null,
    });

    transactions.push({
      id: null,
      date: row.date,
      kind: 'standard',
      status: 'cleared',
      project: cleanProject,
      tags: cleanTags,
      memo: row.memo.trim(),
      postings,
    });
  }

  if (!isZeroExact(addExact(principalTotal, negExact(absTarget)))) {
    throw new Error(
      t(
        'Principal sum ({0}) does not match posting amount ({1}).',
        formatExactDecimal(principalTotal),
        formatExactDecimal(absTarget),
      ),
    );
  }

  const labelMemo = sourceTx.memo.trim() || target.account;
  return {
    link,
    batch: {
      sourceTxUpdate,
      transactions,
      description: t('Installment {0} ({1} periods)', labelMemo, rows.length),
    },
  };
}

export interface RepeatRowDraft {
  date: IsoDate;
  memo: string;
}

export interface BuildRepeatBatchArgs {
  sourceTx: TransactionDto;
  businessPostingIndex: number;
  status: TxStatus;
  project: string | null;
  tags: string[];
  rows: readonly RepeatRowDraft[];
}

/**
 * Build a `CreateTransactionsBatchInput` that repeats a transaction across scheduled dates,
 * calling the batch backend API with a shared `^rep-*` causal link on the selected posting.
 */
export function buildRepeatBatch(args: BuildRepeatBatchArgs): {
  link: string;
  batch: CreateTransactionsBatchInput;
} {
  const { sourceTx, businessPostingIndex, status, project, tags, rows } = args;
  const business = getBusinessPostings(sourceTx);
  if (business.length < 2) {
    throw new Error(t('Source transaction must have at least 2 business postings.'));
  }
  const target = business[businessPostingIndex];
  if (!target) {
    throw new Error(t('Selected posting not found.'));
  }
  if (rows.length < 1) {
    throw new Error(t('Repeat plan requires at least 1 occurrence.'));
  }

  const link = resolvePostingActionLink(sourceTx, businessPostingIndex, 'rep');
  const sourceTxUpdate = buildSourceTxWithLink(sourceTx, businessPostingIndex, link);

  const cleanTags = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  const cleanProject = project?.trim() || null;

  const basePostings: PostingInput[] = business.map((p, idx) => ({
    account: p.account,
    amount: p.amount,
    currency: p.currency,
    payee: p.payee,
    tags: [...p.tags],
    ...(idx === businessPostingIndex ? { links: [link] } : {}),
    memo: p.memo,
  }));

  const transactions: UpsertTransactionInput[] = rows.map((row) => ({
    id: null,
    date: row.date,
    kind: sourceTx.kind,
    status,
    project: cleanProject,
    tags: cleanTags,
    memo: row.memo.trim(),
    postings: basePostings.map((p) => ({
      ...p,
      tags: [...p.tags],
      ...(p.links ? { links: [...p.links] } : {}),
    })),
  }));

  const labelMemo = sourceTx.memo.trim() || target.account;
  return {
    link,
    batch: {
      sourceTxUpdate,
      transactions,
      description: t('Repeat {0} ({1}×)', labelMemo, rows.length),
    },
  };
}
