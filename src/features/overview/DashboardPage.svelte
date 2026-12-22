<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { t } from '../../lib/i18n/index.svelte';
  import type {
    BudgetEnvelopeEvaluationDto,
    DashboardMonthPointDto,
    FxHistoryDto,
    ValuedTotalDto,
  } from '../../api/types';
  import { autoAllocationNotice, fmt } from '../budgets/budgetSeries';
  import Icon from '../../lib/components/Icon.svelte';
  import CashflowComboChart from '../../lib/charts/CashflowComboChart.svelte';
  import { formatAxisTick } from '../../lib/chart';
  import FxHistoryChart from '../../lib/charts/FxHistoryChart.svelte';
  import { getInkPatterns, nextChartUid } from '../../lib/charts/patterns';
  import { formatShortMonth, formatShortMonthTick, monthDateRange } from '../../lib/date';
  import {
    currencySymbol,
    defaultDisplayDecimals,
    formatAmountDisplay,
    isNegativeWire,
  } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import UpcomingExpensesNote from './UpcomingExpensesNote.svelte';

  const dashPatterns = getInkPatterns(nextChartUid('dashboard-cf'));
  const legendHatchId = `${dashPatterns.uid}-legend-hatch`;
  const DASHBOARD_RANGE_OPTIONS: ReadonlyArray<{
    months: 6 | 12 | 60;
    label: '6M' | '1Y' | 'ALL';
  }> = [
    { months: 6, label: '6M' },
    { months: 12, label: '1Y' },
    { months: 60, label: 'ALL' },
  ];

  let chartMode = $state<'cashflow' | 'networth'>('cashflow');
  let breakdownMode = $state<'expenses' | 'assets'>('expenses');
  let hoveredMonthIdx = $state<number | null>(null);
  let showRateOverlay = $state<boolean>(false);
  let zone2El = $state<HTMLDivElement | null>(null);
  let zone2Width = $state(720);
  let expandedFxCurrency = $state<string | null>(null);
  let activeFxHistory = $state.raw<FxHistoryDto | null>(null);
  let fxHistoryLoading = $state<boolean>(false);
  let fxHistoryError = $state<string | null>(null);
  let fxHistoryReqGen = 0;

  $effect(() => {
    const el = zone2El;
    if (!el) return;
    const syncWidth = () => {
      const measured = el.clientWidth;
      zone2Width = measured > 0 ? measured : 720;
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncWidth();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  });

  function toggleFxRow(currency: string) {
    if (expandedFxCurrency === currency) {
      expandedFxCurrency = null;
      activeFxHistory = null;
      fxHistoryError = null;
      fxHistoryLoading = false;
      fxHistoryReqGen++;
    } else {
      activeFxHistory = null;
      fxHistoryError = null;
      expandedFxCurrency = currency;
    }
  }

  $effect(() => {
    const ccy = expandedFxCurrency;
    const asOfDate = ledger.effectiveAsOfDate;
    const snapVer = ledger.summary?.snapshotVersion;
    void snapVer;
    if (!ccy) return;
    if (ov && !ov.fxQuotes.some((q) => q.currency === ccy)) {
      expandedFxCurrency = null;
      activeFxHistory = null;
      fxHistoryError = null;
      fxHistoryLoading = false;
      return;
    }
    if (typeof ledger.api.getFxHistory !== 'function') return;
    const gen = ++fxHistoryReqGen;
    activeFxHistory = null;
    fxHistoryLoading = true;
    fxHistoryError = null;
    void ledger.api
      .getFxHistory({ currency: ccy, asOfDate, rangeMonths: 12 })
      .then((res) => {
        if (gen === fxHistoryReqGen && expandedFxCurrency === ccy) {
          activeFxHistory = res;
        }
      })
      .catch((err) => {
        if (gen === fxHistoryReqGen && expandedFxCurrency === ccy) {
          fxHistoryError = err instanceof Error ? err.message : String(err);
        }
      })
      .finally(() => {
        if (gen === fxHistoryReqGen) {
          fxHistoryLoading = false;
        }
      });
    return () => {
      fxHistoryReqGen++;
    };
  });

  const THERMAL_CELLS = Array.from({ length: 20 }, (_, idx) => idx);

  const ov = $derived(ledger.overview);
  const effectiveChartMode = $derived(ov?.isFiltered ? 'cashflow' : chartMode);
  const effectiveBreakdownMode = $derived(
    ov?.isFiltered && ov.assetAllocation.length === 0 ? 'expenses' : breakdownMode,
  );

  function parseNumeric(wire: string | null | undefined): number {
    if (!wire) return 0;
    const n = Number(wire);
    return Number.isFinite(n) ? n : 0;
  }

  function formatValued(total: ValuedTotalDto | undefined, showPlus = false): string {
    if (!total) return '--';
    if (total.amount === null || total.status === 'unvalued') {
      return t('Unvalued');
    }
    const sym = currencySymbol(total.displayCurrency);
    const dec = defaultDisplayDecimals(total.displayCurrency);
    const formatted = formatAmountDisplay(total.amount, { showPlus, minDecimals: dec });
    if (formatted.startsWith('-')) return `-${sym}${formatted.slice(1)}`;
    if (formatted.startsWith('+')) return `+${sym}${formatted.slice(1)}`;
    return `${sym}${formatted}`;
  }

  function splitHeroValued(total: ValuedTotalDto | undefined): {
    isUnvalued: boolean;
    sign: string;
    symbol: string;
    intPart: string;
    fracPart: string;
    currency: string;
  } {
    if (!total || total.amount === null || total.status === 'unvalued') {
      return {
        isUnvalued: true,
        sign: '',
        symbol: '',
        intPart: t('Unvalued'),
        fracPart: '',
        currency: total?.displayCurrency ?? '',
      };
    }
    const sym = currencySymbol(total.displayCurrency);
    const dec = defaultDisplayDecimals(total.displayCurrency);
    const formatted = formatAmountDisplay(total.amount, { minDecimals: dec });
    let sign = '';
    let unsigned = formatted;
    if (formatted.startsWith('-')) {
      sign = '-';
      unsigned = formatted.slice(1);
    }
    const dot = unsigned.lastIndexOf('.');
    return {
      isUnvalued: false,
      sign,
      symbol: sym,
      intPart: dot >= 0 ? unsigned.slice(0, dot) : unsigned,
      fracPart: dot >= 0 ? unsigned.slice(dot) : '',
      currency: total.displayCurrency,
    };
  }

  function formatNativeList(total: ValuedTotalDto | undefined): string {
    if (!total || total.nativeBreakdown.length === 0) return '';
    return total.nativeBreakdown
      .map(
        (c) =>
          `${formatAmountDisplay(c.amount, { minDecimals: defaultDisplayDecimals(c.currency) })} ${c.currency}`,
      )
      .join(' · ');
  }

  function selectChartMonth(ym: string) {
    const { from, to } = monthDateRange(ym);
    if (ledger.filter.dateFrom === from && ledger.filter.dateTo === to) {
      void ledger.setFilter({ dateFrom: null, dateTo: ledger.defaultDateTo });
    } else {
      void ledger.setFilter({ dateFrom: from, dateTo: to });
    }
  }

  const flowTitle = $derived.by(() => {
    if (!ov) return t('Flow');
    if (ov.isFiltered && !ov.periodFrom) return t('Filtered Flow');
    if (ledger.filter.dateFrom)
      return `${ov.periodFrom ?? ledger.filter.dateFrom} → ${ov.periodTo}`;
    return t('{0} Flow', formatShortMonth(ov.month));
  });

  const savingsRatePct = $derived.by(() => {
    if (!ov) return null;
    const inc = parseNumeric(ov.monthlyIncome.amount);
    const net = parseNumeric(ov.monthlyNetSavings.amount);
    if (inc <= 0 || ov.monthlyIncome.amount === null || ov.monthlyNetSavings.amount === null) {
      return null;
    }
    return Math.round((net / inc) * 1000) / 10;
  });

  const heroTotal = $derived(ov ? (ov.isFiltered ? ov.monthlyNetSavings : ov.netWorth) : undefined);
  const heroSplit = $derived(splitHeroValued(heroTotal));

  const cashflowSeries = $derived(
    (ov?.monthlySeries ?? []).map((point) => ({
      ...point,
      savingsRatePct:
        point.netSavings.amount !== null && Number(point.income.amount) > 0
          ? Math.round((Number(point.netSavings.amount) / Number(point.income.amount)) * 1000) / 10
          : null,
    })),
  );

  const netWorthChart = $derived.by(() => {
    const series = ov?.monthlySeries ?? [];
    if (!series.length) return null;
    const vals = series.map((p) => (p.netWorth.amount === null ? null : Number(p.netWorth.amount)));
    const known = vals.filter((v): v is number => v !== null);
    const minRaw = known.length ? Math.min(...known) : 0;
    const maxRaw = known.length ? Math.max(...known) : 0;
    const span = Math.max(maxRaw - minRaw, Math.abs(maxRaw) * 0.1, 100);
    const minV = minRaw - span * 0.18;
    const maxV = maxRaw + span * 0.14;

    const W = Math.max(320, zone2Width);
    const H = 166;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const labelStride = series.length > 24 ? 4 : series.length > 14 ? 2 : 1;
    const xAt = (i: number) =>
      series.length === 1 ? padL + plotW / 2 : padL + (i / (series.length - 1)) * plotW;
    const yAt = (v: number) => padT + (1 - (v - minV) / Math.max(1, maxV - minV)) * plotH;

    const grids = [minV, (minV + maxV) / 2, maxV].map((val) => ({
      y: yAt(val),
      label: formatAxisTick(val),
    }));

    const coords = series.map((pt, idx) => ({
      idx,
      point: pt,
      x: xAt(idx),
      y: vals[idx] == null ? null : yAt(vals[idx]!),
      label: formatShortMonthTick(pt.month),
      showTick:
        idx === 0 ||
        idx === series.length - 1 ||
        (idx % labelStride === 0 && series.length - 1 - idx >= labelStride),
    }));

    const path = coords
      .map((c, i) =>
        c.y === null
          ? ''
          : `${coords[i - 1]?.y == null ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`,
      )
      .join(' ');
    return { W, H, padL, padR, padB, grids, coords, path };
  });

  const hoveredPoint = $derived<DashboardMonthPointDto | null>(
    hoveredMonthIdx !== null ? (ov?.monthlySeries[hoveredMonthIdx] ?? null) : null,
  );

  const activeBreakdownItems = $derived.by(() => {
    if (!ov) return [];
    const items = effectiveBreakdownMode === 'expenses' ? ov.topExpenses : ov.assetAllocation;
    const sum = items.reduce((acc, item) => acc + Math.max(0, parseNumeric(item.total.amount)), 0);
    return items.map((item) => {
      const val = Math.max(0, parseNumeric(item.total.amount));
      const pct = sum > 0 && item.total.amount !== null ? Math.round((val / sum) * 100) : null;
      return { ...item, pct };
    });
  });

  let budgetNotices = $state.raw<
    { env: BudgetEnvelopeEvaluationDto; label: string; amount: string }[]
  >([]);
  let budgetAuditError = $state(false);
  // Follow the displayed dashboard cutoff without changing the Budgets page's own date.
  $effect(() => {
    const date = ov?.asOfDate;
    const version = ledger.summary?.snapshotVersion;
    budgetNotices = [];
    budgetAuditError = false;
    if (!date || !ledger.summary?.hasAutoAllocateRules) return;
    let current = true;
    void ledger.api
      .getBudgetOverview({ asOfDate: date })
      .then((snapshot) => {
        if (!current || snapshot.snapshotVersion !== version || snapshot.asOfDate !== date) return;
        budgetNotices = snapshot.envelopes.flatMap((env) => {
          if (env.archived && (!env.archivedAt || env.archivedAt <= date)) return [];
          const notice = autoAllocationNotice(env);
          return notice ? [{ env, ...notice }] : [];
        });
      })
      .catch(() => {
        if (current) budgetAuditError = true;
      });
    return () => {
      current = false;
    };
  });
  const attentionCount = $derived(
    (ov?.pendingTxCount ? 1 : 0) +
      (ov?.failedAssertions.length ?? 0) +
      budgetNotices.length +
      Number(budgetAuditError),
  );
  const hasFxSection = $derived(
    Boolean(ov && (ov.fxQuotes.length > 0 || ov.fxCoverageStatus !== 'complete')),
  );
  let viewport: HTMLElement;
  ledger.viewSnapshots.track(
    'dashboard',
    () => ({
      chartMode,
      breakdownMode,
      showRateOverlay,
      expandedFxCurrency,
      scrollTop: viewport?.scrollTop ?? 0,
    }),
    (state) => {
      ({ chartMode, breakdownMode, showRateOverlay, expandedFxCurrency } = state);
      void restoreScroll(viewport, state.scrollTop);
    },
  );
</script>

<section
  class="min-h-0 flex-1 overflow-y-auto bg-desk"
  bind:this={viewport}
  data-testid="dashboard-overview"
>
  <div class="mx-auto w-full max-w-[1260px] p-4">
    {#if ov}
      <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.55fr)_300px]">
        <!-- Left Column: Cotton Paper Main Ledger Report -->
        <div
          class="ledger-spine rounded-[3px] border border-border bg-paper py-5 pr-5 shadow-[0_1px_3px_rgba(28,25,22,0.08)]"
        >
          <!-- Zone 1: Double-Ruled Balance & Period Flow Summary -->
          <div class="accounting-double-rule grid grid-cols-1 gap-5 pb-4 md:grid-cols-[1.35fr_1fr]">
            <!-- Hero Net Worth / Filtered Net Impact -->
            <div class="min-w-0">
              <div
                class="flex items-center justify-between gap-2 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <span>{ov.isFiltered ? t('Filtered Net Impact') : t('Net Worth')}</span>
                <span class="num">
                  {ov.isFiltered
                    ? t(
                        '{0} matching {1}',
                        ov.matchedTxCount,
                        ov.matchedTxCount === 1 ? t('entry') : t('entries'),
                      )
                    : t('as of {0}', ov.asOfDate)}
                </span>
              </div>

              <div
                class="num mt-2 flex flex-wrap items-baseline text-ink"
                title={formatNativeList(heroTotal)}
              >
                {#if heroSplit.isUnvalued}
                  <span class="ink-display text-hero leading-[1.05] text-ink-muted"
                    >{t('Unvalued')}</span
                  >
                {:else}
                  {#if heroSplit.sign}
                    <span class="ink-display text-hero leading-[1.05]">{heroSplit.sign}</span>
                  {/if}
                  <span class="ink-display text-hero leading-[1.05] tracking-[0.01em]">
                    {heroSplit.symbol}{heroSplit.intPart}
                  </span>
                  {#if heroSplit.fracPart}
                    <span class="ink-display text-title leading-[1.05] text-ink-secondary"
                      >{heroSplit.fracPart}</span
                    >
                  {/if}
                  <span class="ml-2 text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
                    >{heroSplit.currency}</span
                  >
                {/if}
              </div>

              {#if !ov.isFiltered}
                <div
                  class="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-compact text-ink-secondary"
                >
                  <button
                    type="button"
                    onclick={() => void ledger.navigate('accounts')}
                    class="inline-flex items-center gap-1.5 hover:text-ink hover:underline"
                    title={t('Assets native: {0}', formatNativeList(ov.assets))}
                  >
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-accent"></span>
                    <span class="text-ink-muted">{t('Assets')}</span>
                    <strong class="num font-bold text-ink">{formatValued(ov.assets)}</strong>
                  </button>
                  <button
                    type="button"
                    onclick={() => void ledger.navigate('accounts')}
                    class="inline-flex items-center gap-1.5 hover:text-ink hover:underline"
                    title={t('Liabilities native: {0}', formatNativeList(ov.liabilities))}
                  >
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-negative"></span>
                    <span class="text-ink-muted">{t('Liabilities')}</span>
                    <strong class="num font-bold text-ink">{formatValued(ov.liabilities)}</strong>
                  </button>
                </div>
              {/if}

              {#if heroTotal && heroTotal.missingCurrencies.length > 0}
                <div class="num mt-1.5 text-note font-bold text-negative">
                  {t('Excluding unpriced: {0}', heroTotal.missingCurrencies.join(', '))}
                </div>
              {/if}
              {#if heroTotal && heroTotal.nativeBreakdown.length > 0}
                <div
                  data-testid="dashboard-hero-native-breakdown"
                  class="num mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-note leading-[1.35] text-ink-muted"
                >
                  {#each heroTotal.nativeBreakdown as leg (leg.currency)}
                    <span
                      class="inline-flex items-baseline gap-1 whitespace-nowrap rounded-[1.5px] bg-surface-subtle/80 px-1.5 py-[1px]"
                    >
                      <span class="text-ink-secondary">
                        {formatAmountDisplay(leg.amount, {
                          minDecimals: defaultDisplayDecimals(leg.currency),
                        })}
                      </span>
                      <span class="text-caption tracking-[0.03em] text-ink-muted">
                        {leg.currency}
                      </span>
                    </span>
                  {/each}
                </div>
              {/if}
            </div>

            <!-- Right Sub-column: Period Cashflow Summary -->
            <div
              class="flex min-w-0 flex-col justify-between gap-2 md:border-l md:border-dashed md:border-border md:pl-5"
            >
              <div
                class="flex items-center justify-between gap-2 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <span>{flowTitle}</span>
                {#if savingsRatePct !== null}
                  <span
                    class="num rounded-[1.5px] border border-dashed border-positive/50 bg-positive-soft px-1.5 py-[1px] text-caption font-bold text-positive"
                  >
                    {t('{0}% saved', savingsRatePct)}
                  </span>
                {/if}
              </div>

              <div class="mt-1 space-y-1 text-body">
                <button
                  type="button"
                  onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Income' })}
                  class="flex w-full items-baseline justify-between gap-2 py-0.5 text-left hover:text-ink"
                  title={t(
                    'View income transactions ({0})',
                    formatNativeList(ov.monthlyIncome) || '0',
                  )}
                >
                  <span class="inline-flex items-center gap-1.5 text-ink-secondary hover:underline">
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-positive"></span>
                    <span>{t('Income')}</span>
                  </span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="ink-display num text-section text-positive">
                    {formatValued(ov.monthlyIncome, true)}
                  </span>
                </button>

                <button
                  type="button"
                  onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Expenses' })}
                  class="flex w-full items-baseline justify-between gap-2 py-0.5 text-left hover:text-ink"
                  title={t(
                    'View expense transactions ({0})',
                    formatNativeList(ov.monthlyExpenses) || '0',
                  )}
                >
                  <span class="inline-flex items-center gap-1.5 text-ink-secondary hover:underline">
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-warning"></span>
                    <span>{t('Expenses')}</span>
                  </span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="ink-display num text-section text-ink">
                    {formatValued(ov.monthlyExpenses)}
                  </span>
                </button>

                <div class="border-t border-border pt-1.5">
                  <div class="flex items-baseline justify-between gap-2">
                    <span class="font-bold text-ink-secondary">{t('Net Savings')}</span>
                    <span
                      class="ink-display num text-section {ov.monthlyNetSavings.amount &&
                      isNegativeWire(ov.monthlyNetSavings.amount)
                        ? 'text-negative'
                        : 'text-positive'}"
                    >
                      {formatValued(ov.monthlyNetSavings, true)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Zone 2: Plotter Chart (166px fixed height) -->
          {#if cashflowSeries.length}
            <div bind:this={zone2El} class="border-b border-dashed border-border py-4">
              <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2.5">
                <div class="flex flex-wrap items-center gap-2">
                  <div
                    class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
                  >
                    <button
                      type="button"
                      onclick={() => (chartMode = 'cashflow')}
                      aria-pressed={effectiveChartMode === 'cashflow'}
                      class="px-2.5 py-0.5 {effectiveChartMode === 'cashflow'
                        ? 'bg-ink font-bold text-slip'
                        : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                    >
                      {t('Monthly Cashflow')}
                    </button>
                    {#if !ov.isFiltered && netWorthChart}
                      <button
                        type="button"
                        onclick={() => (chartMode = 'networth')}
                        aria-pressed={effectiveChartMode === 'networth'}
                        class="border-l border-border px-2.5 py-0.5 {effectiveChartMode ===
                        'networth'
                          ? 'bg-ink font-bold text-slip'
                          : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                      >
                        {t('Net Worth')}
                      </button>
                    {/if}
                  </div>

                  {#if !ledger.filter.dateFrom}
                    <div
                      class="num inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
                      role="group"
                      aria-label={t('Dashboard chart range')}
                    >
                      {#each DASHBOARD_RANGE_OPTIONS as opt, idx (opt.months)}
                        <button
                          type="button"
                          data-testid={`dashboard-range-${opt.label}`}
                          aria-pressed={ledger.dashboardRangeMonths === opt.months}
                          onclick={() => void ledger.setDashboardRangeMonths(opt.months)}
                          class="{idx > 0
                            ? 'border-l border-border '
                            : ''}px-1.5 py-0.5 {ledger.dashboardRangeMonths === opt.months
                            ? 'bg-ink font-bold text-slip'
                            : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                        >
                          {t(opt.label)}
                        </button>
                      {/each}
                    </div>
                  {/if}

                  {#if effectiveChartMode === 'cashflow'}
                    <button
                      type="button"
                      data-testid="dashboard-rate-toggle"
                      aria-pressed={showRateOverlay}
                      onclick={() => (showRateOverlay = !showRateOverlay)}
                      class="num rounded-[1.5px] border px-2 py-0.5 text-caption {showRateOverlay
                        ? 'border-accent bg-accent-soft font-bold text-accent'
                        : 'border-border bg-slip text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                    >
                      {t('+ Rate')}
                    </button>
                  {/if}
                </div>

                <div class="flex flex-wrap items-center gap-3">
                  {#if effectiveChartMode === 'cashflow'}
                    <div class="num flex items-center gap-3 text-caption text-ink-muted">
                      <span class="inline-flex items-center gap-1.5">
                        <span class="h-2.5 w-2.5 bg-positive"></span>
                        <span>{t('Income')}</span>
                      </span>
                      <span class="inline-flex items-center gap-1.5">
                        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                          <defs>
                            <pattern
                              id={legendHatchId}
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
                            fill="url(#{legendHatchId})"
                            stroke="var(--text-primary)"
                            stroke-width="1"
                          />
                        </svg>
                        <span>{t('Expenses (45° hatch)')}</span>
                      </span>
                      {#if showRateOverlay}
                        <span class="inline-flex items-center gap-1 text-accent">
                          <span class="h-[5px] w-[5px] border border-accent bg-paper"></span>
                          <span>{t('Save %')}</span>
                        </span>
                      {/if}
                    </div>
                  {:else if hoveredPoint}
                    <span class="num whitespace-nowrap text-caption text-ink-muted">
                      <strong class="text-ink">{hoveredPoint.month}</strong>
                      ·
                      <strong class="text-ink">{formatValued(hoveredPoint.netWorth)}</strong>
                    </span>
                  {:else}
                    <span
                      class="num whitespace-nowrap text-caption uppercase tracking-[0.06em] text-ink-muted"
                    >
                      {t('Month-end ({0})', ov.displayCurrency)}
                    </span>
                  {/if}

                  <button
                    type="button"
                    data-testid="dashboard-analytics-link"
                    onclick={() =>
                      void ledger.openAnalytics(
                        effectiveChartMode === 'networth' ? 'networth' : 'cashflow',
                      )}
                    class="num text-caption font-bold uppercase tracking-[0.05em] text-ink-muted hover:text-ink hover:underline"
                  >
                    {t('Analytics →')}
                  </button>
                </div>
              </div>

              {#if effectiveChartMode === 'cashflow'}
                <CashflowComboChart
                  series={cashflowSeries}
                  width={zone2Width}
                  height={166}
                  showSavingsRate={showRateOverlay}
                  onSelectMonth={selectChartMonth}
                />
              {:else if netWorthChart}
                <svg
                  viewBox="0 0 {netWorthChart.W} {netWorthChart.H}"
                  class="h-[166px] w-full overflow-visible"
                  role="img"
                  aria-label={t('Net worth trajectory')}
                  onmouseleave={() => (hoveredMonthIdx = null)}
                >
                  {#each netWorthChart.grids as g (g.y)}
                    <line
                      x1={netWorthChart.padL}
                      y1={g.y}
                      x2={netWorthChart.W - netWorthChart.padR}
                      y2={g.y}
                      stroke="var(--border-default)"
                      stroke-width="1"
                      stroke-dasharray="2 3"
                    />
                    <text
                      x={netWorthChart.padL - 8}
                      y={g.y + 3.5}
                      text-anchor="end"
                      fill="var(--text-muted)"
                      font-size="var(--text-caption)"
                      class="num"
                    >
                      {g.label}
                    </text>
                  {/each}

                  <path
                    d={netWorthChart.path}
                    fill="none"
                    stroke="var(--text-primary)"
                    stroke-width="1.75"
                  />

                  {#each netWorthChart.coords as pt (pt.point.month)}
                    {@const isHovered = hoveredMonthIdx === pt.idx}
                    <g
                      class="cursor-pointer"
                      role="button"
                      tabindex="0"
                      aria-label={t('Net worth for {0}', pt.point.month)}
                      onfocus={() => (hoveredMonthIdx = pt.idx)}
                      onblur={() => (hoveredMonthIdx = null)}
                      onmouseenter={() => (hoveredMonthIdx = pt.idx)}
                      onclick={() => selectChartMonth(pt.point.month)}
                      onkeydown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectChartMonth(pt.point.month);
                        }
                      }}
                    >
                      {#if pt.y !== null}
                        <circle cx={pt.x} cy={pt.y} r="10" fill="transparent" />
                        <rect
                          x={pt.x - 3}
                          y={pt.y - 3}
                          width="6"
                          height="6"
                          rx="0"
                          fill={isHovered ? 'var(--text-primary)' : 'var(--bg-paper)'}
                          stroke="var(--text-primary)"
                          stroke-width="1.5"
                        />
                      {:else}
                        <text
                          x={pt.x}
                          y={netWorthChart.H / 2}
                          text-anchor="middle"
                          class="num"
                          fill="var(--semantic-negative)"
                          font-size="var(--text-caption)"
                          aria-label={t('Unvalued')}>?</text
                        >
                      {/if}
                      {#if pt.showTick}
                        <text
                          x={pt.x}
                          y={netWorthChart.H - 6}
                          text-anchor="middle"
                          fill={isHovered ? 'var(--text-primary)' : 'var(--text-muted)'}
                          font-size="var(--text-caption)"
                          class="num"
                        >
                          {pt.label}
                        </text>
                      {/if}
                    </g>
                  {/each}
                </svg>
              {/if}
            </div>
          {/if}

          <!-- Zone 3: 20-Cell Thermal Tick Breakdown (Top Expenses / Asset Allocation) -->
          <div class="pt-4">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div
                class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
              >
                <button
                  type="button"
                  onclick={() => (breakdownMode = 'expenses')}
                  aria-pressed={effectiveBreakdownMode === 'expenses'}
                  class="px-2.5 py-0.5 {effectiveBreakdownMode === 'expenses'
                    ? 'bg-ink font-bold text-slip'
                    : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                >
                  {t('Top Expenses')}
                </button>
                {#if !ov.isFiltered || ov.assetAllocation.length > 0}
                  <button
                    type="button"
                    onclick={() => (breakdownMode = 'assets')}
                    aria-pressed={effectiveBreakdownMode === 'assets'}
                    class="border-l border-border px-2.5 py-0.5 {effectiveBreakdownMode === 'assets'
                      ? 'bg-ink font-bold text-slip'
                      : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                  >
                    {t('Assets')}
                  </button>
                {/if}
              </div>
              <div class="flex items-center gap-3">
                <span class="num text-caption uppercase tracking-[0.06em] text-ink-muted">
                  {effectiveBreakdownMode === 'expenses' ? flowTitle : t('as of {0}', ov.asOfDate)}
                </span>
                <button
                  type="button"
                  data-testid="dashboard-treemap-link"
                  onclick={() => {
                    void ledger.setAnalyticsBreakdownRoot(effectiveBreakdownMode);
                    void ledger.openAnalytics('breakdown');
                  }}
                  class="num text-caption font-bold uppercase tracking-[0.05em] text-ink-muted hover:text-ink hover:underline"
                >
                  {t('Treemap →')}
                </button>
              </div>
            </div>

            {#if activeBreakdownItems.length === 0}
              <div class="py-6 text-body text-ink-muted">
                {effectiveBreakdownMode === 'expenses'
                  ? t('No expenses in this period.')
                  : t('No positive asset balances in this scope.')}
              </div>
            {:else}
              <div class="space-y-1.5">
                {#each activeBreakdownItems as item (item.account)}
                  {@const filledCells =
                    item.pct !== null
                      ? Math.max(item.pct > 0 ? 1 : 0, Math.round(item.pct / 5))
                      : 0}
                  <button
                    type="button"
                    onclick={() => {
                      if (effectiveBreakdownMode === 'expenses') {
                        void ledger.drillToTransactions({ accountPrefix: item.account });
                      } else {
                        void ledger.openAccountView(item.account);
                      }
                    }}
                    title="{item.account} · {formatNativeList(item.total)}"
                    class="group grid w-full grid-cols-[minmax(140px,auto)_minmax(110px,1fr)_auto_40px] items-center gap-3 rounded-[1.5px] py-1 text-left hover:bg-surface-hover/50"
                  >
                    <span class="text-body text-ink group-hover:underline">
                      {item.label}
                    </span>
                    <span class="grid grid-cols-20 gap-[2px]" aria-hidden="true">
                      {#each THERMAL_CELLS as cellIdx (cellIdx)}
                        <span
                          class="h-[9px] rounded-none {cellIdx < filledCells
                            ? 'bg-ink group-hover:bg-warning'
                            : 'border border-border/80 bg-slip'}"
                        ></span>
                      {/each}
                    </span>
                    <span class="num text-right text-body font-bold text-ink">
                      {formatValued(item.total)}
                    </span>
                    <span class="num text-right text-note text-ink-muted">
                      {item.pct !== null ? `${item.pct}%` : '--'}
                    </span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        </div>

        <!-- Right Column: Upcoming Expenses Board, FX Quote Tape & Audit Stamps -->
        <aside class="flex min-w-0 flex-col gap-3.5">
          <UpcomingExpensesNote
            items={ov.upcomingExpenses}
            total={ov.upcomingExpensesTotal}
            totalCount={ov.upcomingExpensesCount}
            asOfDate={ov.asOfDate}
            mutationsLocked={ledger.isMutationsLocked}
            onSelectDate={(date) => void ledger.drillToFutureDate(date)}
            onOpenRunway={() => void ledger.openAnalytics('activity')}
            onScheduleNew={(initialDate) => ledger.openNewTransaction(initialDate)}
          />

          {#if hasFxSection}
            <div
              data-testid="dashboard-fx-quotes"
              class="rounded-[2px] border border-border bg-slip px-3.5 pt-3 pb-3 shadow-[0_1px_2px_rgba(28,25,22,0.08)]"
            >
              <div
                class="mb-2 flex items-center justify-between gap-2 border-b border-dashed border-border pb-1.5"
              >
                <span class="num text-caption font-bold uppercase tracking-[0.08em] text-ink">
                  {t('FX QUOTE TAPE · {0}', ov.displayCurrency)}
                </span>
                <button
                  type="button"
                  data-testid="fx-sync-btn"
                  disabled={ledger.fxSyncing || ledger.isMutationsLocked}
                  onclick={() => void ledger.syncLatestFxRates()}
                  class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-caption font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
                >
                  <Icon name="refresh" size={10.5} class={ledger.fxSyncing ? 'animate-spin' : ''} />
                  <span>{ledger.fxSyncing ? t('Syncing…') : t('Sync rates')}</span>
                </button>
              </div>

              {#if ledger.lastFxSync}
                <div
                  data-testid="fx-sync-status"
                  class="mb-2 rounded-[1.5px] border border-dashed border-border bg-paper px-2 py-1.5 text-note text-ink-secondary"
                >
                  <div class="num flex items-center justify-between gap-2">
                    <span>
                      {ledger.lastFxSync.syncedCount > 0
                        ? t(
                            'Synced {0} → {1}',
                            ledger.lastFxSync.syncedCount,
                            ledger.lastFxSync.priceFile,
                          )
                        : t('No rates written ({0})', ledger.lastFxSync.date)}
                    </span>
                    {#if ledger.lastFxSync.provider}
                      <span class="text-ink-muted">{ledger.lastFxSync.provider}</span>
                    {/if}
                  </div>
                  {#if ledger.lastFxSync.missingCurrencies.length > 0}
                    <div class="num mt-0.5 font-bold text-warning">
                      {t('Unmatched: {0}', ledger.lastFxSync.missingCurrencies.join(', '))}
                    </div>
                  {/if}
                </div>
              {/if}

              {#if ov.fxQuotes.length > 0}
                <table
                  class="w-full table-fixed border-collapse text-note"
                  data-testid="fx-quotes-table"
                >
                  <thead>
                    <tr
                      class="border-b border-dashed border-border text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
                    >
                      <th class="w-[74px] pb-1.5 text-left">{t('CCY')}</th>
                      <th class="pb-1.5 text-right">{t('Rate')}</th>
                      <th class="w-[106px] pb-1.5 text-right">{t('Quote Date')}</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-dashed divide-border/75">
                    {#each ov.fxQuotes as q (q.currency)}
                      {@const isExpanded = expandedFxCurrency === q.currency}
                      <tr
                        data-testid={`fx-quote-row-${q.currency}`}
                        data-fx-empty={q.rate === null ? 'true' : 'false'}
                        onclick={() => toggleFxRow(q.currency)}
                        class="num group cursor-pointer {isExpanded
                          ? 'bg-surface-selected'
                          : 'hover:bg-surface-hover/55'}"
                      >
                        <td class="py-1.5 font-bold text-ink">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            aria-label={t('Toggle {0} FX quote history', q.currency)}
                            onclick={(e) => {
                              e.stopPropagation();
                              toggleFxRow(q.currency);
                            }}
                            class="inline-flex items-center gap-1 text-left font-bold text-ink group-hover:underline"
                          >
                            <span>{q.currency}</span>
                            {#if q.isStale}
                              <span
                                class="rounded-[1.5px] border border-dashed border-warning/60 bg-warning-soft px-1 text-caption font-bold uppercase text-warning"
                                title={t('Stale FX quote')}
                              >
                                {t('STALE')}
                              </span>
                            {/if}
                          </button>
                        </td>
                        <td
                          class="ink-display py-1.5 text-right text-lead {q.rate === null
                            ? 'text-ink-muted'
                            : 'text-ink'}"
                          aria-label={q.rate === null
                            ? t('No rate for {0}', q.currency)
                            : undefined}
                        >
                          {q.rate ?? ''}
                        </td>
                        <td
                          class="py-1.5 text-right text-note {q.isStale
                            ? 'font-bold text-warning'
                            : 'text-ink-muted'}"
                          title={q.isStale ? t('Stale quote') : undefined}
                        >
                          {q.quoteDate ?? ''}
                        </td>
                      </tr>
                      {#if isExpanded}
                        <tr data-testid={`fx-history-drawer-${q.currency}`}>
                          <td colspan="3" class="pt-1 pb-2.5">
                            {#if fxHistoryError}
                              <div
                                class="rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2 py-1.5 text-caption text-negative"
                              >
                                {fxHistoryError}
                              </div>
                            {:else if activeFxHistory && activeFxHistory.baseCurrency === q.currency}
                              <FxHistoryChart history={activeFxHistory} />
                            {:else if fxHistoryLoading}
                              <div
                                class="rounded-[3px] border border-dashed border-border bg-paper px-2.5 py-4 text-center text-caption text-ink-muted"
                              >
                                {t('Loading {0} history…', q.currency)}
                              </div>
                            {/if}
                          </td>
                        </tr>
                      {/if}
                    {/each}
                  </tbody>
                </table>
              {/if}

              {#if ov.missingFxCurrencies.length > 0}
                <div
                  class="num mt-2 border-t border-dashed border-border pt-1.5 text-note font-bold text-negative"
                >
                  {t(
                    'Unpriced currencies excluded from totals: {0}',
                    ov.missingFxCurrencies.join(', '),
                  )}
                </div>
              {/if}
            </div>
          {/if}

          {#if attentionCount > 0}
            <div class="pt-1">
              <div
                data-testid="dashboard-audit-stamps"
                class="relative rounded-[2px] border border-border bg-slip px-3.5 pt-3 pb-2.5 shadow-[0_1px_2px_rgba(28,25,22,0.08)]"
              >
                <!-- Subtle crimson warning triangle badge perched on top-right edge -->
                <svg
                  class="audit-alert-marker"
                  data-testid="audit-alert-badge"
                  width="20"
                  height="18"
                  viewBox="0 0 20 18"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M8.7 1.85a1.5 1.5 0 0 1 2.6 0l7.15 12.6A1.5 1.5 0 0 1 17.15 16.7H2.85a1.5 1.5 0 0 1-1.3-2.25L8.7 1.85Z"
                    fill="var(--semantic-negative)"
                    stroke="var(--bg-slip)"
                    stroke-width="1.35"
                    stroke-linejoin="round"
                  />
                  <path
                    d="M10 6.2v4.3"
                    stroke="var(--bg-slip)"
                    stroke-width="1.65"
                    stroke-linecap="round"
                  />
                  <circle cx="10" cy="13.2" r="0.95" fill="var(--bg-slip)" />
                </svg>

                <div
                  class="mb-1.5 flex items-center justify-between gap-2 border-b border-dashed border-border pb-1.5 pr-6"
                >
                  <span class="num text-caption font-bold uppercase tracking-[0.08em] text-ink">
                    {t('Audit Stamps')}
                  </span>
                  <span class="num text-caption text-ink-muted">
                    {attentionCount}
                    {attentionCount === 1 ? t('notice') : t('notices')}
                  </span>
                </div>

                <div class="divide-y divide-dashed divide-border/75">
                  {#if ov.pendingTxCount > 0}
                    <button
                      type="button"
                      data-testid="dashboard-pending-attention"
                      onclick={() => void ledger.drillToTransactions({ status: 'pending' })}
                      class="group flex w-full items-center justify-between gap-2 rounded-[1.5px] px-1 py-2 text-left text-compact text-ink hover:bg-surface-hover/55"
                    >
                      <span class="flex items-center gap-2">
                        <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-warning"></span>
                        <span class="font-bold text-ink">
                          {t(
                            '{0} pending {1}',
                            ov.pendingTxCount,
                            ov.pendingTxCount === 1 ? t('transaction') : t('transactions'),
                          )}
                        </span>
                      </span>
                      <span
                        class="num text-caption font-bold uppercase text-ink-muted group-hover:text-ink group-hover:underline"
                        >{t('Review →')}</span
                      >
                    </button>
                  {/if}

                  {#if budgetAuditError}
                    <p class="py-2 text-note text-warning" role="alert">
                      {t('Could not check automatic funding.')}
                    </p>
                  {/if}
                  {#each budgetNotices as { env, label, amount } (env.id)}
                    <button
                      type="button"
                      data-testid={'dashboard-auto-allocate-' + env.id}
                      onclick={() => void ledger.reviewBudgetEnvelope(env, ov!.asOfDate)}
                      class="group flex w-full flex-col gap-0.5 rounded-[1.5px] px-1 py-2 text-left text-note text-ink hover:bg-surface-hover/55"
                    >
                      <span
                        class="flex w-full flex-wrap items-center justify-between gap-x-2 font-bold"
                      >
                        <span>{label}</span>
                        <span class="num text-warning group-hover:underline"
                          >{fmt(amount, env.currency)} {env.currency}</span
                        >
                      </span>
                      <span class="max-w-full truncate text-ink-muted">
                        {env.project ?? t('General')} / {env.name} · {ov.asOfDate}
                      </span>
                    </button>
                  {/each}
                  {#each ov.failedAssertions as a (a.id)}
                    <button
                      type="button"
                      onclick={() => void ledger.openAccountView(a.account)}
                      class="group flex w-full flex-col gap-0.5 rounded-[1.5px] px-1 py-2 text-left text-note text-ink hover:bg-surface-hover/55"
                    >
                      <div class="flex w-full items-center justify-between gap-2">
                        <span
                          class="flex min-w-0 items-center gap-1.5 text-note font-bold text-ink-secondary"
                        >
                          <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-negative/80"
                          ></span>
                          <span>{t('EOD MISMATCH')}</span>
                        </span>
                        <span class="num shrink-0 font-bold text-negative/85 group-hover:underline">
                          Δ {formatAmountDisplay(a.difference, { showPlus: true })}
                          {a.currency}
                        </span>
                      </div>
                      <div class="truncate pl-[11px] text-note text-ink-muted">
                        {a.account} <span class="num">({a.date})</span>
                      </div>
                    </button>
                  {/each}
                </div>
              </div>
            </div>
          {/if}
        </aside>
      </div>
    {:else}
      <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.55fr)_300px]">
        <div class="space-y-4 rounded-[3px] border border-border bg-paper p-5">
          <div class="h-24 animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
          <div class="h-44 animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
        </div>
        <div class="h-48 animate-pulse rounded-[3px] border border-border bg-slip p-4"></div>
      </div>
    {/if}
  </div>
</section>
