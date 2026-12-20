<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
    subWireDecimals,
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
      if (src?.cumulativeActivity) {
        const gap = subWireDecimals(src.cumulativeActivity, src.cumulativeAssigned);
        if (!isNegativeWire(gap) && !isZeroWire(gap))
          return t('{0} will need {1} {2} to cover spending', src.name, gap, activeCurrency);
      }
      const before = impact.before.pools.find((p) => p.currency === activeCurrency);
      if (
        before &&
        isNegativeWire(nextPool.readyToAssign) &&
        compareExact(
          parseExactDecimal(nextPool.readyToAssign)!,
          parseExactDecimal(before.readyToAssign)!,
        ) < 0
      )
        return t(
          'Funding shortfall of {0} {1}',
          negWireDecimal(nextPool.readyToAssign),
          activeCurrency,
        );
      return null;
    }
    if (fromEnvelopeObj === null && currentPool) {
      const readyDec = parseExactDecimal(currentPool.readyToAssign);
      if (readyDec && compareExact(parsedAmt, readyDec) > 0) {
        return t(
          'Assigning {0} {1} exceeds Ready to Assign ({2} {3}).',
          fmt(formatExactDecimal(parsedAmt), activeCurrency),
          activeCurrency,
          fmt(currentPool.readyToAssign, activeCurrency),
          activeCurrency,
        );
      }
    } else if (fromEnvelopeObj !== null) {
      const srcDec = parseExactDecimal(fromEnvelopeObj.reserved);
      if (srcDec && compareExact(parsedAmt, srcDec) > 0) {
        return t(
          'Moving {0} {1} exceeds {2} reserve ({3} {4}).',
          fmt(formatExactDecimal(parsedAmt), activeCurrency),
          activeCurrency,
          fromEnvelopeObj.name,
          fmt(fromEnvelopeObj.reserved, activeCurrency),
          activeCurrency,
        );
      }
    }
    return null;
  });

  function fmt(raw: string | null, ccy: string): string {
    if (raw === null) return t('Pending');
    return formatAmountDisplay(raw, { minDecimals: defaultDisplayDecimals(ccy) });
  }

  function formatEnvelopeOption(env: BudgetEnvelopeEvaluationDto): string {
    const scope = env.project ? `[${env.project}] ` : '';
    return t(
      '{0}{1} (Avail: {2} {3})',
      scope,
      env.name,
      fmt(env.available, env.currency),
      env.currency,
    );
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
      error = t('Please enter a valid YYYY-MM-DD date.');
      return;
    }
    if (!isValidCurrencyCode(activeCurrency)) {
      error = t('Please select a valid currency.');
      return;
    }
    if (fromValue === POOL_SENTINEL && toValue === POOL_SENTINEL) {
      error = t('Select a source or destination envelope.');
      return;
    }
    if (fromValue === toValue) {
      error = t('Source and destination cannot be the same envelope.');
      return;
    }

    const parsedAmt = parseExactDecimalResult(amount.trim());
    if (!parsedAmt.ok || !isPositiveExact(parsedAmt.value)) {
      error = t('Amount must be a strictly positive exact decimal.');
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
  ariaLabel={isEdit ? t('Edit Budget Allocation') : t('Allocate or Move Funds')}
  testId="allocation-modal"
  maxWidthClass="max-w-[514px]"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-[17px] py-[10px]"
  >
    <h2 class="ink-display pt-[3px] text-[17px] leading-tight text-ink">
      {isEdit ? t('Edit allocation') : t('Allocate funds')}
    </h2>
    <button
      type="button"
      onclick={onClose}
      aria-label={t('Close allocation modal')}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={16} />
    </button>
  </div>

  <div
    class="grid min-h-0 grid-cols-[minmax(0,1fr)] gap-[12px] overflow-y-auto bg-slip px-[20px] pt-[17px] pb-[19px] text-[13px] max-[430px]:px-[14px]"
  >
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-date-input"
        >{t('Date')}</label
      ><input
        id="alloc-date-input"
        type="text"
        bind:value={date}
        onkeydown={handleDateKeyDown}
        data-testid="allocation-date-input"
        placeholder="YYYY-MM-DD"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-currency-select"
        >{t('Currency')}</label
      ><select
        id="alloc-currency-select"
        value={currency}
        data-testid="allocation-currency-select"
        onchange={(e) => handleCurrencyChange(e.currentTarget.value)}
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        {#each availableCurrencies as ccy (ccy)}
          <option value={ccy}>{ccy}</option>
        {/each}
      </select>
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-from-select"
        >{t('From')}</label
      ><select
        id="alloc-from-select"
        bind:value={fromValue}
        data-testid="allocation-from-select"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        <option value={POOL_SENTINEL}>
          {t(
            'Ready to Assign ({0})',
            currentPool
              ? `${fmt(currentPool.readyToAssign, activeCurrency)} ${activeCurrency}`
              : `0.00 ${activeCurrency}`,
          )}
        </option>
        {#each envelopes.filter((e) => e.currency === activeCurrency && (!e.archived || !isZeroWire(e.reserved))) as env (env.id)}
          <option value={String(env.id)}>{formatEnvelopeOption(env)}</option>
        {/each}
      </select>
    </div>
    <div class="min-[431px]:ml-[94px] -my-[6px]">
      <button
        type="button"
        onclick={swapDirection}
        class="inline-flex items-center gap-1 text-[12px] font-bold text-accent hover:underline"
        title={t('Swap From and To')}
      >
        <Icon name="arrows-exchange" size={13} />
        <span>{t('Swap direction')}</span>
      </button>
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-to-select">{t('To')}</label
      ><select
        id="alloc-to-select"
        bind:value={toValue}
        data-testid="allocation-to-select"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      >
        <option value={POOL_SENTINEL}>{t('Ready to Assign (Return to Pool)')}</option>
        {#each currencyEnvelopes as env (env.id)}
          <option value={String(env.id)}>{formatEnvelopeOption(env)}</option>
        {/each}
      </select>
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-amount-input"
        >{t('Amount')}</label
      ><input
        id="alloc-amount-input"
        bind:this={amountInputEl}
        type="text"
        bind:value={amount}
        data-testid="allocation-amount-input"
        inputmode="decimal"
        placeholder="0.00"
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent text-right font-bold"
      />
    </div>
    <div class="flex flex-wrap items-center gap-1 empty:hidden min-[431px]:ml-[94px]">
      {#if toEnvelopeObj && !isZeroWire(toEnvelopeObj.underfunded)}
        <button
          type="button"
          data-testid="quick-fill-underfunded-btn"
          onclick={() => (amount = toEnvelopeObj.underfunded)}
          class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-caption font-bold text-ink-secondary hover:text-ink"
        >
          {t('Fill gap ({0})', fmt(toEnvelopeObj.underfunded, activeCurrency))}
        </button>
      {/if}
      {#if fromEnvelopeObj && !isZeroWire(fromEnvelopeObj.sweepable)}
        <button
          type="button"
          onclick={() => (amount = fromEnvelopeObj!.sweepable)}
          class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-caption font-bold text-ink-secondary hover:text-ink"
        >
          {t('Move all reserved ({0})', fmt(fromEnvelopeObj.sweepable, activeCurrency))}
        </button>
      {/if}
    </div>
    <div
      class="grid min-w-0 grid-cols-[86px_minmax(0,1fr)] items-center gap-[8px] max-[430px]:grid-cols-1 max-[430px]:gap-1"
    >
      <label class="text-[12px] font-bold text-ink-secondary" for="alloc-memo-input"
        >{t('Memo')}</label
      ><input
        id="alloc-memo-input"
        type="text"
        bind:value={memo}
        data-testid="allocation-memo-input"
        placeholder={t('Optional memo')}
        class="num h-[32px] min-w-0 w-full rounded-[2px] border border-border-strong bg-slip px-[9px] text-[13px] text-ink focus:border-accent focus:outline-accent"
      />
    </div>
    {#if nextPool}<div
        class="num border-t border-dashed border-border pt-2 text-right text-[12px] text-ink-secondary"
      >
        {t(
          'Ready after saving {0} {1}',
          fmt(nextPool.readyToAssign, activeCurrency),
          activeCurrency,
        )}
      </div>{/if}
    {#if liveWarning}
      <div
        data-testid="allocation-live-warning"
        class="flex items-start gap-2 rounded-[1.5px] border border-dashed border-warning/70 bg-warning-soft px-3 py-2 text-note text-warning"
      >
        <Icon name="alert-triangle" size={13.5} class="mt-0.5" />
        <span>{liveWarning}</span>
      </div>
    {/if}

    {#if error}
      <div
        class="flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-3 py-2 text-compact text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={14} />
        <span>{error}</span>
      </div>
    {/if}
  </div>

  <div
    class="accounting-double-rule-top flex items-center justify-end gap-[8px] bg-paper px-[18px] py-[11px]"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 min-h-[30px] text-[12px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      {t('Cancel')}
    </button>
    <button
      type="button"
      disabled={saving}
      data-testid="save-allocation-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3.5 min-h-[30px] text-[12px] font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Saving…') : isEdit ? t('Save') : t('Allocate')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-[11px] opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
