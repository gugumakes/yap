<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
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
    presentation = 'standalone',
    modalSeq,
    mode,
    initial,
    initialDate = null,
    initialAccount = null,
    sourceTxUpdate = null,
    refundLink = null,
  }: {
    presentation?: 'dock' | 'standalone';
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

  let activeMode = $state<'create' | 'edit' | 'duplicate' | 'refund'>(seed.mode);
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
  let receiptEl = $state<HTMLDivElement | null>(null);
  let splitDateRef = $state<SplitDateInput | null>(null);
  let metaStripRef = $state<TxMetaStrip | null>(null);
  let memoInputEl = $state<HTMLInputElement | null>(null);
  let projectInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let txTagInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let rowFieldEls = $state<Record<string, HTMLInputElement | null | undefined>>({});
  let feedSeq = $state<number>(0);
  let lastModalEscapeAt = 0;

  $effect(() => {
    if (ledger.commandPaletteOpen || ledger.shortcutsHelpOpen) {
      lastModalEscapeAt = 0;
    }
  });

  function serializeDraftSnapshot(): string {
    return JSON.stringify({
      date,
      kind,
      status,
      project: project.trim(),
      txTags,
      txTagDraft: txTagDraft.trim(),
      memo,
      postings: postings.map((p) => ({
        account: p.account,
        amount: p.amount,
        currency: p.currencyAutoFilled && !p.account.trim() && !p.amount.trim() ? '' : p.currency,
        payee: p.payee,
        tagsInput: p.tagsInput,
        links: p.links,
        memo: p.memo,
      })),
    });
  }

  let baselineSignature = $state<string>(serializeDraftSnapshot());
  const isDraftDirty = $derived(serializeDraftSnapshot() !== baselineSignature);

  $effect(() => {
    const dirty = isDraftDirty;
    untrack(() => {
      ledger.setDraftDirty(dirty, modalSeq);
    });
  });

  // Sync live draft date & editingId to LedgerStore (tracks rows/filter/archive/page/version so live edits never stall preview)
  $effect(() => {
    const curDate = date;
    const curEditId = editingId;
    const curPresentation = presentation;
    const _page = ledger.activePage;
    const _filter = ledger.filter;
    const _cutoff = ledger.registerCutoff;
    const _regPage = ledger.registerPage;
    const _regTotal = ledger.registerTotalCount;
    const _regVer = ledger.registerLoadedVersion;
    const _rows = ledger.registerRows;
    const _sort = ledger.sortDirection;
    const _viewMode = ledger.effectiveRegisterViewMode;
    const _archIdx = ledger.archiveIndex;
    const _openMonth = ledger.openArchiveMonth;
    const _archMonthVer = ledger.archiveMonthLoadedVersion;
    const _archMonthRows = ledger.archiveMonthRows;
    void _page;
    void _filter;
    void _cutoff;
    void _regPage;
    void _regTotal;
    void _regVer;
    void _rows;
    void _sort;
    void _viewMode;
    void _archIdx;
    void _openMonth;
    void _archMonthVer;
    void _archMonthRows;
    untrack(() => {
      ledger.setDraftSync(
        isValidIsoDate(curDate) ? curDate : null,
        curEditId,
        modalSeq,
        curPresentation !== 'standalone',
      );
    });
  });

  onDestroy(() => {
    ledger.clearDraftSync(modalSeq);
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
    activeMode === 'edit'
      ? t('Edit Transaction — add memo...')
      : activeMode === 'duplicate'
        ? t('Duplicate Transaction — add memo...')
        : activeMode === 'refund'
          ? t('Refund — add memo...')
          : t('New Transaction — add memo...'),
  );

  // Deterministic decorative barcode bars derived from editingId or date
  const barcodeBars = $derived.by(() => {
    const seedStr = String(editingId ?? date);
    let hash = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      hash ^= seedStr.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const bars: { x: number; w: number }[] = [];
    let x = 0;
    for (let b = 0; b < 18; b++) {
      const bit = (hash >>> (b % 24)) & 3;
      const w = bit === 0 ? 1 : bit === 3 ? 2.5 : 1.5;
      bars.push({ x, w });
      x += w + (b % 3 === 0 ? 2 : 1.25);
    }
    return { bars, totalW: Math.max(10, x) };
  });

  const showJournalContextStrip = $derived(
    presentation !== 'standalone' && ledger.activePage !== 'transactions',
  );

  const drawerPreview = $derived.by(() => {
    if (!showJournalContextStrip || !isValidIsoDate(date)) return null;
    if (ledger.draftDatePreview?.date === date && !ledger.draftDatePreview.loading) {
      return ledger.draftDatePreview;
    }
    return null;
  });

  const receiptRiseClass = $derived(
    presentation === 'standalone'
      ? ''
      : feedSeq === 0
        ? 'animate-paper-rise-initial'
        : feedSeq % 2 === 1
          ? 'animate-paper-rise-a'
          : 'animate-paper-rise-b',
  );

  const ledPulseClass = $derived(
    feedSeq === 0 ? '' : feedSeq % 2 === 1 ? 'animate-led-flash-a' : 'animate-led-flash-b',
  );

  onMount(() => {
    const firstUid = postings[0]?.uid;
    if (seed.mode === 'refund' && firstUid && rowFieldEls[fieldRefKey(firstUid, 'amount')]) {
      const input = rowFieldEls[fieldRefKey(firstUid, 'amount')];
      input?.focus({ preventScroll: true });
      input?.select();
    } else if (
      seed.mode === 'create' &&
      firstUid &&
      rowFieldEls[fieldRefKey(firstUid, 'account')]
    ) {
      focusTextInput(rowFieldEls[fieldRefKey(firstUid, 'account')], 'end', true);
    } else {
      focusDateField('year', true);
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
    preventScroll = false,
  ): boolean {
    if (!el) return false;
    el.focus({ preventScroll });
    const pos = caret === 'start' ? 0 : el.value.length;
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      // ignore inputs that do not support selection ranges
    }
    return true;
  }

  function focusDateField(part: SplitDatePart = 'year', preventScroll = false): boolean {
    if (!splitDateRef) return false;
    splitDateRef.focus(part, preventScroll);
    return true;
  }

  function focusAccountRow(uid: number | undefined, preventScroll = false) {
    if (uid === undefined) return;
    focusTextInput(rowFieldEls[fieldRefKey(uid, 'account')], 'end', preventScroll);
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
      validationError = t(
        'Cmd+Backspace deletes only completely empty rows (clear Account/Amount/Payee/Tags/Memo or click trash).',
      );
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
    const allowKeepOpen = keepOpenForNext && activeMode !== 'refund';
    // Defensive guard (P1.1): only 'edit' mode may ever pass an existing entity id
    const submitId = activeMode === 'edit' ? editingId : null;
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
        activeMode === 'refund' && seed.sourceTxUpdate
          ? await ledger.saveTransactionsBatch(
              {
                sourceTxUpdate: seed.sourceTxUpdate,
                transactions: [txPayload],
                description: txPayload.memo || t('Refund transaction'),
              },
              t('Refund saved'),
            )
          : await ledger.saveTransaction(txPayload);
      if (!ok) return;

      const rect = receiptEl?.getBoundingClientRect();
      const startRect =
        rect && rect.width > 0 && rect.height > 0
          ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
          : null;
      const targetEl =
        typeof document !== 'undefined'
          ? (document.querySelector<HTMLElement>(`[data-day-group="${date}"]`) ??
            document.querySelector<HTMLElement>(`[data-preview-date="${date}"]`) ??
            document.querySelector<HTMLElement>(`[data-month-spine="${date.slice(0, 7)}"]`) ??
            document.querySelector<HTMLElement>(`[data-opened-book="${date.slice(0, 7)}"]`))
          : null;
      const tRect = targetEl?.getBoundingClientRect();
      const targetRect =
        tRect && tRect.width > 0 && tRect.height > 0
          ? { left: tRect.left, top: tRect.top, width: tRect.width, height: tRect.height }
          : null;
      const firstLeg = built.postings[0];
      const summaryLine = firstLeg
        ? `${firstLeg.account.split(':').slice(-1)[0]} ${firstLeg.amount} ${firstLeg.currency}`
        : null;
      ledger.markJustPasted(date, txPayload.memo, submitId ?? ledger.lastSavedEntityId, {
        mutationKind: submitId !== null ? 'update' : 'create',
        startRect,
        targetRect,
        summaryLine,
      });

      if (allowKeepOpen) {
        // Continuous ticket feed (⇧⌘↵): tear off completed slip, pulse LED, extrude fresh slip upward & focus at 0ms
        feedSeq += 1;
        activeMode = 'create';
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
        baselineSignature = serializeDraftSnapshot();
        ledger.setDraftDirty(false, modalSeq);
        await tick();
        focusAccountRow(uid1, true);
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
      void submitForm(e.shiftKey && activeMode !== 'refund');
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

<div
  bind:this={modalEl}
  role="dialog"
  aria-modal={presentation === 'standalone' || ledger.activePage !== 'transactions'
    ? 'true'
    : undefined}
  aria-label={t('Transaction Form')}
  tabindex="-1"
  onkeydown={handleModalKeyDown}
  onfocusin={(e) => {
    if (isEditableTarget(e.target)) {
      lastModalEscapeAt = 0;
    }
  }}
  class="flex min-h-0 w-full flex-col justify-end overflow-visible overscroll-contain outline-none {presentation ===
  'standalone'
    ? 'mx-auto max-h-[90vh] max-w-[440px]'
    : ''}"
>
  <!-- Paper Chute: Thermal Receipt Extrudes UPWARD out of the Bottom NO.80 PRESS Slot -->
  <div class="paper-chute">
    <div
      bind:this={receiptEl}
      data-testid="pos-rising-receipt"
      data-feed-seq={feedSeq}
      class="rising-receipt flex flex-col {receiptRiseClass}"
    >
      <!-- Top Leading Upward-Facing Serrated Tear-Off Edge -->
      <div class="serrated-edge-top" aria-hidden="true"></div>

      <!-- L2 Thermal Carbon-Copy Slip Body -->
      <div
        class="flex max-h-[calc(100vh-192px)] min-h-0 flex-col overflow-hidden border-x border-border-strong bg-slip shadow-[0_-4px_18px_rgba(28,25,22,0.14)]"
      >
        <!-- Status & Mode Control Strip -->
        <div
          class="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-dashed border-border bg-paper px-3 py-1.5"
        >
          <div class="flex items-center gap-1.5">
            <span
              class="num shrink-0 rounded-[1.5px] border border-dashed px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.08em] {activeMode ===
              'refund'
                ? 'border-exchange/55 bg-exchange-soft text-exchange'
                : activeMode === 'edit'
                  ? 'border-accent/55 bg-accent-soft text-accent'
                  : 'border-ink/45 bg-surface-subtle text-ink'}"
            >
              {activeMode === 'edit'
                ? t('EDIT')
                : activeMode === 'duplicate'
                  ? t('DUP')
                  : activeMode === 'refund'
                    ? t('REFUND')
                    : t('NEW')}
            </span>
            {#if activeMode === 'refund' && seed.refundLink}
              <LinkBadge link={seed.refundLink} size="sm" />
            {/if}
          </div>

          <div class="flex items-center gap-1.5">
            <div
              class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
            >
              <button
                type="button"
                onclick={() => (kind = 'standard')}
                class="border-r border-border px-2 py-0.5 font-bold {kind === 'standard'
                  ? 'bg-ink text-slip'
                  : 'text-ink-muted hover:text-ink'}"
              >
                {t('Standard')}
              </button>
              <button
                type="button"
                onclick={() => (kind = 'exchange')}
                class="inline-flex items-center gap-1 px-2 py-0.5 font-bold {kind === 'exchange'
                  ? 'bg-exchange-soft text-exchange'
                  : 'text-ink-muted hover:text-ink'}"
              >
                <Icon name="arrows-exchange" size={10} />
                {t('Exchange')}
              </button>
            </div>

            <TxStatusToggle
              bind:status
              compact={true}
              title={t('Toggle Cleared / Pending ({0}.)', mod)}
            />
          </div>
        </div>

        {#if ledger.discardConfirmOpen}
          <div
            data-testid="unsaved-draft-guard"
            role="alert"
            class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-dashed border-negative/65 bg-negative-soft px-3 py-1.5 text-note text-negative"
          >
            <span class="font-bold">{t('Discard unsaved edits on this ticket?')}</span>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="keep-editing-draft"
                onclick={() => ledger.cancelDiscardDraft()}
                class="rounded-[1.5px] border border-border-strong bg-slip px-2 py-0.5 text-caption font-bold text-ink hover:bg-surface-hover"
              >
                {t('Keep Editing')}
              </button>
              <button
                type="button"
                data-testid="confirm-discard-draft"
                onclick={() => ledger.confirmDiscardDraft()}
                class="rounded-[1.5px] border border-negative bg-negative px-2 py-0.5 text-caption font-bold text-slip hover:opacity-90"
              >
                {t('Discard')}
              </button>
            </div>
          </div>
        {/if}

        <!-- Non-Register Context Strip: Target Date Entry Summary + Open in Journal -->
        {#if showJournalContextStrip}
          <div
            data-testid="drawer-date-summary"
            class="flex shrink-0 items-center justify-between gap-2 border-b border-dashed border-border bg-accent-soft/45 px-3 py-1 text-note"
          >
            <span class="num text-ink-secondary">
              {t('Folio')} <strong class="text-ink">{date}</strong>
              {#if drawerPreview}
                {#if drawerPreview.error}
                  · <span class="text-negative">{t('preview unavailable')}</span>
                {:else}
                  <span class="inline-block"
                    >{t(
                      '· {0} {1} on date',
                      drawerPreview.totalCount,
                      drawerPreview.totalCount === 1 ? t('entry') : t('entries'),
                    )}</span
                  >
                {/if}
              {/if}
            </span>
            <button
              type="button"
              data-testid="open-in-journal-btn"
              onclick={() => ledger.navigate('transactions')}
              class="shrink-0 rounded-[1.5px] border border-accent/55 bg-slip px-1.5 py-[1px] text-caption font-bold text-accent hover:border-accent"
            >
              {t('Open in Journal →')}
            </button>
          </div>
        {/if}

        <!-- Large Ink Memo Field -->
        <div class="shrink-0 border-b border-dashed border-border px-3 py-1.5">
          <input
            bind:this={memoInputEl}
            id="tx-memo"
            type="text"
            bind:value={memo}
            onkeydown={handleMemoKeyDown}
            aria-label={t('Transaction memo')}
            placeholder={memoPlaceholder}
            class="ink-display-input w-full rounded-[1.5px] border border-transparent bg-transparent px-1 py-0.5 text-section leading-[1.35] text-ink placeholder:text-ink-muted/60 hover:border-border focus:border-accent focus:bg-paper/45 focus:outline-none"
          />
        </div>

        <!-- Date (YYYY-MM-DD) + Dashed Project & Tx Tags Strip -->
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
          dateTitle={t('Transaction date')}
          projectTitle={t('Project (Tx-level)')}
          projectPlaceholder={t('Optional project name...')}
          projectAriaLabel={t('Transaction project')}
          tagsTitle={t('Transaction tags')}
          tagPlaceholder={t('+ add tx tag...')}
          tagAriaLabel={t('Add transaction tag')}
          stopEscapePropagation={false}
          onDateNavigateUp={() => void focusTextInput(memoInputEl, 'end')}
          onDateNavigateDown={() => void focusPostingField(0, 'account', 'end')}
          onProjectKeyDown={handleMetaFieldKeyDown}
          onTagKeyDown={handleMetaFieldKeyDown}
        />

        <!-- Scrollable Postings & Exchange Trading Zone -->
        <div class="min-h-0 flex-1 overflow-y-auto bg-slip">
          <div class="divide-y divide-dashed divide-border/85">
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

          <!-- Dashed Add-Row Strip -->
          <button
            type="button"
            onclick={() => void addPostingRow()}
            title={t('Add posting row')}
            class="flex w-full items-center justify-center gap-1 border-y border-dashed border-border bg-paper/55 py-1.5 text-note font-bold text-ink-muted hover:bg-surface-hover hover:text-ink"
          >
            <Icon name="plus" size={11.5} />
            {t('Add Row')}
          </button>

          <!-- Carbon-Copy Blue Dashed Exchange Trading Legs Box -->
          {#if kind === 'exchange' && balanceAnalysis.tradingLegs.length > 0 && showTradingPreview}
            <div
              class="m-2.5 rounded-[2px] border border-dashed border-exchange/60 bg-exchange-soft/55 px-3 py-2 text-note text-exchange"
            >
              <div
                class="mb-1 flex items-center justify-between border-b border-dashed border-exchange/35 pb-1 text-caption font-bold uppercase tracking-[0.06em]"
              >
                <span>{t('AUTO TRADING LEGS')}</span>
                {#if balanceAnalysis.referenceRatio}
                  <span class="num">{balanceAnalysis.referenceRatio}</span>
                {/if}
              </div>
              <div class="space-y-1">
                {#each balanceAnalysis.tradingLegs as leg (leg.account)}
                  <div class="flex items-center justify-between gap-2">
                    <span class="num truncate font-bold">{leg.account}</span>
                    <span class="num shrink-0 font-bold">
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
              class="m-2.5 flex items-start gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2.5 py-2 text-note text-negative"
              role="alert"
            >
              <Icon name="alert-octagon" size={13} class="mt-0.5 shrink-0" />
              <span>{validationError}</span>
            </div>
          {/if}
        </div>

        <!-- Double-Ruled Checksum & Ticket Barcode Foot -->
        <div class="accounting-double-rule-top shrink-0 bg-paper px-3 py-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 flex-wrap items-center gap-1.5">
              {#if balanceAnalysis.overflowMessage}
                <span
                  class="inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2 py-0.5 text-note font-bold text-negative"
                >
                  <Icon name="alert-octagon" size={11.5} />
                  <span class="truncate">{balanceAnalysis.overflowMessage}</span>
                </span>
              {:else if balanceAnalysis.invalidRows.length > 0}
                <span
                  class="inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2 py-0.5 text-note font-bold text-negative"
                >
                  <Icon name="alert-octagon" size={11.5} />
                  <span class="truncate">
                    {t(
                      'Row #{0}: {1}',
                      balanceAnalysis.invalidRows[0]!.row,
                      balanceAnalysis.invalidRows[0]!.message,
                    )}
                  </span>
                </span>
              {:else if kind === 'standard'}
                {#if balanceAnalysis.isBalancedStandard}
                  <span
                    data-testid="tx-balance-status"
                    class="num inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-positive/55 bg-positive-soft px-2 py-0.5 text-note font-bold text-positive"
                    title={t('Balanced · Every currency sums strictly to 0')}
                  >
                    <Icon name="check-circle" size={11.5} />
                    <span>{t('Balanced')}</span>
                  </span>
                {:else if balanceAnalysis.nonZero.length > 0}
                  <span
                    data-testid="tx-balance-status"
                    class="inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-warning/60 bg-warning-soft px-2 py-0.5 text-note font-bold text-warning"
                  >
                    <Icon name="alert-triangle" size={11.5} />
                    <span class="num">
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
                    class="num inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-border-strong bg-slip px-2 py-0.5 text-caption text-ink-muted"
                  >
                    {t('Enter amounts')}
                  </span>
                {/if}
              {:else}
                <div
                  data-testid="tx-balance-status"
                  class="inline-flex flex-wrap items-center gap-1 rounded-[1.5px] border border-dashed px-2 py-0.5 text-note font-bold {balanceAnalysis.isValidExchange
                    ? 'border-exchange/55 bg-exchange-soft text-exchange'
                    : 'border-warning/60 bg-warning-soft text-warning'}"
                >
                  <Icon name="arrows-exchange" size={11.5} />
                  {#if balanceAnalysis.isValidExchange}
                    <span>{t('Exchange Mode')}</span>
                    {#if balanceAnalysis.referenceRatio}
                      <span class="num opacity-90" title={t('Read-only reference ratio')}>
                        · {balanceAnalysis.referenceRatio}
                      </span>
                    {/if}
                    {#if balanceAnalysis.tradingLegs.length > 0}
                      <button
                        type="button"
                        onclick={() => (showTradingPreview = !showTradingPreview)}
                        class="inline-flex items-center gap-0.5 rounded-[1.5px] border border-exchange/40 bg-slip px-1 text-caption font-bold text-exchange"
                      >
                        {t('{0} trading', balanceAnalysis.tradingLegs.length)}
                        <Icon
                          name={showTradingPreview ? 'chevron-down' : 'chevron-right'}
                          size={9.5}
                        />
                      </button>
                    {/if}
                  {:else}
                    <span>{t('Exchange needs +/- currencies')}</span>
                  {/if}
                </div>
              {/if}
            </div>

            <!-- Decorative Ticket Barcode + Optional Entity ID -->
            <div class="ml-auto flex shrink-0 items-center gap-2">
              {#if editingId}
                <span class="num text-caption text-ink-muted">
                  {t('id {0}', editingId)}
                </span>
              {/if}
              <svg
                width="52"
                height="14"
                viewBox="0 0 {barcodeBars.totalW} 14"
                class="text-ink/55"
                aria-hidden="true"
              >
                {#each barcodeBars.bars as b, bIdx (bIdx)}
                  <rect x={b.x} y="1" width={b.w} height="12" fill="currentColor" />
                {/each}
              </svg>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- L3 Stationary Bottom Industrial Matte Metal Base: NO.80 PRESS -->
  <div
    data-testid="pos-printer-base"
    class="relative z-10 shrink-0 rounded-t-[8px] border border-b-0 border-bezel-edge bg-bezel px-3 pt-1.5 pb-2.5 text-[#efe9dc] shadow-[0_-6px_24px_rgba(0,0,0,0.28)] select-none"
  >
    <!-- Top Recessed Paper Feed Slot -->
    <div
      class="mb-2 h-[6px] rounded-[2px] border border-bezel-edge bg-black/80 shadow-inner"
      aria-hidden="true"
    ></div>

    <!-- Printer Identification Row -->
    <div class="mb-2 flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <span
          class="h-[6px] w-[6px] rounded-[1px] bg-[#4ec493] shadow-[0_0_5px_rgba(78,196,147,0.65)] {ledPulseClass}"
          aria-hidden="true"
        ></span>
        <span class="num text-caption font-bold uppercase tracking-[0.14em] text-[#efe9dc]">
          NO.80 PRESS
        </span>
        <span class="num text-caption uppercase tracking-[0.06em] text-[#8f8679]">
          {t('· DOUBLE-ENTRY TICKET')}
        </span>
      </div>

      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[1.5px] border border-transparent p-0.5 text-[#b8b0a1] hover:border-bezel-edge hover:text-[#efe9dc]"
        aria-label={t('Close modal')}
        title={t('Close printer (Esc×2)')}
      >
        <Icon name="x" size={13} />
      </button>
    </div>

    <!-- Tactile Mechanical Submit Keys (zero .kbd classes to honor main workbench contract) -->
    <div class="flex flex-wrap items-center justify-between gap-1.5">
      <button
        type="button"
        onclick={() => ledger.closeModal(modalSeq)}
        class="rounded-[2px] border border-bezel-edge bg-[#292724] px-2.5 py-1 text-note font-bold text-[#cfc7b8] hover:border-[#524c44] hover:text-[#efe9dc]"
      >
        {t('Cancel')}
      </button>

      <div class="ml-auto flex items-center gap-1.5">
        {#if activeMode !== 'refund'}
          <button
            type="button"
            disabled={saving}
            onclick={() => void submitForm(true)}
            class="inline-flex items-center gap-1 rounded-[2px] border border-[#595249] bg-[#312e29] px-2.5 py-1 text-note font-bold text-[#f4efe4] hover:border-[#787064] hover:bg-[#3b3731] disabled:opacity-50"
            title={t(
              'Tear off, paste into ledger, and feed next blank slip immediately (⇧{0}↵)',
              mod,
            )}
          >
            <span>{t('Save & New')}</span>
          </button>
        {/if}
        <button
          type="button"
          disabled={saving}
          onclick={() => void submitForm(false)}
          class="inline-flex items-center gap-1.5 rounded-[3px] border border-slip bg-slip px-3 py-1 text-note font-bold text-ink hover:bg-paper disabled:opacity-50"
          title={t('Tear off, paste into ledger, and retract printer ({0}↵)', mod)}
        >
          <Icon name="scissors" size={11.5} />
          <span>
            {saving
              ? t('Saving...')
              : activeMode === 'edit'
                ? t('Save Changes')
                : activeMode === 'refund'
                  ? t('Save Refund')
                  : t('Save Transaction')}
          </span>
        </button>
      </div>
    </div>
  </div>
</div>
