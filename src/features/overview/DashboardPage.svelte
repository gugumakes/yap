<script lang="ts">
  import type { DashboardMonthPointDto, ValuedTotalDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { formatAxisTick, niceCeiling } from '../../lib/chart';
  import { formatShortMonth, formatShortMonthTick, monthDateRange } from '../../lib/date';
  import {
    currencySymbol,
    defaultDisplayDecimals,
    formatAmountDisplay,
    isNegativeWire,
  } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';

  let chartMode = $state<'cashflow' | 'networth'>('cashflow');
  let breakdownMode = $state<'expenses' | 'assets'>('expenses');
  let hoveredMonthIdx = $state<number | null>(null);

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
      return 'Unvalued';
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
        intPart: 'Unvalued',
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
    if (!ov) return 'Flow';
    if (ov.isFiltered && !ov.periodFrom) return 'Filtered Flow';
    if (ledger.filter.dateFrom)
      return `${ov.periodFrom ?? ledger.filter.dateFrom} → ${ov.periodTo}`;
    return `${formatShortMonth(ov.month)} Flow`;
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

  const cashflowChart = $derived.by(() => {
    const series = ov?.monthlySeries ?? [];
    if (series.length === 0) return null;
    const W = 720;
    const H = 166;
    const padL = 48;
    const padR = 12;
    const padT = 12;
    const padB = 24;
    const rawMax = Math.max(
      ...series.map((p) =>
        Math.max(
          Math.max(0, parseNumeric(p.income.amount)),
          Math.max(0, parseNumeric(p.expenses.amount)),
        ),
      ),
      100,
    );
    const maxV = niceCeiling(rawMax);
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / series.length;
    const barW = Math.min(20, Math.max(9, slotW * 0.21));
    const yAt = (v: number) => padT + (1 - v / maxV) * plotH;

    const grids = [0, 0.5, 1].map((r) => {
      const val = maxV * r;
      return { y: yAt(val), label: formatAxisTick(val), isZero: r === 0 };
    });

    const bars = series.map((pt, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const inc = Math.max(0, parseNumeric(pt.income.amount));
      const exp = Math.max(0, parseNumeric(pt.expenses.amount));
      const incY = yAt(inc);
      const expY = yAt(exp);
      return {
        idx,
        point: pt,
        cx,
        slotX: padL + slotW * idx,
        slotW,
        label: formatShortMonthTick(pt.month),
        incX: cx - barW - 1.5,
        incY,
        incH: Math.max(inc > 0 ? 2 : 0, H - padB - incY),
        expX: cx + 1.5,
        expY,
        expH: Math.max(exp > 0 ? 2 : 0, H - padB - expY),
        barW,
      };
    });

    return { W, H, padL, padR, padB, grids, bars };
  });

  const netWorthChart = $derived.by(() => {
    const series = ov?.monthlySeries ?? [];
    if (series.length < 2) return null;
    const vals = series.map((p) => parseNumeric(p.netWorth.amount));
    const minRaw = Math.min(...vals);
    const maxRaw = Math.max(...vals);
    const span = Math.max(maxRaw - minRaw, Math.abs(maxRaw) * 0.1, 100);
    const minV = minRaw - span * 0.18;
    const maxV = maxRaw + span * 0.14;

    const W = 720;
    const H = 166;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const xAt = (i: number) => padL + (i / (series.length - 1)) * plotW;
    const yAt = (v: number) => padT + (1 - (v - minV) / Math.max(1, maxV - minV)) * plotH;

    const grids = [minV, (minV + maxV) / 2, maxV].map((val) => ({
      y: yAt(val),
      label: formatAxisTick(val),
    }));

    const coords = series.map((pt, idx) => ({
      idx,
      point: pt,
      x: xAt(idx),
      y: yAt(vals[idx]!),
      label: formatShortMonthTick(pt.month),
    }));

    const path = coords
      .map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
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

  const hasAttention = $derived(
    Boolean(ov && (ov.pendingTxCount > 0 || ov.failedAssertions.length > 0)),
  );
  const hasFxSection = $derived(
    Boolean(ov && (ov.fxQuotes.length > 0 || ov.fxCoverageStatus !== 'complete')),
  );
</script>

<section class="min-h-0 flex-1 overflow-y-auto bg-desk" data-testid="dashboard-overview">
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
                class="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <span>{ov.isFiltered ? 'Filtered Net Impact' : 'Net Worth'}</span>
                <span class="num">
                  {ov.isFiltered
                    ? `${ov.matchedTxCount} matching ${ov.matchedTxCount === 1 ? 'entry' : 'entries'}`
                    : `as of ${ov.asOfDate}`}
                </span>
              </div>

              <div
                class="num mt-2 flex flex-wrap items-baseline text-ink"
                title={formatNativeList(heroTotal)}
              >
                {#if heroSplit.isUnvalued}
                  <span class="ink-display text-[28px] leading-[1.05] text-ink-muted">Unvalued</span
                  >
                {:else}
                  {#if heroSplit.sign}
                    <span class="ink-display text-[28px] leading-[1.05]">{heroSplit.sign}</span>
                  {/if}
                  <span class="ink-display text-[30px] leading-[1.05] tracking-[0.01em]">
                    {heroSplit.symbol}{heroSplit.intPart}
                  </span>
                  {#if heroSplit.fracPart}
                    <span class="ink-display text-[19px] leading-[1.05] text-ink-secondary"
                      >{heroSplit.fracPart}</span
                    >
                  {/if}
                  <span
                    class="ml-2 text-[11px] font-bold uppercase tracking-[0.06em] text-ink-muted"
                    >{heroSplit.currency}</span
                  >
                {/if}
              </div>

              {#if !ov.isFiltered}
                <div
                  class="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[11.5px] text-ink-secondary"
                >
                  <button
                    type="button"
                    onclick={() => void ledger.navigate('accounts')}
                    class="inline-flex items-center gap-1.5 hover:text-ink hover:underline"
                    title="Assets native: {formatNativeList(ov.assets)}"
                  >
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-accent"></span>
                    <span class="text-ink-muted">Assets</span>
                    <strong class="num font-bold text-ink">{formatValued(ov.assets)}</strong>
                  </button>
                  <button
                    type="button"
                    onclick={() => void ledger.navigate('accounts')}
                    class="inline-flex items-center gap-1.5 hover:text-ink hover:underline"
                    title="Liabilities native: {formatNativeList(ov.liabilities)}"
                  >
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-negative"></span>
                    <span class="text-ink-muted">Liabilities</span>
                    <strong class="num font-bold text-ink">{formatValued(ov.liabilities)}</strong>
                  </button>
                </div>
              {/if}

              {#if heroTotal && heroTotal.missingCurrencies.length > 0}
                <div class="num mt-1.5 text-[10.5px] font-bold text-negative">
                  Excluding unpriced: {heroTotal.missingCurrencies.join(', ')}
                </div>
              {:else if formatNativeList(heroTotal)}
                <div class="num mt-1.5 truncate text-[10.5px] text-ink-muted">
                  {formatNativeList(heroTotal)}
                </div>
              {/if}
            </div>

            <!-- Right Sub-column: Period Cashflow Summary -->
            <div
              class="flex min-w-0 flex-col justify-between gap-2 md:border-l md:border-dashed md:border-border md:pl-5"
            >
              <div
                class="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <span>{flowTitle}</span>
                {#if savingsRatePct !== null}
                  <span
                    class="num rounded-[1.5px] border border-dashed border-positive/50 bg-positive-soft px-1.5 py-[1px] text-[9.5px] font-bold text-positive"
                  >
                    {savingsRatePct}% saved
                  </span>
                {/if}
              </div>

              <div class="mt-1 space-y-1 text-[12px]">
                <button
                  type="button"
                  onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Income' })}
                  class="flex w-full items-baseline justify-between gap-2 py-0.5 text-left hover:text-ink"
                  title="View income transactions ({formatNativeList(ov.monthlyIncome) || '0'})"
                >
                  <span class="inline-flex items-center gap-1.5 text-ink-secondary hover:underline">
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-positive"></span>
                    <span>Income</span>
                  </span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="ink-display num text-[14px] text-positive">
                    {formatValued(ov.monthlyIncome, true)}
                  </span>
                </button>

                <button
                  type="button"
                  onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Expenses' })}
                  class="flex w-full items-baseline justify-between gap-2 py-0.5 text-left hover:text-ink"
                  title="View expense transactions ({formatNativeList(ov.monthlyExpenses) || '0'})"
                >
                  <span class="inline-flex items-center gap-1.5 text-ink-secondary hover:underline">
                    <span class="h-[5px] w-[5px] rounded-[1px] bg-warning"></span>
                    <span>Expenses</span>
                  </span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="ink-display num text-[14px] text-ink">
                    {formatValued(ov.monthlyExpenses)}
                  </span>
                </button>

                <div class="border-t border-border pt-1.5">
                  <div class="flex items-baseline justify-between gap-2">
                    <span class="font-bold text-ink-secondary">Net Savings</span>
                    <span
                      class="ink-display num text-[14.5px] {ov.monthlyNetSavings.amount &&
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
          {#if cashflowChart}
            <div class="border-b border-dashed border-border py-4">
              <div class="mb-2.5 flex flex-wrap items-center justify-between gap-3">
                <div
                  class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-[10.5px]"
                >
                  <button
                    type="button"
                    onclick={() => (chartMode = 'cashflow')}
                    aria-pressed={effectiveChartMode === 'cashflow'}
                    class="px-2.5 py-0.5 {effectiveChartMode === 'cashflow'
                      ? 'bg-ink font-bold text-slip'
                      : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                  >
                    Monthly Cashflow
                  </button>
                  {#if !ov.isFiltered && netWorthChart}
                    <button
                      type="button"
                      onclick={() => (chartMode = 'networth')}
                      aria-pressed={effectiveChartMode === 'networth'}
                      class="border-l border-border px-2.5 py-0.5 {effectiveChartMode === 'networth'
                        ? 'bg-ink font-bold text-slip'
                        : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                    >
                      Net Worth
                    </button>
                  {/if}
                </div>

                {#if hoveredPoint}
                  <div class="num flex flex-wrap items-center gap-3 text-[10.5px] text-ink-muted">
                    <span class="font-bold text-ink">{hoveredPoint.month}</span>
                    {#if effectiveChartMode === 'cashflow'}
                      <span class="font-bold text-positive"
                        >In {formatValued(hoveredPoint.income, true)}</span
                      >
                      <span class="font-bold text-ink"
                        >Out {formatValued(hoveredPoint.expenses)}</span
                      >
                      <span
                        class="font-bold {hoveredPoint.netSavings.amount &&
                        isNegativeWire(hoveredPoint.netSavings.amount)
                          ? 'text-negative'
                          : 'text-positive'}"
                      >
                        Net {formatValued(hoveredPoint.netSavings, true)}
                      </span>
                    {:else}
                      <span class="font-bold text-ink">{formatValued(hoveredPoint.netWorth)}</span>
                    {/if}
                  </div>
                {:else if effectiveChartMode === 'cashflow'}
                  <div class="num flex items-center gap-3 text-[10px] text-ink-muted">
                    <span class="inline-flex items-center gap-1.5">
                      <span class="h-2.5 w-2.5 bg-positive"></span>
                      <span>Income</span>
                    </span>
                    <span class="inline-flex items-center gap-1.5">
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <defs>
                          <pattern
                            id="legend-hatch"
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
                          fill="url(#legend-hatch)"
                          stroke="var(--text-primary)"
                          stroke-width="1"
                        />
                      </svg>
                      <span>Expenses (45° hatch)</span>
                    </span>
                  </div>
                {:else}
                  <span class="num text-[10px] uppercase tracking-[0.06em] text-ink-muted">
                    Month-end ({ov.displayCurrency})
                  </span>
                {/if}
              </div>

              {#if effectiveChartMode === 'cashflow'}
                <svg
                  viewBox="0 0 {cashflowChart.W} {cashflowChart.H}"
                  class="h-[166px] w-full overflow-visible"
                  role="img"
                  aria-label="Monthly cashflow chart"
                  onmouseleave={() => (hoveredMonthIdx = null)}
                >
                  <defs>
                    <pattern
                      id="ink-hatch"
                      width="5"
                      height="5"
                      patternUnits="userSpaceOnUse"
                      patternTransform="rotate(45)"
                    >
                      <rect width="5" height="5" fill="var(--bg-paper)" />
                      <line
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="5"
                        stroke="var(--text-primary)"
                        stroke-width="1.35"
                      />
                    </pattern>
                  </defs>

                  {#each cashflowChart.grids as g (g.y)}
                    <line
                      x1={cashflowChart.padL}
                      y1={g.y}
                      x2={cashflowChart.W - cashflowChart.padR}
                      y2={g.y}
                      stroke={g.isZero ? 'var(--border-strong)' : 'var(--border-default)'}
                      stroke-width="1"
                      stroke-dasharray={g.isZero ? undefined : '2 3'}
                    />
                    <text
                      x={cashflowChart.padL - 8}
                      y={g.y + 3.5}
                      text-anchor="end"
                      fill="var(--text-muted)"
                      font-size="10"
                      class="num"
                    >
                      {g.label}
                    </text>
                  {/each}

                  {#each cashflowChart.bars as bar (bar.point.month)}
                    {@const dimmed = hoveredMonthIdx !== null && hoveredMonthIdx !== bar.idx}
                    <g
                      class="cursor-pointer"
                      role="button"
                      tabindex="0"
                      aria-label="Filter to {bar.point.month}"
                      onmouseenter={() => (hoveredMonthIdx = bar.idx)}
                      onclick={() => selectChartMonth(bar.point.month)}
                      onkeydown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectChartMonth(bar.point.month);
                        }
                      }}
                    >
                      <rect
                        x={bar.slotX}
                        y={0}
                        width={bar.slotW}
                        height={cashflowChart.H}
                        fill="transparent"
                      />
                      {#if bar.incH > 0}
                        <rect
                          x={bar.incX}
                          y={bar.incY}
                          width={bar.barW}
                          height={bar.incH}
                          rx="0"
                          fill="var(--semantic-positive)"
                          opacity={dimmed ? '0.35' : '0.92'}
                        />
                      {/if}
                      {#if bar.expH > 0}
                        <rect
                          x={bar.expX}
                          y={bar.expY}
                          width={bar.barW}
                          height={bar.expH}
                          rx="0"
                          fill="url(#ink-hatch)"
                          stroke="var(--text-primary)"
                          stroke-width="1"
                          opacity={dimmed ? '0.35' : '1'}
                        />
                      {/if}
                      <text
                        x={bar.cx}
                        y={cashflowChart.H - 6}
                        text-anchor="middle"
                        fill={hoveredMonthIdx === bar.idx
                          ? 'var(--text-primary)'
                          : 'var(--text-muted)'}
                        font-size="10"
                        class="num"
                      >
                        {bar.label}
                      </text>
                    </g>
                  {/each}
                </svg>
              {:else if netWorthChart}
                <svg
                  viewBox="0 0 {netWorthChart.W} {netWorthChart.H}"
                  class="h-[166px] w-full overflow-visible"
                  role="img"
                  aria-label="Net worth trajectory"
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
                      font-size="10"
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
                      aria-label="Net worth for {pt.point.month}"
                      onmouseenter={() => (hoveredMonthIdx = pt.idx)}
                      onclick={() => selectChartMonth(pt.point.month)}
                      onkeydown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectChartMonth(pt.point.month);
                        }
                      }}
                    >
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
                      <text
                        x={pt.x}
                        y={netWorthChart.H - 6}
                        text-anchor="middle"
                        fill={isHovered ? 'var(--text-primary)' : 'var(--text-muted)'}
                        font-size="10"
                        class="num"
                      >
                        {pt.label}
                      </text>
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
                class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-[10.5px]"
              >
                <button
                  type="button"
                  onclick={() => (breakdownMode = 'expenses')}
                  aria-pressed={effectiveBreakdownMode === 'expenses'}
                  class="px-2.5 py-0.5 {effectiveBreakdownMode === 'expenses'
                    ? 'bg-ink font-bold text-slip'
                    : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
                >
                  Top Expenses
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
                    Assets
                  </button>
                {/if}
              </div>
              <span class="num text-[10px] uppercase tracking-[0.06em] text-ink-muted">
                {effectiveBreakdownMode === 'expenses' ? flowTitle : `as of ${ov.asOfDate}`}
              </span>
            </div>

            {#if activeBreakdownItems.length === 0}
              <div class="py-6 text-[12px] text-ink-muted">
                {effectiveBreakdownMode === 'expenses'
                  ? 'No expenses in this period.'
                  : 'No positive asset balances in this scope.'}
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
                    <span class="text-[12px] text-ink group-hover:underline">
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
                    <span class="num text-right text-[12px] font-bold text-ink">
                      {formatValued(item.total)}
                    </span>
                    <span class="num text-right text-[10.5px] text-ink-muted">
                      {item.pct !== null ? `${item.pct}%` : '--'}
                    </span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        </div>

        <!-- Right Column: FX Quote Tape & Audit Stamps -->
        <aside class="flex min-w-0 flex-col gap-3.5">
          {#if hasFxSection}
            <div class="drop-shadow-[0_1px_2px_rgba(28,25,22,0.08)]">
              <div
                class="rounded-t-[2px] border-x border-t-2 border-x-border border-t-ink bg-slip px-3.5 pt-3 pb-3"
              >
                <div
                  class="mb-2 flex items-center justify-between gap-2 border-b border-dashed border-border pb-1.5"
                >
                  <span class="num text-[10px] font-bold uppercase tracking-[0.08em] text-ink">
                    FX QUOTE TAPE · {ov.displayCurrency}
                  </span>
                  <button
                    type="button"
                    data-testid="fx-sync-btn"
                    disabled={ledger.fxSyncing || ledger.isMutationsLocked}
                    onclick={() => void ledger.syncLatestFxRates()}
                    class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-[10px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
                  >
                    <Icon
                      name="refresh"
                      size={10.5}
                      class={ledger.fxSyncing ? 'animate-spin' : ''}
                    />
                    <span>{ledger.fxSyncing ? 'Syncing…' : 'Sync rates'}</span>
                  </button>
                </div>

                {#if ledger.lastFxSync}
                  <div
                    data-testid="fx-sync-status"
                    class="mb-2 rounded-[1.5px] border border-dashed border-border bg-paper px-2 py-1.5 text-[10.5px] text-ink-secondary"
                  >
                    <div class="num flex items-center justify-between gap-2">
                      <span>
                        {ledger.lastFxSync.syncedCount > 0
                          ? `Synced ${ledger.lastFxSync.syncedCount} → ${ledger.lastFxSync.priceFile}`
                          : `No rates written (${ledger.lastFxSync.date})`}
                      </span>
                      {#if ledger.lastFxSync.provider}
                        <span class="text-ink-muted">{ledger.lastFxSync.provider}</span>
                      {/if}
                    </div>
                    {#if ledger.lastFxSync.missingCurrencies.length > 0}
                      <div class="num mt-0.5 font-bold text-warning">
                        Unmatched: {ledger.lastFxSync.missingCurrencies.join(', ')}
                      </div>
                    {/if}
                  </div>
                {/if}

                {#if ov.fxQuotes.length > 0}
                  <table
                    class="w-full table-fixed border-collapse text-[11px]"
                    data-testid="fx-quotes-table"
                  >
                    <thead>
                      <tr
                        class="border-b border-dashed border-border text-[9.5px] font-bold uppercase tracking-[0.06em] text-ink-muted"
                      >
                        <th class="w-[74px] pb-1.5 text-left">CCY</th>
                        <th class="pb-1.5 text-right">Rate</th>
                        <th class="w-[106px] pb-1.5 text-right">Quote Date</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-dashed divide-border/75">
                      {#each ov.fxQuotes as q (q.currency)}
                        <tr
                          data-testid={`fx-quote-row-${q.currency}`}
                          data-fx-empty={q.rate === null ? 'true' : 'false'}
                          class="num"
                        >
                          <td class="py-1.5 font-bold text-ink">
                            <span class="inline-flex items-center gap-1">
                              <span>{q.currency}</span>
                              {#if q.isStale}
                                <span
                                  class="rounded-[1.5px] border border-dashed border-warning/60 bg-warning-soft px-1 text-[8.5px] font-bold uppercase text-warning"
                                  title="Stale FX quote"
                                >
                                  STALE
                                </span>
                              {/if}
                            </span>
                          </td>
                          <td
                            class="ink-display py-1.5 text-right text-[13px] {q.rate === null
                              ? 'text-ink-muted'
                              : 'text-ink'}"
                            aria-label={q.rate === null ? `No rate for ${q.currency}` : undefined}
                          >
                            {q.rate ?? ''}
                          </td>
                          <td
                            class="py-1.5 text-right text-[10.5px] {q.isStale
                              ? 'font-bold text-warning'
                              : 'text-ink-muted'}"
                            title={q.isStale ? 'Stale quote' : undefined}
                          >
                            {q.quoteDate ?? ''}
                          </td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                {/if}

                {#if ov.missingFxCurrencies.length > 0}
                  <div
                    class="num mt-2 border-t border-dashed border-border pt-1.5 text-[10.5px] font-bold text-negative"
                  >
                    Unpriced currencies excluded from totals: {ov.missingFxCurrencies.join(', ')}
                  </div>
                {/if}
              </div>
              <div class="serrated-edge" aria-hidden="true"></div>
            </div>
          {/if}

          {#if hasAttention}
            <div
              class="rounded-[3px] border border-border bg-paper p-3 shadow-[0_1px_2px_rgba(28,25,22,0.06)]"
            >
              <div class="mb-2 text-[9.5px] font-bold uppercase tracking-[0.08em] text-ink-muted">
                Audit Stamps
              </div>
              <div class="flex flex-col gap-2">
                {#if ov.pendingTxCount > 0}
                  <button
                    type="button"
                    data-testid="dashboard-pending-attention"
                    onclick={() => void ledger.drillToTransactions({ status: 'pending' })}
                    class="group flex w-full items-center justify-between gap-2 rounded-[1.5px] border border-dashed border-warning/65 bg-warning-soft px-2.5 py-2 text-left text-[11.5px] text-ink"
                  >
                    <span class="flex items-center gap-2">
                      <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-warning"></span>
                      <span class="font-bold text-warning">
                        {ov.pendingTxCount} pending {ov.pendingTxCount === 1
                          ? 'transaction'
                          : 'transactions'}
                      </span>
                    </span>
                    <span
                      class="num text-[10px] font-bold uppercase text-warning group-hover:underline"
                      >Review →</span
                    >
                  </button>
                {/if}

                {#each ov.failedAssertions as a (a.id)}
                  <button
                    type="button"
                    onclick={() => void ledger.openAccountView(a.account)}
                    class="group flex w-full flex-col gap-0.5 rounded-[1.5px] border border-dashed border-negative/65 bg-negative-soft px-2.5 py-2 text-left text-[11px] text-ink"
                  >
                    <div class="flex w-full items-center justify-between gap-2">
                      <span class="flex min-w-0 items-center gap-1.5 font-bold text-negative">
                        <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-negative"></span>
                        <span>EOD MISMATCH</span>
                      </span>
                      <span class="num shrink-0 font-bold text-negative group-hover:underline">
                        Δ {formatAmountDisplay(a.difference, { showPlus: true })}
                        {a.currency}
                      </span>
                    </div>
                    <div class="truncate text-[10.5px] text-ink-secondary">
                      {a.account} <span class="num text-ink-muted">({a.date})</span>
                    </div>
                  </button>
                {/each}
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
