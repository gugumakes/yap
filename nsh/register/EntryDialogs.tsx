import { computed, signal, Text, View } from 'nsh';
import type { ActiveModal } from '../ledgerStore';
import { buildCatalogFuzzyItems } from '../features/entry-form/catalogItems';
import { isValidIsoDate, todayIso } from '../lib/date';
import { isValidCurrencyCode, parseExactDecimal } from '../lib/decimal';
import { suggestAccountCurrency } from '../lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { Button, Field, Modal } from '../ui';
import { Amount } from './Entry';
import { Schedule } from './Schedule';
import { Transaction } from './Transaction';
import { bindSubmit, blocked, DayInput, FormActions, saveWithFeedback, Suggest } from '../controls';

function BalanceAssertion(props: { modal: Extract<ActiveModal, { kind: 'balance' }> }) {
  const { seq, defaultAccount } = props.modal;
  const account = signal(defaultAccount ?? '');
  const date = signal(todayIso());
  const amount = signal('');
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));
  const suggest = (name: string) => suggestAccountCurrency(ledger.catalog.accounts, name);
  const currency = signal(suggest(account())?.currency ?? '');
  const error = signal('');
  const saving = signal(false);
  let autoFilled = true;
  function close() {
    if (!saving() && !blocked()) ledger.closeModal(seq);
  }
  function choose(name: string, picked = false) {
    account.set(name);
    const suggestion = suggest(name);
    if (suggestion && (autoFilled || !currency().trim() || suggestion.isSingleAllowed || picked)) {
      autoFilled = true;
      currency.set(suggestion.currency);
    }
  }
  async function submit() {
    if (saving() || ledger.isMutationsLocked || ledger.busy || blocked()) return;
    error.set('');
    const code = currency().trim().toUpperCase();
    if (!isValidIsoDate(date())) return error.set(t('Please enter a valid YYYY-MM-DD date.'));
    if (!account().trim()) return error.set(t('Account is required.'));
    if (!parseExactDecimal(amount().trim())) {
      return error.set(t('Amount must be a valid exact decimal (up to 18 decimal places).'));
    }
    if (!isValidCurrencyCode(code)) {
      return error.set(t('Currency must use uppercase letters [A-Z] only (1–24 chars).'));
    }
    saving.set(true);
    try {
      const ok = await saveWithFeedback(
        () =>
          ledger.saveBalanceAssertion({
            account: account().trim(),
            amount: amount().trim(),
            currency: code,
            date: date(),
          }),
        error.set,
      );
      if (ok) ledger.closeModal(seq);
    } finally {
      saving.set(false);
    }
  }
  bindSubmit(submit);
  return (
    <Modal
      title={t('End-of-Day Balance Assertion')}
      onClose={close}
      footer={
        <FormActions
          action={t('Record Assertion')}
          submitting={saving()}
          error={error()}
          submit={submit}
          close={close}
        />
      }
    >
      <Text class="text-sm text-muted">
        {t(
          'Use the signed balance after all entries on this date. A credit card debt is negative.',
        )}
      </Text>
      <DayInput
        class="self-stretch"
        label={t('Statement Date (End-of-Day)')}
        accessibilityLabel={t('Statement Date (End-of-Day)')}
        testID="assertion-date"
        value={date()}
        onChange={date.set}
        disabled={saving()}
      />
      <Suggest
        items={catalog().accounts}
        class="self-stretch"
        label={t('Account')}
        accessibilityLabel={t('Account')}
        testID="assertion-account"
        autoFocus
        value={account()}
        disabled={saving()}
        placeholder={t('Account...')}
        onChange={choose}
        onPick={(v) => choose(v, true)}
      />
      <View class="flex-row items-end gap-3">
        <Field
          class="flex-1"
          label={t('Expected Exact Balance (Raw Sign)')}
          placeholder="0.00"
          testID="assertion-amount"
          inputClass="tabular-nums text-right font-bold"
          value={amount()}
          onChange={amount.set}
          disabled={saving()}
        />
        <Suggest
          items={catalog().currencies}
          class="w-28"
          label={t('Currency')}
          accessibilityLabel={t('Currency')}
          testID="assertion-currency"
          value={currency()}
          placeholder={ledger.summary?.displayCurrency}
          disabled={saving()}
          onChange={(v) => {
            currency.set(v.toUpperCase());
            autoFilled = false;
          }}
        />
      </View>
    </Modal>
  );
}

function PostingActions(props: { modal: Extract<ActiveModal, { kind: 'posting-actions' }> }) {
  const { transaction: tx, seq } = props.modal;
  const postings = getBusinessPostings(tx);
  return (
    <Modal title={t('Posting Actions')} width={620} onClose={() => ledger.closeModal(seq)}>
      <View class="gap-1" testID="posting-actions-modal">
        <Text class="text-xs tabular-nums text-muted">{tx.date}</Text>
        <Text class="text-[17px] font-display text-ink">{tx.memo || t('Journal Entry')}</Text>
      </View>
      <Each of={postings} key="index">
        {(p, index) => (
          <View class="gap-[3px] border-t border-dashed border-line pt-[6px]">
            <View class="flex-row flex-wrap items-center gap-[6px]">
              <Text class="min-w-[110px] flex-1 text-[13px] font-bold text-ink">{p().account}</Text>
              <Amount posting={p()} />
              <View class="flex-row flex-wrap gap-[3px]">
                <Button
                  small
                  label={t('Refund')}
                  testID={'posting-refund-btn-' + index()}
                  disabled={ledger.isMutationsLocked}
                  onPress={() => ledger.openRefundTransaction(tx, index())}
                />
                <Button
                  small
                  label={t('Installment')}
                  testID={'posting-installment-btn-' + index()}
                  disabled={ledger.isMutationsLocked}
                  onPress={() => ledger.openInstallmentPlan(tx, index())}
                />
                <Button
                  small
                  label={t('Repeat')}
                  testID={'posting-repeat-btn-' + index()}
                  disabled={ledger.isMutationsLocked}
                  onPress={() => ledger.openRepeatTransaction(tx, index())}
                />
              </View>
            </View>
            <If when={p().payee || p().memo || p().tags.length || p().links?.length}>
              <Text class="text-sm text-muted">
                {[
                  p().payee,
                  p().memo,
                  ...p().tags.map((tag) => '#' + tag),
                  ...(p().links ?? []).map(formatPostingLinkLabel),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </If>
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
