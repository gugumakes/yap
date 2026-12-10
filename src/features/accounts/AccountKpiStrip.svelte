<script lang="ts">
  import type { AccountRootType, AccountTreeNodeDto, CurrencyAmount } from '../../api/types';
  import { defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';
  import { formatCompactCurrencyList, formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';
  import type { AccountPeriodMetrics } from './accountAnalysis';
  import type { RangePreset } from './AccountHeader.svelte';

  let {
    accountName,
    accountNode,
    rootType,
    isFlow,
    showRawSign,
    activeRangePreset,
    currentBalances,
    periodFinalDisplay,
    metrics,
  }: {
    accountName: string;
    accountNode: AccountTreeNodeDto | null;
    rootType: AccountRootType;
    isFlow: boolean;
    showRawSign: boolean;
    activeRangePreset: RangePreset;
    currentBalances: CurrencyAmount[];
    periodFinalDisplay: CurrencyAmount[];
    metrics: AccountPeriodMetrics;
  } = $props();

  const GAUGE_CELLS = Array.from({ length: 10 }, (_, idx) => idx);
</script>

{#snippet balanceDisplay(list: CurrencyAmount[])}
  {#if list.length === 0}
    <div class="ink-display num mt-1 text-[20px] text-ink-muted">0.00</div>
  {:else if list.length === 1}
    {@const hero = formatHeroAmount(list[0]!.amount, list[0]!.currency)}
    <div class="num mt-1 flex items-baseline">
      {#if hero.sign}<span class="ink-display mr-0.5 text-[16px]">{hero.sign}</span>{/if}
      <span class="ink-display text-[23px] leading-[1.05] text-ink">{hero.intPart}</span>
      {#if hero.fracPart}
        <span class="ink-display text-[14px] text-ink-secondary">{hero.fracPart}</span>
      {/if}
      <span class="ml-1.5 text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted">
        {list[0]!.currency}
      </span>
    </div>
  {:else}
    <div class="mt-1 space-y-0.5">
      {#each list.slice(0, 3) as bal (bal.currency)}
        <div class="num flex items-baseline justify-between text-[13px] font-bold text-ink">
          <span class="ink-display"
            >{formatAmountDisplay(bal.amount, {
              minDecimals: defaultDisplayDecimals(bal.currency),
            })}</span
          >
          <span class="text-[10px] font-bold uppercase text-ink-muted">{bal.currency}</span>
        </div>
      {/each}
    </div>
  {/if}
{/snippet}

<div
  class="grid grid-cols-1 divide-y divide-dashed divide-border border-b border-dashed border-border bg-paper md:grid-cols-3 md:divide-x md:divide-y-0"
>
  {#if isFlow}
    <!-- FLOW KPI 1: Period Spend / Income -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>
          {rootType === 'expenses' ? 'Period Spend' : 'Period Income'}
          ({activeRangePreset.toUpperCase()})
        </span>
        <span class="num">Exact Native</span>
      </div>
      {@render balanceDisplay(periodFinalDisplay)}
      {#if currentBalances.length > 0}
        <div class="num mt-1 truncate text-[10.5px] text-ink-muted">
          Lifetime: {formatCompactCurrencyList(currentBalances)}
        </div>
      {/if}
    </div>

    <!-- FLOW KPI 2: Cadence & Offsets -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>Cadence &amp; Offsets</span>
        <span class="num">{metrics.postingCount} postings</span>
      </div>
      <div class="num mt-1.5 space-y-0.5 text-[11px]">
        <div class="flex items-baseline justify-between">
          <span class="text-ink-muted">Monthly avg</span>
          <span class="font-bold text-ink">
            {metrics.monthlyAvgFormatted}
            {#if metrics.primaryCurrency}
              <span class="text-[9.5px] text-ink-muted">{metrics.primaryCurrency}</span>
            {/if}
          </span>
        </div>
        <div class="flex items-baseline justify-between">
          <span class="text-ink-muted">Entries loaded</span>
          <span class="font-bold text-ink">{metrics.txCount} / {ledger.registerTotalCount}</span>
        </div>
        {#if metrics.refundByCurrency.length > 0}
          <div class="flex items-baseline justify-between">
            <span class="text-ink-muted">Offsets / refunds</span>
            <span class="font-bold text-positive"
              >{formatCompactCurrencyList(metrics.refundByCurrency)}</span
            >
          </div>
        {/if}
      </div>
    </div>

    <!-- FLOW KPI 3: Top Payees (10-cell thermal tick blocks) -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>Top Payees</span>
        <span class="num">Share</span>
      </div>
      {#if metrics.topPayees.length === 0}
        <div class="mt-2 text-[11px] text-ink-muted">No payee breakdown in current window</div>
      {:else}
        <div class="mt-1.5 space-y-1">
          {#each metrics.topPayees as item (item.payee)}
            {@const filledCount = Math.max(
              item.sharePct > 0 ? 1 : 0,
              Math.round(item.sharePct / 10),
            )}
            <div
              class="group grid grid-cols-[100px_minmax(0,1fr)_34px] items-center gap-2 text-[10.5px]"
            >
              <button
                type="button"
                onclick={() => {
                  if (item.payee !== '(Unattributed)') {
                    void ledger.setFilter({ payee: item.payee });
                  }
                }}
                class="truncate text-left text-ink-secondary hover:text-accent"
                title="{item.payee}: {item.amount} {item.currency} ({item.count}×)"
              >
                {item.payee === '(Unattributed)' ? item.payee : `@${item.payee}`}
              </button>
              <div class="grid grid-cols-10 gap-[2px]" aria-hidden="true">
                {#each GAUGE_CELLS as cellIdx (cellIdx)}
                  <span
                    class="h-[7px] rounded-none {cellIdx < filledCount
                      ? 'bg-ink group-hover:bg-warning'
                      : 'border border-border/80 bg-slip'}"
                  ></span>
                {/each}
              </div>
              <span class="num text-right text-ink-muted">{item.sharePct}%</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <!-- STOCK KPI 1: Current Exact Native Balance -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>Current Balance (Exact Native)</span>
        <span class="num">{ledger.effectiveAsOfDate}</span>
      </div>
      {@render balanceDisplay(currentBalances)}
      <div class="num mt-1 truncate text-[10.5px] text-ink-muted">
        {#if accountNode && accountNode.children.length > 0}
          Rollup across {accountNode.children.length} sub-accounts
        {:else}
          {showRawSign ? 'Raw ledger sign' : 'Display sign'} · Zero rounding
        {/if}
      </div>
    </div>

    <!-- STOCK KPI 2: Period Activity -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>Period Activity ({activeRangePreset.toUpperCase()})</span>
        <span class="num">{ledger.registerTotalCount} rows</span>
      </div>
      <div class="num mt-1.5 space-y-0.5 text-[11px]">
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-ink-muted">Inflow</span>
          <span class="truncate font-bold text-positive">
            {metrics.inflowByCurrency.length > 0
              ? formatCompactCurrencyList(metrics.inflowByCurrency, { showPlus: true })
              : '0.00'}
          </span>
        </div>
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-ink-muted">Outflow</span>
          <span class="truncate font-bold text-negative">
            {metrics.outflowByCurrency.length > 0
              ? formatCompactCurrencyList(metrics.outflowByCurrency)
              : '0.00'}
          </span>
        </div>
        <div
          class="flex items-baseline justify-between gap-2 border-t border-dashed border-border pt-0.5"
        >
          <span class="text-ink-secondary">Net Δ</span>
          <span class="truncate font-bold text-ink">
            {formatCompactCurrencyList(periodFinalDisplay, { showPlus: true })}
          </span>
        </div>
      </div>
    </div>

    <!-- STOCK KPI 3: Latest EOD Reconciliation -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>EOD Reconciliation</span>
        <span class="num">{accountNode?.latestAssertion?.date ?? '--'}</span>
      </div>
      {#if accountNode?.latestAssertion}
        {@const a = accountNode.latestAssertion}
        <div
          class="num mt-1.5 inline-flex items-center rounded-[1.5px] border border-dashed px-1.5 py-0.5 text-[11.5px] font-bold uppercase {a.passed
            ? 'border-positive/55 bg-positive-soft text-positive'
            : 'border-negative/60 bg-negative-soft text-negative'}"
        >
          {#if a.passed}
            Δ 0.00 PASS
          {:else}
            Δ {formatAmountDisplay(a.difference, { showPlus: true })} {a.currency} MISMATCH
          {/if}
        </div>
        <div class="num mt-1 truncate text-[10px] text-ink-muted">
          Expected {formatAmountDisplay(a.expected, {
            minDecimals: defaultDisplayDecimals(a.currency),
          })}
          {a.currency}
          {#if !a.passed}
            · Actual {formatAmountDisplay(a.actual, {
              minDecimals: defaultDisplayDecimals(a.currency),
            })}
          {/if}
        </div>
      {:else}
        <div class="mt-1.5 text-[11.5px] text-ink-muted">No EOD assertion recorded</div>
        {#if !accountNode?.isVirtual && !ledger.isMutationsLocked}
          <button
            type="button"
            onclick={() => ledger.openNewBalanceAssertion(accountName)}
            class="mt-1 text-[10.5px] font-bold text-accent hover:underline"
          >
            + Record assertion
          </button>
        {/if}
      {/if}
    </div>
  {/if}
</div>
