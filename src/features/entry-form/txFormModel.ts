import { t } from '#yap-i18n';
import type { PostingInput, TxKind } from '../../api/types';
import { isValidIsoDate } from '../../lib/date';
import {
  addExact,
  computeReadOnlyRatio,
  DecimalOverflowError,
  defaultDisplayDecimals,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  isValidCurrencyCode,
  isZeroExact,
  negExact,
  parsePostingAmountResult,
  ZERO_DECIMAL,
  type ExactDecimal,
} from '../../lib/decimal';
import { isPostingRowEmpty, type DraftPostingLike } from '../../lib/ledger/autoBalance';

export interface DraftPosting extends DraftPostingLike {
  uid: number;
  currencyAutoFilled: boolean;
  links: string[];
}

export interface DraftBalanceAnalysis {
  entries: [string, ExactDecimal][];
  nonZero: [string, ExactDecimal][];
  currenciesUsed: string[];
  invalidRows: { row: number; message: string }[];
  expressionPreviews: Map<number, string>;
  overflowMessage: string | null;
  tradingLegs: { account: string; currency: string; amount: string }[];
  hasNegCurrency: boolean;
  hasPosCurrency: boolean;
  referenceRatio: string | null;
  isBalancedStandard: boolean;
  isValidExchange: boolean;
}

export function createEmptyDraftPosting(
  uid: number,
  overrides: Partial<Omit<DraftPosting, 'uid'>> = {},
): DraftPosting {
  return {
    uid,
    account: '',
    amount: '',
    currency: '',
    currencyAutoFilled: false,
    payee: '',
    tagsInput: '',
    links: [],
    memo: '',
    ...overrides,
  };
}

export function parseCsvTags(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\s]+/)
        .map((t) => t.replace(/^#/, '').trim())
        .filter(Boolean),
    ),
  ];
}

export function amountToneClass(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'text-ink';
  const parsed = parsePostingAmountResult(trimmed);
  if (!parsed.ok) return 'text-negative';
  if (isPositiveExact(parsed.value.sum)) return 'text-positive';
  if (isNegativeExact(parsed.value.sum)) return 'text-negative';
  return 'text-ink';
}

export function analyzeTransactionDraft(
  postings: readonly DraftPosting[],
  kind: TxKind,
  previewTradingLegs = true,
): DraftBalanceAnalysis {
  const sums = new Map<string, ExactDecimal>();
  const invalidRows: { row: number; message: string }[] = [];
  const expressionPreviews = new Map<number, string>();
  let overflowMessage: string | null = null;

  postings.forEach((p, idx) => {
    const ccy = p.currency.trim().toUpperCase();
    const raw = p.amount.trim();
    if (!raw) return;

    const parsedRes = parsePostingAmountResult(raw);
    if (!parsedRes.ok) {
      invalidRows.push({ row: idx + 1, message: parsedRes.message });
      return;
    }
    if (parsedRes.value.terms.length > 1) {
      expressionPreviews.set(p.uid, formatAmountDisplay(formatExactDecimal(parsedRes.value.sum)));
    }
    if (!ccy) return;

    try {
      const prev = sums.get(ccy) ?? ZERO_DECIMAL;
      sums.set(ccy, addExact(prev, parsedRes.value.sum));
    } catch (err) {
      if (err instanceof DecimalOverflowError) {
        overflowMessage = err.message;
      } else {
        throw err;
      }
    }
  });

  const entries = [...sums.entries()].sort(([a], [b]) => a.localeCompare(b));
  const nonZero = entries.filter(([, v]) => !isZeroExact(v));
  const currenciesUsed = entries.map(([c]) => c);

  const tradingLegs: { account: string; currency: string; amount: string }[] = [];
  // Native apps request the authoritative trading legs from the ledger.
  if (previewTradingLegs)
    for (const [currency, net] of nonZero) {
      try {
        const neg = negExact(net);
        tradingLegs.push({
          account: `Equity:Trading:${currency}`,
          currency,
          amount: formatExactDecimal(neg, Math.max(net.scale, defaultDisplayDecimals(currency))),
        });
      } catch (err) {
        if (err instanceof DecimalOverflowError) {
          overflowMessage = err.message;
        } else {
          throw err;
        }
      }
    }

  const hasNegCurrency = nonZero.some(([, v]) => isNegativeExact(v));
  const hasPosCurrency = nonZero.some(([, v]) => isPositiveExact(v));

  let referenceRatio: string | null = null;
  if (kind === 'exchange' && !overflowMessage) {
    const negs = nonZero.filter(([, v]) => isNegativeExact(v));
    const pos = nonZero.filter(([, v]) => isPositiveExact(v));
    if (negs.length === 1 && pos.length === 1) {
      const [fromCcy, fromVal] = negs[0]!;
      const [toCcy, toVal] = pos[0]!;
      const ratio = computeReadOnlyRatio(formatExactDecimal(fromVal), formatExactDecimal(toVal), 4);
      if (ratio) {
        referenceRatio = `1 ${fromCcy} ≈ ${ratio} ${toCcy}`;
      }
    }
  }

  const isBalancedStandard =
    invalidRows.length === 0 && !overflowMessage && nonZero.length === 0 && entries.length > 0;
  const isValidExchange =
    invalidRows.length === 0 &&
    !overflowMessage &&
    hasNegCurrency &&
    hasPosCurrency &&
    nonZero.length >= 2;

  return {
    entries,
    nonZero,
    currenciesUsed,
    invalidRows,
    expressionPreviews,
    overflowMessage,
    tradingLegs,
    hasNegCurrency,
    hasPosCurrency,
    referenceRatio,
    isBalancedStandard,
    isValidExchange,
  };
}

export function buildTransactionPostings(
  date: string,
  kind: TxKind,
  postings: readonly DraftPosting[],
  balanceAnalysis: DraftBalanceAnalysis,
): { ok: true; postings: PostingInput[] } | { ok: false; error: string } {
  if (!isValidIsoDate(date)) {
    return { ok: false, error: t('Date must be a valid YYYY-MM-DD value.') };
  }

  const activeRows: { rowNum: number; row: DraftPosting }[] = [];
  postings.forEach((p, idx) => {
    if (!isPostingRowEmpty(p)) {
      activeRows.push({ rowNum: idx + 1, row: p });
    }
  });

  if (activeRows.length < 2) {
    return { ok: false, error: t('At least 2 postings are required.') };
  }

  const out: PostingInput[] = [];
  for (const { rowNum, row: r } of activeRows) {
    if (!r.account.trim()) {
      return {
        ok: false,
        error: t('Posting #{0} is incomplete: account is required.', rowNum),
      };
    }
    const parsedRes = parsePostingAmountResult(r.amount);
    if (!parsedRes.ok) {
      return { ok: false, error: t('Posting #{0}: {1}', rowNum, parsedRes.message) };
    }
    const normalizedCcy = r.currency.trim().toUpperCase();
    if (!isValidCurrencyCode(normalizedCcy)) {
      return {
        ok: false,
        error: t(
          'Posting #{0}: currency "{1}" must use uppercase letters [A-Z] only.',
          rowNum,
          r.currency.trim(),
        ),
      };
    }
    out.push({
      account: r.account.trim(),
      amount: parsedRes.value.canonical,
      currency: normalizedCcy,
      payee: r.payee.trim() || null,
      tags: parseCsvTags(r.tagsInput),
      ...(r.links.length > 0 ? { links: [...r.links] } : {}),
      memo: r.memo.trim() || null,
    });
  }

  if (balanceAnalysis.overflowMessage) {
    return { ok: false, error: balanceAnalysis.overflowMessage };
  }

  if (kind === 'standard' && !balanceAnalysis.isBalancedStandard) {
    const diffStr = balanceAnalysis.nonZero
      .map(([c, v]) => `${formatExactDecimal(v)} ${c}`)
      .join(', ');
    return {
      ok: false,
      error: t(
        "Standard transaction does not sum to zero ({0}). Press '=' to auto-balance or switch to Exchange.",
        diffStr || t('missing amounts'),
      ),
    };
  }

  if (kind === 'exchange' && !balanceAnalysis.isValidExchange) {
    return {
      ok: false,
      error: t(
        'Exchange transaction requires at least one net-negative currency and one net-positive currency.',
      ),
    };
  }

  return { ok: true, postings: out };
}
