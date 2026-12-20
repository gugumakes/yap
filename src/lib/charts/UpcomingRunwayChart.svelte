<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { scaleBand, scaleLinear } from 'd3-scale';
  import { stack } from 'd3-shape';
  import type { UpcomingCommitmentMonthDto } from '../../api/types';
  import { formatShortMonthTick } from '../date';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import { formatAxisTick, formatValuedFull, niceCeiling, parseWireNumber } from './format';
  import { getInkPatterns, nextChartUid } from './patterns';

  let {
    months,
    width = 720,
    height = 188,
    onSelectFutureMonth,
  }: {
    months: UpcomingCommitmentMonthDto[];
    width?: number;
    height?: number;
    onSelectFutureMonth?: (ym: string) => void;
  } = $props();

  const uid = nextChartUid('upcoming-runway');
  const patterns = getInkPatterns(uid);
  const SERIES_KEYS = ['installment', 'recurring', 'other'] as const;

  let hoveredIdx = $state<number | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const geom = $derived.by(() => {
    if (months.length === 0) return null;
    const W = Math.max(320, width);
    const H = height;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 26;

    const rows: Record<string, number>[] = months.map((m) => ({
      installment:
        m.installment.status === 'unvalued'
          ? 0
          : Math.max(0, parseWireNumber(m.installment.amount)),
      recurring:
        m.recurring.status === 'unvalued' ? 0 : Math.max(0, parseWireNumber(m.recurring.amount)),
      other: m.other.status === 'unvalued' ? 0 : Math.max(0, parseWireNumber(m.other.amount)),
    }));

    const maxV = niceCeiling(
      Math.max(...rows.map((r) => (r.installment ?? 0) + (r.recurring ?? 0) + (r.other ?? 0)), 100),
    );

    const xBand = scaleBand<string>()
      .domain(months.map((m) => m.month))
      .range([padL, W - padR])
      .paddingInner(0.32)
      .paddingOuter(0.18);

    const yScale = scaleLinear()
      .domain([0, maxV])
      .range([H - padB, padT]);

    const stacked = stack<Record<string, number>>().keys([...SERIES_KEYS])(rows);
    const barW = Math.min(48, xBand.bandwidth());

    const grids = [0, 0.5, 1].map((r) => {
      const val = maxV * r;
      return { y: yScale(val), label: formatAxisTick(val), isZero: r === 0 };
    });

    const columns = months.map((m, idx) => {
      const bx = xBand(m.month) ?? padL;
      const cx = bx + xBand.bandwidth() / 2;
      const x = cx - barW / 2;
      const segments = stacked
        .map((layer) => {
          const pair = layer[idx]!;
          const y1 = yScale(pair[1]);
          const y0 = yScale(pair[0]);
          const h = Math.max(0, y0 - y1);
          return {
            key: layer.key as (typeof SERIES_KEYS)[number],
            y: y1,
            h,
          };
        })
        .filter((s) => s.h > 0);

      return {
        idx,
        dto: m,
        x,
        cx,
        w: barW,
        segments,
        label: formatShortMonthTick(m.month),
      };
    });

    return { W, H, padL, padR, padT, padB, grids, columns };
  });

  function segmentFill(key: (typeof SERIES_KEYS)[number]): string {
    switch (key) {
      case 'installment':
        return 'var(--accent-primary)';
      case 'recurring':
        return `url(#${patterns.hatch45.id})`;
      case 'other':
        return `url(#${patterns.dotsMuted.id})`;
    }
  }

  function segmentStroke(key: (typeof SERIES_KEYS)[number]): string {
    switch (key) {
      case 'installment':
        return 'var(--accent-primary)';
      case 'recurring':
        return 'var(--text-primary)';
      case 'other':
        return 'var(--border-strong)';
    }
  }

  const hoveredMonth = $derived(hoveredIdx !== null ? (months[hoveredIdx] ?? null) : null);

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredMonth) return [];
    return [
      {
        label: t('Installments (^inst-)'),
        value: formatValuedFull(hoveredMonth.installment),
        tone: 'accent',
        dotClass: 'bg-accent',
      },
      {
        label: t('Recurring (^rep-)'),
        value: formatValuedFull(hoveredMonth.recurring),
        tone: 'default',
        dotClass: 'bg-ink',
      },
      {
        label: t('Other scheduled'),
        value: formatValuedFull(hoveredMonth.other),
      },
      {
        label: t('Scheduled entries'),
        value: String(hoveredMonth.txCount),
      },
    ];
  });
</script>

{#if geom}
  <div class="relative">
    <svg
      viewBox="0 0 {geom.W} {geom.H}"
      class="w-full overflow-visible"
      style="height: {geom.H}px;"
      role="group"
      aria-label={t('Upcoming scheduled commitments runway')}
      data-testid="upcoming-runway-svg"
      onmouseleave={() => (hoveredIdx = null)}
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
        <pattern
          id={patterns.dotsMuted.id}
          width={patterns.dotsMuted.width}
          height={patterns.dotsMuted.height}
          patternUnits="userSpaceOnUse"
        >
          <rect
            width={patterns.dotsMuted.width}
            height={patterns.dotsMuted.height}
            fill="var(--bg-surface-subtle)"
          />
          <rect x="1.5" y="1.5" width="1.6" height="1.6" fill="var(--text-muted)" />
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

      {#each geom.columns as col (col.dto.month)}
        {@const dimmed = hoveredIdx !== null && hoveredIdx !== col.idx}
        <g
          class={onSelectFutureMonth ? 'cursor-pointer' : ''}
          role="button"
          tabindex="0"
          aria-label={t('Inspect future scheduled month {0}', col.dto.month)}
          data-upcoming-month={col.dto.month}
          opacity={dimmed ? '0.4' : '1'}
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredIdx = col.idx;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredIdx = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredIdx = col.idx;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onclick={() => onSelectFutureMonth?.(col.dto.month)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectFutureMonth?.(col.dto.month);
            }
          }}
        >
          <rect
            x={col.x}
            y={geom.padT}
            width={col.w}
            height={geom.H - geom.padB - geom.padT}
            fill="transparent"
          />
          {#if col.dto.total.status === 'unvalued'}
            <rect
              x={col.x}
              y={geom.H - geom.padB - 12}
              width={col.w}
              height="12"
              fill="none"
              stroke="var(--semantic-negative)"
              stroke-dasharray="2 2"
              aria-label={t('Unvalued')}
            />
          {/if}
          {#each col.segments as seg (seg.key)}
            <rect
              x={col.x}
              y={seg.y}
              width={col.w}
              height={seg.h}
              rx="0"
              fill={segmentFill(seg.key)}
              stroke={segmentStroke(seg.key)}
              stroke-dasharray={col.dto[seg.key].status === 'stale' ? '3 2' : undefined}
              stroke-width="1"
            />
          {/each}

          <text
            x={col.cx}
            y={geom.H - 7}
            text-anchor="middle"
            fill={hoveredIdx === col.idx ? 'var(--text-primary)' : 'var(--text-muted)'}
            font-size="var(--text-caption)"
            class="num"
          >
            {col.label}
          </text>
        </g>
      {/each}
    </svg>

    <ChartTooltip
      anchorEl={focusAnchor}
      open={hoveredMonth !== null}
      x={pointerX}
      y={pointerY}
      title={hoveredMonth?.month ?? ''}
      subtitle={t('Scheduled Outflow')}
      total={hoveredMonth?.total ?? null}
      rows={tooltipRows}
      footerNote={onSelectFutureMonth ? t('Click bar to open future month in journal') : null}
    />
  </div>
{/if}
