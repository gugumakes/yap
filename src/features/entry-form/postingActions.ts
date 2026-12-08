import type {
  CreateTransactionsBatchInput,
  IsoDate,
  PostingDto,
  PostingInput,
  TransactionDto,
  TxStatus,
  UpsertTransactionInput,
} from '../../api/types';
import {
  absExact,
  addExact,
  defaultDisplayDecimals,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isZeroExact,
  negExact,
  parseExactDecimal,
  parsePostingAmountResult,
  type ExactDecimal,
} from '../../lib/decimal';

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

export function getBusinessPostings(tx: TransactionDto): PostingDto[] {
  return tx.postings.filter((p) => !p.autoTrading);
}

/**
 * Resolve or generate a deterministic causal link ID (`rf-<txId>` or `inst-<txId>`) for a posting.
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
  const business = getBusinessPostings(tx);
  const target = business[businessPostingIndex];
  if (!target) return null;
  if ((target.links ?? []).includes(link)) {
    return null;
  }

  const postings: PostingInput[] = business.map((p, idx) => {
    const existingLinks = [...(p.links ?? [])];
    if (idx === businessPostingIndex && !existingLinks.includes(link)) {
      existingLinks.push(link);
    }
    return {
      account: p.account,
      amount: p.amount,
      currency: p.currency,
      payee: p.payee,
      tags: [...p.tags],
      links: existingLinks,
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

export const PAY_PERIOD_OPTIONS: { value: PayPeriodPreset; label: string }[] = [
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

/**
 * Add `daysToAdd` calendar days to an ISO date (`YYYY-MM-DD`) in UTC to avoid DST drift.
 */
export function addCalendarDays(iso: IsoDate, daysToAdd: number): IsoDate {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return iso;
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, monthIdx, day + daysToAdd));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Add `monthsToAdd` calendar months to an ISO date (`YYYY-MM-DD`), clamping to the target month's end
 * (e.g. `2026-01-31` + 1 month -> `2026-02-28`, + 2 months -> `2026-03-31`).
 */
export function addCalendarMonths(iso: IsoDate, monthsToAdd: number): IsoDate {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return iso;
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);

  const totalMonths = year * 12 + monthIdx + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIdx = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonthIdx + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);

  return `${String(targetYear).padStart(4, '0')}-${String(targetMonthIdx + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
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

function pow10BigInt(exp: number): bigint {
  let result = 1n;
  for (let i = 0; i < exp; i++) {
    result *= 10n;
  }
  return result;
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
    throw new Error('Periods must be a positive integer.');
  }
  const absTotal = absExact(totalAmount);
  const targetScale = Math.max(absTotal.scale, defaultDisplayDecimals(currency));
  const scaledMantissa = absTotal.mantissa * pow10BigInt(targetScale - absTotal.scale);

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
  const canonical = formatExactDecimal(dec);
  if (minScale <= 0) return canonical;
  const [intPart, fracPart = ''] = canonical.split('.');
  if (fracPart.length >= minScale) return canonical;
  return `${intPart}.${fracPart.padEnd(minScale, '0')}`;
}

export interface RefundDraftPayload {
  link: string;
  sourceTxUpdate: UpsertTransactionInput | null;
  draft: TransactionDto;
}

/**
 * Build a prefilled Refund TransactionDto (with negated target posting, inferred counterparty, and link)
 * plus the atomic `sourceTxUpdate` to link the original posting on save.
 */
export function buildRefundDraft(
  tx: TransactionDto,
  businessPostingIndex: number,
  today: IsoDate,
): RefundDraftPayload {
  const business = getBusinessPostings(tx);
  const target = business[businessPostingIndex];
  if (!target) {
    throw new Error('Selected posting not found.');
  }

  const parsedTarget = parsePostingAmountResult(target.amount);
  if (!parsedTarget.ok) {
    throw new Error(`Invalid posting amount: ${parsedTarget.message}`);
  }

  const originalSum = parsedTarget.value.sum;
  const invertedSum = negExact(originalSum);
  const link = resolvePostingActionLink(tx, businessPostingIndex, 'rf');
  const sourceTxUpdate = buildSourceTxWithLink(tx, businessPostingIndex, link);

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
      amount: formatFixedExact(invertedSum, minDecimals),
      currency: target.currency,
      payee: target.payee,
      tags: [...target.tags],
      links: [link],
      memo: target.memo,
      autoTrading: false,
    },
    {
      account: counterparty ? (counterparty as PostingDto).account : '',
      amount: formatFixedExact(originalSum, minDecimals),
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
    memo: tx.memo ? `Refund: ${tx.memo}` : 'Refund',
    postings: refundPostings,
  };

  return { link, sourceTxUpdate, draft };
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
    throw new Error('Selected posting not found.');
  }

  const parsedTarget = parsePostingAmountResult(target.amount);
  if (!parsedTarget.ok) {
    throw new Error(`Invalid source posting amount: ${parsedTarget.message}`);
  }
  const sourceSum = parsedTarget.value.sum;
  if (isZeroExact(sourceSum)) {
    throw new Error('Cannot create installment plan for a zero-amount posting.');
  }

  const counterAcc = counterpartyAccount.trim();
  if (!counterAcc) {
    throw new Error('Counterparty account is required.');
  }
  if (rows.length < 2) {
    throw new Error('Installment plan requires at least 2 periods.');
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
      throw new Error(`Period ${i + 1}: principal must be greater than zero.`);
    }
    const rawInt = row.interest.trim();
    const interestMag = rawInt ? parseExactDecimal(rawInt) : { mantissa: 0n, scale: 0 };
    if (!interestMag || isNegativeExact(interestMag)) {
      throw new Error(`Period ${i + 1}: interest must be a valid non-negative number.`);
    }
    if (!isZeroExact(interestMag) && !interestAccount.trim()) {
      throw new Error('Interest account is required when interest is non-zero.');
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
      `Principal sum (${formatExactDecimal(principalTotal)}) does not match posting amount (${formatExactDecimal(absTarget)}).`,
    );
  }

  const labelMemo = sourceTx.memo.trim() || target.account;
  return {
    link,
    batch: {
      sourceTxUpdate,
      transactions,
      description: `Installment ${labelMemo} (${rows.length} periods)`,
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
    throw new Error('Source transaction must have at least 2 business postings.');
  }
  const target = business[businessPostingIndex];
  if (!target) {
    throw new Error('Selected posting not found.');
  }
  if (rows.length < 1) {
    throw new Error('Repeat plan requires at least 1 occurrence.');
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
      description: `Repeat ${labelMemo} (${rows.length}×)`,
    },
  };
}
