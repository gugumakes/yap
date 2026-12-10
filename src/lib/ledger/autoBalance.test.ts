import { describe, expect, test } from 'bun:test';
import {
  buildAutoBalanceRequest,
  evaluateAutoBalanceDraft,
  findFirstEmptyPostingField,
  findFirstEmptyPostingTarget,
  isPostingRowEmpty,
  type DraftPostingLike,
} from './autoBalance';

function row(partial: Partial<DraftPostingLike> = {}): DraftPostingLike {
  return {
    account: '',
    amount: '',
    currency: 'CNY',
    payee: '',
    tagsInput: '',
    memo: '',
    ...partial,
  };
}

describe('TransactionForm autoBalance & empty-row helpers (P1.2, P1.3, P2.3, Issue #7)', () => {
  test('P1.2: pressing "=" on 2nd row with -100 USD and 720.50 CNY preserves both legs and switches to exchange', () => {
    const rows: DraftPostingLike[] = [
      row({ account: 'Assets:Bank:USD', amount: '-100.00', currency: 'USD', payee: 'Wise' }),
      row({ account: 'Assets:Bank:CMB', amount: '720.50', currency: 'CNY', payee: 'Wise' }),
    ];

    const outcome = evaluateAutoBalanceDraft(buildAutoBalanceRequest(rows, 1, 'standard'));
    expect(outcome).toEqual({ kind: 'switch-exchange' });
    // Ensure neither leg was mutated
    expect(rows[0]!.amount).toBe('-100.00');
    expect(rows[0]!.currency).toBe('USD');
    expect(rows[1]!.amount).toBe('720.50');
    expect(rows[1]!.currency).toBe('CNY');
  });

  test('single-currency auto-balance fills exact BigInt remainder with zero rounding', () => {
    const rows: DraftPostingLike[] = [
      row({ account: 'Assets:Bank:CMB', amount: '-120.50', currency: 'CNY' }),
      row({ account: 'Expenses:Home:Supplies', amount: '40.00', currency: 'CNY' }),
      row({ account: 'Expenses:Food:Groceries', amount: '', currency: 'CNY' }),
    ];

    const outcome = evaluateAutoBalanceDraft(buildAutoBalanceRequest(rows, 2, 'standard'));
    expect(outcome).toEqual({ kind: 'filled', currency: 'CNY', amount: '80.50' });
  });

  test('Issue #7: auto-balance evaluates +/- expressions and handles empty currencies cleanly', () => {
    const exprRows: DraftPostingLike[] = [
      row({ account: 'Expenses:Food:Groceries', amount: '22.3 + 22.4', currency: 'AUD' }),
      row({ account: 'Expenses:Food:Dining', amount: '10 - 2.5', currency: 'AUD' }),
      row({ account: 'Assets:Bank:CMB', amount: '', currency: '' }),
    ];
    expect(evaluateAutoBalanceDraft(buildAutoBalanceRequest(exprRows, 2, 'standard'))).toEqual({
      kind: 'filled',
      currency: 'AUD',
      amount: '-52.2',
    });

    // Empty currencies on all rows preserves empty currency instead of injecting wrong default
    const emptyCcyRows: DraftPostingLike[] = [
      row({ account: '', amount: '-20.5 - 4.5', currency: '' }),
      row({ account: '', amount: '', currency: '' }),
    ];
    expect(evaluateAutoBalanceDraft(buildAutoBalanceRequest(emptyCcyRows, 1, 'standard'))).toEqual({
      kind: 'filled',
      currency: '',
      amount: '25.0',
    });

    // Mixed empty currency + populated currency returns structured error
    const mixedEmptyRows: DraftPostingLike[] = [
      row({ account: '', amount: '10', currency: 'AUD' }),
      row({ account: '', amount: '5', currency: '' }),
      row({ account: '', amount: '', currency: '' }),
    ];
    const mixedRes = evaluateAutoBalanceDraft(
      buildAutoBalanceRequest(mixedEmptyRows, 2, 'standard'),
    );
    expect(mixedRes.kind).toBe('error');
  });

  test('P1.3: surfaces i128 overflow cleanly instead of silently succeeding', () => {
    const i128Min = (-(1n << 127n)).toString();
    const rows: DraftPostingLike[] = [
      row({ account: 'Assets:Bank:CMB', amount: i128Min, currency: 'CNY' }),
      row({ account: 'Expenses:Food:Dining', amount: '', currency: 'CNY' }),
    ];

    const outcome = evaluateAutoBalanceDraft(buildAutoBalanceRequest(rows, 1, 'standard'));
    expect(outcome.kind).toBe('error');
    if (outcome.kind === 'error') {
      expect(outcome.message).toMatch(/ArithmeticOverflow/i);
    }
  });

  test('P2.3: consistent empty-row predicate treats payee/tag/memo-only rows as non-empty', () => {
    expect(isPostingRowEmpty(row())).toBe(true);
    expect(isPostingRowEmpty(row({ currency: 'USD' }))).toBe(true);
    expect(isPostingRowEmpty(row({ payee: 'Costco' }))).toBe(false);
    expect(isPostingRowEmpty(row({ tagsInput: 'materials' }))).toBe(false);
    expect(isPostingRowEmpty(row({ memo: 'note' }))).toBe(false);
  });

  test('Issue #5: findFirstEmptyPostingField selects first empty field in left-to-right order with account fallback', () => {
    expect(findFirstEmptyPostingField(row())).toBe('account');
    expect(findFirstEmptyPostingField(row({ account: 'Assets:Bank:CMB' }))).toBe('amount');
    expect(
      findFirstEmptyPostingField(
        row({ account: 'Assets:Bank:CMB', amount: '-50', currency: '   ' }),
      ),
    ).toBe('currency');
    expect(
      findFirstEmptyPostingField(
        row({ account: 'Assets:Bank:CMB', amount: '-50', currency: 'CNY' }),
      ),
    ).toBe('payee');
    expect(
      findFirstEmptyPostingField(
        row({ account: 'Assets:Bank:CMB', amount: '-50', currency: 'CNY', payee: 'Coffee Shop' }),
      ),
    ).toBe('tagsInput');
    expect(
      findFirstEmptyPostingField(
        row({
          account: 'Assets:Bank:CMB',
          amount: '-50',
          currency: 'CNY',
          payee: 'Coffee Shop',
          tagsInput: 'daily',
        }),
      ),
    ).toBe('memo');
    expect(
      findFirstEmptyPostingField(
        row({
          account: 'Assets:Bank:CMB',
          amount: '-50',
          currency: 'CNY',
          payee: 'Coffee Shop',
          tagsInput: 'daily',
          memo: 'latte',
        }),
      ),
    ).toBe('account');
  });

  test('Issue #5: findFirstEmptyPostingTarget scans rows top-to-bottom and falls back to row 0 account', () => {
    expect(findFirstEmptyPostingTarget([])).toBeNull();
    expect(findFirstEmptyPostingTarget([row(), row()])).toEqual({ rowIndex: 0, field: 'account' });
    expect(findFirstEmptyPostingTarget([row({ account: 'Assets:Bank:CMB' }), row()])).toEqual({
      rowIndex: 0,
      field: 'amount',
    });
    expect(
      findFirstEmptyPostingTarget([
        row({
          account: 'Assets:Bank:CMB',
          amount: '-50',
          currency: 'CNY',
          payee: 'Coffee Shop',
          tagsInput: 'daily',
          memo: 'latte',
        }),
        row({ account: 'Expenses:Food:Dining' }),
      ]),
    ).toEqual({ rowIndex: 1, field: 'amount' });
    expect(
      findFirstEmptyPostingTarget([
        row({
          account: 'Assets:Bank:CMB',
          amount: '-50',
          currency: 'CNY',
          payee: 'Coffee Shop',
          tagsInput: 'daily',
          memo: 'latte',
        }),
        row({
          account: 'Expenses:Food:Dining',
          amount: '50',
          currency: 'CNY',
          payee: 'Coffee Shop',
          tagsInput: 'daily',
          memo: 'latte',
        }),
      ]),
    ).toEqual({ rowIndex: 0, field: 'account' });
  });
});
