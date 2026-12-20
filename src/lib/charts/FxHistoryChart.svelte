<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { scaleLinear } from 'd3-scale';
  import { line } from 'd3-shape';
  import type { FxHistoryDto } from '../../api/types';
  import { daysBetweenIso } from '../date';
  import ChartTooltip from './ChartTooltip.svelte';
  import { formatSignedPct, parseWireNumber } from './format';

  let {
    history,
    width = 268,
    height = 112,
  }: {
    history: FxHistoryDto;
    width?: number;
    height?: number;
  } = $props();

  let hoveredIdx = $state<number | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const geom = $derived.by(() => {
    const pts = history.points;
    if (pts.length === 0) return null;
    const W = Math.max(220, width);
    const H = height;
    const padL = 44;
    const padR = 10;
    const padT = 10;
    const padB = 20;

    const vals = pts.map((p) => parseWireNumber(p.rate));
    const minRaw = Math.min(...vals);
    const maxRaw = Math.max(...vals);
    const span = Math.max(maxRaw - minRaw, Math.abs(maxRaw) * 0.02, 0.0001);
    const yMin = Math.max(0, minRaw - span * 0.22);
    const yMax = maxRaw + span * 0.22;

    const firstDate = pts[0]!.date;
    const lastDate = pts[pts.length - 1]!.date;
    const totalDays = Math.max(1, daysBetweenIso(firstDate, lastDate));

    const xScale = scaleLinear()
      .domain([0, totalDays])
      .range([padL, W - padR]);
    const yScale = scaleLinear()
      .domain([yMin, yMax])
      .range([H - padB, padT]);

    const coords = pts.map((pt, idx) => ({
      idx,
      pt,
      x: pts.length === 1 ? (padL + W - padR) / 2 : xScale(daysBetweenIso(firstDate, pt.date)),
      y: yScale(vals[idx]!),
    }));

    const lineGen = line<(typeof coords)[number]>()
      .x((d) => d.x)
      .y((d) => d.y);

    const isLatestStale = pts[pts.length - 1]?.isStale ?? false;
    const decimals = maxRaw < 0.1 ? 4 : maxRaw < 2 ? 3 : 2;
    const grids = [...new Set([minRaw, maxRaw])].map((v, idx) => ({
      idx,
      y: yScale(v),
      label: v.toFixed(decimals),
    }));

    return {
      W,
      H,
      padL,
      padR,
      padB,
      coords,
      path: lineGen(isLatestStale ? coords.slice(0, -1) : coords) ?? '',
      stalePath: isLatestStale && coords.length >= 2 ? lineGen(coords.slice(-2)) : null,
      isLatestStale,
      grids,
      firstDate,
      lastDate,
    };
  });

  const hoveredPoint = $derived(hoveredIdx !== null ? (history.points[hoveredIdx] ?? null) : null);
</script>

<div
  class="rounded-[3px] border border-dashed border-border bg-paper px-2.5 py-2"
  data-testid={`fx-history-chart-${history.baseCurrency}`}
>
  <div class="mb-1 flex flex-wrap items-center justify-between gap-1.5 text-caption">
    <span class="num font-bold uppercase tracking-[0.06em] text-ink">
      1 {history.baseCurrency} → {history.displayCurrency}
    </span>
    <div class="num flex items-center gap-1.5 text-ink-muted">
      {#if history.minRate && history.maxRate}
        <span>{history.minRate}–{history.maxRate}</span>
      {/if}
      {#if history.changePct !== null}
        <span
          class="font-bold {history.changePct > 0
            ? 'text-positive'
            : history.changePct < 0
              ? 'text-negative'
              : 'text-ink-secondary'}"
        >
          {formatSignedPct(history.changePct, 2)}
        </span>
      {/if}
    </div>
  </div>

  {#if !geom}
    <div class="py-4 text-center text-note text-ink-muted">
      {t('No local FX quotes on or before {0}.', history.asOfDate)}
    </div>
  {:else}
    <svg
      viewBox="0 0 {geom.W} {geom.H}"
      class="w-full overflow-visible"
      style="height: {geom.H}px;"
      role="group"
      aria-label={t('{0} to {1} FX rate history', history.baseCurrency, history.displayCurrency)}
      onmouseleave={() => (hoveredIdx = null)}
    >
      {#each geom.grids as g (g.idx)}
        <line
          x1={geom.padL}
          y1={g.y}
          x2={geom.W - geom.padR}
          y2={g.y}
          stroke="var(--border-default)"
          stroke-width="1"
          stroke-dasharray="2 3"
        />
        <text
          x={geom.padL - 5}
          y={g.y + 3}
          text-anchor="end"
          fill="var(--text-muted)"
          font-size="var(--text-caption)"
          class="num"
        >
          {g.label}
        </text>
      {/each}

      {#if geom.coords.length >= 2}
        <path d={geom.path} fill="none" stroke="var(--accent-primary)" stroke-width="1.75" />
      {/if}

      {#if geom.stalePath}<path
          d={geom.stalePath}
          fill="none"
          stroke="var(--accent-primary)"
          stroke-width="1.75"
          stroke-dasharray="3 2"
        />{/if}
      {#each geom.coords as c (c.pt.date)}
        {@const isHovered = hoveredIdx === c.idx}
        <!-- Keyboard focus opens the same dated quote inspector as pointer hover. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <g
          role="group"
          aria-label={`${c.pt.date}: ${c.pt.rate}`}
          tabindex="0"
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredIdx = c.idx;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredIdx = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredIdx = c.idx;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
        >
          <circle cx={c.x} cy={c.y} r="9" fill="transparent" />
          <rect
            x={c.x - 2.5}
            y={c.y - 2.5}
            width="5"
            height="5"
            rx="0"
            fill={isHovered
              ? 'var(--accent-primary)'
              : c.pt.isStale
                ? 'var(--semantic-warning-soft)'
                : 'var(--bg-paper)'}
            stroke={c.pt.isStale ? 'var(--semantic-warning)' : 'var(--accent-primary)'}
            stroke-width="1.4"
          />
        </g>
      {/each}

      <text
        x={geom.padL}
        y={geom.H - 4}
        text-anchor="start"
        fill="var(--text-muted)"
        font-size="var(--text-caption)"
        class="num"
      >
        {geom.firstDate}
      </text>
      {#if geom.lastDate !== geom.firstDate}
        <text
          x={geom.W - geom.padR}
          y={geom.H - 4}
          text-anchor="end"
          fill="var(--text-muted)"
          font-size="var(--text-caption)"
          class="num"
        >
          {geom.lastDate}
        </text>
      {/if}
    </svg>

    <ChartTooltip
      anchorEl={focusAnchor}
      open={hoveredPoint !== null}
      x={pointerX}
      y={pointerY}
      title="1 {history.baseCurrency} = {hoveredPoint?.rate ?? ''} {history.displayCurrency}"
      subtitle={hoveredPoint?.date ?? ''}
      primaryText="{hoveredPoint?.rate ?? ''} {history.displayCurrency}"
      primaryTone={hoveredPoint?.isStale ? 'warning' : 'accent'}
      footerNote={hoveredPoint?.isStale
        ? t('STALE QUOTE (exceeds workspace threshold)')
        : t('Local prices/*.toml')}
    />
  {/if}
</div>
