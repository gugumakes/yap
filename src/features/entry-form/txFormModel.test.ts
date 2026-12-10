import { describe, expect, test } from 'bun:test';
import {
  analyzeTransactionDraft,
  buildTransactionPostings,
  createEmptyDraftPosting,
  parseCsvTags,
} from './txFormModel';

describe('txFormModel pure draft analysis & validation', () => {
  test('parses comma/whitespace separated tags and deduplicates', () => {
    expect(parseCsvTags('#food, dining  #food, travel')).toEqual(['food', 'dining', 'travel']);
  });

  test('validates balanced standard transaction with +/- expression preview', () => {
    const rows = [
      createEmptyDraftPosting(1, {
        account: 'Expenses:Food',
        amount: '10.20 + 4.80',
        currency: 'CNY',
      }),
      createEmptyDraftPosting(2, {
        account: 'Assets:Bank:CMB',
        amount: '-15.00',
        currency: 'CNY',
      }),
    ];
    const analysis = analyzeTransactionDraft(rows, 'standard');
    expect(analysis.isBalancedStandard).toBe(true);
    expect(analysis.expressionPreviews.get(1)).toBe('15.00');

    const built = buildTransactionPostings('2026-12-01', 'standard', rows, analysis);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.postings[0]?.amount).toBe('10.20 + 4.80');
      expect(built.postings[1]?.amount).toBe('-15.00');
    }
  });

  test('computes exchange trading legs and reference ratio accurately', () => {
    const rows = [
      createEmptyDraftPosting(1, {
        account: 'Assets:Bank:USD',
        amount: '-100',
        currency: 'USD',
      }),
      createEmptyDraftPosting(2, {
        account: 'Assets:Bank:CMB',
        amount: '720.50',
        currency: 'CNY',
      }),
    ];
    const analysis = analyzeTransactionDraft(rows, 'exchange');
    expect(analysis.isValidExchange).toBe(true);
    expect(analysis.referenceRatio).toBe('1 USD ≈ 7.2050 CNY');
    expect(analysis.tradingLegs).toHaveLength(2);
  });
});
