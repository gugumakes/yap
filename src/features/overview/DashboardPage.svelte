<script lang="ts">
  import type { DashboardMonthPointDto, ValuedTotalDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { formatShortMonth } from '../../lib/date';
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
    if (!total) return '—';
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

  function niceCeiling(rawMax: number): number {
    if (rawMax <= 0) return 1000;
    const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
    const norm = rawMax / mag;
    if (norm <= 1.2) return 1.2 * mag;
    if (norm <= 2) return 2 * mag;
    if (norm <= 3) return 3 * mag;
    if (norm <= 4) return 4 * mag;
    if (norm <= 5) return 5 * mag;
    if (norm <= 6) return 6 * mag;
    if (norm <= 8) return 8 * mag;
    return 10 * mag;
  }

  function formatAxisTick(v: number): string {
    const abs = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
    if (abs >= 10_000) return `${sign}${Math.round(abs / 1_000)}k`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
    return `${sign}${Math.round(abs)}`;
  }

  function shortMonthTick(ym: string): string {
    const [year, month] = ym.split('-');
    const names = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    const idx = Number(month) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx > 11) return ym;
    return month === '01' ? `${names[idx]} ${year?.slice(2) ?? ''}` : names[idx]!;
  }

  function monthRange(ym: string): { from: string; to: string } {
    const [yStr, mStr] = ym.split('-');
    const y = Number(yStr);
    const m = Number(mStr);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
      from: `${yStr}-${mStr}-01`,
      to: `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`,
    };
  }

  function selectChartMonth(ym: string) {
    const { from, to } = monthRange(ym);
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
    const W = 760;
    const H = 166;
    const padL = 46;
    const padR = 10;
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
    const barW = Math.min(20, Math.max(9, slotW * 0.2));
    const yAt = (v: number) => padT + (1 - v / maxV) * plotH;

    const grids = [0, 0.5, 1].map((r) => {
      const val = maxV * r;
      return { y: yAt(val), label: formatAxisTick(val) };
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
        label: shortMonthTick(pt.month),
        incX: cx - barW - 2,
        incY,
        incH: Math.max(inc > 0 ? 2 : 0, H - padB - incY),
        expX: cx + 2,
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

    const W = 760;
    const H = 166;
    const padL = 50;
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
      label: shortMonthTick(pt.month),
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

<section class="min-h-0 flex-1 overflow-y-auto bg-surface" data-testid="dashboard-overview">
  <div class="mx-auto w-full max-w-[1140px] px-6 py-7">
    {#if ov}
      <!-- Zone 1: Primary Position & Period Flow -->
      <div class="grid grid-cols-1 gap-7 border-b border-border pb-6 lg:grid-cols-[1.35fr_1fr]">
        <!-- Hero Position (or Filtered Net Impact) -->
        <div class="min-w-0">
          <div
            class="flex items-center justify-between gap-2 text-[12px] font-medium text-ink-muted"
          >
            <span>{ov.isFiltered ? 'Filtered Net Impact' : 'Net Worth'}</span>
            <span class="num text-[11px]">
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
              <span class="text-[28px] font-semibold tracking-tight text-ink-muted">Unvalued</span>
            {:else}
              {#if heroSplit.sign}
                <span class="text-[28px] font-bold tracking-tight">{heroSplit.sign}</span>
              {/if}
              <span class="text-[32px] font-bold tracking-[-0.03em] leading-none">
                {heroSplit.symbol}{heroSplit.intPart}
              </span>
              {#if heroSplit.fracPart}
                <span class="text-[20px] font-semibold text-ink-muted">{heroSplit.fracPart}</span>
              {/if}
              <span class="ml-2 text-[12px] font-semibold text-ink-muted">{heroSplit.currency}</span
              >
            {/if}
          </div>

          {#if !ov.isFiltered}
            <div
              class="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-ink-muted"
            >
              <button
                type="button"
                onclick={() => void ledger.navigate('accounts')}
                class="inline-flex items-baseline gap-1.5 hover:text-ink"
                title="Assets native: {formatNativeList(ov.assets)}"
              >
                <span>Assets</span>
                <strong class="num font-semibold text-ink">{formatValued(ov.assets)}</strong>
              </button>
              <button
                type="button"
                onclick={() => void ledger.navigate('accounts')}
                class="inline-flex items-baseline gap-1.5 hover:text-ink"
                title="Liabilities native: {formatNativeList(ov.liabilities)}"
              >
                <span>Liabilities</span>
                <strong class="num font-semibold text-ink">{formatValued(ov.liabilities)}</strong>
              </button>
            </div>
          {/if}

          {#if heroTotal && heroTotal.missingCurrencies.length > 0}
            <div class="num mt-1.5 text-[11px] text-negative">
              Excluding unpriced: {heroTotal.missingCurrencies.join(', ')}
            </div>
          {:else if formatNativeList(heroTotal)}
            <div class="num mt-1.5 truncate text-[11px] text-ink-muted">
              {formatNativeList(heroTotal)}
            </div>
          {/if}
        </div>

        <!-- Period Cashflow Summary -->
        <div
          class="flex min-w-0 flex-col justify-between gap-2 lg:border-l lg:border-border lg:pl-7"
        >
          <div
            class="flex items-center justify-between gap-2 text-[12px] font-medium text-ink-muted"
          >
            <span>{flowTitle}</span>
            {#if savingsRatePct !== null}
              <span class="num text-[11px]">{savingsRatePct}% saved</span>
            {/if}
          </div>

          <div class="mt-1 space-y-1.5 text-[12.5px]">
            <button
              type="button"
              onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Income' })}
              class="flex w-full items-baseline justify-between gap-3 py-0.5 text-left transition-colors hover:text-ink"
              title="View income transactions ({formatNativeList(ov.monthlyIncome) || '0'})"
            >
              <span class="text-ink-muted hover:underline">Income</span>
              <span class="num font-semibold text-positive">
                {formatValued(ov.monthlyIncome, true)}
              </span>
            </button>

            <button
              type="button"
              onclick={() => void ledger.drillToTransactions({ accountPrefix: 'Expenses' })}
              class="flex w-full items-baseline justify-between gap-3 py-0.5 text-left transition-colors hover:text-ink"
              title="View expense transactions ({formatNativeList(ov.monthlyExpenses) || '0'})"
            >
              <span class="text-ink-muted hover:underline">Expenses</span>
              <span class="num font-semibold text-ink">
                {formatValued(ov.monthlyExpenses)}
              </span>
            </button>

            <div class="border-t border-border pt-1.5">
              <div class="flex items-baseline justify-between gap-3">
                <span class="text-ink-muted">Net</span>
                <span
                  class="num font-bold {ov.monthlyNetSavings.amount &&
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

      <!-- Zone 2: Monthly Cashflow / Net Worth Trend -->
      {#if cashflowChart}
        <div class="border-b border-border py-6">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-4 text-[12.5px]">
              <button
                type="button"
                onclick={() => (chartMode = 'cashflow')}
                class="transition-colors {effectiveChartMode === 'cashflow'
                  ? 'font-semibold text-ink'
                  : 'font-medium text-ink-muted hover:text-ink'}"
              >
                Monthly Cashflow
              </button>
              {#if !ov.isFiltered && netWorthChart}
                <button
                  type="button"
                  onclick={() => (chartMode = 'networth')}
                  class="transition-colors {effectiveChartMode === 'networth'
                    ? 'font-semibold text-ink'
                    : 'font-medium text-ink-muted hover:text-ink'}"
                >
                  Net Worth
                </button>
              {/if}
            </div>

            {#if hoveredPoint}
              <div class="num flex flex-wrap items-center gap-3 text-[11px] text-ink-muted">
                <span class="font-semibold text-ink">{hoveredPoint.month}</span>
                {#if effectiveChartMode === 'cashflow'}
                  <span class="text-positive">In {formatValued(hoveredPoint.income, true)}</span>
                  <span class="text-ink">Out {formatValued(hoveredPoint.expenses)}</span>
                  <span
                    class={hoveredPoint.netSavings.amount &&
                    isNegativeWire(hoveredPoint.netSavings.amount)
                      ? 'text-negative'
                      : 'text-positive'}
                  >
                    Net {formatValued(hoveredPoint.netSavings, true)}
                  </span>
                {:else}
                  <span class="text-ink">{formatValued(hoveredPoint.netWorth)}</span>
                {/if}
              </div>
            {:else if effectiveChartMode === 'cashflow'}
              <div class="flex items-center gap-3 text-[11px] text-ink-muted">
                <span class="inline-flex items-center gap-1.5">
                  <span class="h-2 w-2 rounded-[1.5px] bg-positive/75"></span>
                  <span>Income</span>
                </span>
                <span class="inline-flex items-center gap-1.5">
                  <span class="h-2 w-2 rounded-[1.5px] bg-ink/65"></span>
                  <span>Expenses</span>
                </span>
              </div>
            {:else}
              <span class="num text-[11px] text-ink-muted">Month-end ({ov.displayCurrency})</span>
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
              {#each cashflowChart.grids as g (g.y)}
                <line
                  x1={cashflowChart.padL}
                  y1={g.y}
                  x2={cashflowChart.W - cashflowChart.padR}
                  y2={g.y}
                  stroke="var(--border-default)"
                  stroke-width="1"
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
                      rx="1.5"
                      fill="var(--semantic-positive)"
                      opacity={hoveredMonthIdx === null || hoveredMonthIdx === bar.idx
                        ? '0.72'
                        : '0.32'}
                    />
                  {/if}
                  {#if bar.expH > 0}
                    <rect
                      x={bar.expX}
                      y={bar.expY}
                      width={bar.barW}
                      height={bar.expH}
                      rx="1.5"
                      fill="var(--text-primary)"
                      opacity={hoveredMonthIdx === null || hoveredMonthIdx === bar.idx
                        ? '0.62'
                        : '0.26'}
                    />
                  {/if}
                  <text
                    x={bar.cx}
                    y={cashflowChart.H - 6}
                    text-anchor="middle"
                    fill={hoveredMonthIdx === bar.idx ? 'var(--text-primary)' : 'var(--text-muted)'}
                    font-size="10.5"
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
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={hoveredMonthIdx === pt.idx ? '4' : '2.75'}
                    fill="var(--text-primary)"
                  />
                  <text
                    x={pt.x}
                    y={netWorthChart.H - 6}
                    text-anchor="middle"
                    fill={hoveredMonthIdx === pt.idx ? 'var(--text-primary)' : 'var(--text-muted)'}
                    font-size="10.5"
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

      <!-- Zone 3: Operational Breakdown + Attention & FX Rates -->
      <div class="grid grid-cols-1 gap-7 pt-6 lg:grid-cols-[1.35fr_1fr]">
        <!-- Left: Top Expenses / Asset Allocation -->
        <div class="min-w-0">
          <div class="mb-3 flex items-center justify-between gap-2">
            <div class="flex items-center gap-4 text-[12.5px]">
              <button
                type="button"
                onclick={() => (breakdownMode = 'expenses')}
                class="transition-colors {effectiveBreakdownMode === 'expenses'
                  ? 'font-semibold text-ink'
                  : 'font-medium text-ink-muted hover:text-ink'}"
              >
                Top Expenses
              </button>
              {#if !ov.isFiltered || ov.assetAllocation.length > 0}
                <button
                  type="button"
                  onclick={() => (breakdownMode = 'assets')}
                  class="transition-colors {effectiveBreakdownMode === 'assets'
                    ? 'font-semibold text-ink'
                    : 'font-medium text-ink-muted hover:text-ink'}"
                >
                  Assets
                </button>
              {/if}
            </div>
            <span class="num text-[11px] text-ink-muted">
              {effectiveBreakdownMode === 'expenses' ? flowTitle : `as of ${ov.asOfDate}`}
            </span>
          </div>

          {#if activeBreakdownItems.length === 0}
            <div class="py-8 text-[12px] text-ink-muted">
              {effectiveBreakdownMode === 'expenses'
                ? 'No expenses in this period.'
                : 'No positive asset balances in this scope.'}
            </div>
          {:else}
            <div class="space-y-2">
              {#each activeBreakdownItems as item (item.account)}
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
                  class="group grid w-full grid-cols-[minmax(112px,156px)_1fr_92px_38px] items-center gap-3 py-1 text-left"
                >
                  <span class="truncate text-[12px] text-ink group-hover:underline">
                    {item.label}
                  </span>
                  <span class="block h-1 w-full overflow-hidden rounded-[1px] bg-border">
                    <span
                      class="block h-full rounded-[1px] bg-ink/70"
                      style="width: {item.pct !== null ? Math.max(2, item.pct) : 0}%;"
                    ></span>
                  </span>
                  <span class="num text-right text-[12px] text-ink">
                    {formatValued(item.total)}
                  </span>
                  <span class="num text-right text-[11px] text-ink-muted">
                    {item.pct !== null ? `${item.pct}%` : '—'}
                  </span>
                </button>
              {/each}
            </div>
          {/if}
        </div>

        <!-- Right: Conditional Attention + FX Rates -->
        <div class="flex min-w-0 flex-col gap-6 lg:border-l lg:border-border lg:pl-7">
          {#if hasAttention}
            <div>
              <div class="mb-2 text-[12px] font-medium text-ink-muted">Attention</div>
              <div class="divide-y divide-border border-y border-border">
                {#if ov.pendingTxCount > 0}
                  <button
                    type="button"
                    data-testid="dashboard-pending-attention"
                    onclick={() => void ledger.drillToTransactions({ status: 'pending' })}
                    class="group flex w-full items-center justify-between gap-2 py-2 text-left text-[12px] text-ink"
                  >
                    <span class="flex items-center gap-2">
                      <span class="h-1.5 w-1.5 shrink-0 rounded-[1px] bg-warning"></span>
                      <span>
                        {ov.pendingTxCount} pending {ov.pendingTxCount === 1
                          ? 'transaction'
                          : 'transactions'}
                      </span>
                    </span>
                    <span class="num text-[11px] text-warning group-hover:underline">Review →</span>
                  </button>
                {/if}

                {#each ov.failedAssertions as a (a.id)}
                  <button
                    type="button"
                    onclick={() => void ledger.openAccountView(a.account)}
                    class="group flex w-full items-center justify-between gap-2 py-2 text-left text-[12px] text-ink"
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <span class="h-1.5 w-1.5 shrink-0 rounded-[1px] bg-negative"></span>
                      <span class="truncate">
                        {a.account} <span class="num text-[11px] text-ink-muted">({a.date})</span>
                      </span>
                    </span>
                    <span class="num shrink-0 text-[11px] text-negative group-hover:underline">
                      Δ {formatAmountDisplay(a.difference, { showPlus: true })}
                      {a.currency}
                    </span>
                  </button>
                {/each}
              </div>
            </div>
          {/if}

          {#if hasFxSection}
            <div>
              <div class="mb-2 flex items-center justify-between gap-2">
                <span class="text-[12px] font-medium text-ink-muted">
                  FX Rates ({ov.displayCurrency})
                </span>
                <button
                  type="button"
                  data-testid="fx-sync-btn"
                  disabled={ledger.fxSyncing || ledger.isMutationsLocked}
                  onclick={() => void ledger.syncLatestFxRates()}
                  class="inline-flex items-center gap-1 text-[11px] text-ink-muted transition-colors hover:text-ink hover:underline disabled:opacity-40"
                >
                  <Icon name="refresh" size={11} class={ledger.fxSyncing ? 'animate-spin' : ''} />
                  <span>{ledger.fxSyncing ? 'Syncing…' : 'Sync rates'}</span>
                </button>
              </div>

              {#if ledger.lastFxSync}
                <div
                  data-testid="fx-sync-status"
                  class="mb-2 border-y border-border py-1.5 text-[11px] text-ink-secondary"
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
                    <div class="num mt-0.5 text-warning">
                      Unmatched: {ledger.lastFxSync.missingCurrencies.join(', ')}
                    </div>
                  {/if}
                </div>
              {/if}

              {#if ov.fxQuotes.length > 0}
                <table class="w-full border-collapse text-[11.5px]" data-testid="fx-quotes-table">
                  <thead>
                    <tr class="border-b border-border text-[11px] font-medium text-ink-muted">
                      <th class="pb-1.5 text-left font-medium">CCY</th>
                      <th class="pb-1.5 text-right font-medium">Rate</th>
                      <th class="pb-1.5 text-right font-medium">Quote date</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border/70">
                    {#each ov.fxQuotes as q (q.currency)}
                      <tr
                        data-testid={`fx-quote-row-${q.currency}`}
                        data-fx-empty={q.rate === null ? 'true' : 'false'}
                        class="num"
                      >
                        <td class="py-1.5 font-semibold text-ink">{q.currency}</td>
                        <td
                          class="py-1.5 text-right {q.rate === null
                            ? 'text-ink-muted'
                            : 'text-ink'}"
                          aria-label={q.rate === null ? `No rate for ${q.currency}` : undefined}
                        >
                          {q.rate ?? ''}
                        </td>
                        <td
                          class="py-1.5 text-right {q.isStale ? 'text-warning' : 'text-ink-muted'}"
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
                <div class="num mt-2 text-[11px] text-negative">
                  Unpriced currencies excluded from totals: {ov.missingFxCurrencies.join(', ')}
                </div>
              {/if}
            </div>
          {/if}
        </div>
      </div>
    {:else}
      <div class="space-y-6">
        <div class="grid grid-cols-1 gap-7 border-b border-border pb-6 lg:grid-cols-[1.35fr_1fr]">
          <div class="h-24 animate-pulse rounded-[4px] bg-surface-subtle"></div>
          <div class="h-24 animate-pulse rounded-[4px] bg-surface-subtle"></div>
        </div>
        <div class="h-44 animate-pulse rounded-[4px] bg-surface-subtle"></div>
      </div>
    {/if}
  </div>
</section>
