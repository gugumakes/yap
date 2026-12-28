import { computed, signal, Text, View } from 'nsh';
import { Row, Caption, Note } from '../primitives';
import type { ActiveModal } from '../ledgerStore';
import { buildCatalogFuzzyItems } from '../../src/features/entry-form/catalogItems';
import { isValidIsoDate, todayIso } from '../../src/lib/date';
import { isValidCurrencyCode, parseExactDecimal } from '../../src/lib/decimal';
import { suggestAccountCurrency } from '../../src/lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../../src/lib/ledger/links';
import { ledger, t } from '../store';
import { ToolButton, Field, Modal } from '../ui';
import { Amount } from './Entry';
import { Schedule } from './Schedule';
import { Transaction } from './Transaction';
import { formFields, entryForm, DayInput, FormActions, Suggest } from '../controls';

function BalanceAssertion(props: { modal: Extract<ActiveModal, { kind: 'balance' }> }) {
  const { seq, defaultAccount } = props.modal;
  const account = signal(defaultAccount ?? '');
  const date = signal(todayIso());
  const amount = signal('');
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));
  const suggest = (name: string) => suggestAccountCurrency(ledger.catalog.accounts, name);
  const currency = signal(suggest(account())?.currency ?? '');
  const form = entryForm(seq, save);
  const field = formFields('assertion', form.saving);
  let autoFilled = true;
  function choose(name: string, picked = false) {
    account.set(name);
    const suggestion = suggest(name);
    if (suggestion && (autoFilled || !currency().trim() || suggestion.isSingleAllowed || picked)) {
      autoFilled = true;
      currency.set(suggestion.currency);
    }
  }
  function save() {
    const code = currency().trim().toUpperCase();
    if (!isValidIsoDate(date())) throw Error(t('Please enter a valid YYYY-MM-DD date.'));
    if (!account().trim()) throw Error(t('Account is required.'));
    if (!parseExactDecimal(amount().trim())) {
      throw Error(t('Amount must be a valid exact decimal (up to 18 decimal places).'));
    }
    if (!isValidCurrencyCode(code)) {
      throw Error(t('Currency must use uppercase letters [A-Z] only (1–24 chars).'));
    }
    return ledger.saveBalanceAssertion({
      account: account().trim(),
      amount: amount().trim(),
      currency: code,
      date: date(),
    });
  }
  return (
    <Modal
      title={t('End-of-Day Balance Assertion')}
      onClose={form.close}
      footer={<FormActions {...form} action={t('Record Assertion')} />}
    >
      <Note>
        {t(
          'Use the signed balance after all entries on this date. A credit card debt is negative.',
        )}
      </Note>
      <DayInput
        class="self-stretch"
        {...field('date', 'Statement Date (End-of-Day)')}
        model={date}
      />
      <Suggest
        items={catalog().accounts}
        class="self-stretch"
        {...field('account', 'Account')}
        autoFocus
        value={account()}
        placeholder={t('Account...')}
        onChange={choose}
        onPick={(v) => choose(v, true)}
      />
      <View class="flex-row items-end gap-3">
        <Field
          class="flex-1"
          {...field('amount', 'Expected Exact Balance (Raw Sign)')}
          placeholder="0.00"
          inputClass="tabular-nums text-right font-bold"
          model={amount}
        />
        <Suggest
          items={catalog().currencies}
          class="w-28"
          {...field('currency', 'Currency')}
          value={currency()}
          placeholder={ledger.summary?.displayCurrency}
          onChange={(v) => {
            currency.set(v.toUpperCase());
            autoFilled = false;
          }}
        />
      </View>
    </Modal>
  );
}

const postingActions = [
  { id: 'refund', label: 'Refund', open: 'openRefundTransaction' },
  { id: 'installment', label: 'Installment', open: 'openInstallmentPlan' },
  { id: 'repeat', label: 'Repeat', open: 'openRepeatTransaction' },
] as const;

function PostingActions(props: { modal: Extract<ActiveModal, { kind: 'posting-actions' }> }) {
  const { transaction: tx, seq } = props.modal;
  const postings = getBusinessPostings(tx);
  return (
    <Modal title={t('Posting Actions')} width={620} onClose={() => ledger.closeModal(seq)}>
      <View class="gap-1" testID="posting-actions-modal">
        <Caption class="tabular-nums">{tx.date}</Caption>
        <Text class="text-[17px] font-display text-ink">{tx.memo || t('Journal Entry')}</Text>
      </View>
      <Each of={postings} key="index">
        {(p, index) => (
          <View class="gap-[3px] border-t border-dashed border-line pt-[6px]">
            <Row class="flex-wrap gap-[6px]">
              <Text class="min-w-[110px] flex-1 text-[13px] font-bold text-ink">{p().account}</Text>
              <Amount posting={p()} />
              <View class="flex-row flex-wrap gap-[3px]">
                <Each of={postingActions}>
                  {(action) => (
                    <ToolButton
                      label={t(action().label)}
                      testID={'posting-' + action().id + '-btn-' + index()}
                      disabled={ledger.isMutationsLocked}
                      onPress={() => ledger[action().open](tx, index())}
                    />
                  )}
                </Each>
              </View>
            </Row>
            <Note when={p().payee || p().memo || p().tags.length || p().links?.length}>
              {[
                p().payee,
                p().memo,
                ...p().tags.map((tag) => '#' + tag),
                ...(p().links ?? []).map(formatPostingLinkLabel),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Note>
          </View>
        )}
      </Each>
    </Modal>
  );
}

// Each modal sequence owns its own draft. Secondary dialogs, e.g. the command
// palette or discard prompt, leave that sequence mounted and preserve edits.
export function EntryDialogs() {
  return (
    <Each
      of={ledger.activeModal.kind === 'none' ? [] : [ledger.activeModal]}
      key={(modal) => modal.seq}
    >
      {(item) => {
        const modal = item();
        switch (modal.kind) {
          case 'transaction':
            return <Transaction modal={modal} />;
          case 'balance':
            return <BalanceAssertion modal={modal} />;
          case 'posting-actions':
            return <PostingActions modal={modal} />;
          case 'repeat':
          case 'installment':
            return <Schedule modal={modal} />;
        }
      }}
    </Each>
  );
}
