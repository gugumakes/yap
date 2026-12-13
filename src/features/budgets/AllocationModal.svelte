<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type {
    BudgetAllocationDto,
    BudgetEnvelopeEvaluationDto,
    CurrencyBudgetPoolDto,
    EntityId,
    IsoDate,
    WireDecimal,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import { isValidIsoDate, nudgeIsoDate, todayIso } from '../../lib/date';
  import { isValidPersistedIsoDate } from '../../lib/ledger/budget';
  import {
    compareExact,
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
    isNegativeWire,
    isPositiveExact,
    isValidCurrencyCode,
    isZeroWire,
    negWireDecimal,
    parseExactDecimal,
    parseExactDecimalResult,
  } from '../../lib/decimal';
  import { hasPrimaryMod, isComposing, modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  const POOL_SENTINEL = '__pool__';

  let {
    initial = null,
    defaultDate,
    defaultCurrency,
    defaultFromEnvelope = null,
    defaultToEnvelope = null,
    defaultAmount = '',
    pools,
    envelopes,
    currencies,
    onClose,
    onSaved,
  }: {
    initial?: BudgetAllocationDto | null;
    defaultDate: IsoDate;
    defaultCurrency: string;
    defaultFromEnvelope?: EntityId | null;
    defaultToEnvelope?: EntityId | null;
    defaultAmount?: WireDecimal;
    pools: readonly CurrencyBudgetPoolDto[];
    envelopes: readonly BudgetEnvelopeEvaluationDto[];
    currencies: readonly string[];
    onClose: () => void;
    onSaved?: () => void;
  } = $props();

  const mod = modKeyLabel();
  const isEdit = untrack(() => initial !== null);

  let date = $state<string>(untrack(() => initial?.date ?? defaultDate));
  let currency = $state<string>(untrack(() => initial?.currency ?? defaultCurrency));
  let fromValue = $state<string>(
    untrack(() => {
      const id = initial ? initial.fromEnvelope : defaultFromEnvelope;
      return id !== null && id !== undefined ? String(id) : POOL_SENTINEL;
    }),
  );
  let toValue = $state<string>(
    untrack(() => {
      const id = initial ? initial.toEnvelope : defaultToEnvelope;
      if (id !== null && id !== undefined) return String(id);
      if (initial && initial.toEnvelope === null) return POOL_SENTINEL;
      const candidate = envelopes.find(
        (e) => !e.archived && e.currency === (initial?.currency ?? defaultCurrency),
      );
      return candidate ? String(candidate.id) : POOL_SENTINEL;
    }),
  );
  let amount = $state<string>(untrack(() => initial?.amount ?? defaultAmount));
  let memo = $state<string>(untrack(() => initial?.memo ?? ''));
  let error = $state<string | null>(null);
  let saving = $state(false);
  let amountInputEl = $state<HTMLInputElement | null>(null);

  onMount(() => {
    amountInputEl?.focus();
    amountInputEl?.select();
  });

  const activeCurrency = $derived(currency.trim().toUpperCase());

  const availableCurrencies = $derived.by(() => {
    const set = new Set<string>(currencies);
    for (const p of pools) set.add(p.currency);
    for (const e of envelopes) set.add(e.currency);
    if (activeCurrency) set.add(activeCurrency);
    return [...set].sort();
  });

  const currentPool = $derived(pools.find((p) => p.currency === activeCurrency) ?? null);

  const currencyEnvelopes = $derived(
    envelopes.filter(
      (e) =>
        e.currency === activeCurrency &&
        (!e.archived || String(e.id) === fromValue || String(e.id) === toValue),
    ),
  );

  function handleCurrencyChange(nextCcy: string) {
    currency = nextCcy;
    const norm = nextCcy.trim().toUpperCase();
    const matching = envelopes.filter((e) => !e.archived && e.currency === norm);
    if (fromValue !== POOL_SENTINEL && !matching.some((e) => String(e.id) === fromValue)) {
      fromValue = POOL_SENTINEL;
    }
    if (toValue !== POOL_SENTINEL && !matching.some((e) => String(e.id) === toValue)) {
      toValue = matching[0] ? String(matching[0].id) : POOL_SENTINEL;
    }
  }

  const fromEnvelopeObj = $derived(
    fromValue === POOL_SENTINEL
      ? null
      : (envelopes.find((e) => String(e.id) === fromValue) ?? null),
  );

  const toEnvelopeObj = $derived(
    toValue === POOL_SENTINEL ? null : (envelopes.find((e) => String(e.id) === toValue) ?? null),
  );

  let impact = $state.raw<import('../../api/types').BudgetPreview | null>(null);
  let previewError = $state('');
  $effect(() => {
    const snapshot = ledger.budgetOverview;
    const parsed = parseExactDecimal(amount);
    impact = null;
    previewError = '';
    if (
      !snapshot ||
      !parsed ||
      !isPositiveExact(parsed) ||
      fromValue === toValue ||
      !isValidPersistedIsoDate(date)
    )
      return;
    let active = true;
    const allocation = {
      id: initial?.id ?? null,
      date,
      currency: activeCurrency,
      amount,
      memo,
      fromEnvelope: fromEnvelopeObj?.id ?? null,
      toEnvelope: toEnvelopeObj?.id ?? null,
    };
    void ledger.api
      .previewBudgetImpact({
        expectedVersion: snapshot.snapshotVersion,
        asOfDate: snapshot.asOfDate,
        kind: 'allocation',
        payload: { allocation },
      })
      .then((p) => {
        if (active) impact = p;
      })
      .catch((e) => {
        if (active) previewError = String(e);
      });
    return () => {
      active = false;
    };
  });
  const nextPool = $derived(impact?.after.pools.find((p) => p.currency === activeCurrency));
  const liveWarning = $derived.by<string | null>(() => {
    const parsedAmt = parseExactDecimal(amount);
    if (!parsedAmt || !isPositiveExact(parsedAmt)) return null;

    if (previewError) return previewError;
    if (nextPool && impact) {
      const src = impact.after.envelopes.find((e) => e.id === fromEnvelopeObj?.id);
      if (src?.available && isNegativeWire(src.available))
        return (
          src.name + ' will be overspent by ' + negWireDecimal(src.available) + ' ' + activeCurrency
        );
      const before = impact.before.pools.find((p) => p.currency === activeCurrency);
      if (
        before &&
        isNegativeWire(nextPool.readyToAssign) &&
        compareExact(
          parseExactDecimal(nextPool.readyToAssign)!,
          parseExactDecimal(before.readyToAssign)!,
        ) < 0
      )
        return (
          'Funding shortfall of ' + negWireDecimal(nextPool.readyToAssign) + ' ' + activeCurrency
        );
      return null;
    }
    if (fromEnvelopeObj === null && currentPool) {
      const readyDec = parseExactDecimal(currentPool.readyToAssign);
      if (readyDec && compareExact(parsedAmt, readyDec) > 0) {
        return `Assigning ${fmt(formatExactDecimal(parsedAmt), activeCurrency)} ${activeCurrency} exceeds Ready to Assign (${fmt(currentPool.readyToAssign, activeCurrency)} ${activeCurrency}).`;
      }
    } else if (fromEnvelopeObj !== null) {
      const srcDec = parseExactDecimal(fromEnvelopeObj.reserved);
      if (srcDec && compareExact(parsedAmt, srcDec) > 0) {
        return `Moving ${fmt(formatExactDecimal(parsedAmt), activeCurrency)} ${activeCurrency} exceeds ${fromEnvelopeObj.name} reserve (${fmt(fromEnvelopeObj.reserved, activeCurrency)} ${activeCurrency}).`;
      }
    }
    return null;
  });

  function fmt(raw: string | null, ccy: string): string {
    if (raw === null) return 'Pending';
    return formatAmountDisplay(raw, { minDecimals: defaultDisplayDecimals(ccy) });
  }

  function formatEnvelopeOption(env: BudgetEnvelopeEvaluationDto): string {
    const scope = env.project ? `[${env.project}] ` : '';
    return `${scope}${env.name} (Avail: ${fmt(env.available, env.currency)} ${env.currency})`;
  }

  function swapDirection() {
    const prevFrom = fromValue;
    fromValue = toValue;
    toValue = prevFrom;
  }

  function handleDateKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || hasPrimaryMod(e) || e.altKey) return;
    if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      date = todayIso();
    } else if (e.key === '[' || (e.key === '-' && isValidIsoDate(date))) {
      e.preventDefault();
      date = nudgeIsoDate(date, -1);
    } else if (e.key === ']' || e.key === '+' || e.key === '=') {
      e.preventDefault();
      date = nudgeIsoDate(date, 1);
    }
  }

  async function submit() {
    if (saving || ledger.isMutationsLocked || ledger.budgetSnapshotStale || previewError) return;
    error = null;

    const trimmedDate = date.trim();
    if (!isValidPersistedIsoDate(trimmedDate)) {
      error = 'Please enter a valid YYYY-MM-DD date.';
      return;
    }
    if (!isValidCurrencyCode(activeCurrency)) {
      error = 'Please select a valid currency.';
      return;
    }
    if (fromValue === POOL_SENTINEL && toValue === POOL_SENTINEL) {
      error = 'Select a source or destination envelope.';
      return;
    }
    if (fromValue === toValue) {
      error = 'Source and destination cannot be the same envelope.';
      return;
    }

    const parsedAmt = parseExactDecimalResult(amount.trim());
    if (!parsedAmt.ok || !isPositiveExact(parsedAmt.value)) {
      error = 'Amount must be a strictly positive exact decimal.';
      return;
    }

    const fromEnvelope = fromValue === POOL_SENTINEL ? null : Number(fromValue);
    const toEnvelope = toValue === POOL_SENTINEL ? null : Number(toValue);

    saving = true;
    try {
      const ok = await ledger.upsertBudgetAllocation({
        id: initial?.id ?? null,
        date: trimmedDate,
        currency: activeCurrency,
        fromEnvelope,
        toEnvelope,
        amount: formatExactDecimal(parsedAmt.value),
        memo: memo.trim() || null,
      });
      if (ok) {
        onSaved?.();
        onClose();
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={isEdit ? 'Edit Budget Allocation' : 'Allocate or Move Funds'}
  testId="allocation-modal"
  maxWidthClass="max-w-lg"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="arrows-exchange" size={14} class="text-ink-secondary" />
      <h2 class="ink-display text-[15px] text-ink">
        {isEdit ? 'Edit Budget Allocation' : 'Allocate / Move Envelope Funds'}
      </h2>
    </div>
    <button
      type="button"
      onclick={onClose}
      aria-label="Close allocation modal"
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 overflow-y-auto bg-slip px-4 py-3.5">
    <div class="grid grid-cols-3 gap-2.5">
      <div class="col-span-2">
        <label
          for="alloc-date-input"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Allocation Date
        </label>
        <input
          id="alloc-date-input"
          type="text"
          bind:value={date}
          onkeydown={handleDateKeyDown}
          data-testid="allocation-date-input"
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12.5px] text-ink focus:border-accent focus:outline-none"
        />
      </div>

      <div>
        <label
          for="alloc-currency-select"
          class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Currency
        </label>
        <select
          id="alloc-currency-select"
          value={currency}
          data-testid="allocation-currency-select"
          onchange={(e) => handleCurrencyChange(e.currentTarget.value)}
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12.5px] font-bold text-ink focus:border-accent focus:outline-none"
        >
          {#each availableCurrencies as ccy (ccy)}
            <option value={ccy}>{ccy}</option>
          {/each}
        </select>
      </div>
    </div>

    <div class="space-y-2 rounded-[2px] border border-dashed border-border-strong bg-paper p-3">
      <div>
        <label
          for="alloc-from-select"
          class="mb-1 block text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          From Source
        </label>
        <select
          id="alloc-from-select"
          bind:value={fromValue}
          data-testid="allocation-from-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        >
          <option value={POOL_SENTINEL}>
            Ready to Assign ({currentPool
              ? `${fmt(currentPool.readyToAssign, activeCurrency)} ${activeCurrency}`
              : `0.00 ${activeCurrency}`})
          </option>
          {#each envelopes.filter((e) => e.currency === activeCurrency && (!e.archived || !isZeroWire(e.reserved))) as env (env.id)}
            <option value={String(env.id)}>{formatEnvelopeOption(env)}</option>
          {/each}
        </select>
      </div>

      <div class="flex justify-center">
        <button
          type="button"
          onclick={swapDirection}
          class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-[10px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
          title="Swap From and To"
        >
          <Icon name="arrows-exchange" size={11} />
          <span>Swap Direction</span>
        </button>
      </div>

      <div>
        <label
          for="alloc-to-select"
          class="mb-1 block text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          To Destination
        </label>
        <select
          id="alloc-to-select"
          bind:value={toValue}
          data-testid="allocation-to-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        >
          <option value={POOL_SENTINEL}>Ready to Assign (Return to Pool)</option>
          {#each currencyEnvelopes as env (env.id)}
            <option value={String(env.id)}>{formatEnvelopeOption(env)}</option>
          {/each}
        </select>
      </div>
    </div>

    <div>
      <div class="mb-1 flex flex-wrap items-center justify-between gap-1.5">
        <label
          for="alloc-amount-input"
          class="text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Amount ({activeCurrency})
        </label>
        <div class="flex flex-wrap items-center gap-1">
          {#if toEnvelopeObj?.available && isNegativeWire(toEnvelopeObj.available)}
            {@const deficit = negWireDecimal(toEnvelopeObj.available)}
            <button
              type="button"
              data-testid="quick-cover-overspent-btn"
              onclick={() => (amount = deficit)}
              class="num rounded-[1.5px] border border-negative/55 bg-negative-soft px-1.5 py-[1px] text-[10px] font-bold text-negative"
            >
              Cover Overspent ({fmt(deficit, activeCurrency)})
            </button>
          {/if}
          {#if toEnvelopeObj && !isZeroWire(toEnvelopeObj.underfunded)}
            <button
              type="button"
              data-testid="quick-fill-underfunded-btn"
              onclick={() => (amount = toEnvelopeObj.underfunded)}
              class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-[10px] font-bold text-ink-secondary hover:text-ink"
            >
              Fill Underfunded ({fmt(toEnvelopeObj.underfunded, activeCurrency)})
            </button>
          {/if}
          {#if fromEnvelopeObj?.available && !isNegativeWire(fromEnvelopeObj.available) && !isZeroWire(fromEnvelopeObj.available)}
            <button
              type="button"
              onclick={() => (amount = fromEnvelopeObj!.available!)}
              class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-[10px] font-bold text-ink-secondary hover:text-ink"
            >
              Sweep Available ({fmt(fromEnvelopeObj.available, activeCurrency)})
            </button>
          {/if}
        </div>
      </div>

      <input
        id="alloc-amount-input"
        bind:this={amountInputEl}
        type="text"
        bind:value={amount}
        data-testid="allocation-amount-input"
        inputmode="decimal"
        placeholder="0.00"
        class="ink-display-input num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-right text-[15px] text-ink focus:border-accent focus:outline-none"
      />
    </div>

    <div>
      <label
        for="alloc-memo-input"
        class="mb-1 block text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        Memo (Optional)
      </label>
      <input
        id="alloc-memo-input"
        type="text"
        bind:value={memo}
        data-testid="allocation-memo-input"
        placeholder="e.g. Monthly funding or rebalance"
        class="w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
      />
    </div>

    {#if nextPool}<div class="num text-[11px]">
        Ready after saving {fmt(nextPool.readyToAssign, activeCurrency)}
        {activeCurrency}
      </div>{/if}
    {#if liveWarning}
      <div
        data-testid="allocation-live-warning"
        class="flex items-start gap-2 rounded-[1.5px] border border-dashed border-warning/70 bg-warning-soft px-3 py-2 text-[11px] text-warning"
      >
        <Icon name="alert-triangle" size={13.5} class="mt-0.5" />
        <span>{liveWarning}</span>
      </div>
    {/if}

    {#if error}
      <div
        class="flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-3 py-2 text-[11.5px] text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={14} />
        <span>{error}</span>
      </div>
    {/if}
  </div>

  <div
    class="accounting-double-rule-top flex items-center justify-end gap-1.5 bg-paper px-4 py-2.5"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 py-1.5 text-[11.5px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      Cancel
    </button>
    <button
      type="button"
      disabled={saving}
      data-testid="save-allocation-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? 'Recording...' : isEdit ? 'Update Allocation' : 'Record Allocation'}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[9.5px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
