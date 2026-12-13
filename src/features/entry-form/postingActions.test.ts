import { afterEach, describe, expect, test } from 'bun:test';
import { flushSync, mount, tick, unmount } from 'svelte';
import { DemoLedgerBackend } from '../../api/mockBackend';
import { EMPTY_REGISTER_FILTER, type TransactionDto } from '../../api/types';
import { formatExactDecimal, parseExactDecimal } from '../../lib/decimal';
import { ledger } from '../../state/ledger.svelte';
import InstallmentPlanModal from './InstallmentPlanModal.svelte';
import PostingActionsModal from './PostingActionsModal.svelte';
import RepeatTransactionModal from './RepeatTransactionModal.svelte';
import {
  addCalendarDays,
  addCalendarMonths,
  advanceDateByPayPeriod,
  buildInstallmentBatch,
  buildRefundDraft,
  buildRepeatBatch,
  classifyPostingLink,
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
    expect(classifyPostingLink(link)).toBe('rep');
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

  test('buildRefundDraft negates target posting, infers counterparty, and links source tx', () => {
    const { link, sourceTxUpdate, draft } = buildRefundDraft(SAMPLE_TX, 1, '2026-12-07');
    expect(link).toBe('rf-2026120351234829');
    expect(draft.date).toBe('2026-12-07');
    expect(draft.status).toBe('cleared');
    expect(draft.memo).toBe('Refund: Buy iPhone');
    expect(draft.postings[0]).toMatchObject({
      account: 'Expenses:Accessories',
      amount: '-199.00',
      currency: 'CNY',
      payee: 'Apple',
      links: [link],
    });
    expect(draft.postings[1]).toMatchObject({
      account: 'Liabilities:CreditCard:CMB:Unbilled',
      amount: '199.00',
      currency: 'CNY',
    });
    expect(sourceTxUpdate?.id).toBe(SAMPLE_TX.id);
    expect(sourceTxUpdate?.postings[1]?.links).toEqual([link]);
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
    expect(batch.transactions[0]!.postings).toEqual([
      expect.objectContaining({
        account: 'Liabilities:CreditCard:CMB:Unbilled',
        amount: '1066.34',
        links: [link],
      }),
      expect.objectContaining({
        account: 'Expenses:Interest',
        amount: '10.00',
      }),
      expect.objectContaining({
        account: 'Liabilities:CreditCard:CMB:billed',
        amount: '-1076.34',
      }),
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

  test('DemoLedgerBackend createTransactionsBatch links source tx, filters by link, and undoes atomically', async () => {
    const api = new DemoLedgerBackend();
    const initial = await api.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 5,
      sortDirection: 'desc',
    });
    const srcTx = initial.rows.find((r) => r.kind === 'transaction')?.transaction;
    if (!srcTx) throw new Error('Expected a transaction in the demo register');

    const { link, sourceTxUpdate, draft } = buildRefundDraft(srcTx, 0, '2026-12-07');
    const batchRes = await api.createTransactionsBatch(
      {
        sourceTxUpdate,
        transactions: [
          {
            id: null,
            date: draft.date,
            kind: draft.kind,
            status: draft.status,
            project: draft.project,
            tags: draft.tags,
            memo: draft.memo,
            postings: draft.postings.map((p) => ({
              account: p.account,
              amount: p.amount,
              currency: p.currency,
              payee: p.payee,
              tags: p.tags,
              links: p.links,
              memo: p.memo,
            })),
          },
        ],
        description: 'Refund test',
      },
      (await api.getWorkspaceSummary()).snapshotVersion,
    );
    expect(batchRes.entityIds).toHaveLength(1);
    expect(batchRes.updatedSourceId).toBe(srcTx.id);

    const linkedGroup = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER, link },
      offset: 0,
      limit: 20,
      sortDirection: 'desc',
    });
    expect(linkedGroup.totalCount).toBe(2);

    // Single undo removes both the new refund tx and the link on source tx
    const undone = await api.undoLastAction();
    expect(undone.applied).toBe(true);
    const afterUndo = await api.queryRegister({
      filter: { ...EMPTY_REGISTER_FILTER, link },
      offset: 0,
      limit: 20,
      sortDirection: 'desc',
    });
    expect(afterUndo.totalCount).toBe(0);
  });
});

const mounted: Record<string, unknown>[] = [];

afterEach(async () => {
  for (const inst of mounted.splice(0)) {
    try {
      await unmount(inst);
    } catch {
      // ignore
    }
  }
  ledger.closeModal();
  document.body.innerHTML = '';
});

describe('Mounted PostingActionsModal & InstallmentPlanModal', () => {
  test('PostingActionsModal renders all postings without checkboxes and dispatches Refund / Installment', async () => {
    await ledger.init();
    const target = document.createElement('div');
    document.body.appendChild(target);
    const inst = mount(PostingActionsModal, { target, props: { transaction: SAMPLE_TX } });
    mounted.push(inst);
    flushSync();

    // Zero checkboxes, 3 posting rows with Refund + Installment buttons
    expect(target.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(target.querySelectorAll('[data-testid^="posting-action-row-"]').length).toBe(3);

    const refundBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="posting-refund-btn-1"]',
    )!;
    refundBtn.click();
    flushSync();
    expect(ledger.activeModal.kind).toBe('transaction');
    if (ledger.activeModal.kind === 'transaction') {
      expect(ledger.activeModal.mode).toBe('refund');
      expect(ledger.activeModal.refundLink).toBe('rf-2026120351234829');
    }
  });

  test('InstallmentPlanModal requires integer periods, computes remainder in period 1, and lets user edit principal & interest', async () => {
    await ledger.init();
    const target = document.createElement('div');
    document.body.appendChild(target);
    const inst = mount(InstallmentPlanModal, {
      target,
      props: { transaction: SAMPLE_TX, postingIndex: 2 },
    });
    mounted.push(inst);
    flushSync();

    const submitBtn = target.querySelector<HTMLButtonElement>(
      '[data-testid="installment-submit-btn"]',
    )!;
    expect(submitBtn.disabled).toBe(true);

    const periodsInput = target.querySelector<HTMLInputElement>(
      '[data-testid="installment-periods-input"]',
    )!;
    periodsInput.value = '3';
    periodsInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();

    expect(target.querySelectorAll('[data-testid^="installment-row-"]').length).toBe(3);
    const p0 = target.querySelector<HTMLInputElement>('[data-testid="installment-principal-0"]')!;
    const p1 = target.querySelector<HTMLInputElement>('[data-testid="installment-principal-1"]')!;
    expect(p0.value).toBe('1066.34');
    expect(p1.value).toBe('1066.33');
    expect(submitBtn.disabled).toBe(false);

    // Editing principal off-balance disables submit until rebalanced
    p0.value = '1000.00';
    p0.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(submitBtn.disabled).toBe(true);
    expect(
      target.querySelector('[data-testid="installment-balance-status"]')?.textContent,
    ).toContain('66.34');

    // Switching Pay Period to Fortnightly recalculates dates every 14 days
    const periodSel = target.querySelector<HTMLSelectElement>(
      '[data-testid="installment-pay-period"]',
    )!;
    periodSel.value = 'fortnightly';
    periodSel.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await tick();
    const dateInputs = [
      ...target.querySelectorAll<HTMLInputElement>('input[aria-label^="Date period"]'),
    ];
    expect(dateInputs.map((i) => i.value)).toEqual(['2026-12-03', '2026-12-17', '2026-12-31']);
  });

  test('PostingActionsModal opens RepeatTransactionModal and creates fortnightly batch via create_transactions_batch', async () => {
    await ledger.init();
    ledger.setRegisterViewPref('days');
    await ledger.navigate('transactions');
    // A balance assertion can be the first row. Repeat must update a persisted source.
    const page = await ledger.api.queryRegister({
      filter: EMPTY_REGISTER_FILTER,
      offset: 0,
      limit: 10,
      sortDirection: 'desc',
    });
    const liveTx = page.rows.find((row) => row.kind === 'transaction')?.transaction;
    if (!liveTx) throw Error('Expected a transaction in the demo register');

    // 1. Open PostingActionsModal and click Repeat button
    const paTarget = document.createElement('div');
    document.body.appendChild(paTarget);
    const paInst = mount(PostingActionsModal, { target: paTarget, props: { transaction: liveTx } });
    mounted.push(paInst);
    flushSync();

    const repeatBtn = paTarget.querySelector<HTMLButtonElement>(
      '[data-testid="posting-repeat-btn-1"]',
    )!;
    repeatBtn.click();
    flushSync();
    expect(ledger.activeModal.kind).toBe('repeat');
    if (ledger.activeModal.kind === 'repeat') {
      expect(ledger.activeModal.postingIndex).toBe(1);
    }

    // 2. Mount RepeatTransactionModal, switch to Fortnightly, set count=3, verify dates & submit
    const repTarget = document.createElement('div');
    document.body.appendChild(repTarget);
    const repInst = mount(RepeatTransactionModal, {
      target: repTarget,
      props: { transaction: liveTx, postingIndex: 1 },
    });
    mounted.push(repInst);
    flushSync();

    const periodSel = repTarget.querySelector<HTMLSelectElement>(
      '[data-testid="repeat-pay-period"]',
    )!;
    periodSel.value = 'fortnightly';
    periodSel.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await tick();

    const countEl = repTarget.querySelector<HTMLInputElement>(
      '[data-testid="repeat-count-input"]',
    )!;
    countEl.value = '3';
    countEl.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await tick();

    const d0 = repTarget.querySelector<HTMLInputElement>('[data-testid="repeat-date-0"]')!.value;
    const d1 = repTarget.querySelector<HTMLInputElement>('[data-testid="repeat-date-1"]')!.value;
    const d2 = repTarget.querySelector<HTMLInputElement>('[data-testid="repeat-date-2"]')!.value;
    expect(d0).toBe(addCalendarDays(liveTx.date, 14));
    expect(d1).toBe(addCalendarDays(liveTx.date, 28));
    expect(d2).toBe(addCalendarDays(liveTx.date, 42));

    const countBefore = ledger.summary?.txCount ?? 0;
    const submitBtn = repTarget.querySelector<HTMLButtonElement>(
      '[data-testid="repeat-submit-btn"]',
    )!;
    submitBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    expect(ledger.summary?.txCount).toBe(countBefore + 3);
    // Single Undo reverts all 3 repeated transactions and unlinks source
    await ledger.undo();
    expect(ledger.summary?.txCount).toBe(countBefore);
  });
});
