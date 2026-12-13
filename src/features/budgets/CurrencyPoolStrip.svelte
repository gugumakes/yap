<script lang="ts">
  import { ledger } from '../../state/ledger.svelte';
  import type { CurrencyBudgetPoolDto, IsoDate, UnbudgetedOutflowItemDto } from '../../api/types';
  import DateInput from '../../lib/components/DateInput.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { todayIso } from '../../lib/date';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    isNegativeWire,
    isZeroWire,
  } from '../../lib/decimal';

  let {
    pools,
    onBudgetCount,
    selectedProject,
    selectedCurrency,
    asOfDate,
    loadedAsOfDate = null,
    budgetStartDate = null,
    loading,
    mutationsLocked,
    historyOpen,
    onSelectCurrency,
    onChangeAsOfDate,
    onChangeBudgetStartDate,
    onOpenOnBudgetAccounts,
    onOpenAllocate,
    onToggleHistory,
    onDrillUnbudgeted,
    onCreateEnvelopeForUnbudgeted,
  }: {
    pools: readonly CurrencyBudgetPoolDto[];
    onBudgetCount: number;
    selectedProject: string | null;
    selectedCurrency: string | null;
    asOfDate: IsoDate;
    loadedAsOfDate?: IsoDate | null;
    budgetStartDate?: IsoDate | null;
    loading: boolean;
    mutationsLocked: boolean;
    historyOpen: boolean;
    onSelectCurrency: (currency: string | null) => void;
    onChangeAsOfDate: (date: IsoDate) => void;
    onChangeBudgetStartDate: (date: IsoDate | null) => void;
    onOpenOnBudgetAccounts: () => void;
    onOpenAllocate: (currency?: string) => void;
    onToggleHistory: () => void;
    onDrillUnbudgeted: (item: UnbudgetedOutflowItemDto) => void;
    onCreateEnvelopeForUnbudgeted: (currency: string, item: UnbudgetedOutflowItemDto) => void;
  } = $props();

  let inspectedUnbudgetedCurrency = $state<string | null>(null);
  const today = $derived(todayIso());
  const effectiveAsOfDate = $derived(loadedAsOfDate ?? asOfDate);

  const inspectedPool = $derived(
    inspectedUnbudgetedCurrency
      ? (pools.find((p) => p.currency === inspectedUnbudgetedCurrency) ?? null)
      : null,
  );

  function fmt(amount: string | null, currency: string): string {
    if (amount === null) return 'Pending';
    return formatAmountDisplay(amount, {
      minDecimals: defaultDisplayDecimals(currency),
    });
  }
</script>

<section class="border-b border-border bg-paper px-4 py-3" data-testid="currency-pool-strip">
  <!-- Top Workbench Action Bar -->
  <div class="flex flex-wrap items-center justify-between gap-2.5">
    <div class="flex flex-wrap items-baseline gap-2.5">
      <h1 class="ink-display text-[18px] leading-tight text-ink">
        {selectedProject ?? 'General Budget'}
      </h1>
      <span
        data-testid="pool-strip-loaded-asof"
        class="num text-[10.5px] uppercase tracking-[0.06em] text-ink-muted"
      >
        Zero-Based Pools · as of {loadedAsOfDate ?? asOfDate}
      </span>
      {#if loading}
        <span
          class="num rounded-[1.5px] border border-dashed border-border-strong bg-surface-subtle px-1.5 py-[1px] text-[9.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          Refreshing
        </span>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-1.5">
      {#if pools.length > 1}
        <button
          type="button"
          data-testid="pool-filter-all"
          onclick={() => onSelectCurrency(null)}
          class="h-[27px] rounded-[2px] border px-2.5 text-[11px] font-bold {selectedCurrency ===
          null
            ? 'border-ink bg-ink text-slip'
            : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
        >
          All ({pools.length})
        </button>
      {/if}

      <div
        class="inline-flex h-[27px] items-center gap-1 rounded-[2px] border border-border bg-slip px-2"
      >
        <span class="num text-[9.5px] font-bold uppercase tracking-[0.06em] text-ink-muted">
          As of
        </span>
        <DateInput
          value={asOfDate}
          clearable={false}
          ariaLabel="Budget evaluation date"
          onChange={(next) => {
            if (next) onChangeAsOfDate(next);
          }}
          inputClass="w-[104px] text-[11.5px]"
        />
        {#if asOfDate !== today}
          <button
            type="button"
            data-testid="budget-date-today-btn"
            onclick={() => onChangeAsOfDate(today)}
            class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-[9.5px] font-bold uppercase text-ink-secondary hover:text-ink"
          >
            Today
          </button>
        {/if}
      </div>

      <div
        data-testid="budget-start-control"
        class="inline-flex h-[27px] items-center gap-1 rounded-[2px] border border-border bg-slip px-2"
      >
        <span class="num text-[9.5px] font-bold uppercase tracking-[0.06em] text-ink-muted">
          Start
        </span>
        <DateInput
          value={budgetStartDate}
          placeholder="All history"
          clearable={true}
          showClearButton={false}
          autoFillTodayOnFocus={false}
          disabled={mutationsLocked}
          ariaLabel="Budget start date"
          onChange={(next) => {
            if (!mutationsLocked) onChangeBudgetStartDate(next);
          }}
          inputClass="w-[104px] text-[11.5px]"
        />
        {#if budgetStartDate !== today}
          <button
            type="button"
            disabled={mutationsLocked}
            data-testid="budget-start-today-btn"
            onclick={() => onChangeBudgetStartDate(today)}
            class="num rounded-[1.5px] border border-border-strong bg-paper px-1.5 py-[1px] text-[9.5px] font-bold uppercase text-ink-secondary hover:text-ink disabled:opacity-40"
          >
            Today
          </button>
        {/if}
        {#if budgetStartDate !== null}
          <button
            type="button"
            disabled={mutationsLocked}
            data-testid="budget-start-clear-btn"
            onclick={() => onChangeBudgetStartDate(null)}
            class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-[9.5px] font-bold uppercase text-ink-muted hover:border-border-strong hover:text-ink disabled:opacity-40"
          >
            Clear
          </button>
        {/if}
      </div>

      <button
        type="button"
        data-testid="open-on-budget-accounts-btn"
        onclick={onOpenOnBudgetAccounts}
        class="inline-flex h-[27px] items-center gap-1.5 rounded-[2px] border border-border bg-slip px-2.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
      >
        <Icon name="scale" size={12} />
        <span>On-Budget Accounts ({onBudgetCount})</span>
      </button>

      <button
        type="button"
        data-testid="toggle-allocation-history-btn"
        aria-pressed={historyOpen}
        onclick={onToggleHistory}
        class="inline-flex h-[27px] items-center gap-1.5 rounded-[2px] border px-2.5 text-[11px] font-bold {historyOpen
          ? 'border-accent bg-accent-soft text-accent'
          : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
      >
        <Icon name="calendar" size={12} />
        <span>History</span>
      </button>

      <button
        type="button"
        disabled={mutationsLocked}
        data-testid="open-allocate-btn"
        onclick={() => onOpenAllocate(selectedCurrency ?? undefined)}
        class="inline-flex h-[27px] items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-2.5 text-[11px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
      >
        <Icon name="arrows-exchange" size={12} />
        <span>Allocate / Move</span>
      </button>
    </div>
  </div>

  {#if budgetStartDate !== null && effectiveAsOfDate < budgetStartDate}
    <div
      data-testid="budget-before-start-notice"
      class="mt-2.5 flex items-center gap-2 rounded-[2px] border border-dashed border-border-strong bg-surface-subtle px-3 py-1.5 text-[11px] text-ink-secondary"
    >
      <Icon name="calendar" size={12.5} class="shrink-0 text-ink-muted" />
      <span>
        Viewing balances as of <strong class="num text-ink">{effectiveAsOfDate}</strong> — budget
        tracking begins on <strong class="num text-ink">{budgetStartDate}</strong>. Earlier
        transactions remain settled in starting cash balances.
      </span>
    </div>
  {/if}

  <!-- Per-Currency Zero-Based Conservation Cards -->
  {#if pools.length > 0}
    <div class="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
      {#each pools as pool (pool.currency)}
        {@const isFocused = selectedCurrency === pool.currency}
        {@const hasOverspent = pool.overspentTotal !== null && !isZeroWire(pool.overspentTotal)}
        {@const shortfall = isNegativeWire(pool.readyToAssign)}
        {@const isWarning = hasOverspent || shortfall}
        {@const hasUnbudgeted = pool.unbudgetedItems.length > 0}
        <div
          data-testid={`pool-card-${pool.currency}`}
          class="flex flex-col justify-between rounded-[2px] border bg-slip p-3 {isWarning
            ? 'border-negative border-t-2'
            : isFocused
              ? 'border-ink border-t-2 shadow-[0_1px_3px_rgba(28,25,22,0.08)]'
              : 'border-border hover:border-border-strong'}"
        >
          <div>
            <div class="flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid={`pool-focus-${pool.currency}`}
                onclick={() => onSelectCurrency(isFocused ? null : pool.currency)}
                class="inline-flex items-center gap-1.5 text-left"
                title={isFocused ? 'Show all currencies' : `Focus envelopes on ${pool.currency}`}
              >
                <span
                  class="num rounded-[1.5px] border border-ink bg-paper px-1.5 py-[1px] text-[10.5px] font-bold uppercase tracking-[0.06em] text-ink"
                >
                  {pool.currency}
                </span>
                {#if isFocused}
                  <span class="num text-[9.5px] font-bold uppercase tracking-[0.06em] text-accent">
                    Focused
                  </span>
                {/if}
              </button>

              <button
                type="button"
                disabled={mutationsLocked}
                onclick={() => onOpenAllocate(pool.currency)}
                class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[1px] text-[10px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
              >
                + Assign {pool.currency}
              </button>
            </div>

            <div class="mt-2.5 grid grid-cols-2 gap-3 border-b border-dashed border-border pb-2">
              <div>
                <div class="text-[9.5px] font-bold uppercase tracking-[0.06em] text-ink-muted">
                  Ready to Assign
                </div>
                <div
                  data-testid={`pool-ready-${pool.currency}`}
                  class="ink-display num mt-0.5 text-[16px] leading-tight {isNegativeWire(
                    pool.readyToAssign,
                  )
                    ? 'text-negative'
                    : 'text-ink'}"
                >
                  {fmt(pool.readyToAssign, pool.currency)}
                </div>
              </div>

              <div class="text-right">
                <div
                  class="text-[9.5px] font-bold uppercase tracking-[0.06em] {isWarning
                    ? 'text-negative'
                    : 'text-ink-muted'}"
                >
                  Reserved
                </div>
                <div
                  data-testid={`pool-reserved-${pool.currency}`}
                  class="ink-display num mt-0.5 text-[16px] leading-tight {isWarning
                    ? 'text-negative'
                    : 'text-positive'}"
                >
                  {fmt(pool.reservedTotal, pool.currency)}
                </div>
              </div>
            </div>
          </div>

          <div class="mt-2 space-y-1 text-[10.5px]">
            <div class="flex items-center justify-between text-ink-secondary">
              <span>On-Budget Cash</span>
              <span class="num font-bold text-ink">{fmt(pool.cashPool, pool.currency)}</span>
            </div>
            {#if !pool.isComplete}<p class="text-warning">Pending payment details</p>{/if}
            {#if shortfall}
              <details class="text-negative">
                <summary class="cursor-pointer">Funding shortfall · view reserves</summary>
                {#each ledger.budgetOverview?.envelopes.filter((e) => e.currency === pool.currency && !isZeroWire(e.reserved)) ?? [] as e (e.id)}
                  <p class="flex justify-between">
                    <span>{e.name}</span><span class="num">{fmt(e.reserved, e.currency)}</span>
                  </p>
                {/each}
              </details>
            {/if}
            {#if hasOverspent}
              <div class="flex items-center justify-between font-bold text-negative">
                <span>Overspent Envelopes</span>
                <span class="num">-{fmt(pool.overspentTotal, pool.currency)}</span>
              </div>
            {/if}
            {#if hasUnbudgeted}
              <div class="pt-0.5">
                <button
                  type="button"
                  data-testid={`pool-unbudgeted-btn-${pool.currency}`}
                  onclick={() =>
                    (inspectedUnbudgetedCurrency =
                      inspectedUnbudgetedCurrency === pool.currency ? null : pool.currency)}
                  class="flex w-full items-center justify-between rounded-[1.5px] border border-dashed border-warning/60 bg-warning-soft px-2 py-1 text-left text-[10.5px] font-bold text-warning hover:border-warning"
                >
                  <span class="flex items-center gap-1">
                    <Icon name="alert-triangle" size={11.5} />
                    <span>Unbudgeted Outflow ({pool.unbudgetedItems.length})</span>
                  </span>
                  <span class="num">{fmt(pool.unbudgetedOutflowTotal, pool.currency)}</span>
                </button>
              </div>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}

  <!-- Unbudgeted Outflow Inspector Panel -->
  {#if inspectedPool && inspectedPool.unbudgetedItems.length > 0}
    <div
      data-testid="unbudgeted-outflow-inspector"
      class="mt-3 rounded-[2px] border border-dashed border-warning/70 bg-slip p-3"
    >
      <div
        class="flex items-center justify-between gap-2 border-b border-dashed border-border pb-2"
      >
        <div class="flex items-center gap-2">
          <Icon name="alert-triangle" size={13} class="text-warning" />
          <span class="text-[11.5px] font-bold text-ink">
            Unbudgeted {inspectedPool.currency} Outflows (already reflected in Cash Pool)
          </span>
        </div>
        <button
          type="button"
          onclick={() => (inspectedUnbudgetedCurrency = null)}
          class="rounded-[1.5px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
          aria-label="Close unbudgeted breakdown"
        >
          <Icon name="x" size={13} />
        </button>
      </div>

      <div class="mt-2 divide-y divide-dashed divide-border">
        {#each inspectedPool.unbudgetedItems as item (`${item.project ?? ''}::${item.account}`)}
          <div class="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11.5px]">
            <div class="flex min-w-0 items-center gap-2">
              <span class="num font-bold text-ink">{item.account}</span>
              <span
                class="rounded-[1.5px] border border-border bg-paper px-1.5 py-[0.5px] text-[9.5px] font-bold text-ink-muted"
              >
                {item.project ?? 'General'}
              </span>
              <span class="num text-[10.5px] text-ink-muted">
                {item.txCount}
                {item.txCount === 1 ? 'tx' : 'txs'}
              </span>
            </div>

            <div class="flex items-center gap-2">
              <span class="num font-bold text-warning">
                {fmt(item.amount, inspectedPool.currency)}
                {inspectedPool.currency}
              </span>
              <button
                type="button"
                onclick={() => onDrillUnbudgeted(item)}
                class="rounded-[1.5px] border border-border bg-paper px-2 py-0.5 text-[10px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
              >
                View Txs
              </button>
              <button
                type="button"
                disabled={mutationsLocked}
                onclick={() => onCreateEnvelopeForUnbudgeted(inspectedPool.currency, item)}
                class="rounded-[1.5px] border border-ink bg-ink px-2 py-0.5 text-[10px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
              >
                + Envelope
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</section>
