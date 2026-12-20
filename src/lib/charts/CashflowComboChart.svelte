<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { scaleBand, scaleLinear } from 'd3-scale';
  import { line } from 'd3-shape';
  import type { CashflowMonthPointDto } from '../../api/types';
  import { formatShortMonthTick } from '../date';
  import { isNegativeWire } from '../decimal';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import {
    formatAxisTick,
    formatSignedPct,
    formatValuedFull,
    niceCeiling,
    parseWireNumber,
  } from './format';
  import { getInkPatterns, nextChartUid } from './patterns';

  let {
    series,
    width = 720,
    height = 216,
    showSavingsRate = true,
    onSelectMonth,
    onInspectMonth,
  }: {
    series: CashflowMonthPointDto[];
    width?: number;
    height?: number;
    showSavingsRate?: boolean;
    onSelectMonth?: (ym: string) => void;
    onInspectMonth?: (idx: number | null) => void;
  } = $props();

  const uid = nextChartUid('cashflow-combo');
  const patterns = getInkPatterns(uid);

  let hoveredIdx = $state<number | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const geom = $derived.by(() => {
    if (series.length === 0) return null;
    const W = Math.max(320, width);
    const H = height;
    const padL = 52;
    const padR = showSavingsRate ? 44 : 14;
    const padT = 14;
    const padB = 26;

    const amounts = series
      .flatMap((p) => [p.income, p.expenses])
      .filter((t) => t.amount !== null)
      .map((t) => Number(t.amount));
    const maxV = niceCeiling(Math.max(...amounts, 10));
    const minV = Math.min(...amounts, 0) < 0 ? -niceCeiling(-Math.min(...amounts)) : 0;

    const xBand = scaleBand<string>()
      .domain(series.map((s) => s.month))
      .range([padL, W - padR])
      .paddingInner(0.28)
      .paddingOuter(0.14);

    const yVal = scaleLinear()
      .domain([minV, maxV])
      .range([H - padB, padT]);

    const zeroY = yVal(0);
    const grids = (minV < 0 ? [minV, 0, maxV] : [0, maxV / 2, maxV]).map((val) => {
      return { y: yVal(val), label: formatAxisTick(val), isZero: val === 0 };
    });

    const validRates = series
      .map((s) => s.savingsRatePct)
      .filter((r): r is number => r !== null && Number.isFinite(r));
    const minRate =
      validRates.length > 0 ? Math.min(0, Math.floor(Math.min(...validRates) / 20) * 20) : 0;
    const maxRate =
      validRates.length > 0 ? Math.max(80, Math.ceil(Math.max(...validRates, 50) / 20) * 20) : 100;
    const yRate = scaleLinear()
      .domain([minRate, maxRate])
      .range([H - padB, padT]);

    const rateTicks = [minRate, (minRate + maxRate) / 2, maxRate].map((rv) => ({
      y: yRate(rv),
      label: `${Math.round(rv)}%`,
    }));

    const stepW = (W - padL - padR) / Math.max(1, series.length);
    const bandW = xBand.bandwidth();
    const barW = Math.min(24, Math.max(0.5, (bandW - Math.min(3, bandW / 4)) / 2));
    const labelStride = Math.max(1, Math.ceil(36 / stepW));

    const bars = series.map((pt, idx) => {
      const bandX = xBand(pt.month) ?? padL + idx * stepW;
      const cx = bandX + bandW / 2;
      const incUnvalued = pt.income.amount === null;
      const expUnvalued = pt.expenses.amount === null;
      const inc = incUnvalued ? 0 : parseWireNumber(pt.income.amount);
      const exp = expUnvalued ? 0 : parseWireNumber(pt.expenses.amount);
      const incY = yVal(inc);
      const expY = yVal(exp);
      const rateY = pt.savingsRatePct !== null ? yRate(pt.savingsRatePct) : null;

      return {
        idx,
        point: pt,
        slotX: padL + idx * stepW,
        slotW: stepW,
        cx,
        barW,
        incX: cx - barW - Math.min(1.5, bandW / 8),
        incY: incUnvalued ? zeroY - 12 : Math.min(zeroY, incY),
        incH: incUnvalued ? 12 : Math.abs(zeroY - incY),
        incUnvalued,
        incStale: pt.income.status === 'stale',
        expX: cx + Math.min(1.5, bandW / 8),
        expY: expUnvalued ? zeroY - 12 : Math.min(zeroY, expY),
        expH: expUnvalued ? 12 : Math.abs(zeroY - expY),
        expUnvalued,
        expStale: pt.expenses.status === 'stale',
        rateY,
        showTick:
          idx === 0 ||
          idx === series.length - 1 ||
          (idx % labelStride === 0 && series.length - 1 - idx >= labelStride),
        label: formatShortMonthTick(pt.month),
      };
    });

    const rateLineGen = line<(typeof bars)[number]>()
      .defined((d) => d.rateY !== null)
      .x((d) => d.cx)
      .y((d) => d.rateY!);

    const ratePath = showSavingsRate ? (rateLineGen(bars) ?? '') : '';

    return { W, H, padL, padR, padT, padB, zeroY, grids, rateTicks, bars, ratePath };
  });

  const hoveredPoint = $derived(hoveredIdx !== null ? (series[hoveredIdx] ?? null) : null);

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredPoint) return [];
    const rows: TooltipMetricRow[] = [
      {
        label: t('Income'),
        value: formatValuedFull(hoveredPoint.income, { showPlus: true }),
        tone: 'positive',
        dotClass: 'bg-positive',
      },
      {
        label: t('Expenses'),
        value: formatValuedFull(hoveredPoint.expenses),
        tone: 'default',
        dotClass: 'bg-warning',
      },
    ];
    if (hoveredPoint.savingsRatePct !== null) {
      rows.push({
        label: t('Savings rate'),
        value: formatSignedPct(hoveredPoint.savingsRatePct),
        tone: hoveredPoint.savingsRatePct < 0 ? 'negative' : 'accent',
      });
    }
    return rows;
  });

  function inspect(idx: number | null) {
    hoveredIdx = idx;
    onInspectMonth?.(idx);
  }

  function handlePointerMove(e: MouseEvent, idx: number) {
    inspect(idx);
    pointerX = e.clientX;
    pointerY = e.clientY;
  }
</script>

{#if geom}
  <div class="relative">
    <svg
      viewBox="0 0 {geom.W} {geom.H}"
      class="w-full overflow-visible"
      style="height: {geom.H}px;"
      role="group"
      aria-label={t('Monthly cashflow and savings rate combo chart')}
      data-testid="cashflow-combo-svg"
      onmouseleave={() => inspect(null)}
    >
      <defs>
        <pattern
          id={patterns.hatch45.id}
          width={patterns.hatch45.width}
          height={patterns.hatch45.height}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect
            width={patterns.hatch45.width}
            height={patterns.hatch45.height}
            fill="var(--bg-paper)"
          />
          <line
            x1="0"
            y1="0"
            x2="0"
            y2={patterns.hatch45.height}
            stroke="var(--text-primary)"
            stroke-width={patterns.hatch45.strokeWidth}
          />
        </pattern>
      </defs>

      {#each geom.grids as g, gi (gi)}
        <line
          x1={geom.padL}
          y1={g.y}
          x2={geom.W - geom.padR}
          y2={g.y}
          stroke={g.isZero ? 'var(--border-strong)' : 'var(--border-default)'}
          stroke-width="1"
          stroke-dasharray={g.isZero ? undefined : '2 3'}
        />
        <text
          x={geom.padL - 8}
          y={g.y + 3.5}
          text-anchor="end"
          fill="var(--text-muted)"
          font-size="var(--text-caption)"
          class="num"
        >
          {g.label}
        </text>
      {/each}

      {#if showSavingsRate}
        {#each geom.rateTicks as rt, ri (ri)}
          <text
            x={geom.W - geom.padR + 6}
            y={rt.y + 3.5}
            text-anchor="start"
            fill="var(--accent-primary)"
            font-size="var(--text-caption)"
            class="num"
          >
            {rt.label}
          </text>
        {/each}
      {/if}

      {#each geom.bars as bar (bar.point.month)}
        {@const dimmed = hoveredIdx !== null && hoveredIdx !== bar.idx}
        <g
          class={onSelectMonth ? 'cursor-pointer' : ''}
          role="button"
          tabindex="0"
          aria-label={t('Filter cashflow month {0}', bar.point.month)}
          data-month-bar={bar.point.month}
          onmouseenter={(e) => handlePointerMove(e, bar.idx)}
          onmousemove={(e) => handlePointerMove(e, bar.idx)}
          onblur={() => inspect(null)}
          onfocus={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            pointerX = rect.left + rect.width / 2;
            pointerY = rect.top;
            inspect(bar.idx);
          }}
          onclick={() => onSelectMonth?.(bar.point.month)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectMonth?.(bar.point.month);
            }
          }}
        >
          <rect
            x={bar.slotX}
            y={geom.padT}
            width={bar.slotW}
            height={geom.H - geom.padT}
            fill={hoveredIdx === bar.idx ? 'var(--bg-surface-hover)' : 'transparent'}
            fill-opacity={hoveredIdx === bar.idx ? '0.45' : '0'}
          />

          {#if bar.incH > 0}
            <rect
              x={bar.incX}
              y={bar.incY}
              width={bar.barW}
              height={bar.incH}
              rx="0"
              fill={bar.incUnvalued ? 'none' : 'var(--semantic-positive)'}
              stroke={bar.incUnvalued
                ? 'var(--semantic-negative)'
                : bar.incStale
                  ? 'var(--semantic-warning)'
                  : undefined}
              stroke-width={bar.incUnvalued || bar.incStale ? '1' : undefined}
              stroke-dasharray={bar.incUnvalued ? '2 2' : bar.incStale ? '3 2' : undefined}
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
              fill={bar.expUnvalued ? 'none' : `url(#${patterns.hatch45.id})`}
              stroke={bar.expUnvalued ? 'var(--semantic-negative)' : 'var(--text-primary)'}
              stroke-width="1"
              stroke-dasharray={bar.expUnvalued ? '2 2' : bar.expStale ? '3 2' : undefined}
              opacity={dimmed ? '0.35' : '1'}
            />
          {/if}

          {#if bar.showTick}
            <text
              x={bar.cx}
              y={geom.H - 7}
              text-anchor="middle"
              fill={hoveredIdx === bar.idx ? 'var(--text-primary)' : 'var(--text-muted)'}
              font-size="var(--text-caption)"
              class="num"
            >
              {bar.label}
            </text>
          {/if}
        </g>
      {/each}

      {#if showSavingsRate && geom.ratePath}
        <path
          d={geom.ratePath}
          fill="none"
          stroke="var(--accent-primary)"
          stroke-width="1.75"
          stroke-dasharray="4 2"
          pointer-events="none"
        />
        {#each geom.bars as bar (bar.point.month)}
          {#if bar.rateY !== null}
            <rect
              x={bar.cx - 2.75}
              y={bar.rateY - 2.75}
              width="5.5"
              height="5.5"
              rx="0"
              fill={hoveredIdx === bar.idx ? 'var(--accent-primary)' : 'var(--bg-paper)'}
              stroke="var(--accent-primary)"
              stroke-width="1.4"
              pointer-events="none"
            />
          {/if}
        {/each}
      {/if}
    </svg>

    <ChartTooltip
      open={hoveredPoint !== null}
      x={pointerX}
      y={pointerY}
      title={hoveredPoint?.month ?? ''}
      subtitle={t('Net Savings')}
      total={hoveredPoint?.netSavings ?? null}
      primaryTone={hoveredPoint?.netSavings.amount && isNegativeWire(hoveredPoint.netSavings.amount)
        ? 'negative'
        : 'positive'}
      rows={tooltipRows}
      footerNote={onSelectMonth ? t('Click bar to filter month') : null}
    />
  </div>
{/if}
