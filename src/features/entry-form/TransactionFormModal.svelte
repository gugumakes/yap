<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import type {
    AutoBalanceOutcome,
    IsoDate,
    TransactionDto,
    TxKind,
    TxStatus,
    UpsertTransactionInput,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import type SplitDateInput from '../../lib/components/SplitDateInput.svelte';
  import type { SplitDatePart } from '../../lib/components/SplitDateInput.svelte';
  import TxStatusToggle from '../../lib/components/TxStatusToggle.svelte';
  import { isValidIsoDate, todayIso } from '../../lib/date';
  import { formatAmountDisplay, formatExactDecimal } from '../../lib/decimal';
  import {
    buildAutoBalanceRequest,
    findFirstEmptyPostingTarget,
    isPostingRowEmpty,
    POSTING_FIELD_ORDER,
    type PostingFieldKey,
  } from '../../lib/ledger/autoBalance';
  import { suggestAccountCurrency } from '../../lib/ledger/currency';
  import {
    DOUBLE_ESC_WINDOW_MS,
    hasPrimaryMod,
    isComposing,
    isEditableTarget,
    modKeyLabel,
  } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';
  import { buildCatalogFuzzyItems } from './catalogItems';
  import PostingRowEditor from './PostingRowEditor.svelte';
  import {
    analyzeTransactionDraft,
    buildTransactionPostings,
    createEmptyDraftPosting,
    type DraftPosting,
  } from './txFormModel';
  import TxMetaStrip from './TxMetaStrip.svelte';

  let {
    modalSeq,
    mode,
    initial,
    initialDate = null,
    initialAccount = null,
    sourceTxUpdate = null,
    refundLink = null,
  }: {
    modalSeq?: number;
    mode: 'create' | 'edit' | 'duplicate' | 'refund';
    initial: TransactionDto | null;
    initialDate?: IsoDate | null;
    initialAccount?: string | null;
    sourceTxUpdate?: UpsertTransactionInput | null;
    refundLink?: string | null;
  } = $props();

  let nextUid = 1;
  const defaultCcy = ledger.summary?.displayCurrency ?? 'CNY';
  const seed = untrack(() => ({
    mode,
    initial,
    initialDate,
    initialAccount,
    sourceTxUpdate,
    refundLink,
  }));

  function initPostings(): DraftPosting[] {
    if (seed.initial) {
      const business = seed.initial.postings.filter((p) => !p.autoTrading);
      if (business.length >= 2) {
        return business.map((p) => ({
          uid: nextUid++,
          account: p.account,
          amount: p.amount,
          currency: p.currency,
          currencyAutoFilled: false,
          payee: p.payee ?? '',
          tagsInput: p.tags.join(', '),
          links: seed.mode === 'duplicate' ? [] : [...(p.links ?? [])],
          memo: p.memo ?? '',
        }));
      }
    }
    const prefillAcc = seed.mode === 'create' && seed.initialAccount ? seed.initialAccount : '';
    const prefillCcy = prefillAcc
      ? (suggestAccountCurrency(ledger.catalog.accounts, prefillAcc)?.currency ?? '')
      : '';
    return [
      createEmptyDraftPosting(nextUid++, {
        account: prefillAcc,
        currency: prefillCcy,
        currencyAutoFilled: Boolean(prefillCcy),
      }),
      createEmptyDraftPosting(nextUid++),
    ];
  }

  let editingId = $state<number | null>(
    seed.mode === 'edit' && seed.initial ? seed.initial.id : null,
  );
  let date = $state<string>(
    seed.mode === 'edit' && seed.initial
      ? seed.initial.date
      : seed.initialDate && isValidIsoDate(seed.initialDate)
        ? seed.initialDate
        : todayIso(),
  );
  let kind = $state<TxKind>(seed.initial?.kind ?? 'standard');
  let status = $state<TxStatus>(seed.initial?.status ?? 'cleared');
  let project = $state<string>(seed.initial?.project ?? '');
  let txTags = $state<string[]>(seed.initial ? [...seed.initial.tags] : []);
  let txTagDraft = $state<string>('');
  let memo = $state<string>(seed.initial?.memo ?? '');
  let postings = $state<DraftPosting[]>(initPostings());
  let activeRowIdx = $state<number>(0);
  let showTradingPreview = $state<boolean>(true);
  let validationError = $state<string | null>(null);
  let saving = $state<boolean>(false);

  const mod = modKeyLabel();

  let modalEl = $state<HTMLDivElement | null>(null);
  let splitDateRef = $state<SplitDateInput | null>(null);
  let metaStripRef = $state<TxMetaStrip | null>(null);
  let memoInputEl = $state<HTMLInputElement | null>(null);
  let projectInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let txTagInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let rowFieldEls = $state<Record<string, HTMLInputElement | null | undefined>>({});
  let lastModalEscapeAt = 0;

  $effect(() => {
    if (ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) {
      lastModalEscapeAt = 0;
    }
  });

  function fieldRefKey(uid: number, field: PostingFieldKey): string {
    return `${uid}:${field}`;
  }

  const ownerEmojis = $derived(ledger.ownerEmojis);
  const knownOwners = $derived(ledger.knownOwners);
  const hasOwnerColumn = $derived(knownOwners.size > 0);
  const catalogItems = $derived(buildCatalogFuzzyItems(ledger.catalog));
  const balanceAnalysis = $derived(analyzeTransactionDraft(postings, kind));

  const memoPlaceholder = $derived(
    mode === 'edit'
      ? 'Edit Transaction — add memo...'
      : mode === 'duplicate'
        ? 'Duplicate Transaction — add memo...'
        : mode === 'refund'
          ? 'Refund — add memo...'
          : 'New Transaction — add memo...',
  );

  onMount(() => {
    const firstUid = postings[0]?.uid;
    if (seed.mode === 'refund' && firstUid && rowFieldEls[fieldRefKey(firstUid, 'amount')]) {
      const input = rowFieldEls[fieldRefKey(firstUid, 'amount')];
      input?.focus();
      input?.select();
    } else if (
      seed.mode === 'create' &&
      firstUid &&
      rowFieldEls[fieldRefKey(firstUid, 'account')]
    ) {
      focusTextInput(rowFieldEls[fieldRefKey(firstUid, 'account')], 'end');
    } else {
      focusDateField('year');
    }
  });

  function autofillCurrencyForAccount(idx: number, accName: string, forceFromSelect: boolean) {
    const row = postings[idx];
    if (!row) return;
    const suggestion = suggestAccountCurrency(ledger.catalog.accounts, accName);
    if (!suggestion) return;
    if (
      forceFromSelect ||
      suggestion.isSingleAllowed ||
      !row.currency.trim() ||
      row.currencyAutoFilled
    ) {
      row.currency = suggestion.currency;
      row.currencyAutoFilled = true;
    }
  }

  function focusTextInput(
    el: HTMLInputElement | null | undefined,
    caret: 'start' | 'end' = 'end',
  ): boolean {
    if (!el) return false;
    el.focus();
    const pos = caret === 'start' ? 0 : el.value.length;
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      // ignore inputs that do not support selection ranges
    }
    return true;
  }

  function focusDateField(part: SplitDatePart = 'year'): boolean {
    if (!splitDateRef) return false;
    splitDateRef.focus(part);
    return true;
  }

  function focusAccountRow(uid: number | undefined) {
    if (uid === undefined) return;
    focusTextInput(rowFieldEls[fieldRefKey(uid, 'account')], 'end');
  }

  function focusPostingField(
    targetIdx: number,
    field: PostingFieldKey,
    caret: 'start' | 'end' = 'end',
  ): boolean {
    const row = postings[targetIdx];
    if (!row) return false;
    const el =
      rowFieldEls[fieldRefKey(row.uid, field)] ?? rowFieldEls[fieldRefKey(row.uid, 'account')];
    if (!focusTextInput(el, caret)) return false;
    activeRowIdx = targetIdx;
    return true;
  }

  function focusFirstEmptyPosting(): boolean {
    const target = findFirstEmptyPostingTarget(postings);
    if (!target) return false;
    return focusPostingField(target.rowIndex, target.field, 'end');
  }

  async function addPostingRow() {
    const uid = nextUid++;
    postings = [...postings, createEmptyDraftPosting(uid)];
    activeRowIdx = postings.length - 1;
    await tick();
    focusAccountRow(uid);
  }

  async function duplicateRow(idx: number) {
    const src = postings[idx];
    if (!src) return;
    const uid = nextUid++;
    const copy = createEmptyDraftPosting(uid, {
      account: src.account,
      currency: src.currency,
      currencyAutoFilled: src.currencyAutoFilled,
      tagsInput: src.tagsInput,
    });
    const next = [...postings];
    next.splice(idx + 1, 0, copy);
    postings = next;
    activeRowIdx = idx + 1;
    await tick();
    focusAccountRow(uid);
  }

  async function removeRow(idx: number, onlyIfEmpty = false) {
    if (postings.length <= 2) return;
    const target = postings[idx];
    if (!target) return;
    if (onlyIfEmpty && !isPostingRowEmpty(target)) {
      validationError =
        'Cmd+Backspace deletes only completely empty rows (clear Account/Amount/Payee/Tags/Memo or click trash).';
      return;
    }
    validationError = null;
    postings = postings.filter((_, i) => i !== idx);
    activeRowIdx = Math.max(0, Math.min(idx - 1, postings.length - 1));
    await tick();
    focusAccountRow(postings[activeRowIdx]?.uid);
  }

  let autoBalanceSeq = 0;

  async function autoBalanceRow(targetIdx: number, focusNextOnNoop = false): Promise<boolean> {
    if (ledger.isMutationsLocked) return false;
    const targetRow = postings[targetIdx];
    if (!targetRow) return false;
    validationError = null;

    const seq = ++autoBalanceSeq;
    const targetUid = targetRow.uid;
    const request = buildAutoBalanceRequest(postings, targetIdx, kind);
    const snapshot = postings.map((p) => `${p.uid}:${p.amount}:${p.currency}`).join('|');

    let outcome: AutoBalanceOutcome;
    try {
      outcome = await ledger.api.autoBalancePostings(request);
    } catch (err) {
      if (seq !== autoBalanceSeq) return false;
      validationError = err instanceof Error ? err.message : String(err);
      return false;
    }

    if (seq !== autoBalanceSeq) return false;
    const currentSnapshot = postings.map((p) => `${p.uid}:${p.amount}:${p.currency}`).join('|');
    if (currentSnapshot !== snapshot) return false;
    const liveIdx = postings.findIndex((p) => p.uid === targetUid);
    if (liveIdx < 0) return false;

    if (outcome.kind === 'error') {
      validationError = outcome.message;
      return false;
    }
    if (outcome.kind === 'switch-exchange') {
      kind = 'exchange';
      showTradingPreview = true;
      return true;
    }
    if (outcome.kind === 'filled') {
      postings[liveIdx]!.currency = outcome.currency;
      postings[liveIdx]!.amount = outcome.amount;
      postings[liveIdx]!.currencyAutoFilled = false;
      return true;
    }
    if (focusNextOnNoop) {
      focusPostingField(liveIdx, 'currency', 'end');
    }
    return false;
  }

  async function submitForm(keepOpenForNext: boolean) {
    if (saving || ledger.isMutationsLocked) return;
    validationError = null;
    splitDateRef?.commitDraft();
    if (txTagDraft.trim()) metaStripRef?.addTag();
    const emptyIdx = postings.reduce<number[]>((acc, item, index) => {
      if (!item.amount.trim()) acc.push(index);
      return acc;
    }, []);
    if (emptyIdx.length === 1) {
      await autoBalanceRow(emptyIdx[0]!, false);
    }
    const built = buildTransactionPostings(date, kind, postings, balanceAnalysis);
    if (!built.ok) {
      validationError = built.error;
      return;
    }

    saving = true;
    const mySeq = modalSeq;
    // Defensive guard (P1.1): only 'edit' mode may ever pass an existing entity id
    const submitId = seed.mode === 'edit' ? editingId : null;
    try {
      const txPayload: UpsertTransactionInput = {
        id: submitId,
        date,
        kind,
        status,
        project: project.trim() || null,
        tags: txTags,
        memo: memo.trim(),
        postings: built.postings,
      };
      const ok =
        seed.mode === 'refund' && seed.sourceTxUpdate
          ? await ledger.saveTransactionsBatch(
              {
                sourceTxUpdate: seed.sourceTxUpdate,
                transactions: [txPayload],
                description: txPayload.memo || 'Refund transaction',
              },
              'Refund saved',
            )
          : await ledger.saveTransaction(txPayload);
      if (!ok) return;

      if (keepOpenForNext) {
        editingId = null;
        kind = 'standard';
        status = 'cleared';
        project = '';
        txTags = [];
        txTagDraft = '';
        memo = '';
        const uid1 = nextUid++;
        const uid2 = nextUid++;
        rowFieldEls = {};
        postings = [createEmptyDraftPosting(uid1), createEmptyDraftPosting(uid2)];
        activeRowIdx = 0;
        validationError = null;
        await tick();
        focusAccountRow(uid1);
      } else {
        ledger.closeModal(mySeq);
      }
    } finally {
      saving = false;
    }
  }

  function handleMemoKeyDown(e: KeyboardEvent) {
    if (
      isComposing(e) ||
      e.defaultPrevented ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen
    )
      return;
    if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;

    if (e.key === 'ArrowDown') {
      if (focusDateField('year')) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleMetaFieldKeyDown(e: KeyboardEvent) {
    if (
      isComposing(e) ||
      e.defaultPrevented ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen
    )
      return;
    if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;

    if (e.key === 'ArrowUp') {
      if (focusTextInput(memoInputEl, 'end')) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      if (focusPostingField(0, 'account', 'end')) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleAmountKeyDown(idx: number, e: KeyboardEvent) {
    if (isComposing(e)) return;

    if (e.key === '=' && !hasPrimaryMod(e) && !e.altKey) {
      e.preventDefault();
      void autoBalanceRow(idx);
      return;
    }

    if (
      e.key === 'Tab' &&
      !e.shiftKey &&
      !hasPrimaryMod(e) &&
      idx === postings.length - 1 &&
      !postings[idx]!.amount.trim()
    ) {
      const hasOtherAmount = postings.some((p, i) => i !== idx && p.amount.trim().length > 0);
      if (hasOtherAmount && !ledger.isMutationsLocked) {
        e.preventDefault();
        void autoBalanceRow(idx, true);
      }
    }
  }

  function resolvePostingField(idx: number, target: EventTarget | null): PostingFieldKey | null {
    const row = postings[idx];
    if (!row || !(target instanceof HTMLInputElement)) return null;
    for (const field of POSTING_FIELD_ORDER) {
      if (rowFieldEls[fieldRefKey(row.uid, field)] === target) {
        return field;
      }
    }
    return null;
  }

  function focusMetaRowAbovePostingField(field: PostingFieldKey): boolean {
    if (field === 'account') {
      return focusDateField('year');
    }
    if (field === 'payee' || field === 'tagsInput') {
      return focusTextInput(projectInputEl, 'end');
    }
    return focusTextInput(txTagInputEl, 'end');
  }

  function handlePostingRowKeyDown(idx: number, e: KeyboardEvent) {
    if (
      isComposing(e) ||
      e.defaultPrevented ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen
    )
      return;
    if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;

    const field = resolvePostingField(idx, e.target);
    if (!field) return;

    if (e.key === 'ArrowDown') {
      if (idx + 1 < postings.length && focusPostingField(idx + 1, field, 'end')) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      if (idx > 0) {
        if (focusPostingField(idx - 1, field, 'end')) {
          e.preventDefault();
          e.stopPropagation();
        }
      } else if (focusMetaRowAbovePostingField(field)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleModalKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) return;

    if (e.key === 'Escape') {
      if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;

      const now = Date.now();
      const isDoubleEsc = lastModalEscapeAt > 0 && now - lastModalEscapeAt <= DOUBLE_ESC_WINDOW_MS;
      if (isDoubleEsc) {
        lastModalEscapeAt = 0;
        ledger.closeModal(modalSeq);
        return;
      }

      lastModalEscapeAt = now;
      const active = document.activeElement;
      if (e.target instanceof HTMLElement && isEditableTarget(e.target)) {
        e.target.blur();
      } else if (
        active instanceof HTMLElement &&
        isEditableTarget(active) &&
        modalEl?.contains(active)
      ) {
        active.blur();
      }
      modalEl?.focus({ preventScroll: true });
      return;
    }

    if (e.key !== 'Shift' && e.key !== 'Meta' && e.key !== 'Control' && e.key !== 'Alt') {
      lastModalEscapeAt = 0;
    }

    if (hasPrimaryMod(e) && e.key === 'Enter') {
      e.preventDefault();
      void submitForm(e.shiftKey);
      return;
    }

    if (hasPrimaryMod(e) && e.key === '.') {
      e.preventDefault();
      status = status === 'cleared' ? 'pending' : 'cleared';
      return;
    }

    if (hasPrimaryMod(e) && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      void duplicateRow(activeRowIdx);
      return;
    }

    if (hasPrimaryMod(e) && e.key === 'Backspace') {
      e.preventDefault();
      void removeRow(activeRowIdx, true);
      return;
    }

    const activeEl = document.activeElement;
    const anyEditFieldActive =
      isEditableTarget(e.target) ||
      (activeEl instanceof HTMLElement &&
        isEditableTarget(activeEl) &&
        Boolean(modalEl?.contains(activeEl)));

    if (!anyEditFieldActive && !e.defaultPrevented && !hasPrimaryMod(e) && !e.altKey) {
      const lower = e.key.toLowerCase();
      if (lower === 't') {
        e.preventDefault();
        e.stopPropagation();
        focusDateField('year');
      } else if (lower === 'p') {
        e.preventDefault();
        e.stopPropagation();
        focusFirstEmptyPosting();
      } else if (lower === 'a') {
        e.preventDefault();
        e.stopPropagation();
        void addPostingRow();
      }
    }
  }

  function handleWindowKeyDown(e: KeyboardEvent) {
    if (ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) return;
    if (e.target instanceof Node && modalEl?.contains(e.target)) return;
    handleModalKeyDown(e);
  }
</script>

<svelte:window onkeydown={handleWindowKeyDown} />

<ModalShell
  bind:dialogEl={modalEl}
  ariaLabel="Transaction Form"
  maxWidthClass="max-w-4xl"
  closeOnEscape={false}
  onClose={() => ledger.closeModal(modalSeq)}
  onDialogKeyDown={handleModalKeyDown}
  onDialogFocusIn={(e) => {
    if (isEditableTarget(e.target)) {
      lastModalEscapeAt = 0;
    }
  }}
>
  <!-- Header: Editable Memo directly in the Title Slot + Sharp Segmented Kind / Status / Close -->
  <div class="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
    <div class="flex min-w-0 flex-1 items-center gap-2">
      <span
        class="num shrink-0 rounded-[2px] border px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider {mode ===
        'refund'
          ? 'border-exchange/35 bg-exchange-soft text-exchange'
          : 'border-border bg-surface-subtle text-ink-muted'}"
      >
        {mode === 'edit'
          ? 'EDIT'
          : mode === 'duplicate'
            ? 'DUP'
            : mode === 'refund'
              ? 'REFUND'
              : 'NEW'}
      </span>
      {#if mode === 'refund' && seed.refundLink}
        <LinkBadge link={seed.refundLink} size="sm" />
      {/if}
      <input
        bind:this={memoInputEl}
        id="tx-memo"
        type="text"
        bind:value={memo}
        onkeydown={handleMemoKeyDown}
        aria-label="Transaction memo"
        placeholder={memoPlaceholder}
        class="min-w-0 flex-1 rounded-[3px] border border-transparent bg-transparent px-1.5 py-1 text-[14.5px] font-semibold tracking-tight text-ink placeholder:font-medium placeholder:text-ink-muted/60 hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
      />
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <!-- Kind Switch -->
      <div
        class="inline-flex overflow-hidden rounded-[3px] border border-border bg-surface text-[11px]"
      >
        <button
          type="button"
          onclick={() => (kind = 'standard')}
          class="border-r border-border px-2 py-0.5 font-medium transition-colors {kind ===
          'standard'
            ? 'bg-ink font-semibold text-surface'
            : 'text-ink-muted hover:text-ink'}"
        >
          Standard
        </button>
        <button
          type="button"
          onclick={() => (kind = 'exchange')}
          class="inline-flex items-center gap-1 px-2 py-0.5 font-medium transition-colors {kind ===
          'exchange'
            ? 'bg-exchange-soft font-semibold text-exchange'
            : 'text-ink-muted hover:text-ink'}"
        >
          <Icon name="arrows-exchange" size={11} />
          Exchange
        </button>
      </div>

      <!-- Status Toggle -->
      <TxStatusToggle bind:status title="Toggle Cleared / Pending ({mod}.)" />

      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[3px] border border-transparent p-1 text-ink-muted hover:border-border hover:bg-surface-hover hover:text-ink"
        aria-label="Close modal"
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  </div>

  <!-- Single Flat Hairline Metadata Strip: Date | Project | Tx Tags -->
  <TxMetaStrip
    bind:this={metaStripRef}
    bind:date
    bind:project
    bind:tags={txTags}
    bind:tagDraft={txTagDraft}
    bind:splitDateRef
    bind:projectInputEl
    bind:tagInputEl={txTagInputEl}
    projectItems={catalogItems.projects}
    tagItems={catalogItems.tags}
    dateTitle="Transaction date"
    projectTitle="Project (Tx-level)"
    projectPlaceholder="Optional project name..."
    projectAriaLabel="Transaction project"
    tagsTitle="Transaction tags"
    tagPlaceholder="+ add tx tag..."
    tagAriaLabel="Add transaction tag"
    stopEscapePropagation={false}
    onDateNavigateUp={() => void focusTextInput(memoInputEl, 'end')}
    onDateNavigateDown={() => void focusPostingField(0, 'account', 'end')}
    onProjectKeyDown={handleMetaFieldKeyDown}
    onTagKeyDown={handleMetaFieldKeyDown}
  />

  <!-- Body: Flat Hairline-Divided Postings Ledger Sheet -->
  <div class="flex-1 overflow-y-auto bg-surface">
    <div class="divide-y divide-border/80">
      {#each postings as row, idx (row.uid)}
        <PostingRowEditor
          bind:row={postings[idx]!}
          {idx}
          isActive={activeRowIdx === idx}
          canRemove={postings.length > 2}
          {hasOwnerColumn}
          {knownOwners}
          {ownerEmojis}
          {defaultCcy}
          {mod}
          expressionPreview={balanceAnalysis.expressionPreviews.get(row.uid)}
          accountItems={catalogItems.accounts}
          payeeItems={catalogItems.payees}
          tagItems={catalogItems.tags}
          currencyItems={catalogItems.currencies}
          bind:rowFieldEls
          {fieldRefKey}
          onFocusIn={() => (activeRowIdx = idx)}
          onRowKeyDown={(e) => handlePostingRowKeyDown(idx, e)}
          onAccountSelected={(val) => autofillCurrencyForAccount(idx, val, true)}
          onAccountInput={(val) => autofillCurrencyForAccount(idx, val, false)}
          onAmountKeyDown={(e) => handleAmountKeyDown(idx, e)}
          onAutoBalance={() => void autoBalanceRow(idx)}
          onDuplicate={() => void duplicateRow(idx)}
          onRemove={() => void removeRow(idx, false)}
        />
      {/each}
    </div>

    <!-- Flat Hairline Add-Row Strip -->
    <button
      type="button"
      onclick={() => void addPostingRow()}
      title="Add posting row"
      class="flex w-full items-center justify-center gap-1 border-t border-dashed border-border bg-surface-subtle/20 py-2 text-[11px] font-medium text-ink-muted transition-colors hover:bg-surface-subtle/60 hover:text-ink"
    >
      <Icon name="plus" size={12} />
      Add Row
    </button>

    <!-- Collapsible Exchange Trading Legs Preview -->
    {#if kind === 'exchange' && balanceAnalysis.tradingLegs.length > 0 && showTradingPreview}
      <div
        class="border-t border-exchange/30 bg-exchange-soft/45 px-4 py-2 text-[11.5px] text-exchange"
      >
        <div class="space-y-1">
          {#each balanceAnalysis.tradingLegs as leg (leg.account)}
            <div class="flex items-center justify-between">
              <span class="num font-medium">{leg.account}</span>
              <span class="num font-semibold">
                {formatAmountDisplay(leg.amount, { showPlus: true })}
                {leg.currency}
              </span>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if validationError}
      <div
        class="flex items-center gap-2 border-t border-negative/35 bg-negative-soft px-4 py-2 text-[11.5px] text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={13} />
        <span>{validationError}</span>
      </div>
    {/if}
  </div>

  <!-- Compact Footer: Sharp Balance Status Badge + ID on Left, Primary Ink CTA on Right -->
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/50 px-4 py-2.5"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {#if balanceAnalysis.overflowMessage}
        <span
          class="inline-flex items-center gap-1.5 rounded-[3px] border border-negative/35 bg-negative-soft px-2 py-0.5 text-[11px] font-medium text-negative"
        >
          <Icon name="alert-octagon" size={12} />
          <span class="truncate">{balanceAnalysis.overflowMessage}</span>
        </span>
      {:else if balanceAnalysis.invalidRows.length > 0}
        <span
          class="inline-flex items-center gap-1.5 rounded-[3px] border border-negative/35 bg-negative-soft px-2 py-0.5 text-[11px] font-medium text-negative"
        >
          <Icon name="alert-octagon" size={12} />
          <span class="truncate">
            Row #{balanceAnalysis.invalidRows[0]!.row}: {balanceAnalysis.invalidRows[0]!.message}
          </span>
        </span>
      {:else if kind === 'standard'}
        {#if balanceAnalysis.isBalancedStandard}
          <span
            data-testid="tx-balance-status"
            class="num inline-flex items-center gap-1.5 rounded-[3px] border border-positive/35 bg-positive-soft px-2 py-0.5 text-[11px] font-semibold text-positive"
            title="Balanced · Every currency sums strictly to 0"
          >
            <Icon name="check-circle" size={12} />
            <span>Balanced</span>
          </span>
        {:else if balanceAnalysis.nonZero.length > 0}
          <span
            data-testid="tx-balance-status"
            class="inline-flex items-center gap-1.5 rounded-[3px] border border-warning/35 bg-warning-soft px-2 py-0.5 text-[11px] font-medium text-warning"
          >
            <Icon name="alert-triangle" size={12} />
            <span class="num font-semibold">
              Δ {balanceAnalysis.nonZero
                .map(
                  ([c, v]) =>
                    `${formatAmountDisplay(formatExactDecimal(v), { showPlus: true })} ${c}`,
                )
                .join(' · ')}
            </span>
          </span>
        {:else}
          <span
            data-testid="tx-balance-status"
            class="num inline-flex items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2 py-0.5 text-[10.5px] text-ink-muted"
          >
            Enter amounts
          </span>
        {/if}
      {:else}
        <div
          data-testid="tx-balance-status"
          class="inline-flex flex-wrap items-center gap-1.5 rounded-[3px] border px-2 py-0.5 text-[11px] font-medium {balanceAnalysis.isValidExchange
            ? 'border-exchange/35 bg-exchange-soft text-exchange'
            : 'border-warning/35 bg-warning-soft text-warning'}"
        >
          <Icon name="arrows-exchange" size={12} />
          {#if balanceAnalysis.isValidExchange}
            <span>Exchange Mode</span>
            {#if balanceAnalysis.referenceRatio}
              <span class="num font-semibold opacity-90" title="Read-only reference ratio">
                · {balanceAnalysis.referenceRatio}
              </span>
            {/if}
            {#if balanceAnalysis.tradingLegs.length > 0}
              <button
                type="button"
                onclick={() => (showTradingPreview = !showTradingPreview)}
                class="inline-flex items-center gap-0.5 rounded-[2px] border border-exchange/30 bg-surface/60 px-1.5 py-0.2 text-[10px] font-semibold text-exchange hover:bg-surface"
              >
                {balanceAnalysis.tradingLegs.length} trading
                <Icon name={showTradingPreview ? 'chevron-down' : 'chevron-right'} size={10} />
              </button>
            {/if}
          {:else}
            <span>Exchange needs +/- currencies</span>
          {/if}
        </div>
      {/if}

      {#if editingId}
        <span class="num text-[10.5px] text-ink-muted/75">
          id {editingId}
        </span>
      {/if}
    </div>

    <div class="ml-auto flex items-center gap-1.5">
      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[3px] border border-border bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
      >
        Cancel
      </button>
      {#if mode !== 'refund'}
        <button
          type="button"
          disabled={saving}
          onclick={() => void submitForm(true)}
          class="inline-flex items-center gap-1.5 rounded-[3px] border border-border-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink hover:bg-surface-hover disabled:opacity-50"
          title="Save and open fresh form for next transaction (⇧{mod}↵)"
        >
          Save &amp; New
        </button>
      {/if}
      <button
        type="button"
        disabled={saving}
        onclick={() => void submitForm(false)}
        class="inline-flex items-center gap-1.5 rounded-[3px] bg-ink px-3.5 py-1.5 text-[11.5px] font-semibold text-surface hover:opacity-90 disabled:opacity-50"
        title="Save and close ({mod}↵)"
      >
        {saving
          ? 'Saving...'
          : mode === 'edit'
            ? 'Save Changes'
            : mode === 'refund'
              ? 'Save Refund'
              : 'Save Transaction'}
      </button>
    </div>
  </div>
</ModalShell>
