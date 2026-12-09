<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import type {
    AutoBalanceOutcome,
    IsoDate,
    PostingInput,
    TransactionDto,
    TxKind,
    TxStatus,
    UpsertTransactionInput,
  } from "../../api/types";
  import FuzzyCombobox from "../../lib/components/FuzzyCombobox.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import SplitDateInput, {
    type SplitDatePart,
  } from "../../lib/components/SplitDateInput.svelte";
  import TagTokenInput from "../../lib/components/TagTokenInput.svelte";
  import { isValidIsoDate, todayIso } from "../../lib/date";
  import {
    addExact,
    computeReadOnlyRatio,
    DecimalOverflowError,
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
    isNegativeExact,
    isPositiveExact,
    isValidCurrencyCode,
    isZeroExact,
    negExact,
    parsePostingAmountResult,
    ZERO_DECIMAL,
    type ExactDecimal,
  } from "../../lib/decimal";
  import type { FuzzyItem } from "../../lib/fuzzy";
  import {
    DOUBLE_ESC_WINDOW_MS,
    hasPrimaryMod,
    isComposing,
    isEditableTarget,
    modKeyLabel,
  } from "../../lib/shortcuts";
  import { ledger } from "../../state/ledger.svelte";
  import { parsePostingAccountDisplay } from "../register/registerLayout";
  import {
    buildAutoBalanceRequest,
    findFirstEmptyPostingTarget,
    isPostingRowEmpty,
    POSTING_FIELD_ORDER,
    type DraftPostingLike,
    type PostingFieldKey,
  } from "./autoBalance";
  import { formatPostingLinkLabel } from "./postingActions";
  import { rootBarClass } from "../../lib/utils";

  interface DraftPosting extends DraftPostingLike {
    uid: number;
    currencyAutoFilled: boolean;
    links: string[];
  }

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
    mode: "create" | "edit" | "duplicate" | "refund";
    initial: TransactionDto | null;
    initialDate?: IsoDate | null;
    initialAccount?: string | null;
    sourceTxUpdate?: UpsertTransactionInput | null;
    refundLink?: string | null;
  } = $props();

  let nextUid = 1;
  const defaultCcy = ledger.summary?.displayCurrency ?? "CNY";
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
          payee: p.payee ?? "",
          tagsInput: p.tags.join(", "),
          links: seed.mode === "duplicate" ? [] : [...(p.links ?? [])],
          memo: p.memo ?? "",
        }));
      }
    }
    const prefillAcc =
      seed.mode === "create" && seed.initialAccount ? seed.initialAccount : "";
    const prefillDef = prefillAcc
      ? ledger.catalog.accounts.find((a) => a.name === prefillAcc)
      : undefined;
    const prefillCcy =
      prefillDef?.autofillCurrency ??
      (prefillDef?.allowedCurrencies.length === 1
        ? prefillDef.allowedCurrencies[0]!
        : "");
    return [
      {
        uid: nextUid++,
        account: prefillAcc,
        amount: "",
        currency: prefillCcy,
        currencyAutoFilled: Boolean(prefillCcy),
        payee: "",
        tagsInput: "",
        links: [],
        memo: "",
      },
      {
        uid: nextUid++,
        account: "",
        amount: "",
        currency: "",
        currencyAutoFilled: false,
        payee: "",
        tagsInput: "",
        links: [],
        memo: "",
      },
    ];
  }

  const initialRows = initPostings();
  let editingId = $state<number | null>(
    seed.mode === "edit" && seed.initial ? seed.initial.id : null,
  );
  let date = $state<string>(
    seed.mode === "edit" && seed.initial
      ? seed.initial.date
      : seed.initialDate && isValidIsoDate(seed.initialDate)
        ? seed.initialDate
        : todayIso(),
  );
  let kind = $state<TxKind>(seed.initial?.kind ?? "standard");
  let status = $state<TxStatus>(seed.initial?.status ?? "cleared");
  let project = $state<string>(seed.initial?.project ?? "");
  let txTags = $state<string[]>(seed.initial ? [...seed.initial.tags] : []);
  let txTagDraft = $state<string>("");
  let memo = $state<string>(seed.initial?.memo ?? "");
  let postings = $state<DraftPosting[]>(initialRows);
  let activeRowIdx = $state<number>(0);
  let showTradingPreview = $state<boolean>(true);
  let validationError = $state<string | null>(null);
  let saving = $state<boolean>(false);

  const mod = modKeyLabel();

  let modalEl = $state<HTMLDivElement | null>(null);
  let splitDateRef = $state<SplitDateInput | null>(null);
  let memoInputEl = $state<HTMLInputElement | null>(null);
  let projectInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let txTagInputEl = $state<HTMLInputElement | null | undefined>(undefined);
  let rowFieldEls = $state<Record<string, HTMLInputElement | null | undefined>>(
    {},
  );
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

  const memoPlaceholder = $derived(
    mode === "edit"
      ? "Edit Transaction — add memo..."
      : mode === "duplicate"
        ? "Duplicate Transaction — add memo..."
        : mode === "refund"
          ? "Refund — add memo..."
          : "New Transaction — add memo...",
  );

  function amountToneClass(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "text-ink";
    const parsed = parsePostingAmountResult(trimmed);
    if (!parsed.ok) return "text-negative";
    if (isPositiveExact(parsed.value.sum)) return "text-positive";
    if (isNegativeExact(parsed.value.sum)) return "text-negative";
    return "text-ink";
  }

  // Autocomplete items derived from catalog (with recency + frequency metadata)
  const accountItems = $derived<FuzzyItem[]>(
    ledger.catalog.accounts.map((a) => ({
      value: a.name,
      sublabel:
        a.allowedCurrencies.length > 0
          ? a.allowedCurrencies.join("/")
          : (a.autofillCurrency ?? a.rootType),
      usageCount: a.usageCount,
      lastUsedDate: a.lastUsedDate ?? null,
    })),
  );

  const payeeItems = $derived<FuzzyItem[]>(
    ledger.catalog.payees.map((p) => ({
      value: p.name,
      sublabel: `${p.usageCount}×`,
      usageCount: p.usageCount,
      lastUsedDate: p.lastUsedDate ?? null,
    })),
  );

  const projectItems = $derived<FuzzyItem[]>(
    ledger.catalog.projects.map((p) => ({
      value: p.name,
      label: p.name,
      sublabel: p.status,
      usageCount: p.usageCount,
      lastUsedDate: p.lastUsedDate ?? null,
    })),
  );

  const tagItems = $derived<FuzzyItem[]>(
    ledger.catalog.tags.map((t) => ({
      value: t.name,
      label: `#${t.name}`,
      sublabel: `${t.usageCount}×`,
      usageCount: t.usageCount,
      lastUsedDate: t.lastUsedDate ?? null,
    })),
  );

  const currencyItems = $derived<FuzzyItem[]>(
    ledger.catalog.currencies.map((c) => ({ value: c })),
  );

  // Live exact BigInt balance analysis per currency (ZERO floats, strict i128 bounds!)
  const balanceAnalysis = $derived.by(() => {
    const sums = new Map<string, ExactDecimal>();
    const invalidRows: { row: number; message: string }[] = [];
    const expressionPreviews = new Map<number, string>();
    let overflowMessage: string | null = null;

    postings.forEach((p, idx) => {
      const ccy = p.currency.trim().toUpperCase();
      const raw = p.amount.trim();
      if (!raw) return;

      const parsedRes = parsePostingAmountResult(raw);
      if (!parsedRes.ok) {
        invalidRows.push({ row: idx + 1, message: parsedRes.message });
        return;
      }
      if (parsedRes.value.terms.length > 1) {
        expressionPreviews.set(
          p.uid,
          formatAmountDisplay(formatExactDecimal(parsedRes.value.sum)),
        );
      }
      if (!ccy) return;

      try {
        const prev = sums.get(ccy) ?? ZERO_DECIMAL;
        sums.set(ccy, addExact(prev, parsedRes.value.sum));
      } catch (err) {
        if (err instanceof DecimalOverflowError) {
          overflowMessage = err.message;
        } else {
          throw err;
        }
      }
    });

    const entries = [...sums.entries()].sort(([a], [b]) => a.localeCompare(b));
    const nonZero = entries.filter(([, v]) => !isZeroExact(v));
    const currenciesUsed = entries.map(([c]) => c);

    const tradingLegs: { account: string; currency: string; amount: string }[] =
      [];
    for (const [currency, net] of nonZero) {
      try {
        const neg = negExact(net);
        tradingLegs.push({
          account: `Equity:Trading:${currency}`,
          currency,
          amount: formatExactDecimal(
            neg,
            Math.max(net.scale, defaultDisplayDecimals(currency)),
          ),
        });
      } catch (err) {
        if (err instanceof DecimalOverflowError) {
          overflowMessage = err.message;
        } else {
          throw err;
        }
      }
    }

    const hasNegCurrency = nonZero.some(([, v]) => isNegativeExact(v));
    const hasPosCurrency = nonZero.some(([, v]) => isPositiveExact(v));

    let referenceRatio: string | null = null;
    if (kind === "exchange" && !overflowMessage) {
      const negs = nonZero.filter(([, v]) => isNegativeExact(v));
      const pos = nonZero.filter(([, v]) => isPositiveExact(v));
      if (negs.length === 1 && pos.length === 1) {
        const [fromCcy, fromVal] = negs[0]!;
        const [toCcy, toVal] = pos[0]!;
        const ratio = computeReadOnlyRatio(
          formatExactDecimal(fromVal),
          formatExactDecimal(toVal),
          4,
        );
        if (ratio) {
          referenceRatio = `1 ${fromCcy} ≈ ${ratio} ${toCcy}`;
        }
      }
    }

    const isBalancedStandard =
      invalidRows.length === 0 &&
      !overflowMessage &&
      nonZero.length === 0 &&
      entries.length > 0;
    const isValidExchange =
      invalidRows.length === 0 &&
      !overflowMessage &&
      hasNegCurrency &&
      hasPosCurrency &&
      nonZero.length >= 2;

    return {
      entries,
      nonZero,
      currenciesUsed,
      invalidRows,
      expressionPreviews,
      overflowMessage,
      tradingLegs,
      hasNegCurrency,
      hasPosCurrency,
      referenceRatio,
      isBalancedStandard,
      isValidExchange,
    };
  });

  onMount(() => {
    const firstUid = postings[0]?.uid;
    if (
      seed.mode === "refund" &&
      firstUid &&
      rowFieldEls[fieldRefKey(firstUid, "amount")]
    ) {
      const input = rowFieldEls[fieldRefKey(firstUid, "amount")];
      input?.focus();
      input?.select();
    } else if (
      seed.mode === "create" &&
      firstUid &&
      rowFieldEls[fieldRefKey(firstUid, "account")]
    ) {
      focusTextInput(rowFieldEls[fieldRefKey(firstUid, "account")], "end");
    } else {
      focusDateField("year");
    }
  });

  function parseCsvTags(raw: string): string[] {
    return [
      ...new Set(
        raw
          .split(/[,\s]+/)
          .map((t) => t.replace(/^#/, "").trim())
          .filter(Boolean),
      ),
    ];
  }

  function addTxTag(raw?: string) {
    const candidate = (raw ?? txTagDraft).replace(/^#/, "").trim();
    if (!candidate) return;
    if (!txTags.includes(candidate)) {
      txTags = [...txTags, candidate];
    }
    txTagDraft = "";
  }

  function removeTxTag(tag: string) {
    txTags = txTags.filter((t) => t !== tag);
  }

  function autofillCurrencyForAccount(
    idx: number,
    accName: string,
    forceFromSelect: boolean,
  ) {
    const row = postings[idx];
    if (!row) return;
    const def = ledger.catalog.accounts.find((a) => a.name === accName.trim());
    if (!def) return;
    const suggested =
      def.autofillCurrency ??
      (def.allowedCurrencies.length === 1 ? def.allowedCurrencies[0]! : null);
    if (!suggested) return;
    if (
      forceFromSelect ||
      def.allowedCurrencies.length === 1 ||
      !row.currency.trim() ||
      row.currencyAutoFilled
    ) {
      row.currency = suggested;
      row.currencyAutoFilled = true;
    }
  }

  function onAccountSelected(idx: number, accName: string) {
    autofillCurrencyForAccount(idx, accName, true);
  }

  function onAccountInput(idx: number, accName: string) {
    autofillCurrencyForAccount(idx, accName, false);
  }

  function focusTextInput(
    el: HTMLInputElement | null | undefined,
    caret: "start" | "end" = "end",
  ): boolean {
    if (!el) return false;
    el.focus();
    const pos = caret === "start" ? 0 : el.value.length;
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      // ignore inputs that do not support selection ranges
    }
    return true;
  }

  function focusDateField(part: SplitDatePart = "year"): boolean {
    if (!splitDateRef) return false;
    splitDateRef.focus(part);
    return true;
  }

  function focusAccountRow(uid: number | undefined) {
    if (uid === undefined) return;
    focusTextInput(rowFieldEls[fieldRefKey(uid, "account")], "end");
  }

  function focusPostingField(
    targetIdx: number,
    field: PostingFieldKey,
    caret: "start" | "end" = "end",
  ): boolean {
    const row = postings[targetIdx];
    if (!row) return false;
    const el =
      rowFieldEls[fieldRefKey(row.uid, field)] ??
      rowFieldEls[fieldRefKey(row.uid, "account")];
    if (!focusTextInput(el, caret)) return false;
    activeRowIdx = targetIdx;
    return true;
  }

  function focusFirstEmptyPosting(): boolean {
    const target = findFirstEmptyPostingTarget(postings);
    if (!target) return false;
    return focusPostingField(target.rowIndex, target.field, "end");
  }

  async function addPostingRow() {
    const uid = nextUid++;
    postings = [
      ...postings,
      {
        uid,
        account: "",
        amount: "",
        currency: "",
        currencyAutoFilled: false,
        payee: "",
        tagsInput: "",
        links: [],
        memo: "",
      },
    ];
    activeRowIdx = postings.length - 1;
    await tick();
    focusAccountRow(uid);
  }

  async function duplicateRow(idx: number) {
    const src = postings[idx];
    if (!src) return;
    const uid = nextUid++;
    const copy: DraftPosting = {
      uid,
      account: src.account,
      amount: "",
      currency: src.currency,
      currencyAutoFilled: src.currencyAutoFilled,
      payee: "",
      tagsInput: src.tagsInput,
      links: [],
      memo: "",
    };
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
        "Cmd+Backspace deletes only completely empty rows (clear Account/Amount/Payee/Tags/Memo or click trash).";
      return;
    }
    validationError = null;
    postings = postings.filter((_, i) => i !== idx);
    activeRowIdx = Math.max(0, Math.min(idx - 1, postings.length - 1));
    await tick();
    focusAccountRow(postings[activeRowIdx]?.uid);
  }

  let autoBalanceSeq = 0;

  async function autoBalanceRow(
    targetIdx: number,
    focusNextOnNoop = false,
  ): Promise<boolean> {
    if (ledger.isMutationsLocked) return false;
    const targetRow = postings[targetIdx];
    if (!targetRow) return false;
    validationError = null;

    const seq = ++autoBalanceSeq;
    const targetUid = targetRow.uid;
    const request = buildAutoBalanceRequest(postings, targetIdx, kind);
    const snapshot = postings
      .map((p) => `${p.uid}:${p.amount}:${p.currency}`)
      .join("|");

    let outcome: AutoBalanceOutcome;
    try {
      outcome = await ledger.api.autoBalancePostings(request);
    } catch (err) {
      console.log("failed to get autobalance");
      if (seq !== autoBalanceSeq) return false;
      validationError = err instanceof Error ? err.message : String(err);
      return false;
    }

    if (seq !== autoBalanceSeq) return false;
    const currentSnapshot = postings
      .map((p) => `${p.uid}:${p.amount}:${p.currency}`)
      .join("|");
    if (currentSnapshot !== snapshot) return false;
    const liveIdx = postings.findIndex((p) => p.uid === targetUid);
    if (liveIdx < 0) return false;

    if (outcome.kind === "error") {
      validationError = outcome.message;
      return false;
    }
    if (outcome.kind === "switch-exchange") {
      kind = "exchange";
      showTradingPreview = true;
      return true;
    }
    if (outcome.kind === "filled") {
      postings[liveIdx]!.currency = outcome.currency;
      postings[liveIdx]!.amount = outcome.amount;
      postings[liveIdx]!.currencyAutoFilled = false;
      return true;
    }
    if (focusNextOnNoop) {
      focusPostingField(liveIdx, "currency", "end");
    }
    return false;
  }

  function buildInput():
    | { ok: true; postings: PostingInput[] }
    | { ok: false; error: string } {
    if (!isValidIsoDate(date)) {
      return { ok: false, error: "Date must be a valid YYYY-MM-DD value." };
    }

    const activeRows: { rowNum: number; row: DraftPosting }[] = [];
    postings.forEach((p, idx) => {
      if (!isPostingRowEmpty(p)) {
        activeRows.push({ rowNum: idx + 1, row: p });
      }
    });

    if (activeRows.length < 2) {
      return { ok: false, error: "At least 2 postings are required." };
    }

    const out: PostingInput[] = [];
    for (const { rowNum, row: r } of activeRows) {
      if (!r.account.trim()) {
        return {
          ok: false,
          error: `Posting #${rowNum} is incomplete: account is required.`,
        };
      }
      const parsedRes = parsePostingAmountResult(r.amount);
      if (!parsedRes.ok) {
        return { ok: false, error: `Posting #${rowNum}: ${parsedRes.message}` };
      }
      const normalizedCcy = r.currency.trim().toUpperCase();
      if (!isValidCurrencyCode(normalizedCcy)) {
        return {
          ok: false,
          error: `Posting #${rowNum}: currency "${r.currency.trim()}" must use uppercase letters [A-Z] only.`,
        };
      }
      out.push({
        account: r.account.trim(),
        amount: parsedRes.value.canonical,
        currency: normalizedCcy,
        payee: r.payee.trim() || null,
        tags: parseCsvTags(r.tagsInput),
        ...(r.links.length > 0 ? { links: [...r.links] } : {}),
        memo: r.memo.trim() || null,
      });
    }

    if (balanceAnalysis.overflowMessage) {
      return { ok: false, error: balanceAnalysis.overflowMessage };
    }

    if (kind === "standard" && !balanceAnalysis.isBalancedStandard) {
      const diffStr = balanceAnalysis.nonZero
        .map(([c, v]) => `${formatExactDecimal(v)} ${c}`)
        .join(", ");
      return {
        ok: false,
        error: `Standard transaction does not sum to zero (${diffStr || "missing amounts"}). Press '=' to auto-balance or switch to Exchange.`,
      };
    }

    if (kind === "exchange" && !balanceAnalysis.isValidExchange) {
      return {
        ok: false,
        error:
          "Exchange transaction requires at least one net-negative currency and one net-positive currency.",
      };
    }

    return { ok: true, postings: out };
  }

  async function submitForm(keepOpenForNext: boolean) {
    if (saving || ledger.isMutationsLocked) return;
    validationError = null;
    splitDateRef?.commitDraft();
    if (txTagDraft.trim()) addTxTag();
    const empty_idx = postings.reduce<number[]>((acc, item, index) => {
      if (!item.amount.trim()) acc.push(index);
      return acc;
    }, []);
    if (empty_idx.length == 1) {
      await autoBalanceRow(empty_idx[0], false);
    }
    const built = buildInput();
    if (!built.ok) {
      validationError = built.error;
      return;
    }

    saving = true;
    const mySeq = modalSeq;
    // Defensive guard (P1.1): only 'edit' mode may ever pass an existing entity id
    const submitId = seed.mode === "edit" ? editingId : null;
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
        seed.mode === "refund" && seed.sourceTxUpdate
          ? await ledger.saveTransactionsBatch(
              {
                sourceTxUpdate: seed.sourceTxUpdate,
                transactions: [txPayload],
                description: txPayload.memo || "Refund transaction",
              },
              "Refund saved",
            )
          : await ledger.saveTransaction(txPayload);
      if (!ok) return;

      if (keepOpenForNext) {
        editingId = null;
        kind = "standard";
        status = "cleared";
        project = "";
        txTags = [];
        txTagDraft = "";
        memo = "";
        const uid1 = nextUid++;
        const uid2 = nextUid++;
        rowFieldEls = {};
        postings = [
          {
            uid: uid1,
            account: "",
            amount: "",
            currency: "",
            currencyAutoFilled: false,
            payee: "",
            tagsInput: "",
            links: [],
            memo: "",
          },
          {
            uid: uid2,
            account: "",
            amount: "",
            currency: "",
            currencyAutoFilled: false,
            payee: "",
            tagsInput: "",
            links: [],
            memo: "",
          },
        ];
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

    if (e.key === "ArrowDown") {
      if (focusDateField("year")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleProjectKeyDown(e: KeyboardEvent) {
    if (
      isComposing(e) ||
      e.defaultPrevented ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen
    )
      return;
    if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;

    if (e.key === "ArrowUp") {
      if (focusTextInput(memoInputEl, "end")) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      if (focusPostingField(0, "account", "end")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleTxTagKeyDown(e: KeyboardEvent) {
    if (
      isComposing(e) ||
      e.defaultPrevented ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen
    )
      return;

    if ((e.key === "Enter" || e.key === ",") && txTagDraft.trim()) {
      e.preventDefault();
      addTxTag();
      return;
    }

    if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;

    if (e.key === "ArrowUp") {
      if (focusTextInput(memoInputEl, "end")) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      if (focusPostingField(0, "account", "end")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function handleAmountKeyDown(idx: number, e: KeyboardEvent) {
    if (isComposing(e)) return;

    if (e.key === "=" && !hasPrimaryMod(e) && !e.altKey) {
      e.preventDefault();
      void autoBalanceRow(idx);
      return;
    }

    if (
      e.key === "Tab" &&
      !e.shiftKey &&
      !hasPrimaryMod(e) &&
      idx === postings.length - 1 &&
      !postings[idx]!.amount.trim()
    ) {
      const hasOtherAmount = postings.some(
        (p, i) => i !== idx && p.amount.trim().length > 0,
      );
      if (hasOtherAmount && !ledger.isMutationsLocked) {
        e.preventDefault();
        void autoBalanceRow(idx, true);
      }
    }
  }

  function resolvePostingField(
    idx: number,
    target: EventTarget | null,
  ): PostingFieldKey | null {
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
    if (field === "account") {
      return focusDateField("year");
    }
    if (field === "payee" || field === "tagsInput") {
      return focusTextInput(projectInputEl, "end");
    }
    return focusTextInput(txTagInputEl, "end");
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

    if (e.key === "ArrowDown") {
      if (
        idx + 1 < postings.length &&
        focusPostingField(idx + 1, field, "end")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (e.key === "ArrowUp") {
      if (idx > 0) {
        if (focusPostingField(idx - 1, field, "end")) {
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
    if (isComposing(e) || ledger.commandPaletteOpen || ledger.shortcutsHelpOpen)
      return;

    if (e.key === "Escape") {
      if (hasPrimaryMod(e) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;

      const now = Date.now();
      const isDoubleEsc =
        lastModalEscapeAt > 0 &&
        now - lastModalEscapeAt <= DOUBLE_ESC_WINDOW_MS;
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

    if (
      e.key !== "Shift" &&
      e.key !== "Meta" &&
      e.key !== "Control" &&
      e.key !== "Alt"
    ) {
      lastModalEscapeAt = 0;
    }

    if (hasPrimaryMod(e) && e.key === "Enter") {
      e.preventDefault();
      void submitForm(e.shiftKey);
      return;
    }

    if (hasPrimaryMod(e) && e.key === ".") {
      e.preventDefault();
      status = status === "cleared" ? "pending" : "cleared";
      return;
    }

    if (hasPrimaryMod(e) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      void duplicateRow(activeRowIdx);
      return;
    }

    if (hasPrimaryMod(e) && e.key === "Backspace") {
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

    if (
      !anyEditFieldActive &&
      !e.defaultPrevented &&
      !hasPrimaryMod(e) &&
      !e.altKey
    ) {
      const lower = e.key.toLowerCase();
      if (lower === "t") {
        e.preventDefault();
        e.stopPropagation();
        focusDateField("year");
      } else if (lower === "p") {
        e.preventDefault();
        e.stopPropagation();
        focusFirstEmptyPosting();
      } else if (lower === "a") {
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
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
  role="presentation"
  onmousedown={(e) => {
    if (e.target === e.currentTarget) ledger.closeModal(modalSeq);
  }}
>
  <div
    bind:this={modalEl}
    class="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded border border-border-strong bg-surface shadow-xl outline-none"
    onkeydown={handleModalKeyDown}
    onfocusin={(e) => {
      if (isEditableTarget(e.target)) {
        lastModalEscapeAt = 0;
      }
    }}
    role="dialog"
    aria-modal="true"
    aria-label="Transaction Form"
    tabindex="-1"
  >
    <!-- Header: Editable Memo directly in the Title Slot + Sharp Segmented Kind / Status / Close -->
    <div
      class="flex items-center justify-between gap-3 border-b border-border px-4 py-2"
    >
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span
          class="num shrink-0 rounded-[2px] border px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider {mode ===
          'refund'
            ? 'border-exchange/35 bg-exchange-soft text-exchange'
            : 'border-border bg-surface-subtle text-ink-muted'}"
        >
          {mode === "edit"
            ? "EDIT"
            : mode === "duplicate"
              ? "DUP"
              : mode === "refund"
                ? "REFUND"
                : "NEW"}
        </span>
        {#if mode === "refund" && seed.refundLink}
          <span
            class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-exchange/35 bg-exchange-soft px-1.5 py-0.5 text-[9.5px] font-semibold text-exchange"
            title="^{seed.refundLink}"
          >
            <Icon name="refund" size={10} />
            {formatPostingLinkLabel(seed.refundLink)}
          </span>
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
            onclick={() => (kind = "standard")}
            class="border-r border-border px-2 py-0.5 font-medium transition-colors {kind ===
            'standard'
              ? 'bg-ink text-surface font-semibold'
              : 'text-ink-muted hover:text-ink'}"
          >
            Standard
          </button>
          <button
            type="button"
            onclick={() => (kind = "exchange")}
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
        <button
          type="button"
          onclick={() =>
            (status = status === "cleared" ? "pending" : "cleared")}
          class="num inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider transition-colors {status ===
          'cleared'
            ? 'border-positive/35 bg-positive-soft text-positive'
            : 'border-warning/35 bg-warning-soft text-warning'}"
          title="Toggle Cleared / Pending ({mod}.)"
        >
          <span
            class="h-1.5 w-1.5 rounded-[1px] {status === 'cleared'
              ? 'bg-positive'
              : 'bg-warning'}"
          ></span>
          {status === "cleared" ? "Cleared" : "Pending"}
        </button>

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

    <!-- Single Flat Hairline Metadata Strip: Date | Project | Tx Tags (zero box-in-box) -->
    <div
      class="grid grid-cols-1 divide-y divide-border border-b border-border bg-surface-subtle/35 md:grid-cols-[184px_176px_minmax(0,1fr)] md:divide-x md:divide-y-0"
    >
      <!-- Date -->
      <div
        class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 transition-colors focus-within:bg-surface"
        title="Transaction date"
      >
        <Icon name="calendar" size={12.5} class="text-ink-muted/75" />
        <SplitDateInput
          bind:this={splitDateRef}
          bind:value={date}
          containerClass="flex w-full items-center gap-0.5 text-[12px] text-ink"
          onNavigateUp={() => void focusTextInput(memoInputEl, "end")}
          onNavigateDown={() => void focusPostingField(0, "account", "end")}
        />
      </div>

      <!-- Project (Tx-level) -->
      <div
        class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 transition-colors focus-within:bg-surface"
        title="Project (Tx-level)"
      >
        <Icon name="folder" size={12.5} class="text-ink-muted/75" />
        <FuzzyCombobox
          bind:value={project}
          bind:inputEl={projectInputEl}
          items={projectItems}
          placeholder="Optional project name..."
          ariaLabel="Transaction project"
          inputClass="!border-0 !bg-transparent !p-0 !text-[12px] !ring-0 focus:!ring-0"
          openOnFocus={false}
          stopEscapePropagation={false}
          onKeyDown={handleProjectKeyDown}
        />
      </div>

      <!-- Transaction Tags -->
      <div
        class="flex min-h-[34px] min-w-0 flex-wrap items-center gap-1 px-3 py-1 transition-colors focus-within:bg-surface"
        title="Transaction tags"
      >
        <Icon name="tag" size={12} class="text-ink-muted/75" />
        {#each txTags as tag (tag)}
          <span
            class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-border bg-surface px-1.5 py-0.2 text-[10px] font-medium text-ink"
          >
            #{tag}
            <button
              type="button"
              onclick={() => removeTxTag(tag)}
              class="text-ink-muted hover:text-negative"
              aria-label="Remove tag {tag}"
            >
              <Icon name="x" size={9.5} />
            </button>
          </span>
        {/each}
        <div class="min-w-[96px] flex-1">
          <FuzzyCombobox
            bind:value={txTagDraft}
            bind:inputEl={txTagInputEl}
            items={tagItems}
            placeholder="+ add tx tag..."
            ariaLabel="Add transaction tag"
            inputClass="!border-0 !bg-transparent !px-1 !py-0 !text-[11.5px] !ring-0 focus:!ring-0"
            openOnFocus={false}
            stopEscapePropagation={false}
            onSelect={(v) => addTxTag(v)}
            onKeyDown={handleTxTagKeyDown}
          />
        </div>
      </div>
    </div>

    <!-- Body: Flat Hairline-Divided Postings Ledger Sheet -->
    <div class="flex-1 overflow-y-auto bg-surface">
      <div class="divide-y divide-border/80">
        {#each postings as row, idx (row.uid)}
          {@const accInfo = row.account.trim()
            ? parsePostingAccountDisplay(
                row.account.trim(),
                knownOwners,
                ownerEmojis,
              )
            : null}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            onfocusin={() => (activeRowIdx = idx)}
            onkeydown={(e) => handlePostingRowKeyDown(idx, e)}
            data-form-posting-row={idx + 1}
            class="grid items-center gap-2.5 px-4 py-2 transition-colors {activeRowIdx ===
            idx
              ? 'bg-accent-soft/25 shadow-[inset_2.5px_0_0_0_var(--accent-primary)]'
              : 'bg-surface hover:bg-surface-subtle/40'}"
            style="grid-template-columns: {hasOwnerColumn
              ? '2.5px 18px minmax(0, 1fr) auto auto'
              : '2.5px minmax(0, 1fr) auto auto'};"
          >
            <!-- Root Type Accent Bar -->
            <span
              class="h-[30px] w-[2.5px] rounded-[1px] {rootBarClass(
                accInfo?.rootType ?? null,
              )}"
              title={accInfo?.rootType ?? "Account"}
            ></span>

            <!-- Live Per-Posting Owner Emoji -->
            {#if hasOwnerColumn}
              {#if accInfo?.ownerEmoji}
                <span
                  data-form-owner-emoji={accInfo.owner}
                  class="inline-flex h-[18px] w-[18px] shrink-0 select-none items-center justify-center text-[13.5px] leading-none"
                  title="{accInfo.owner} · {accInfo.fullName}"
                >
                  {accInfo.ownerEmoji}
                </span>
              {:else if accInfo?.ownerFallback}
                <span
                  class="inline-flex h-[18px] w-[18px] shrink-0 select-none items-center justify-center rounded-[2px] bg-surface-subtle font-mono text-[9.5px] font-bold text-ink-secondary"
                  title="{accInfo.owner} · {accInfo.fullName}"
                >
                  {accInfo.ownerFallback}
                </span>
              {:else if accInfo?.isTrading}
                <span
                  class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[11px] text-exchange"
                >
                  ⇄
                </span>
              {:else}
                <span
                  class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center font-mono text-[10px] text-ink-muted/35"
                >
                  ·
                </span>
              {/if}
            {/if}

            <!-- Left 2-Tier Stack: Full-width Account + Payee / Posting Tags / Posting Memo -->
            <div class="flex min-w-0 flex-col gap-1">
              <div class="-ml-1.5">
                <FuzzyCombobox
                  bind:value={row.account}
                  bind:inputEl={rowFieldEls[fieldRefKey(row.uid, "account")]}
                  items={accountItems}
                  placeholder="Account (e.g. Assets:Bank:CMB)"
                  ariaLabel="Posting {idx + 1} account"
                  inputClass="!rounded-[3px] !border-transparent !bg-transparent !px-1.5 !py-0.5 !text-[12.5px] !font-medium hover:!border-border focus:!border-border-strong focus:!bg-surface focus:!ring-0"
                  openOnFocus={false}
                  stopEscapePropagation={false}
                  onSelect={(val) => onAccountSelected(idx, val)}
                  onInput={(val) => onAccountInput(idx, val)}
                  onKeyDown={(e) => handlePostingRowKeyDown(idx, e)}
                />
              </div>

              <div class="grid grid-cols-12 items-center gap-1.5">
                <!-- Posting Payee -->
                <div
                  class="-ml-1.5 col-span-4 flex min-w-0 items-center gap-0.5 rounded-[3px] border border-transparent px-1.5 py-0.5 transition-colors hover:border-border focus-within:border-border-strong focus-within:bg-surface"
                >
                  <span
                    class="shrink-0 select-none font-mono text-[10px] text-ink-muted/65"
                  >
                    @
                  </span>
                  <FuzzyCombobox
                    bind:value={row.payee}
                    bind:inputEl={rowFieldEls[fieldRefKey(row.uid, "payee")]}
                    items={payeeItems}
                    placeholder="Payee"
                    ariaLabel="Posting {idx + 1} payee"
                    inputClass="!border-0 !bg-transparent !p-0 !text-[11px] !text-ink-secondary !ring-0 focus:!ring-0"
                    openOnFocus={false}
                    stopEscapePropagation={false}
                    onKeyDown={(e) => handlePostingRowKeyDown(idx, e)}
                  />
                </div>

                <!-- Posting-level Tags -->
                <div
                  class="col-span-4 flex min-w-0 items-center gap-0.5 rounded-[3px] border border-transparent px-1.5 py-0.5 transition-colors hover:border-border focus-within:border-border-strong focus-within:bg-surface"
                >
                  <TagTokenInput
                    bind:value={row.tagsInput}
                    bind:inputEl={
                      rowFieldEls[fieldRefKey(row.uid, "tagsInput")]
                    }
                    items={tagItems}
                    placeholder="#tags (comma sep)"
                    inputClass="!border-0 !bg-transparent !p-0 !text-[11px] !text-ink-secondary focus:!ring-0"
                    openOnFocus={false}
                    stopEscapePropagation={false}
                    onKeyDown={(e) => handlePostingRowKeyDown(idx, e)}
                  />
                </div>

                <!-- Posting Memo -->
                <div class="col-span-4 min-w-0">
                  <input
                    bind:this={rowFieldEls[fieldRefKey(row.uid, "memo")]}
                    type="text"
                    bind:value={row.memo}
                    placeholder="Posting memo..."
                    aria-label="Posting {idx + 1} memo"
                    class="w-full rounded-[3px] border border-transparent bg-transparent px-1.5 py-0.5 text-[11px] text-ink-secondary placeholder:text-ink-muted/55 hover:border-border focus:border-border-strong focus:bg-surface focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <!-- Right Hero Money Control: Sharp [ Bold Colored Amount | CCY ] -->
            <div class="flex shrink-0 flex-col items-end gap-0.5">
              <div
                class="flex h-[34px] items-center overflow-hidden rounded-[3px] border border-border bg-surface transition-colors focus-within:border-ink"
              >
                <input
                  bind:this={rowFieldEls[fieldRefKey(row.uid, "amount")]}
                  type="text"
                  bind:value={row.amount}
                  onkeydown={(e) => handleAmountKeyDown(idx, e)}
                  placeholder="0.00"
                  aria-label="Posting {idx + 1} amount"
                  class="num w-[124px] border-0 bg-transparent px-2 text-right text-[16px] font-bold tracking-tight placeholder:font-medium placeholder:text-ink-muted/45 focus:outline-none {amountToneClass(
                    row.amount,
                  )}"
                />
                <div
                  class="h-full w-[52px] border-l border-border bg-surface-subtle/55"
                >
                  <FuzzyCombobox
                    bind:value={row.currency}
                    bind:inputEl={rowFieldEls[fieldRefKey(row.uid, "currency")]}
                    items={currencyItems}
                    placeholder={defaultCcy}
                    ariaLabel="Posting {idx + 1} currency"
                    inputClass="num h-[32px] !rounded-none !border-0 !bg-transparent !px-1 !py-0 text-center !text-[10.5px] !font-bold uppercase tracking-wider !text-ink-muted focus:!bg-surface focus:!text-ink !ring-0 focus:!ring-0"
                    openOnFocus={false}
                    showAllOnOpen={true}
                    limit={0}
                    stopEscapePropagation={false}
                    onSelect={() => {
                      row.currencyAutoFilled = false;
                    }}
                    onInput={() => {
                      row.currencyAutoFilled = false;
                    }}
                    onKeyDown={(e) => handlePostingRowKeyDown(idx, e)}
                  />
                </div>
              </div>

              {#if balanceAnalysis.expressionPreviews.has(row.uid)}
                <div
                  data-testid="posting-expr-sum-{idx + 1}"
                  class="num pr-1 text-right text-[10px] text-ink-muted"
                >
                  = {balanceAnalysis.expressionPreviews.get(row.uid)}
                </div>
              {/if}
            </div>

            <!-- Row Micro-Actions -->
            <div class="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onclick={() => void autoBalanceRow(idx)}
                class="num rounded-[3px] px-1.5 py-1 text-[11.5px] font-bold text-ink-muted hover:bg-surface-hover hover:text-ink"
                title="Auto-balance this row (=)"
              >
                =
              </button>
              <button
                type="button"
                onclick={() => void duplicateRow(idx)}
                class="rounded-[3px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
                title="Duplicate row ({mod}D)"
              >
                <Icon name="copy" size={12} />
              </button>
              <button
                type="button"
                onclick={() => void removeRow(idx, false)}
                disabled={postings.length <= 2}
                class="rounded-[3px] p-1 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-30"
                title="Remove row"
              >
                <Icon name="trash" size={12} />
              </button>
            </div>
          </div>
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
      {#if kind === "exchange" && balanceAnalysis.tradingLegs.length > 0 && showTradingPreview}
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
              Row #{balanceAnalysis.invalidRows[0]!.row}: {balanceAnalysis
                .invalidRows[0]!.message}
            </span>
          </span>
        {:else if kind === "standard"}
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
                  .join(" · ")}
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
                <span
                  class="num font-semibold opacity-90"
                  title="Read-only reference ratio"
                >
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
                  <Icon
                    name={showTradingPreview ? "chevron-down" : "chevron-right"}
                    size={10}
                  />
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
        {#if mode !== "refund"}
          <button
            type="button"
            disabled={saving}
            onclick={() => void submitForm(true)}
            class="inline-flex items-center gap-1.5 rounded-[3px] border border-border-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink hover:bg-surface-hover disabled:opacity-50"
            title="Save and open fresh form for next transaction (⇧{mod}↵)"
          >
            Save & New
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
            ? "Saving..."
            : mode === "edit"
              ? "Save Changes"
              : mode === "refund"
                ? "Save Refund"
                : "Save Transaction"}
        </button>
      </div>
    </div>
  </div>
</div>
