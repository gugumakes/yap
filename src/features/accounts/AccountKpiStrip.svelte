<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
    <div class="ink-display num mt-1 text-total text-ink-muted">0.00</div>
  {:else if list.length === 1}
    {@const hero = formatHeroAmount(list[0]!.amount, list[0]!.currency)}
    <div class="num mt-1 flex items-baseline">
      {#if hero.sign}<span class="ink-display mr-0.5 text-amount">{hero.sign}</span>{/if}
      <span class="ink-display text-total leading-[1.05] text-ink">{hero.intPart}</span>
      {#if hero.fracPart}
        <span class="ink-display text-section text-ink-secondary">{hero.fracPart}</span>
      {/if}
      <span class="ml-1.5 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
        {list[0]!.currency}
      </span>
    </div>
  {:else}
    <div class="mt-1 space-y-0.5">
      {#each list.slice(0, 3) as bal (bal.currency)}
        <div class="num flex items-baseline justify-between text-lead font-bold text-ink">
          <span class="ink-display"
            >{formatAmountDisplay(bal.amount, {
              minDecimals: defaultDisplayDecimals(bal.currency),
            })}</span
          >
          <span class="text-caption font-bold uppercase text-ink-muted">{bal.currency}</span>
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
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>
          {rootType === 'expenses' ? t('Period Spend') : t('Period Income')}
          ({activeRangePreset.toUpperCase()})
        </span>
        <span class="num">{t('Exact Native')}</span>
      </div>
      {@render balanceDisplay(periodFinalDisplay)}
      {#if currentBalances.length > 0}
        <div class="num mt-1 truncate text-note text-ink-muted">
          {t('Lifetime: {0}', formatCompactCurrencyList(currentBalances))}
        </div>
      {/if}
    </div>

    <!-- FLOW KPI 2: Cadence & Offsets -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>{t('Cadence & Offsets')}</span>
        <span class="num">{t('{0} postings', metrics.postingCount)}</span>
      </div>
      <div class="num mt-1.5 space-y-0.5 text-note">
        <div class="flex items-baseline justify-between">
          <span class="text-ink-muted">{t('Monthly avg')}</span>
          <span class="font-bold text-ink">
            {metrics.monthlyAvgFormatted}
            {#if metrics.primaryCurrency}
              <span class="text-caption text-ink-muted">{metrics.primaryCurrency}</span>
            {/if}
          </span>
        </div>
        <div class="flex items-baseline justify-between">
          <span class="text-ink-muted">{t('Entries loaded')}</span>
          <span class="font-bold text-ink">{metrics.txCount} / {ledger.registerTotalCount}</span>
        </div>
        {#if metrics.refundByCurrency.length > 0}
          <div class="flex items-baseline justify-between">
            <span class="text-ink-muted">{t('Offsets / refunds')}</span>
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
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>{t('Top Payees')}</span>
        <span class="num">{t('Share')}</span>
      </div>
      {#if metrics.topPayees.length === 0}
        <div class="mt-2 text-note text-ink-muted">{t('No payee breakdown in current window')}</div>
      {:else}
        <div class="mt-1.5 space-y-1">
          {#each metrics.topPayees as item (item.payee)}
            {@const filledCount = Math.max(
              item.sharePct > 0 ? 1 : 0,
              Math.round(item.sharePct / 10),
            )}
            <div
              class="group grid grid-cols-[100px_minmax(0,1fr)_34px] items-center gap-2 text-note"
            >
              <button
                type="button"
                onclick={() => {
                  if (item.payee) {
                    void ledger.setFilter({ payee: item.payee });
                  }
                }}
                class="truncate text-left text-ink-secondary hover:text-accent"
                title="{item.payee ||
                  t('(Unattributed)')}: {item.amount} {item.currency} ({item.count}×)"
              >
                {item.payee ? `@${item.payee}` : t('(Unattributed)')}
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
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>{t('Current Balance (Exact Native)')}</span>
        <span class="num">{ledger.effectiveAsOfDate}</span>
      </div>
      {@render balanceDisplay(currentBalances)}
      <div class="num mt-1 truncate text-note text-ink-muted">
        {#if accountNode && accountNode.children.length > 0}
          {t('Rollup across {0} sub-accounts', accountNode.children.length)}
        {:else}
          {t('{0} · Zero rounding', showRawSign ? t('Raw ledger sign') : t('Display sign'))}
        {/if}
      </div>
    </div>

    <!-- STOCK KPI 2: Period Activity -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>{t('Period Activity ({0})', activeRangePreset.toUpperCase())}</span>
        <span class="num">{t('{0} rows', ledger.registerTotalCount)}</span>
      </div>
      <div class="num mt-1.5 space-y-0.5 text-note">
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-ink-muted">{t('Inflow')}</span>
          <span class="truncate font-bold text-positive">
            {metrics.inflowByCurrency.length > 0
              ? formatCompactCurrencyList(metrics.inflowByCurrency, { showPlus: true })
              : '0.00'}
          </span>
        </div>
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-ink-muted">{t('Outflow')}</span>
          <span class="truncate font-bold text-negative">
            {metrics.outflowByCurrency.length > 0
              ? formatCompactCurrencyList(metrics.outflowByCurrency)
              : '0.00'}
          </span>
        </div>
        <div
          class="flex items-baseline justify-between gap-2 border-t border-dashed border-border pt-0.5"
        >
          <span class="text-ink-secondary">{t('Net Δ')}</span>
          <span class="truncate font-bold text-ink">
            {formatCompactCurrencyList(periodFinalDisplay, { showPlus: true })}
          </span>
        </div>
      </div>
    </div>

    <!-- STOCK KPI 3: Latest EOD Reconciliation -->
    <div class="min-w-0 px-4 py-2.5">
      <div
        class="flex items-center justify-between text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
      >
        <span>{t('EOD Reconciliation')}</span>
        <span class="num">{accountNode?.latestAssertion?.date ?? '--'}</span>
      </div>
      {#if accountNode?.latestAssertion}
        {@const a = accountNode.latestAssertion}
        <div
          class="num mt-1.5 inline-flex items-center rounded-[1.5px] border border-dashed px-1.5 py-0.5 text-compact font-bold uppercase {a.passed
            ? 'border-positive/55 bg-positive-soft text-positive'
            : 'border-negative/60 bg-negative-soft text-negative'}"
        >
          {#if a.passed}
            {t('Δ 0.00 PASS')}
          {:else}
            {t(
              'Δ {0} {1} MISMATCH',
              formatAmountDisplay(a.difference, { showPlus: true }),
              a.currency,
            )}
          {/if}
        </div>
        <div class="num mt-1 truncate text-caption text-ink-muted">
          {t(
            'Expected {0} {1}',
            formatAmountDisplay(a.expected, {
              minDecimals: defaultDisplayDecimals(a.currency),
            }),
            a.currency,
          )}
          {#if !a.passed}
            {t(
              '· Actual {0}',
              formatAmountDisplay(a.actual, {
                minDecimals: defaultDisplayDecimals(a.currency),
              }),
            )}
          {/if}
        </div>
      {:else}
        <div class="mt-1.5 text-compact text-ink-muted">{t('No EOD assertion recorded')}</div>
        {#if !accountNode?.isVirtual && !ledger.isMutationsLocked}
          <button
            type="button"
            onclick={() => ledger.openNewBalanceAssertion(accountName)}
            class="mt-1 text-note font-bold text-accent hover:underline"
          >
            {t('+ Record assertion')}
          </button>
        {/if}
      {/if}
    </div>
  {/if}
</div>
