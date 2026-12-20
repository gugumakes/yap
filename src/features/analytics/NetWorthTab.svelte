<script lang="ts">
  import { t, systemLabel } from '../../lib/i18n/index.svelte';
  import type { NetWorthGroupBy } from '../../api/types';
  import ChartFrame from '../../lib/charts/ChartFrame.svelte';
  import NetWorthStackedChart from '../../lib/charts/NetWorthStackedChart.svelte';
  import { formatSignedPct, formatValuedFull, parseWireNumber } from '../../lib/charts/format';
  import {
    getAssetSeriesStyle,
    getInkPatterns,
    getLiabilitySeriesStyle,
    nextChartUid,
  } from '../../lib/charts/patterns';
  import { monthDateRange } from '../../lib/date';
  import {
    currencySymbol,
    defaultDisplayDecimals,
    formatAmountDisplay,
    isNegativeWire,
    subWireDecimals,
  } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';

  const legendPatterns = getInkPatterns(nextChartUid('nw-legend'));

  const RANGE_OPTIONS: readonly { value: 6 | 12 | 36 | 60; label: '6M' | '1Y' | '3Y' | 'ALL' }[] = [
    { value: 6, label: '6M' },
    { value: 12, label: '1Y' },
    { value: 36, label: '3Y' },
    { value: 60, label: 'ALL' },
  ];

  const nw = $derived(ledger.netWorthAnalytics);

  const groupOptions = $derived.by<{ id: NetWorthGroupBy; label: string }[]>(() => {
    const base: { id: NetWorthGroupBy; label: string }[] = [
      { id: 'category', label: t('Category') },
      { id: 'currency', label: t('Currency') },
    ];
    if (ledger.ownerMode) {
      base.push({ id: 'owner', label: t('Owner') });
    }
    return base;
  });

  const periodDelta = $derived.by(() => {
    const pts = nw?.points ?? [];
    if (pts.length === 0) return null;
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (
      first.netWorth.status === 'unvalued' ||
      last.netWorth.status === 'unvalued' ||
      !first.netWorth.amount ||
      !last.netWorth.amount
    ) {
      return { first, last, diffText: t('Unvalued'), pct: null, isNeg: false };
    }
    const diffWire = subWireDecimals(last.netWorth.amount, first.netWorth.amount);
    const sym = currencySymbol(nw!.displayCurrency);
    const dec = defaultDisplayDecimals(nw!.displayCurrency);
    const formatted = formatAmountDisplay(diffWire, { showPlus: true, minDecimals: dec });
    const diffText = formatted.startsWith('-')
      ? `-${sym}${formatted.slice(1)}`
      : formatted.startsWith('+')
        ? `+${sym}${formatted.slice(1)}`
        : `${sym}${formatted}`;
    const firstNum = parseWireNumber(first.netWorth.amount);
    const lastNum = parseWireNumber(last.netWorth.amount);
    const pct =
      Math.abs(firstNum) > 0.0001
        ? Math.round(((lastNum - firstNum) / Math.abs(firstNum)) * 1000) / 10
        : null;

    return {
      first,
      last,
      diffText,
      pct,
      isNeg: isNegativeWire(diffWire),
    };
  });

  function toggleMonthFilter(ym: string) {
    const { from, to } = monthDateRange(ym);
    if (ledger.filter.dateFrom === from && ledger.filter.dateTo === to) {
      void ledger.setFilter({ dateFrom: null, dateTo: ledger.defaultDateTo });
    } else {
      void ledger.setFilter({ dateFrom: from, dateTo: to });
    }
  }
</script>

{#if nw}
  <div data-testid="analytics-networth-tab">
    <!-- Period Opening vs Closing Summary Strip -->
    {#if periodDelta}
      <div
        class="accounting-double-rule grid grid-cols-2 gap-4 pb-3.5 sm:grid-cols-4"
        data-testid="networth-summary-strip"
      >
        <div>
          <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
            {t('Opening ({0})', periodDelta.first.month)}
          </div>
          <div class="ink-display num mt-1 text-title leading-[1.1] text-ink">
            {formatValuedFull(periodDelta.first.netWorth)}
          </div>
        </div>

        <div>
          <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
            {t('Closing ({0})', periodDelta.last.month)}
          </div>
          <div class="ink-display num mt-1 text-title leading-[1.1] text-ink">
            {formatValuedFull(periodDelta.last.netWorth)}
          </div>
        </div>

        <div>
          <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
            {t('Window Change')}
          </div>
          <div class="mt-1 flex items-baseline gap-2">
            <span
              class="ink-display num text-title leading-[1.1] {periodDelta.isNeg
                ? 'text-negative'
                : 'text-positive'}"
            >
              {periodDelta.diffText}
            </span>
            {#if periodDelta.pct !== null}
              <span
                class="num text-note font-bold {periodDelta.pct < 0
                  ? 'text-negative'
                  : 'text-positive'}"
              >
                ({formatSignedPct(periodDelta.pct)})
              </span>
            {/if}
          </div>
        </div>

        <div>
          <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
            {t('Assets / Liabilities')}
          </div>
          <div class="num mt-1 flex flex-wrap items-baseline gap-1.5 text-body">
            <strong class="text-accent">{formatValuedFull(periodDelta.last.assetsTotal)}</strong>
            <span class="text-ink-muted">/</span>
            <strong class="text-negative">
              {formatValuedFull(periodDelta.last.liabilitiesTotal)}
            </strong>
          </div>
        </div>
      </div>
    {/if}

    <ChartFrame
      title={t('Assets & Liabilities Stacked Trajectory')}
      subtitle={t('Grouped by {0} · {1}', t(nw.groupBy), nw.displayCurrency)}
      bordered={false}
      valuationStatus={periodDelta?.last.netWorth.status ?? null}
      missingCurrencies={periodDelta?.last.netWorth.missingCurrencies ?? []}
      staleCurrencies={periodDelta?.last.netWorth.staleCurrencies ?? []}
      empty={nw.points.length === 0}
      emptyMessage={t('No balance sheet history in this scope.')}
      testId="networth-chart-frame"
    >
      {#snippet controls()}
        <div class="flex flex-wrap items-center gap-2">
          <!-- Group By Switcher -->
          <div
            class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
            role="group"
            aria-label={t('Group net worth by')}
          >
            {#each groupOptions as opt, idx (opt.id)}
              <button
                type="button"
                data-testid={`networth-group-${opt.id}`}
                aria-pressed={nw.groupBy === opt.id}
                onclick={() => void ledger.setAnalyticsNetWorthGroupBy(opt.id)}
                class="px-2 py-0.5 {idx > 0 ? 'border-l border-border' : ''} {nw.groupBy === opt.id
                  ? 'bg-ink font-bold text-slip'
                  : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
              >
                {opt.label}
              </button>
            {/each}
          </div>

          {#if !ledger.filter.dateFrom}
            <div
              class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
              role="group"
              aria-label={t('Net worth range')}
            >
              {#each RANGE_OPTIONS as opt, idx (opt.value)}
                <button
                  type="button"
                  data-testid={`networth-range-${opt.label}`}
                  aria-pressed={ledger.analyticsNetWorthMonths === opt.value}
                  onclick={() => void ledger.setAnalyticsNetWorthMonths(opt.value)}
                  class="num px-2 py-0.5 {idx > 0
                    ? 'border-l border-border'
                    : ''} {ledger.analyticsNetWorthMonths === opt.value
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
        <NetWorthStackedChart
          data={nw}
          width={frameWidth}
          height={284}
          onSelectMonth={toggleMonthFilter}
        />

        <!-- Series Keys Legend -->
        {#if nw.assetSeriesKeys.length > 0 || nw.liabilitySeriesKeys.length > 0}
          <div
            class="relative mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-dashed border-border pt-2.5 text-note"
            data-testid="networth-series-legend"
          >
            <svg
              width="0"
              height="0"
              class="pointer-events-none absolute overflow-hidden"
              aria-hidden="true"
            >
              <defs>
                <pattern
                  id={legendPatterns.hatchNeg45Accent.id}
                  width={legendPatterns.hatchNeg45Accent.width}
                  height={legendPatterns.hatchNeg45Accent.height}
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(-45)"
                >
                  <rect
                    width={legendPatterns.hatchNeg45Accent.width}
                    height={legendPatterns.hatchNeg45Accent.height}
                    fill="var(--accent-soft)"
                  />
                  <line
                    x1="0"
                    y1="0"
                    x2="0"
                    y2={legendPatterns.hatchNeg45Accent.height}
                    stroke="var(--accent-primary)"
                    stroke-width="1.2"
                  />
                </pattern>
                <pattern
                  id={legendPatterns.crosshatchNegative.id}
                  width={legendPatterns.crosshatchNegative.width}
                  height={legendPatterns.crosshatchNegative.height}
                  patternUnits="userSpaceOnUse"
                >
                  <rect
                    width={legendPatterns.crosshatchNegative.width}
                    height={legendPatterns.crosshatchNegative.height}
                    fill="var(--semantic-negative-soft)"
                  />
                  <path
                    d="M 0 0 L 6 6 M 6 0 L 0 6"
                    stroke="var(--semantic-negative)"
                    stroke-width="1"
                  />
                </pattern>
                <pattern
                  id={legendPatterns.linesHPositive.id}
                  width={legendPatterns.linesHPositive.width}
                  height={legendPatterns.linesHPositive.height}
                  patternUnits="userSpaceOnUse"
                >
                  <rect
                    width={legendPatterns.linesHPositive.width}
                    height={legendPatterns.linesHPositive.height}
                    fill="var(--semantic-positive-soft)"
                  />
                  <line
                    x1="0"
                    y1="2"
                    x2={legendPatterns.linesHPositive.width}
                    y2="2"
                    stroke="var(--semantic-positive)"
                    stroke-width="1.05"
                  />
                </pattern>
                <pattern
                  id={legendPatterns.dotsMuted.id}
                  width={legendPatterns.dotsMuted.width}
                  height={legendPatterns.dotsMuted.height}
                  patternUnits="userSpaceOnUse"
                >
                  <rect
                    width={legendPatterns.dotsMuted.width}
                    height={legendPatterns.dotsMuted.height}
                    fill="var(--bg-surface-subtle)"
                  />
                  <rect x="1.5" y="1.5" width="1.6" height="1.6" fill="var(--text-muted)" />
                </pattern>
              </defs>
            </svg>

            <span class="inline-flex items-center gap-1.5 font-bold text-ink">
              <span class="h-[6px] w-[6px] border border-ink bg-paper"></span>
              <span>{t('Net Worth')}</span>
            </span>

            {#each nw.assetSeriesKeys as sk, idx (sk.key)}
              {@const style = getAssetSeriesStyle(idx, legendPatterns)}
              {#if sk.accountPrefix}
                <button
                  type="button"
                  onclick={() => void ledger.openAccountView(sk.accountPrefix!)}
                  class="inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink hover:underline"
                >
                  <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true" class="shrink-0">
                    <rect
                      x="0.5"
                      y="0.5"
                      width="8"
                      height="8"
                      fill={style.fill}
                      fill-opacity={style.fillOpacity}
                      stroke={style.stroke}
                      stroke-width="1"
                    />
                  </svg>
                  <span>+ {sk.accountPrefix ? sk.label : systemLabel(sk.label)}</span>
                </button>
              {:else}
                <span class="inline-flex items-center gap-1.5 text-ink-secondary">
                  <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true" class="shrink-0">
                    <rect
                      x="0.5"
                      y="0.5"
                      width="8"
                      height="8"
                      fill={style.fill}
                      fill-opacity={style.fillOpacity}
                      stroke={style.stroke}
                      stroke-width="1"
                    />
                  </svg>
                  <span>+ {sk.accountPrefix ? sk.label : systemLabel(sk.label)}</span>
                </span>
              {/if}
            {/each}

            {#each nw.liabilitySeriesKeys as sk, idx (sk.key)}
              {@const style = getLiabilitySeriesStyle(idx, legendPatterns)}
              {#if sk.accountPrefix}
                <button
                  type="button"
                  onclick={() => void ledger.openAccountView(sk.accountPrefix!)}
                  class="inline-flex items-center gap-1.5 text-negative hover:underline"
                >
                  <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true" class="shrink-0">
                    <rect
                      x="0.5"
                      y="0.5"
                      width="8"
                      height="8"
                      fill={style.fill}
                      fill-opacity={style.fillOpacity}
                      stroke={style.stroke}
                      stroke-width="1"
                    />
                  </svg>
                  <span>- {sk.accountPrefix ? sk.label : systemLabel(sk.label)}</span>
                </button>
              {:else}
                <span class="inline-flex items-center gap-1.5 text-negative">
                  <svg width="9" height="9" viewBox="0 0 9 9" aria-hidden="true" class="shrink-0">
                    <rect
                      x="0.5"
                      y="0.5"
                      width="8"
                      height="8"
                      fill={style.fill}
                      fill-opacity={style.fillOpacity}
                      stroke={style.stroke}
                      stroke-width="1"
                    />
                  </svg>
                  <span>- {sk.accountPrefix ? sk.label : systemLabel(sk.label)}</span>
                </span>
              {/if}
            {/each}
          </div>
        {/if}
      {/snippet}
    </ChartFrame>
  </div>
{/if}
