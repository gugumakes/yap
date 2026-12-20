<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { scaleLinear, scalePoint } from 'd3-scale';
  import { area, line, stack, stackOffsetDiverging } from 'd3-shape';
  import type { NetWorthAnalyticsDto } from '../../api/types';
  import { formatShortMonthTick } from '../date';
  import { isNegativeWire } from '../decimal';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import { formatAxisTick, formatValuedFull, niceCeiling, parseWireNumber } from './format';
  import {
    getAssetSeriesStyle,
    getInkPatterns,
    getLiabilitySeriesStyle,
    nextChartUid,
  } from './patterns';

  let {
    data,
    width = 760,
    height = 276,
    onSelectMonth,
  }: {
    data: NetWorthAnalyticsDto;
    width?: number;
    height?: number;
    onSelectMonth?: (ym: string) => void;
  } = $props();

  const uid = nextChartUid('networth-stack');
  const patterns = getInkPatterns(uid);

  let hoveredIdx = $state<number | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const geom = $derived.by(() => {
    const pts = data.points;
    if (pts.length === 0) return null;
    const W = Math.max(340, width);
    const H = height;
    const padL = 58;
    const padR = 18;
    const padT = 16;
    const padB = 26;

    const series = [
      ...data.assetSeriesKeys.map((s, idx) => ({
        id: 'assets:' + s.key,
        style: getAssetSeriesStyle(idx, patterns),
      })),
      ...data.liabilitySeriesKeys.map((s, idx) => ({
        id: 'liabilities:' + s.key,
        style: getLiabilitySeriesStyle(idx, patterns),
      })),
    ];
    const rows = pts.map(
      (pt) =>
        new Map([
          ...pt.assetSlices.map(
            (s) =>
              ['assets:' + s.key, s.total.amount === null ? NaN : Number(s.total.amount)] as const,
          ),
          ...pt.liabilitySlices.map(
            (s) =>
              [
                'liabilities:' + s.key,
                s.total.amount === null ? NaN : -Number(s.total.amount),
              ] as const,
          ),
        ]),
    );
    const stacked = stack<Map<string, number>>()
      .keys(series.map((s) => s.id))
      .value((row, key) => row.get(key) ?? 0)
      .offset(stackOffsetDiverging)(rows);
    const nwValues = pts.map((p) =>
      p.netWorth.amount === null ? null : Number(p.netWorth.amount),
    );
    const bounds = stacked
      .flatMap((layer) => layer.flatMap((pair) => [pair[0], pair[1]]))
      .filter(Number.isFinite);
    const known = nwValues.filter((v): v is number => v !== null);
    const yMax = niceCeiling(Math.max(...bounds, ...known, 10));
    const min = Math.min(...bounds, ...known, 0);
    const yMin = min < 0 ? -niceCeiling(Math.max(-min, 10)) : 0;

    const xScale = scalePoint<string>()
      .domain(pts.map((p) => p.month))
      .range([padL, W - padR])
      .padding(pts.length === 1 ? 0.5 : 0.04);

    const yScale = scaleLinear()
      .domain([yMin, yMax])
      .range([H - padB, padT]);

    const xAt = (idx: number) => xScale(pts[idx]!.month) ?? padL;
    const zeroY = yScale(0);

    const rawTicks = yMin < 0 ? [yMin, yMin / 2, 0, yMax / 2, yMax] : [0, yMax / 2, yMax];
    const grids = rawTicks.map((val) => ({
      y: yScale(val),
      label: formatAxisTick(val),
      isZero: val === 0,
    }));

    const layers = stacked.map((layer, idx) => {
      const geometry = area<(typeof layer)[number]>()
        .defined((_, i) => Number.isFinite(rows[i]?.get(layer.key) ?? 0))
        .x((_, i) => xAt(i))
        .y0((d) => yScale(d[0]))
        .y1((d) => yScale(d[1]));
      return { key: layer.key, path: geometry(layer) ?? '', style: series[idx]!.style };
    });
    const slotW = (W - padL - padR) / pts.length;
    const labelStride = Math.max(1, Math.ceil(36 / slotW));

    const coords = pts.map((pt, idx) => {
      const nw = nwValues[idx] ?? null;
      const x = xAt(idx);
      return {
        idx,
        point: pt,
        x,
        y: nw !== null ? yScale(nw) : null,
        hitX: pts.length === 1 ? padL : Math.max(padL, x - slotW / 2),
        hitW: pts.length === 1 ? W - padL - padR : slotW,
        showTick:
          idx === 0 ||
          idx === pts.length - 1 ||
          (idx % labelStride === 0 && pts.length - 1 - idx >= labelStride),
        label: formatShortMonthTick(pt.month),
      };
    });

    const nwLine = line<(typeof coords)[number]>()
      .defined((c) => c.y !== null)
      .x((c) => c.x)
      .y((c) => c.y!);
    const nwPath = nwLine(coords) ?? '';

    return { W, H, padL, padR, padT, padB, zeroY, grids, layers, coords, nwPath };
  });

  const hoveredPoint = $derived(hoveredIdx !== null ? (data.points[hoveredIdx] ?? null) : null);

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredPoint) return [];
    const rows: TooltipMetricRow[] = [
      {
        label: t('Assets'),
        value: formatValuedFull(hoveredPoint.assetsTotal),
        tone: 'accent',
        dotClass: 'bg-accent',
      },
      {
        label: t('Liabilities'),
        value: formatValuedFull(hoveredPoint.liabilitiesTotal),
        tone: 'negative',
        dotClass: 'bg-negative',
      },
    ];
    for (const sl of hoveredPoint.assetSlices) {
      if (parseWireNumber(sl.total.amount) !== 0 || sl.total.status === 'unvalued') {
        rows.push({
          label: `+ ${sl.key}`,
          value: formatValuedFull(sl.total),
          tone: 'default',
        });
      }
    }
    for (const sl of hoveredPoint.liabilitySlices) {
      if (parseWireNumber(sl.total.amount) !== 0 || sl.total.status === 'unvalued') {
        rows.push({
          label: `- ${sl.key}`,
          value: formatValuedFull(sl.total),
          tone: 'negative',
        });
      }
    }
    return rows;
  });
</script>

{#if geom}
  <div class="relative">
    <svg
      viewBox="0 0 {geom.W} {geom.H}"
      class="w-full overflow-visible"
      style="height: {geom.H}px;"
      role="group"
      aria-label={t('Net worth assets and liabilities stacked trajectory')}
      data-testid="networth-stacked-svg"
      onmouseleave={() => (hoveredIdx = null)}
    >
      <defs>
        <pattern
          id={patterns.hatchNeg45Accent.id}
          width={patterns.hatchNeg45Accent.width}
          height={patterns.hatchNeg45Accent.height}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-45)"
        >
          <rect
            width={patterns.hatchNeg45Accent.width}
            height={patterns.hatchNeg45Accent.height}
            fill="var(--accent-soft)"
          />
          <line
            x1="0"
            y1="0"
            x2="0"
            y2={patterns.hatchNeg45Accent.height}
            stroke="var(--accent-primary)"
            stroke-width="1.2"
          />
        </pattern>
        <pattern
          id={patterns.crosshatchNegative.id}
          width={patterns.crosshatchNegative.width}
          height={patterns.crosshatchNegative.height}
          patternUnits="userSpaceOnUse"
        >
          <rect
            width={patterns.crosshatchNegative.width}
            height={patterns.crosshatchNegative.height}
            fill="var(--semantic-negative-soft)"
          />
          <path d="M 0 0 L 6 6 M 6 0 L 0 6" stroke="var(--semantic-negative)" stroke-width="1" />
        </pattern>
        <pattern
          id={patterns.linesHPositive.id}
          width={patterns.linesHPositive.width}
          height={patterns.linesHPositive.height}
          patternUnits="userSpaceOnUse"
        >
          <rect
            width={patterns.linesHPositive.width}
            height={patterns.linesHPositive.height}
            fill="var(--semantic-positive-soft)"
          />
          <line
            x1="0"
            y1="2"
            x2={patterns.linesHPositive.width}
            y2="2"
            stroke="var(--semantic-positive)"
            stroke-width="1.05"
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

      <!-- Grid Lines -->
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

      <!-- Asset Stacked Areas (+ above zero) -->
      {#each geom.layers as layer (layer.key)}
        <path
          d={layer.path}
          fill={layer.style.fill}
          fill-opacity={layer.style.fillOpacity}
          stroke={layer.style.stroke}
          stroke-width="0.9"
        />
      {/each}

      <!-- Bold Net Worth Trajectory Line -->
      {#if geom.nwPath}
        <path
          d={geom.nwPath}
          fill="none"
          stroke="var(--text-primary)"
          stroke-width="2"
          pointer-events="none"
        />
      {/if}

      <!-- Vertical Hover Crosshair -->
      {#if hoveredIdx !== null && geom.coords[hoveredIdx]}
        {@const hx = geom.coords[hoveredIdx]!.x}
        <line
          x1={hx}
          y1={geom.padT}
          x2={hx}
          y2={geom.H - geom.padB}
          stroke="var(--accent-primary)"
          stroke-width="1"
          stroke-dasharray="3 2"
          pointer-events="none"
        />
      {/if}

      <!-- Interactive Month Points -->
      {#each geom.coords as pt (pt.point.month)}
        {@const isHovered = hoveredIdx === pt.idx}
        <g
          class={onSelectMonth ? 'cursor-pointer' : ''}
          role="button"
          tabindex="0"
          aria-label={t('Net worth for {0}', pt.point.month)}
          data-networth-month={pt.point.month}
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredIdx = pt.idx;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredIdx = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredIdx = pt.idx;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onclick={() => onSelectMonth?.(pt.point.month)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectMonth?.(pt.point.month);
            }
          }}
        >
          <rect
            x={pt.hitX}
            y={geom.padT}
            width={pt.hitW}
            height={geom.H - geom.padT}
            fill="transparent"
          />

          {#if pt.y !== null}
            <rect
              x={pt.x - 3}
              y={pt.y - 3}
              width="6"
              height="6"
              rx="0"
              fill={isHovered ? 'var(--text-primary)' : 'var(--bg-paper)'}
              stroke="var(--text-primary)"
              stroke-width="1.5"
              stroke-dasharray={pt.point.netWorth.status === 'stale' ? '3 2' : undefined}
            />
          {:else}
            <text
              x={pt.x}
              y={geom.zeroY}
              text-anchor="middle"
              font-size="var(--text-caption)"
              fill="var(--semantic-negative)"
              class="num font-bold"
              aria-label={t('Unvalued')}
            >
              ?
            </text>
          {/if}

          {#if pt.showTick}
            <text
              x={pt.x}
              y={geom.H - 7}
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

    <ChartTooltip
      anchorEl={focusAnchor}
      open={hoveredPoint !== null}
      x={pointerX}
      y={pointerY}
      title={hoveredPoint?.month ?? ''}
      subtitle={t('as of {0}', hoveredPoint?.date ?? '')}
      primaryLabel={t('Net Worth')}
      total={hoveredPoint?.netWorth ?? null}
      primaryTone={hoveredPoint?.netWorth.amount && isNegativeWire(hoveredPoint.netWorth.amount)
        ? 'negative'
        : 'default'}
      rows={tooltipRows}
      footerNote={onSelectMonth ? t('Click point to filter month') : null}
    />
  </div>
{/if}
