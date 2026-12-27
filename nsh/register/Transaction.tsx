import {
  batch,
  cleanup,
  computed,
  effect,
  keymap,
  platform,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from 'nsh';
import { Button, Input } from 'nsh/base';
import type { PostingDto, TxKind, TxStatus, UpsertTransactionInput } from '../api/types';
import type { ActiveModal } from '../ledgerStore';
import { buildCatalogFuzzyItems } from '../features/entry-form/catalogItems';
import {
  analyzeTransactionDraft,
  buildTransactionPostings,
  createEmptyDraftPosting,
  parseCsvTags,
  preflightExchange,
  type DraftPosting,
} from '../features/entry-form/txFormModel';
import { formatIsoWeekday, isValidIsoDate, todayIso } from '../lib/date';
import { defaultDisplayDecimals, formatExactDecimal, parseExactDecimal } from '../lib/decimal';
import {
  buildAutoBalanceRequest,
  findFirstEmptyPostingTarget,
  isPostingRowEmpty,
  type PostingFieldKey,
} from '../lib/ledger/autoBalance';
import { suggestAccountCurrency } from '../lib/ledger/currency';
import { getBusinessPostings } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { colors, Icon } from '../ui';
import { Barcode, Receipt, ReceiptHeader } from './Receipt';
import { ReceiptPosting } from './ReceiptPosting';
import {
  bindSubmit,
  blocked,
  DayInput,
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
  const current = signal(0);
  const feed = signal(0);
  const formError = signal('');
  const saving = signal(false);
  const catalog = computed(() => buildCatalogFuzzyItems(ledger.catalog));
  const analysis = computed(() => analyzeTransactionDraft(rows(), kind()));
  // Unpriced rows are excluded from the currency sums. Keep a zero sum
  // from masking a posting that still needs a currency.
  const missingCurrency = computed(() =>
    rows().findIndex((row) => row.amount.trim() && !row.currency.trim()),
  );
  const tradingLegs = signal<PostingDto[]>([]);
  const previewError = signal('');
  const valid = () =>
    missingCurrency() === -1 &&
    (kind() === 'standard' ? analysis().isBalancedStandard : tradingLegs().length > 0);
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
  let focusedPosting: ViewRef | undefined;
  const focusArea = signal<'date' | 'memo' | null>(null);
  let day: FocusTarget | undefined;
  let memoInput: FocusTarget | undefined;
  let tagInput: FocusTarget | undefined;
  let uid = rows().length,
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
    void ledger.openArchiveMonth;
    void ledger.effectiveRegisterViewMode;
    untracked(() => {
      if (!ownsModal()) return;
      // A closed shelf can show a temporary volume. Keep an open book's
      // cursor in place until the user commits a cross-month change.
      const staysInBook =
        !ledger.needsOpenArchiveMonth || ledger.openArchiveMonth === day.slice(0, 7);
      ledger.setDraftSync(staysInBook && isValidIsoDate(day) ? day : null, id, seed.seq);
    });
  });
  cleanup(() => ledger.clearDraftSync(seed.seq));

  // Keep raw input rows and their focus targets independent of the complete Rust preview.
  let previewGeneration = 0;
  effect(() => {
    const generation = ++previewGeneration;
    const snapshot = rows();
    const day = date();
    const built =
      kind() === 'exchange' && buildTransactionPostings(day, 'exchange', snapshot, analysis());
    untracked(() => {
      tradingLegs.set([]);
      previewError.set('');
      if (!built || !built.ok || !ownsModal()) return;
      const current = () =>
        generation === previewGeneration &&
        ownsModal() &&
        rows() === snapshot &&
        date() === day &&
        kind() === 'exchange';
      void preflightExchange(ledger.api, built.postings, current).then(
        (postings) => {
          if (postings && current()) tradingLegs.set(postings.filter((p) => p.autoTrading));
        },
        (error) => {
          if (current()) previewError.set(error instanceof Error ? error.message : String(error));
        },
      );
    });
  });

  function focus(index: number, field: PostingFieldKey) {
    if (index < 0) {
      if (field === 'account') day?.focus();
      else tagInput?.focus();
      return;
    }
    const row = rows()[index];
    if (!row) return;
    const select = () => {
      if (!ownsModal() || current() !== index || row.uid !== rows()[index]?.uid) return;
      const refs = targets.get(row.uid);
      (refs?.[field] ?? refs?.account)?.focus();
    };
    const opening =
      current() !== index && (field === 'payee' || field === 'tagsInput' || field === 'memo');
    current.set(index);
    if (opening) setTimeout(select, 0);
    else select();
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
    const index = copy == null ? list.length : copy + 1;
    list.splice(index, 0, newRow);
    batch(() => {
      rows.set(list);
      current.set(index);
    });
    setTimeout(() => {
      if (ownsModal() && rows()[index]?.uid === newRow.uid) focus(index, 'account');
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
    focus(Math.max(index - 1, 0), 'account');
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
      ledger.activeModal = {
        kind: 'transaction',
        seq: seed.seq,
        mode: 'create',
        initial: null,
        initialDate: date(),
      };
      kind.set('standard');
      status.set('cleared');
      project.set('');
      tags.set('');
      memo.set('');
      targets.clear();
      current.set(0);
      feed.update((value) => value + 1);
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
      if (payload.kind === 'exchange') {
        const before = signature();
        const generation = ++previewGeneration;
        const current = () =>
          generation === previewGeneration && ownsModal() && signature() === before;
        const postings = await preflightExchange(ledger.api, payload.postings, current);
        if (!postings || !current() || ledger.isMutationsLocked || blocked()) return;
        payload.postings = postings;
        tradingLegs.set(postings.filter((p) => p.autoTrading));
        previewError.set('');
      }
      if (
        mode() === 'refund' &&
        (!seed.refund || rows()[0]?.uid !== 0 || isPostingRowEmpty(rows()[0]))
      ) {
        formError.set(t('Selected posting not found.'));
        return;
      }
      const saved = await saveWithFeedback(
        () =>
          mode() === 'refund'
            ? ledger.saveTransactionsBatch(
                {
                  refund: seed.refund,
                  transactions: [payload],
                  description: payload.memo || t('Refund transaction'),
                },
                t('Refund saved'),
                seed.source,
              )
            : ledger.saveTransaction(payload, mode() === 'create' ? undefined : seed.source),
        formError.set,
      );
      if (!saved || !ownsModal()) return;
      const month = payload.date.slice(0, 7);
      if (ledger.needsOpenArchiveMonth && ledger.openArchiveMonth !== month) {
        // A new month may not be in the index yet. The book loader reconciles
        // its rows and index against the committed snapshot.
        await ledger.openArchiveMonthBook(month);
        if (!ownsModal()) return;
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
        ? [t('Exchange'), info.referenceRatio].filter(Boolean).join(' · ')
        : t('Exchange needs +/- currencies');
    if (info.isBalancedStandard) return t('Balanced');
    if (!info.entries.length) return t('Enter amounts');
    return (
      'Δ  ' + info.nonZero.map(([ccy, value]) => formatExactDecimal(value) + ' ' + ccy).join(' · ')
    );
  }
  const toggleStatus = () => status.update((s) => (s === 'cleared' ? 'pending' : 'cleared'));
  const memoPlaceholder = () =>
    t(
      mode() === 'edit'
        ? 'Edit Transaction — add memo...'
        : mode() === 'duplicate'
          ? 'Duplicate Transaction — add memo...'
          : mode() === 'refund'
            ? 'Refund — add memo...'
            : 'New Transaction — add memo...',
    );
  const invalidBalance = () =>
    !!analysis().overflowMessage ||
    missingCurrency() >= 0 ||
    analysis().entries.length > 0 ||
    analysis().invalidRows.length > 0 ||
    kind() === 'exchange';
  bindSubmit(submit);
  effect(() => {
    const area = focusArea();
    if (!area || blocked() || disabled()) return;
    const keys: Record<string, () => void> =
      area === 'memo'
        ? { down: () => day?.focus() }
        : { up: () => memoInput?.focus(), down: () => focus(0, 'account') };
    return keymap.bind(keys, { when: 'always', forFocus: true });
  });
  effect(() => {
    if (blocked() || disabled()) return;
    const direct = keymap.bind(
      {
        'mod+.': toggleStatus,
        'mod+d': () => insert(current()),
        'mod+backspace': () => remove(current(), true),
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

  const tradingExpanded = signal(true);
  function BalanceStamp() {
    return (
      <View class="shrink-0">
        <If when={formError() || previewError()}>
          <Text
            class="px-[9px] py-1 text-[13px] text-negative bg-negative-soft"
            accessibilityLiveRegion="polite"
          >
            {formError() || previewError()}
          </Text>
        </If>
        <View testID="tx-balance-status" class="bg-paper">
          <View class="h-[3px] border-y border-strong" />
          <If when={kind() === 'exchange' && tradingLegs().length > 0}>
            <Button
              testID="tx-trading-toggle"
              expanded={tradingExpanded()}
              class="h-[21px] flex-row items-center gap-[4px] px-[9px] bg-accent-soft hover:bg-hover"
              onPress={() => tradingExpanded.update((value) => !value)}
            >
              <Icon
                name={tradingExpanded() ? 'chevron-down' : 'chevron-right'}
                size={11}
                color={colors().accent}
              />
              <Text class="text-[12px] text-accent font-bold">
                {t('Auto trading')} · Equity:Trading · {tradingLegs().length}
              </Text>
            </Button>
          </If>
          <View class="min-h-[33px] flex-row items-center justify-between gap-[6px] px-[9px] py-[5px]">
            <View
              class={`min-h-[22px] min-w-0 shrink flex-row items-center gap-[4px] rounded-[2px] border border-dashed px-[6px] ${valid() ? (kind() === 'exchange' ? 'border-accent/55 bg-selected' : 'border-positive/55 bg-positive-soft') : invalidBalance() ? 'border-negative/60 bg-negative-soft' : 'border-strong bg-slip'}`}
            >
              <If when={valid()}>
                <Icon
                  name={kind() === 'exchange' ? 'arrow-left-right' : 'circle-check'}
                  size={12}
                  color={kind() === 'exchange' ? colors().accent : colors().positive}
                />
              </If>
              <Text
                class={`min-w-0 shrink ${valid() ? (kind() === 'exchange' ? 'text-[13px] font-bold text-accent' : 'text-[13px] font-bold text-positive') : invalidBalance() ? 'text-[13px] font-bold text-negative' : 'text-[12px] text-muted'}`}
              >
                {balanceText()}
              </Text>
            </View>
            <If when={editingId() && windowSize().width >= 390}>
              <Text class="ml-auto text-xs text-muted">{t('id {0}', editingId())}</Text>
            </If>
            <Barcode seed={String(editingId() ?? date())} />
          </View>
        </View>
      </View>
    );
  }
  const header = (
    <>
      <ReceiptHeader
        mode={mode()}
        link={seed.refundLink}
        kind={kind()}
        status={status()}
        setKind={kind.set}
        toggleStatus={toggleStatus}
        disabled={disabled()}
      />
      <If when={ledger.activePage !== 'transactions'}>
        <View class="flex-row items-center gap-[5px] border-b border-dashed border-line bg-selected/45 px-[9px] py-[3px]">
          <Text testID="drawer-date-summary" class="min-w-0 flex-1 text-[13px] text-secondary">
            {t('Folio')} {date()}{' '}
            {ledger.draftDatePreview?.error
              ? t('Preview unavailable: {0}', ledger.draftDatePreview.error)
              : !ledger.draftDatePreview || ledger.draftDatePreview.loading
                ? ''
                : t(
                    '· {0} {1} on date',
                    ledger.draftDatePreview.totalCount,
                    ledger.draftDatePreview.totalCount === 1 ? t('entry') : t('entries'),
                  )}
          </Text>
          <Button
            testID="open-in-journal"
            class="rounded-[2px] border border-accent/55 bg-slip px-[5px] py-[2px] hover:border-accent focus-visible:ring-1 focus-visible:ring-accent"
            onPress={() => void ledger.navigate('transactions')}
          >
            <Text class="text-[12px] font-bold text-accent">{t('Open in Journal →')}</Text>
          </Button>
        </View>
      </If>
      <View class="h-[38px] justify-center border-b border-dashed border-line px-[9px]">
        <Input
          class="h-[28px] rounded-[2px] border border-transparent px-[3px] font-display text-[17px] text-ink hover:border-line focus:border-accent focus:bg-paper/45 placeholder:text-muted/60"
          ref={(target) => {
            memoInput = target;
          }}
          value={memo()}
          onFocus={() => focusArea.set('memo')}
          onBlur={() => focusArea.set(null)}
          accessibilityLabel={t('Transaction memo')}
          placeholder={memoPlaceholder()}
          testID="transaction-memo"
          readonly={disabled()}
          onChange={({ value }) => memo.set(value)}
        />
      </View>
      <View
        onFocusIn={() => focusArea.set('date')}
        onFocusOut={() => focusArea.set(null)}
        class="h-[32px] flex-row items-center gap-[5px] border-b border-dashed border-line bg-paper/65 pr-[9px]"
      >
        <DayInput
          value={date()}
          accessibilityLabel={t('Transaction date')}
          class="flex-1"
          boxClass="h-[28px] flex-row-reverse items-center rounded-[2px] border border-transparent pl-[4px] gap-[5px] focus-within:bg-slip focus-within:border-accent"
          inputClass="min-w-0 flex-1 text-[15px] tracking-[2px] text-ink placeholder:text-muted"
          testID="transaction-date"
          disabled={disabled()}
          autoFocus={mode() === 'edit' || mode() === 'duplicate'}
          onRef={(target) => {
            day = target;
          }}
          onChange={date.set}
        />
        <If when={isValidIsoDate(date())}>
          <View class="h-[22px] justify-center rounded-[1px] border border-line bg-subtle px-[5px]">
            <Text class="text-[12px] font-bold text-muted">
              {formatIsoWeekday(date()).toUpperCase()}
            </Text>
          </View>
        </If>
      </View>
      <View class="h-[31px] flex-row border-b border-dashed border-line bg-paper/65">
        <View class="min-w-0 flex-1 flex-row items-center gap-[5px] border-r border-dashed border-line px-[9px] focus-within:bg-slip">
          <Icon name="folder" size={11} color={colors().muted} />
          <Suggest
            items={catalog().projects}
            value={project()}
            hideChevron
            boxClass="h-[28px] flex-row items-center"
            inputClass="min-w-0 flex-1 text-[14px] text-ink placeholder:text-muted/65"
            accessibilityLabel={t('Transaction project')}
            placeholder={t('Optional project name...')}
            testID="transaction-project"
            disabled={disabled()}
            onChange={project.set}
          />
        </View>
        <View class="min-w-0 flex-1 flex-row items-center gap-[5px] px-[9px] focus-within:bg-slip">
          <Icon name="tag" size={11} color={colors().muted} />
          <Suggest
            items={catalog().tags}
            value={tags()}
            tags
            hideChevron
            boxClass="h-[28px] flex-row items-center"
            inputClass="min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted/65"
            accessibilityLabel={t('Transaction tags')}
            placeholder={t('+ add tx tag...')}
            onRef={(target) => {
              tagInput = target;
            }}
            testID="transaction-tags"
            disabled={disabled()}
            onChange={tags.set}
          />
        </View>
      </View>
    </>
  );
  return (
    <Receipt
      title={title()}
      mode={mode()}
      header={header}
      focusedPosting={() => focusedPosting}
      footer={<BalanceStamp />}
      feed={feed()}
      saving={saving()}
      submit={submit}
      close={close}
    >
      <Each of={rows()} key={(row) => row.uid}>
        {(row, index) => {
          let posting: ViewRef;
          return (
            <View
              ref={(node) => {
                posting = node;
              }}
              onFocusIn={() => {
                focusedPosting = posting;
              }}
              onFocusOut={() => {
                focusedPosting = undefined;
              }}
            >
              <ReceiptPosting
                item={row()}
                number={index() + 1}
                active={current() === index()}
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
                  platform.desktop && index() === 0 && mode() === 'create'
                    ? 'account'
                    : index() === 0 && mode() === 'refund'
                      ? 'amount'
                      : undefined
                }
                change={(patch) => update(index(), patch)}
                onFocus={() => current.set(index())}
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
            </View>
          );
        }}
      </Each>
      <Button
        class="h-[29px] flex-row items-center justify-center gap-[3px] border-b border-dashed border-line bg-paper/45 hover:bg-subtle focus-visible:bg-selected disabled:opacity-50"
        testID="add-posting"
        onPress={() => insert()}
        disabled={disabled()}
      >
        <Icon name="plus" color={colors().muted} size={11} />
        <Text class="text-[13px] font-bold text-muted">{t('Add Row')}</Text>
      </Button>
      <If when={kind() === 'exchange' && tradingExpanded()}>
        <Each of={tradingLegs()} key={(leg) => leg.currency}>
          {(leg) => (
            <View class="flex-row items-center gap-[6px] bg-accent-soft px-[9px] pb-[2px]">
              <Text class="text-[12px] text-secondary flex-1 truncate">{leg().account}</Text>
              <Text class="text-[12px] text-accent text-right tabular-nums">
                {formatExactDecimal(
                  parseExactDecimal(leg().amount)!,
                  defaultDisplayDecimals(leg().currency),
                )}{' '}
                {leg().currency}
              </Text>
            </View>
          )}
        </Each>
      </If>
    </Receipt>
  );
}
