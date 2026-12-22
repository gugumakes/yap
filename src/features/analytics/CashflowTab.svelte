<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import CashflowComboChart from '../../lib/charts/CashflowComboChart.svelte';
  import ChartFrame from '../../lib/charts/ChartFrame.svelte';
  import SankeyChart from '../../lib/charts/SankeyChart.svelte';
  import { formatSignedPct, formatValuedFull } from '../../lib/charts/format';
  import { getInkPatterns, nextChartUid } from '../../lib/charts/patterns';
  import { monthDateRange } from '../../lib/date';
  import { isNegativeWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';

  const legendUid = nextChartUid('cf-legend');
  const legendPatterns = getInkPatterns(legendUid);

  let showSavingsRate = $state(true);

  ledger.viewSnapshots.track(
    'cashflow',
    () => showSavingsRate,
    (value) => {
      showSavingsRate = value;
    },
  );

  const cf = $derived(ledger.cashflowAnalytics);

  const RANGE_OPTIONS: readonly { value: 6 | 12 | 36 | 60; label: '6M' | '1Y' | '3Y' | 'ALL' }[] = [
    { value: 6, label: '6M' },
    { value: 12, label: '1Y' },
    { value: 36, label: '3Y' },
    { value: 60, label: 'ALL' },
  ];

  const DEPTH_OPTIONS: readonly (1 | 2 | 3)[] = [1, 2, 3];

  function toggleMonthFilter(ym: string) {
    const { from, to } = monthDateRange(ym);
    if (ledger.filter.dateFrom === from && ledger.filter.dateTo === to) {
      void ledger.setFilter({ dateFrom: null, dateTo: ledger.defaultDateTo });
    } else {
      void ledger.setFilter({ dateFrom: from, dateTo: to });
    }
  }
</script>

{#if cf}
  <div data-testid="analytics-cashflow-tab">
    <!-- Period KPI Summary Strip -->
    <div
      class="accounting-double-rule grid grid-cols-2 gap-4 pb-3.5 sm:grid-cols-4"
      data-testid="cashflow-kpi-strip"
    >
      <div>
        <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
          {t('Period Income')}
        </div>
        <div class="ink-display num mt-1 text-title leading-[1.1] text-positive">
          {formatValuedFull(cf.totalIncome, { showPlus: true })}
        </div>
      </div>

      <div>
        <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
          {t('Period Expenses')}
        </div>
        <div class="ink-display num mt-1 text-title leading-[1.1] text-ink">
          {formatValuedFull(cf.totalExpenses)}
        </div>
      </div>

      <div>
        <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
          {t('Net Savings')}
        </div>
        <div
          class="ink-display num mt-1 text-title leading-[1.1] {cf.netSavings.amount &&
          isNegativeWire(cf.netSavings.amount)
            ? 'text-negative'
            : 'text-positive'}"
        >
          {formatValuedFull(cf.netSavings, { showPlus: true })}
        </div>
      </div>

      <div>
        <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
          {t('Savings Rate')}
        </div>
        <div class="mt-1 flex items-baseline gap-2">
          <span
            class="ink-display num text-title leading-[1.1] {cf.savingsRatePct !== null &&
            cf.savingsRatePct < 0
              ? 'text-negative'
              : 'text-accent'}"
          >
            {formatSignedPct(cf.savingsRatePct)}
          </span>
          <span class="num text-caption text-ink-muted">{t('{0} entries', cf.matchedTxCount)}</span>
        </div>
      </div>
    </div>

    <!-- Section 1: Cashflow Sankey -->
    <ChartFrame
      title={t('Cashflow Flow Sankey')}
      subtitle="{cf.periodFrom ?? t('Inception')} → {cf.periodTo} · {cf.displayCurrency}"
      valuationStatus={cf.netSavings.status}
      missingCurrencies={[
        ...new Set([...cf.totalIncome.missingCurrencies, ...cf.totalExpenses.missingCurrencies]),
      ]}
      staleCurrencies={[
        ...new Set([...cf.totalIncome.staleCurrencies, ...cf.totalExpenses.staleCurrencies]),
      ]}
      empty={cf.sankeyNodes.length === 0 || cf.sankeyLinks.length === 0}
      emptyMessage={t('No positive valued income or expense flows in this period.')}
      testId="cashflow-sankey-frame"
    >
      {#snippet controls()}
        <div
          class="inline-flex items-center overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
          role="group"
          aria-label={t('Sankey account depth')}
        >
          <span
            class="border-r border-border bg-paper px-2 py-0.5 font-bold uppercase text-ink-muted"
          >
            {t('Depth')}
          </span>
          {#each DEPTH_OPTIONS as d (d)}
            <button
              type="button"
              data-testid={`sankey-depth-${d}`}
              aria-pressed={ledger.analyticsSankeyDepth === d}
              onclick={() => void ledger.setAnalyticsSankeyDepth(d)}
              class="num border-l border-border px-2 py-0.5 first:border-l-0 {ledger.analyticsSankeyDepth ===
              d
                ? 'bg-ink font-bold text-slip'
                : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
            >
              {d}
            </button>
          {/each}
        </div>
      {/snippet}

      {#snippet children(frameWidth)}
        <SankeyChart
          nodes={cf.sankeyNodes}
          links={cf.sankeyLinks}
          width={frameWidth}
          height={Math.min(380, Math.max(250, cf.sankeyNodes.length * 24))}
          onDrillAccount={(accountPrefix) => void ledger.drillToTransactions({ accountPrefix })}
        />
      {/snippet}
    </ChartFrame>

    <!-- Section 2: Multi-Period Monthly Cashflow & Savings Rate Combo -->
    <ChartFrame
      title={t('Monthly Cashflow & Savings Rate')}
      subtitle="{cf.monthlySeries.length} {cf.monthlySeries.length === 1
        ? t('month')
        : t('months')} · {cf.displayCurrency}"
      bordered={false}
      empty={cf.monthlySeries.length === 0}
      emptyMessage={t('No monthly cashflow series available.')}
      testId="cashflow-combo-frame"
    >
      {#snippet legend()}
        <div class="num flex items-center gap-3 text-caption text-ink-muted">
          <span class="inline-flex items-center gap-1.5">
            <span class="h-2.5 w-2.5 bg-positive"></span>
            <span>{t('Income')}</span>
          </span>
          <span class="inline-flex items-center gap-1.5">
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <defs>
                <pattern
                  id={legendPatterns.hatch45.id}
                  width="4"
                  height="4"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <line
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="4"
                    stroke="var(--text-primary)"
                    stroke-width="1.3"
                  />
                </pattern>
              </defs>
              <rect
                x="0.5"
                y="0.5"
                width="9"
                height="9"
                fill="url(#{legendPatterns.hatch45.id})"
                stroke="var(--text-primary)"
                stroke-width="1"
              />
            </svg>
            <span>{t('Expenses')}</span>
          </span>
          {#if showSavingsRate}
            <span class="inline-flex items-center gap-1.5 text-accent">
              <span class="h-[5px] w-[5px] border border-accent bg-paper"></span>
              <span>{t('Rate %')}</span>
            </span>
          {/if}
        </div>
      {/snippet}

      {#snippet controls()}
        <div class="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={showSavingsRate}
            onclick={() => (showSavingsRate = !showSavingsRate)}
            class="num rounded-[1.5px] border px-2 py-0.5 text-caption font-bold {showSavingsRate
              ? 'border-accent bg-accent-soft text-accent'
              : 'border-border bg-slip text-ink-secondary hover:text-ink'}"
          >
            {t('+ Rate')}
          </button>

          {#if !ledger.filter.dateFrom}
            <div
              class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
              role="group"
              aria-label={t('Cashflow window')}
            >
              {#each RANGE_OPTIONS as opt, idx (opt.value)}
                <button
                  type="button"
                  data-testid={`cashflow-range-${opt.label}`}
                  aria-pressed={ledger.analyticsCashflowMonths === opt.value}
                  onclick={() => void ledger.setAnalyticsCashflowMonths(opt.value)}
                  class="num px-2 py-0.5 {idx > 0
                    ? 'border-l border-border'
                    : ''} {ledger.analyticsCashflowMonths === opt.value
                    ? 'bg-ink font-bold text-slip'
                    : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                >
                  {t(opt.label)}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/snippet}

      {#snippet children(frameWidth)}
        <CashflowComboChart
          series={cf.monthlySeries}
          width={frameWidth}
          height={216}
          {showSavingsRate}
          onSelectMonth={toggleMonthFilter}
        />
      {/snippet}
    </ChartFrame>
  </div>
{/if}
