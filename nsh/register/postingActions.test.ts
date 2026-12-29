import { describe, expect, test } from 'nsh/test';
import type { TransactionDto } from '../api/types';
import { formatExactDecimal, parseExactDecimal } from '../lib/decimal';
import {
  addCalendarDays,
  addCalendarMonths,
  advanceDateByPayPeriod,
  buildInstallmentBatch,
  draftRefund,
  buildRepeatBatch,
  formatPostingLinkLabel,
  matchUnbilledCounterparty,
  resolvePostingActionLink,
  splitPrincipalExact,
} from './postingActions';

const SAMPLE_TX: TransactionDto = {
  id: 2026120351234829,
  date: '2026-12-03',
  kind: 'standard',
  status: 'cleared',
  project: 'iphone-2026',
  tags: ['device'],
  memo: 'Buy iPhone',
  postings: [
    {
      account: 'Assets:Fixed:iPhone',
      amount: '3000.00',
      currency: 'CNY',
      payee: 'Apple',
      tags: ['hardware'],
      links: [],
      memo: '256G',
      autoTrading: false,
    },
    {
      account: 'Expenses:Accessories',
      amount: '199.00',
      currency: 'CNY',
      payee: 'Apple',
      tags: [],
      links: [],
      memo: 'Case',
      autoTrading: false,
    },
    {
      account: 'Liabilities:CreditCard:CMB:Unbilled',
      amount: '-3199.00',
      currency: 'CNY',
      payee: null,
      tags: [],
      links: [],
      memo: null,
      autoTrading: false,
    },
  ],
};

describe('postingActions pure logic', () => {
  test('splitPrincipalExact puts remainder in period 1 using exact BigInt math', () => {
    const cny3 = splitPrincipalExact(parseExactDecimal('3199.00')!, 3, 'CNY');
    expect(cny3.map((d) => formatExactDecimal(d))).toEqual(['1066.34', '1066.33', '1066.33']);

    const cny12 = splitPrincipalExact(parseExactDecimal('1000.00')!, 12, 'CNY');
    expect(cny12[0] && formatExactDecimal(cny12[0])).toBe('83.37');
    expect(cny12.slice(1).every((d) => formatExactDecimal(d) === '83.33')).toBe(true);

    const jpy3 = splitPrincipalExact(parseExactDecimal('1000')!, 3, 'JPY');
    expect(jpy3.map((d) => formatExactDecimal(d))).toEqual(['334', '333', '333']);
  });

  test('addCalendarMonths handles month-end clamping cleanly', () => {
    expect(addCalendarMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addCalendarMonths('2026-01-31', 2)).toBe('2026-03-31');
    expect(addCalendarMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addCalendarMonths('2026-11-15', 2)).toBe('2027-01-15');
  });

  test('advanceDateByPayPeriod supports weekly, fortnightly (AU), monthly, quarterly, yearly, and custom', () => {
    expect(addCalendarDays('2026-12-01', 14)).toBe('2026-12-15');
    expect(
      advanceDateByPayPeriod(
        '2026-12-01',
        { preset: 'weekly', customEvery: 1, customUnit: 'weeks' },
        2,
      ),
    ).toBe('2026-12-15');
    expect(
      advanceDateByPayPeriod(
        '2026-12-01',
        { preset: 'fortnightly', customEvery: 2, customUnit: 'weeks' },
        1,
      ),
    ).toBe('2026-12-15');
    expect(
      advanceDateByPayPeriod(
        '2026-12-01',
        { preset: 'fortnightly', customEvery: 2, customUnit: 'weeks' },
        3,
      ),
    ).toBe('2027-01-12');
    expect(
      advanceDateByPayPeriod(
        '2026-01-31',
        { preset: 'quarterly', customEvery: 1, customUnit: 'months' },
        1,
      ),
    ).toBe('2026-04-30');
    expect(
      advanceDateByPayPeriod(
        '2026-12-01',
        { preset: 'custom', customEvery: 10, customUnit: 'days' },
        2,
      ),
    ).toBe('2026-12-21');
  });

  test('buildRepeatBatch creates linked recurring batch preserving postings and stripping old rf/inst links', () => {
    const linkedSource: TransactionDto = {
      ...SAMPLE_TX,
      postings: SAMPLE_TX.postings.map((p, idx) =>
        idx === 1 ? { ...p, links: ['rf-2026120351234829'] } : p,
      ),
    };
    const { link, batch } = buildRepeatBatch({
      sourceTx: linkedSource,
      businessPostingIndex: 2,
      status: 'cleared',
      project: 'rent',
      tags: ['recurring'],
      rows: [
        { date: '2026-12-17', memo: 'Buy iPhone' },
        { date: '2026-12-31', memo: 'Buy iPhone' },
      ],
    });
    expect(link).toBe('rep-2026120351234829');
    expect(link).toMatch(/^rep-/);
    expect(formatPostingLinkLabel(link)).toBe('^rep·4829');
    expect(batch.sourceTxUpdate?.postings[2]?.links).toEqual([link]);
    expect(batch.transactions).toHaveLength(2);
    expect(batch.transactions[0]!.date).toBe('2026-12-17');
    expect(batch.transactions[1]!.date).toBe('2026-12-31');
    expect(batch.transactions[0]!.postings[2]!.links).toEqual([link]);
    // Old rf-* link on sibling posting must not be copied into repeated occurrences
    expect(batch.transactions[0]!.postings[1]!.links).toBeUndefined();
  });

  test('matchUnbilledCounterparty maps :Unbilled to :billed case-insensitively', () => {
    const accounts = [
      { name: 'Liabilities:CreditCard:CMB:Unbilled' },
      { name: 'Liabilities:CreditCard:CMB:billed' },
      { name: 'Liabilities:CreditCard:AMEX:Unbilled' },
      { name: 'Liabilities:CreditCard:AMEX:Billed' },
    ];
    expect(matchUnbilledCounterparty('Liabilities:CreditCard:CMB:Unbilled', accounts)).toBe(
      'Liabilities:CreditCard:CMB:billed',
    );
    expect(matchUnbilledCounterparty('Liabilities:CreditCard:AMEX:Unbilled', accounts)).toBe(
      'Liabilities:CreditCard:AMEX:Billed',
    );
    expect(matchUnbilledCounterparty('Assets:Bank:Checking', accounts)).toBeNull();
  });

  test('resolvePostingActionLink reuses own link and disambiguates sibling postings', () => {
    const first = resolvePostingActionLink(SAMPLE_TX, 1, 'rf');
    expect(first).toBe('rf-2026120351234829');
    expect(formatPostingLinkLabel(first)).toBe('^rf·4829');

    const withFirstLinked: TransactionDto = {
      ...SAMPLE_TX,
      postings: SAMPLE_TX.postings.map((p, idx) => (idx === 1 ? { ...p, links: [first] } : p)),
    };
    // Same posting reuses same link for partial refund
    expect(resolvePostingActionLink(withFirstLinked, 1, 'rf')).toBe(first);
    // Sibling posting gets disambiguated suffix
    expect(resolvePostingActionLink(withFirstLinked, 0, 'rf')).toBe('rf-2026120351234829-2');
  });

  test('draftRefund negates target posting, infers counterparty, and leaves linking to the ledger', () => {
    const { link, draft } = draftRefund(SAMPLE_TX, 1, '2026-12-07');
    expect(link).toBe('rf-2026120351234829');
    expect(draft.date).toBe('2026-12-07');
    expect(draft.status).toBe('cleared');
    expect(draft.memo).toBe('Refund: Buy iPhone');
    expect(draft.postings[0]).toMatchObject({
      account: 'Expenses:Accessories',
      amount: '-199.00',
      currency: 'CNY',
      payee: 'Apple',
      links: [],
    });
    expect(draft.postings[1]).toMatchObject({
      account: 'Liabilities:CreditCard:CMB:Unbilled',
      amount: '199.00',
      currency: 'CNY',
    });
    expect(SAMPLE_TX.postings[1]?.links).not.toContain(link);
  });

  test('buildInstallmentBatch creates offset entries with optional interest leg and bidirectional links', () => {
    const { link, batch } = buildInstallmentBatch({
      sourceTx: SAMPLE_TX,
      businessPostingIndex: 2,
      counterpartyAccount: 'Liabilities:CreditCard:CMB:billed',
      interestAccount: 'Expenses:Interest',
      project: null,
      tags: ['installment'],
      rows: [
        { date: '2026-12-15', memo: 'Buy iPhone (1/3)', principal: '1066.34', interest: '10.00' },
        { date: '2027-01-15', memo: 'Buy iPhone (2/3)', principal: '1066.33', interest: '0' },
        { date: '2027-02-15', memo: 'Buy iPhone (3/3)', principal: '1066.33', interest: '10.00' },
      ],
    });

    expect(link).toBe('inst-2026120351234829');
    expect(batch.sourceTxUpdate?.postings[2]?.links).toEqual([link]);
    expect(batch.transactions).toHaveLength(3);

    // Period 1 has interest -> 3 legs summing to 0
    expect(batch.transactions[0]!.status).toBe('cleared');
    expect(batch.transactions[0]!.project).toBeNull();
    expect(batch.transactions[0]!.tags).toEqual(['installment']);
    expect(batch.transactions[0]!.postings).toMatchObject([
      {
        account: 'Liabilities:CreditCard:CMB:Unbilled',
        amount: '1066.34',
        links: [link],
      },
      {
        account: 'Expenses:Interest',
        amount: '10.00',
      },
      {
        account: 'Liabilities:CreditCard:CMB:billed',
        amount: '-1076.34',
      },
    ]);

    // Period 2 has 0 interest -> 2 legs summing to 0
    expect(batch.transactions[1]!.postings).toHaveLength(2);
    expect(batch.transactions[1]!.postings[0]!.amount).toBe('1066.33');
    expect(batch.transactions[1]!.postings[1]!.amount).toBe('-1066.33');
  });

  test('buildInstallmentBatch rejects mismatched manually edited principal sum', () => {
    expect(() =>
      buildInstallmentBatch({
        sourceTx: SAMPLE_TX,
        businessPostingIndex: 2,
        counterpartyAccount: 'Liabilities:CreditCard:CMB:billed',
        interestAccount: '',
        project: null,
        tags: [],
        rows: [
          { date: '2026-12-15', memo: '1/2', principal: '1500.00', interest: '' },
          { date: '2027-01-15', memo: '2/2', principal: '1500.00', interest: '' },
        ],
      }),
    ).toThrow(/does not match posting amount/);
  });
});
