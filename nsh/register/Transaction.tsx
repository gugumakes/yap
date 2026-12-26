import {
  batch,
  cleanup,
  computed,
  effect,
  keymap,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type InputRef,
} from 'nsh';
import { Input } from 'nsh/base';
import type { TxKind, TxStatus, UpsertTransactionInput } from '../../src/api/types';
import type { ActiveModal } from '../../src/state/ledger.svelte';
import {
  buildCatalogFuzzyItems,
  type CatalogFuzzyItems,
} from '../../src/features/entry-form/catalogItems';
import {
  analyzeTransactionDraft,
  buildTransactionPostings,
  createEmptyDraftPosting,
  parseCsvTags,
  type DraftPosting,
} from '../../src/features/entry-form/txFormModel';
import { isValidIsoDate, todayIso } from '../../src/lib/date';
import { formatExactDecimal } from '../../src/lib/decimal';
import {
  buildAutoBalanceRequest,
  findFirstEmptyPostingTarget,
  isPostingRowEmpty,
  type PostingFieldKey,
} from '../../src/lib/ledger/autoBalance';
import { suggestAccountCurrency } from '../../src/lib/ledger/currency';
import { formatPostingLinkLabel, getBusinessPostings } from '../../src/lib/ledger/links';
import { ledger, t } from '../store';
import { Button, Field, Modal, Section } from '../ui';
import {
  bindSubmit,
  blocked,
  Choice,
  DayInput,
  FormActions,
  saveWithFeedback,
  Suggest,
  type FocusTarget,
} from '../controls';

type TransactionModal = Extract<ActiveModal, { kind: 'transaction' }>;

function initialRows(seed: TransactionModal): DraftPosting[] {
  const business = seed.initial ? getBusinessPostings(seed.initial) : [];
  if (business.length >= 2) {
    return business.map((posting, index) =>
      createEmptyDraftPosting(index, {
        account: posting.account,
        amount: posting.amount,
        currency: posting.currency,
        payee: posting.payee ?? '',
        tagsInput: posting.tags.join(', '),
        links: seed.mode === 'duplicate' ? [] : [...(posting.links ?? [])],
        memo: posting.memo ?? '',
      }),
    );
  }
  const account = seed.initialAccount ?? '';
  const currency = suggestAccountCurrency(ledger.catalog.accounts, account)?.currency ?? '';
  return [
    createEmptyDraftPosting(0, { account, currency, currencyAutoFilled: !!currency }),
    createEmptyDraftPosting(1),
  ];
}

const narrow = () => windowSize().width < 650;

function PostingEditor(props: {
  item: DraftPosting;
  number: number;
  balanceOnTab: boolean;
  canRemove: boolean;
  disabled: boolean;
  catalog: CatalogFuzzyItems;
  preview?: string;
  autoFocus?: 'account' | 'amount';
  change: (patch: Partial<DraftPosting>) => void;
  onFocus: () => void;
  onRef: (field: PostingFieldKey, target: FocusTarget) => void;
  focusAdjacent: (delta: number, field: PostingFieldKey) => void;
  duplicate: () => void;
  remove: () => void;
  balance: () => void;
}) {
  const details = signal(
    Boolean(props.item.memo || props.item.payee || props.item.tagsInput || props.item.links.length),
  );
  const editingAmount = signal(false);
  const id = (field: string) => 'posting-' + props.number + '-' + field;
  function accountChange(account: string) {
    const currency =
      !props.item.currency.trim() &&
      suggestAccountCurrency(ledger.catalog.accounts, account)?.currency;
    props.change(currency ? { account, currency, currencyAutoFilled: true } : { account });
  }

  effect(() => {
    if (!editingAmount() || blocked() || props.disabled) return;
    const keys: Record<string, () => void> = {
      plus: () => props.balance(),
      up: () => props.focusAdjacent(-1, 'amount'),
      down: () => props.focusAdjacent(1, 'amount'),
    };
    if (props.balanceOnTab) keys.tab = () => props.balance();
    return keymap.bind(keys, { when: 'always', forFocus: true });
  });

  return (
    <View
      class={`rounded-xl border border-line bg-canvas focus-within:border-accent ${narrow() ? 'gap-1.5 p-2.5' : 'gap-2 p-3'}`}
      onFocusIn={() => props.onFocus()}
      testID={'posting-' + props.number}
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-semibold text-muted">{t('Posting {0}', props.number)}</Text>
        <View class="flex-row items-center gap-1">
          <Button
            label={t('Details')}
            tone={details() ? 'selected' : 'ghost'}
            icon={details() ? 'chevron-up' : 'chevron-down'}
            small
            testID={id('details')}
            onPress={() => details.update((v) => !v)}
          />
          <Button
            label=""
            icon="copy"
            small
            tone="ghost"
            accessibilityLabel={t('Duplicate row {0}', props.number)}
            disabled={props.disabled}
            testID={id('duplicate')}
            onPress={() => props.duplicate()}
          />
          <Button
            label=""
            icon="trash-2"
            small
            tone="ghost"
            accessibilityLabel={t('Remove row {0}', props.number)}
            disabled={props.disabled || !props.canRemove}
            testID={id('remove')}
            onPress={() => props.remove()}
          />
        </View>
      </View>
      <View class={narrow() ? 'gap-1.5' : 'flex-row items-center gap-2'}>
        <Suggest
          items={props.catalog.accounts}
          autoFocus={props.autoFocus === 'account'}
          class={narrow() ? 'self-stretch' : 'flex-1'}
          placeholder={t('Account...')}
          accessibilityLabel={t('Posting {0} account', props.number)}
          testID={id('account')}
          disabled={props.disabled}
          value={props.item.account}
          onChange={accountChange}
          onRef={(node) => props.onRef('account', node)}
        />
        <View class="flex-row items-center gap-2" style={{ width: narrow() ? '100%' : 284 }}>
          <Input
            ref={(node: InputRef) => props.onRef('amount', node)}
            class="h-9 min-w-0 flex-1 rounded-lg border border-line bg-paper px-2.5 text-right text-sm tabular-nums text-ink placeholder:text-muted focus:border-accent"
            placeholder="0.00"
            testID={id('amount')}
            accessibilityLabel={t('Posting {0} amount', props.number)}
            autoFocus={props.autoFocus === 'amount'}
            selectTextOnFocus
            keyboardType="numbers-and-punctuation"
            autoCorrect={false}
            readonly={props.disabled}
            value={props.item.amount}
            onChange={({ value }) =>
              value.endsWith('=') ? props.balance() : props.change({ amount: value })
            }
            onFocus={() => editingAmount.set(true)}
            onBlur={() => editingAmount.set(false)}
          />
          <Suggest
            items={props.catalog.currencies}
            class="w-24"
            placeholder={t('Currency')}
            accessibilityLabel={t('Posting {0} currency', props.number)}
            testID={id('currency')}
            value={props.item.currency}
            disabled={props.disabled}
            onRef={(node) => props.onRef('currency', node)}
            onChange={(currency) =>
              props.change({ currency: currency.toUpperCase(), currencyAutoFilled: false })
            }
          />
          <Button
            label=""
            icon="equal"
            accessibilityLabel={t('Auto-balance this row (=)')}
            disabled={props.disabled}
            onPress={() => props.balance()}
            testID={id('balance')}
          />
        </View>
      </View>
      <If when={props.preview}>
        <Text class="text-right text-xs tabular-nums text-accent">
          = {props.preview} {props.item.currency}
        </Text>
      </If>
      <If when={details()}>
        <View class={narrow() ? 'gap-1.5' : 'flex-row items-center gap-2'}>
          <View class={narrow() ? 'flex-row gap-2' : 'flex-1 flex-row gap-2'}>
            <Suggest
              items={props.catalog.payees}
              value={props.item.payee}
              placeholder={t('Payee')}
              accessibilityLabel={t('Posting {0} payee', props.number)}
              testID={id('payee')}
              disabled={props.disabled}
              onRef={(node) => props.onRef('payee', node)}
              onChange={(payee) => props.change({ payee })}
            />
            <Suggest
              tags
              items={props.catalog.tags}
              value={props.item.tagsInput}
              placeholder={t('Tags')}
              accessibilityLabel={t('Posting {0} tags', props.number)}
              testID={id('tags')}
              disabled={props.disabled}
              onRef={(node) => props.onRef('tagsInput', node)}
              onChange={(tagsInput) => props.change({ tagsInput })}
            />
          </View>
          <Input
            ref={(node: InputRef) => props.onRef('memo', node)}
            class={`h-9 rounded-lg border border-line bg-paper px-2.5 text-sm text-ink focus:border-accent placeholder:text-muted ${narrow() ? 'self-stretch' : 'w-52'}`}
            value={props.item.memo}
            placeholder={t('Posting memo...')}
            accessibilityLabel={t('Posting {0} memo', props.number)}
            testID={id('memo')}
            readonly={props.disabled}
            onChange={({ value }) => props.change({ memo: value })}
          />
        </View>
        <If when={props.item.links.length}>
          <Text class="text-xs text-accent">
            {props.item.links.map(formatPostingLinkLabel).join(' · ')}
          </Text>
        </If>
      </If>
    </View>
  );
}

export function Transaction(props: { modal: TransactionModal }) {
  const seed = props.modal;
  const mode = signal(seed.mode);
  const date = signal(
    seed.mode === 'edit' && seed.initial ? seed.initial.date : seed.initialDate || todayIso(),
  );
  const kind = signal<TxKind>(seed.initial?.kind ?? 'standard');
  const status = signal<TxStatus>(seed.initial?.status ?? 'cleared');
  const project = signal(seed.initial?.project ?? '');
  const tags = signal(seed.initial?.tags.join(', ') ?? '');
  const memo = signal(seed.initial?.memo ?? '');
  const rows = signal(initialRows(seed));
  const formError = signal('');
  const saving = signal(false);
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));
  const analysis = computed(() => analyzeTransactionDraft(rows(), kind()));
  // Unpriced rows are excluded from the currency sums. Keep a zero sum
  // from masking a posting that still needs a currency.
  const missingCurrency = computed(() =>
    rows().findIndex((row) => row.amount.trim() && !row.currency.trim()),
  );
  const valid = () =>
    missingCurrency() === -1 &&
    (kind() === 'standard' ? analysis().isBalancedStandard : analysis().isValidExchange);
  const disabled = () => ledger.isMutationsLocked || saving();
  const title = () =>
    t(
      mode() === 'edit'
        ? 'Edit transaction'
        : mode() === 'duplicate'
          ? 'Duplicate transaction'
          : mode() === 'refund'
            ? 'Refund transaction'
            : 'New Transaction',
    );
  const editingId = () => (mode() === 'edit' && seed.initial ? seed.initial.id : null);
  const ownsModal = () =>
    ledger.activeModal.kind === 'transaction' && ledger.activeModal.seq === seed.seq;
  const signature = () =>
    JSON.stringify([
      date(),
      kind(),
      status(),
      project().trim(),
      tags().trim(),
      memo(),
      rows().map((row) => [
        row.account,
        row.amount,
        row.currencyAutoFilled && !row.account.trim() && !row.amount.trim() ? '' : row.currency,
        row.payee,
        row.tagsInput,
        row.memo,
        row.links,
      ]),
    ]);
  const baseline = signal(signature());
  const targets = new Map<number, Partial<Record<PostingFieldKey, FocusTarget>>>();
  let day: FocusTarget | undefined;
  let uid = rows().length,
    current = 0,
    balanceGeneration = 0;

  effect(() => {
    const dirty = signature() !== baseline();
    untracked(() => {
      if (ownsModal()) ledger.setDraftDirty(dirty, seed.seq);
    });
  });
  effect(() => {
    const day = date(),
      id = editingId();
    void ledger.activePage;
    void ledger.filter;
    void ledger.registerRows;
    void ledger.archiveIndex;
    untracked(() => {
      if (!ownsModal()) return;
      // Changing the date in a dialog must not fold the reader or move its
      // cursor. Navigate to a different month only once the save succeeds.
      const staysInBook = !ledger.isBookshelfActive || ledger.openArchiveMonth === day.slice(0, 7);
      ledger.setDraftSync(staysInBook && isValidIsoDate(day) ? day : null, id, seed.seq);
    });
  });
  cleanup(() => ledger.clearDraftSync(seed.seq));

  function focus(index: number, field: PostingFieldKey) {
    const row = rows()[index];
    if (!row) return;
    const refs = targets.get(row.uid);
    (refs?.[field] ?? refs?.account)?.focus();
  }

  function update(index: number, patch: Partial<DraftPosting>) {
    formError.set('');
    rows.update((list) => list.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }
  function insert(copy?: number) {
    if (disabled()) return;
    const row = copy != null ? rows()[copy] : null;
    const newRow = createEmptyDraftPosting(
      uid++,
      row
        ? {
            account: row.account,
            currency: row.currency,
            currencyAutoFilled: row.currencyAutoFilled,
            tagsInput: row.tagsInput,
          }
        : {},
    );
    const list = [...rows()];
    current = copy == null ? list.length : copy + 1;
    list.splice(current, 0, newRow);
    rows.set(list);
    setTimeout(() => {
      if (ownsModal()) focus(current, 'account');
    }, 0);
  }
  function remove(index: number, onlyEmpty = false) {
    if (disabled() || rows().length <= 2 || !rows()[index]) return;
    if (onlyEmpty && !isPostingRowEmpty(rows()[index])) {
      formError.set(
        t(
          'Cmd+Backspace deletes only completely empty rows (clear Account/Amount/Payee/Tags/Memo or click trash).',
        ),
      );
      return;
    }
    targets.delete(rows()[index].uid);
    rows.update((list) => list.filter((_, i) => i !== index));
    current = Math.max(index - 1, 0);
    focus(current, 'account');
  }
  async function balance(index: number) {
    const snapshot = rows(),
      type = kind();
    if (!snapshot[index] || ledger.isMutationsLocked) return;
    const request = buildAutoBalanceRequest(snapshot, index, type);
    const gen = ++balanceGeneration;
    formError.set('');
    try {
      const result = await ledger.api.autoBalancePostings(request);
      if (gen !== balanceGeneration || rows() !== snapshot || kind() !== type || !ownsModal())
        return;
      if (result.kind === 'error') formError.set(result.message);
      if (result.kind === 'switch-exchange') kind.set('exchange');
      if (result.kind === 'filled')
        update(index, {
          amount: result.amount,
          currency: result.currency,
          currencyAutoFilled: false,
        });
      if (result.kind === 'noop') focus(index, 'currency');
    } catch (e) {
      if (gen === balanceGeneration && rows() === snapshot && ownsModal())
        formError.set(e instanceof Error ? e.message : String(e));
    }
  }
  function close() {
    if (!saving() && !blocked()) ledger.requestCloseModal(seed.seq);
  }
  function clearDraft() {
    batch(() => {
      mode.set('create');
      kind.set('standard');
      status.set('cleared');
      project.set('');
      tags.set('');
      memo.set('');
      targets.clear();
      current = 0;
      rows.set([createEmptyDraftPosting(uid++), createEmptyDraftPosting(uid++)]);
      baseline.set(signature());
      ledger.setDraftDirty(false, seed.seq);
    });
    setTimeout(() => {
      if (ownsModal()) focus(0, 'account');
    }, 0);
  }
  async function submit(again: boolean) {
    if (disabled() || blocked() || ledger.busy || !ownsModal()) return;
    formError.set('');
    saving.set(true);
    try {
      const blanks = rows().filter((row) => !row.amount.trim() && !isPostingRowEmpty(row));
      if (blanks.length === 1) await balance(rows().indexOf(blanks[0]));
      if (!ownsModal() || formError() || ledger.isMutationsLocked) return;
      const built = buildTransactionPostings(date(), kind(), rows(), analysis());
      if (!built.ok) {
        formError.set(built.error);
        return;
      }
      const payload: UpsertTransactionInput = {
        id: editingId(),
        date: date(),
        kind: kind(),
        status: status(),
        project: project().trim() || null,
        tags: parseCsvTags(tags()),
        memo: memo().trim(),
        postings: built.postings,
      };
      const saved = await saveWithFeedback(
        () =>
          mode() === 'refund' && seed.sourceTxUpdate
            ? ledger.saveTransactionsBatch(
                {
                  sourceTxUpdate: seed.sourceTxUpdate,
                  transactions: [payload],
                  description: payload.memo || t('Refund transaction'),
                },
                t('Refund saved'),
              )
            : ledger.saveTransaction(payload),
        formError.set,
      );
      if (!saved || !ownsModal()) return;
      if (ledger.isBookshelfActive && ledger.openArchiveMonth !== payload.date.slice(0, 7)) {
        ledger.setDraftSync(payload.date, payload.id, seed.seq);
      }
      ledger.markJustPasted(payload.date, payload.memo, payload.id ?? ledger.lastSavedEntityId, {
        mutationKind: payload.id !== null ? 'update' : 'create',
      });
      if (again && mode() !== 'refund') clearDraft();
      else ledger.closeModal(seed.seq);
    } catch (e) {
      formError.set(e instanceof Error ? e.message : String(e));
    } finally {
      saving.set(false);
    }
  }

  function balanceText() {
    const info = analysis();
    if (info.overflowMessage) return info.overflowMessage;
    const invalid = info.invalidRows[0];
    if (invalid) return t('Row #{0}: {1}', invalid.row, invalid.message);
    if (missingCurrency() >= 0)
      return t('Row #{0}: {1}', missingCurrency() + 1, t('Please select a valid currency.'));
    if (kind() === 'exchange')
      return info.isValidExchange
        ? [t('Exchange'), info.referenceRatio, t('{0} trading', info.tradingLegs.length)]
            .filter(Boolean)
            .join(' · ')
        : t('Exchange needs +/- currencies');
    if (info.isBalancedStandard) return t('Balanced');
    if (!info.entries.length) return t('Enter amounts');
    return (
      'Δ  ' + info.nonZero.map(([ccy, value]) => formatExactDecimal(value) + ' ' + ccy).join(' · ')
    );
  }
  bindSubmit(submit);
  effect(() => {
    if (blocked() || disabled()) return;
    const direct = keymap.bind(
      {
        'mod+.': () => status.update((s) => (s === 'cleared' ? 'pending' : 'cleared')),
        'mod+d': () => insert(current),
        'mod+backspace': () => remove(current, true),
      },
      { when: 'always' },
    );
    const normal = keymap.bind(
      {
        t: () => day?.focus(),
        p: () => {
          const target = findFirstEmptyPostingTarget(rows());
          if (target) focus(target.rowIndex, target.field);
        },
        a: () => insert(),
      },
      { when: 'notEditing' },
    );
    return () => {
      direct();
      normal();
    };
  });

  return (
    <Modal
      title={title()}
      width={720}
      onClose={close}
      footer={
        <FormActions
          error={formError()}
          submitting={saving()}
          submit={submit}
          close={close}
          continuous={mode() !== 'refund'}
          action={
            narrow() && mode() !== 'refund'
              ? t('Save')
              : t(
                  mode() === 'refund'
                    ? 'Save Refund'
                    : mode() === 'edit'
                      ? 'Save Changes'
                      : 'Save Transaction',
                )
          }
        />
      }
    >
      <View class={narrow() ? 'gap-2' : 'gap-3'} testID="transaction-form">
        <View class={narrow() ? 'gap-2' : 'flex-row items-end gap-3'}>
          <DayInput
            value={date()}
            label={t('Date')}
            accessibilityLabel={t('Transaction date')}
            class={narrow() ? 'self-stretch' : 'w-40'}
            testID="transaction-date"
            disabled={disabled()}
            autoFocus={mode() === 'edit' || mode() === 'duplicate'}
            onRef={(target) => {
              day = target;
            }}
            onChange={date.set}
          />
          <View class={narrow() ? 'flex-row gap-3' : 'flex-1 flex-row gap-3'}>
            <Choice
              label={t('Kind')}
              accessibilityLabel={t('Kind')}
              testID="transaction-kind"
              value={kind()}
              items={[
                { value: 'standard', title: t('Standard') },
                { value: 'exchange', title: t('Exchange') },
              ]}
              disabled={disabled()}
              onChange={(v) => kind.set(v === 'exchange' ? 'exchange' : 'standard')}
            />
            <Choice
              label={t('Status')}
              accessibilityLabel={t('Status')}
              testID="transaction-status"
              value={status()}
              items={[
                { value: 'cleared', title: t('Cleared') },
                { value: 'pending', title: t('Pending') },
              ]}
              disabled={disabled()}
              onChange={(v) => status.set(v === 'pending' ? 'pending' : 'cleared')}
            />
          </View>
        </View>
        <Field
          value={memo()}
          label={t('Transaction memo')}
          placeholder={t('Memo')}
          testID="transaction-memo"
          disabled={disabled()}
          onChange={memo.set}
        />
        <View class="flex-row gap-3">
          <Suggest
            items={catalog().projects}
            value={project()}
            label={t('Project')}
            accessibilityLabel={t('Transaction project')}
            placeholder={t('Optional')}
            testID="transaction-project"
            disabled={disabled()}
            onChange={project.set}
          />
          <Suggest
            items={catalog().tags}
            value={tags()}
            tags
            label={t('Tags')}
            accessibilityLabel={t('Transaction tags')}
            placeholder={narrow() ? t('Optional') : t('#tags (comma sep)')}
            testID="transaction-tags"
            disabled={disabled()}
            onChange={tags.set}
          />
        </View>
        <If when={ledger.activePage !== 'transactions' || ledger.draftDatePreview}>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="grow text-xs text-muted">
              {ledger.draftDatePreview?.error
                ? t('Preview unavailable: {0}', ledger.draftDatePreview.error)
                : !ledger.draftDatePreview || ledger.draftDatePreview.loading
                  ? date()
                  : ledger.draftDatePreview.totalCount === 1
                    ? date() + '  ·  ' + t('1 entry')
                    : t('{0} entries on {1}', ledger.draftDatePreview.totalCount, date())}
            </Text>
            <If when={ledger.activePage !== 'transactions'}>
              <Button
                label={t('Open in Journal →')}
                small
                testID="open-in-journal"
                tone="selected"
                onPress={() => void ledger.navigate('transactions')}
              />
            </If>
          </View>
        </If>
      </View>
      <Section title={t('Postings')}>
        <Button
          label={t('Add Row')}
          icon="plus"
          testID="add-posting"
          small
          onPress={() => insert()}
          disabled={disabled()}
        />
      </Section>
      <Each of={rows()} key={(row) => row.uid}>
        {(row, index) => (
          <PostingEditor
            item={row()}
            number={index() + 1}
            canRemove={rows().length > 2}
            balanceOnTab={
              index() === rows().length - 1 &&
              !row().amount.trim() &&
              rows().some((p) => p.amount.trim())
            }
            disabled={disabled()}
            catalog={catalog()}
            preview={analysis().expressionPreviews.get(row().uid)}
            autoFocus={
              index() === 0 && mode() === 'create'
                ? 'account'
                : index() === 0 && mode() === 'refund'
                  ? 'amount'
                  : undefined
            }
            change={(patch) => update(index(), patch)}
            onFocus={() => {
              current = index();
            }}
            onRef={(field, target) => {
              const id = row().uid;
              const fields = targets.get(id) ?? {};
              fields[field] = target;
              targets.set(id, fields);
            }}
            focusAdjacent={(delta, field) => focus(index() + delta, field)}
            duplicate={() => insert(index())}
            remove={() => remove(index())}
            balance={() => void balance(index())}
          />
        )}
      </Each>
      <View class="gap-2" testID="tx-balance-status">
        <Text
          class={
            valid()
              ? 'text-sm font-semibold text-positive'
              : missingCurrency() >= 0 || analysis().entries.length || analysis().invalidRows.length
                ? 'text-sm font-medium text-warning'
                : 'text-sm text-muted'
          }
        >
          {balanceText()}
        </Text>
        <If when={kind() === 'exchange'}>
          <Each of={analysis().tradingLegs} key={(leg) => leg.currency}>
            {(leg) => (
              <Text class="text-xs tabular-nums text-muted">
                {leg().account} {leg().amount} {leg().currency}
              </Text>
            )}
          </Each>
        </If>
      </View>
    </Modal>
  );
}
