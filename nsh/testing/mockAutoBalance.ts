import { t } from '../i18n';
import type { AutoBalanceOutcome, AutoBalanceRequest } from '../api/types';
import {
  addExact,
  DecimalOverflowError,
  formatExactDecimal,
  isValidCurrencyCode,
  isZeroExact,
  negExact,
  parsePostingAmountResult,
  type ExactDecimal,
} from '../lib/decimal';

/**
 * Pure mirror of Rust `ledger_core::auto_balance_draft` used by `DemoLedgerBackend`
 * in tests. The native ledger executes this logic in Rust.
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
        message: t('Cannot auto-balance: row #{0} — {1}', i + 1, parsedRes.message),
      };
    }

    const ccy = p.currency.trim().toUpperCase();
    if (ccy) {
      if (!isValidCurrencyCode(ccy)) {
        return {
          kind: 'error',
          message: t(
            "Cannot auto-balance: row #{0} has invalid currency '{1}'",
            i + 1,
            p.currency.trim(),
          ),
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
          return { kind: 'error', message: t('Cannot auto-balance: {0}', err.message) };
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
      message: t('Cannot auto-balance: row #{0} is missing a currency.', otherEmptyCcyRow),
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
      message: t(
        "Cannot auto-balance: row #{0} has invalid currency '{1}'",
        targetIndex + 1,
        target.currency.trim(),
      ),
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
      return { kind: 'error', message: t('Cannot auto-balance: {0}', err.message) };
    }
    throw err;
  }
}
