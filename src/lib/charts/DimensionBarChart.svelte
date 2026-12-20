<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { scaleLinear } from 'd3-scale';
  import { area, line } from 'd3-shape';
  import type {
    ActivityDimension,
    DimensionBreakdownItemDto,
    ProjectDetailSeriesDto,
  } from '../../api/types';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import {
    formatAxisTick,
    formatValuedCompact,
    formatValuedFull,
    niceCeiling,
    parseWireNumber,
  } from './format';

  let {
    dimension,
    items,
    selectedProject = null,
    projectDetail = null,
    width = 720,
    onSelectProject,
    onDrillDimension,
  }: {
    dimension: ActivityDimension;
    items: DimensionBreakdownItemDto[];
    selectedProject?: string | null;
    projectDetail?: ProjectDetailSeriesDto | null;
    width?: number;
    onSelectProject?: (project: string | null) => void;
    onDrillDimension?: (dimension: ActivityDimension, key: string) => void;
  } = $props();

  const THERMAL_CELLS = Array.from({ length: 20 }, (_, idx) => idx);

  let hoveredItem = $state<DimensionBreakdownItemDto | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const maxMetric = $derived.by(() => {
    let maxV = 0;
    for (const item of items) {
      const gross =
        item.grossExpenses.status === 'unvalued'
          ? 0
          : Math.max(0, parseWireNumber(item.grossExpenses.amount));
      const net =
        item.netExpenses.status === 'unvalued'
          ? 0
          : Math.max(0, parseWireNumber(item.netExpenses.amount));
      maxV = Math.max(maxV, gross, net);
    }
    return Math.max(maxV, 1);
  });

  const hasAnyRefund = $derived(
    items.some((item) => {
      const netVal =
        item.netExpenses.status === 'unvalued'
          ? 0
          : Math.max(0, parseWireNumber(item.netExpenses.amount));
      const grossVal =
        item.grossExpenses.status === 'unvalued'
          ? 0
          : Math.max(0, parseWireNumber(item.grossExpenses.amount));
      return grossVal > netVal + 0.005;
    }),
  );

  const projectCurve = $derived.by(() => {
    if (!projectDetail || projectDetail.cumulativeSeries.length === 0) return null;
    const pts = projectDetail.cumulativeSeries;
    const W = Math.max(width - 40, 320);
    const H = 136;
    const padL = 48;
    const padR = 16;
    const padT = 12;
    const padB = 22;

    const vals = pts.map((p) =>
      p.cumulativeExpenses.status === 'unvalued'
        ? null
        : parseWireNumber(p.cumulativeExpenses.amount),
    );
    const known = vals.filter((v): v is number => v !== null);
    const maxV = niceCeiling(Math.max(...known, 10));
    const minV = Math.min(...known, 0);

    const start = Date.parse(pts[0]!.date);
    const xScale = scaleLinear()
      .domain([start, Date.parse(pts[pts.length - 1]!.date)])
      .range([padL, W - padR]);
    const yScale = scaleLinear()
      .domain([minV, maxV])
      .range([H - padB, padT]);

    const coords = pts.map((pt, idx) => ({
      idx,
      pt,
      x: pts.length === 1 ? (padL + W - padR) / 2 : xScale(Date.parse(pt.date)),
      y: vals[idx] == null ? null : yScale(vals[idx]!),
    }));

    const lineGen = line<(typeof coords)[number]>()
      .defined((d) => d.y !== null)
      .x((d) => d.x)
      .y((d) => d.y!);
    const areaGen = area<(typeof coords)[number]>()
      .defined((d) => d.y !== null)
      .x((d) => d.x)
      .y0(yScale(0))
      .y1((d) => d.y!);

    const grids = (minV < 0 ? [minV, 0, maxV] : [0, maxV / 2, maxV]).map((v) => ({
      y: yScale(v),
      label: formatAxisTick(v),
      isZero: v === 0,
    }));

    return {
      W,
      H,
      padL,
      padR,
      padB,
      grids,
      coords,
      linePath: lineGen(coords) ?? '',
      areaPath: pts.length >= 2 ? (areaGen(coords) ?? '') : '',
    };
  });

  function displayLabel(item: DimensionBreakdownItemDto): string {
    if (dimension === 'tag') return `#${item.label}`;
    if (dimension === 'payee') return `@${item.label}`;
    return item.label;
  }

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredItem) return [];
    const rows: TooltipMetricRow[] = [
      { label: t('Transactions'), value: String(hoveredItem.txCount) },
      {
        label: t('Gross expenses'),
        value: formatValuedFull(hoveredItem.grossExpenses),
      },
      {
        label: t('Net expenses'),
        value: formatValuedFull(hoveredItem.netExpenses),
        tone: 'warning',
      },
    ];
    if (parseWireNumber(hoveredItem.income.amount) > 0) {
      rows.push({
        label: t('Income'),
        value: formatValuedFull(hoveredItem.income, { showPlus: true }),
        tone: 'positive',
      });
    }
    return rows;
  });
</script>

<div class="space-y-1.5" data-testid="dimension-bar-list">
  {#each items as item (item.key)}
    {@const netVal =
      item.netExpenses.status === 'unvalued'
        ? 0
        : Math.max(0, parseWireNumber(item.netExpenses.amount))}
    {@const grossVal =
      item.grossExpenses.status === 'unvalued'
        ? 0
        : Math.max(0, parseWireNumber(item.grossExpenses.amount))}
    {@const hasRefundOffset = grossVal > netVal + 0.005}
    {@const netCells = Math.min(
      20,
      Math.max(netVal > 0 ? 1 : 0, Math.round((netVal / maxMetric) * 20)),
    )}
    {@const grossCells = Math.min(
      20,
      Math.max(grossVal > 0 ? 1 : 0, Math.round((grossVal / maxMetric) * 20)),
    )}
    {@const isExpanded = dimension === 'project' && selectedProject === item.key}

    <div
      class="rounded-[3px] border border-transparent {isExpanded
        ? 'border-border bg-slip p-2'
        : ''}"
    >
      <div class="flex items-center gap-2">
        <button
          type="button"
          data-testid={`dimension-row-${item.key}`}
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredItem = item;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredItem = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredItem = item;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmouseleave={() => {
            if (hoveredItem?.key === item.key) hoveredItem = null;
          }}
          onclick={() => {
            if (dimension === 'project' && onSelectProject) {
              onSelectProject(isExpanded ? null : item.key);
            } else {
              onDrillDimension?.(dimension, item.key);
            }
          }}
          class="group grid min-w-0 flex-1 items-center gap-3 rounded-[1.5px] py-1 text-left hover:bg-surface-hover/55 {hasAnyRefund
            ? 'grid-cols-[minmax(148px,1fr)_minmax(110px,1fr)_224px]'
            : 'grid-cols-[minmax(148px,1fr)_minmax(110px,1fr)_148px]'}"
        >
          <span class="flex min-w-0 items-center gap-1.5">
            <span class="truncate text-body font-bold text-ink group-hover:underline">
              {displayLabel(item)}
            </span>
            {#if item.status}
              <span
                class="num shrink-0 rounded-[1.5px] border border-dashed border-border-strong bg-surface-subtle px-1 py-[1px] text-caption font-bold uppercase text-ink-muted"
              >
                {t(item.status)}
              </span>
            {/if}
          </span>

          <span class="grid grid-cols-20 gap-[2px]" aria-hidden="true">
            {#each THERMAL_CELLS as cellIdx (cellIdx)}
              <span
                class="h-[9px] rounded-none {cellIdx < netCells
                  ? 'bg-ink group-hover:bg-warning'
                  : hasRefundOffset && cellIdx < grossCells
                    ? 'border border-dashed border-accent bg-accent-soft'
                    : 'border border-border/80 bg-slip'}"
              ></span>
            {/each}
          </span>

          <span class="num flex items-baseline justify-end gap-2 whitespace-nowrap text-right">
            {#if hasRefundOffset}
              <span
                class="rounded-[1.5px] border border-dashed border-accent/60 bg-accent-soft px-1 text-caption font-bold text-accent"
                title={t('Refund offset from gross {0}', formatValuedFull(item.grossExpenses))}
              >
                {t('Gross {0}', formatValuedCompact(item.grossExpenses))}
              </span>
            {/if}
            <span
              class="text-body font-bold {item.netExpenses.status === 'unvalued'
                ? 'text-negative'
                : 'text-ink'}"
            >
              {formatValuedFull(item.netExpenses)}
            </span>
            <span class="w-[34px] text-caption text-ink-muted">
              {t('{0}tx', item.txCount)}
            </span>
          </span>
        </button>

        {#if dimension === 'project' && onDrillDimension}
          <button
            type="button"
            onclick={() => onDrillDimension('project', item.key)}
            class="num shrink-0 rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-caption font-bold uppercase text-ink-secondary hover:border-border-strong hover:text-ink"
            title={t('Filter journal to {0}', item.label)}
          >
            {t('Journal →')}
          </button>
        {/if}
      </div>

      {#if isExpanded && projectDetail && projectDetail.project === item.key}
        <div
          class="mt-2 border-t border-dashed border-border pt-2.5"
          data-testid="project-detail-panel"
        >
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2 text-note">
            <div class="num flex flex-wrap items-center gap-3 text-ink-secondary">
              <span>
                {t('Gross:')}
                <strong class="text-ink">{formatValuedFull(projectDetail.grossExpenses)}</strong>
              </span>
              <span>
                {t('Net:')}
                <strong class="text-ink">{formatValuedFull(projectDetail.netExpenses)}</strong>
              </span>
              {#if projectDetail.startDate}
                <span class="text-ink-muted">
                  {projectDetail.startDate} → {projectDetail.endDate ?? t('ongoing')}
                </span>
              {/if}
            </div>
            <span class="num text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
              {t('Cumulative Net Spend Curve')}
            </span>
          </div>

          {#if projectCurve}
            <svg
              viewBox="0 0 {projectCurve.W} {projectCurve.H}"
              class="h-[136px] w-full overflow-visible"
              role="img"
              aria-label={t('{0} cumulative spend curve', projectDetail.project)}
            >
              {#each projectCurve.grids as g, gi (gi)}
                <line
                  x1={projectCurve.padL}
                  y1={g.y}
                  x2={projectCurve.W - projectCurve.padR}
                  y2={g.y}
                  stroke={g.isZero ? 'var(--border-strong)' : 'var(--border-default)'}
                  stroke-width="1"
                  stroke-dasharray={g.isZero ? undefined : '2 3'}
                />
                <text
                  x={projectCurve.padL - 6}
                  y={g.y + 3.5}
                  text-anchor="end"
                  fill="var(--text-muted)"
                  font-size="var(--text-caption)"
                  class="num"
                >
                  {g.label}
                </text>
              {/each}

              {#if projectCurve.areaPath}
                <path d={projectCurve.areaPath} fill="var(--accent-primary)" fill-opacity="0.12" />
              {/if}
              {#if projectCurve.linePath}
                <path
                  d={projectCurve.linePath}
                  fill="none"
                  stroke="var(--accent-primary)"
                  stroke-width="1.75"
                />
              {/if}

              {#each projectCurve.coords as c (c.pt.date)}
                {#if c.y !== null}
                  <rect
                    x={c.x - 2.5}
                    y={c.y - 2.5}
                    width="5"
                    height="5"
                    rx="0"
                    fill="var(--bg-slip)"
                    stroke="var(--accent-primary)"
                    stroke-width="1.4"
                  />
                {:else}
                  <text
                    x={c.x}
                    y={projectCurve.H / 2}
                    text-anchor="middle"
                    font-size="var(--text-caption)"
                    fill="var(--semantic-negative)"
                    class="num font-bold"
                    aria-label={t('Unvalued')}
                  >
                    ?
                  </text>
                {/if}
              {/each}

              {#if projectCurve.coords.length > 0}
                {@const first = projectCurve.coords[0]!}
                {@const last = projectCurve.coords[projectCurve.coords.length - 1]!}
                <text
                  x={first.x}
                  y={projectCurve.H - 5}
                  text-anchor="start"
                  fill="var(--text-muted)"
                  font-size="var(--text-caption)"
                  class="num"
                >
                  {first.pt.date}
                </text>
                {#if projectCurve.coords.length > 1}
                  <text
                    x={last.x}
                    y={projectCurve.H - 5}
                    text-anchor="end"
                    fill="var(--text-muted)"
                    font-size="var(--text-caption)"
                    class="num"
                  >
                    {last.pt.date}
                  </text>
                {/if}
              {/if}
            </svg>
          {/if}

          {#if projectDetail.categoryBreakdown.length > 0}
            <div
              class="mt-2 grid grid-cols-1 gap-1.5 border-t border-dashed border-border pt-2 sm:grid-cols-2"
            >
              {#each projectDetail.categoryBreakdown as cat (cat.account)}
                <div class="flex items-baseline gap-1.5 text-note">
                  <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-warning"></span>
                  <span class="truncate text-ink-secondary">{cat.label}</span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="num font-bold text-ink">{formatValuedCompact(cat.total)}</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/each}

  <ChartTooltip
    anchorEl={focusAnchor}
    open={hoveredItem !== null}
    x={pointerX}
    y={pointerY}
    title={hoveredItem ? displayLabel(hoveredItem) : ''}
    subtitle={dimension.toUpperCase()}
    primaryLabel={t('Net Expenses')}
    total={hoveredItem?.netExpenses ?? null}
    rows={tooltipRows}
    footerNote={dimension === 'project'
      ? t('Click row to toggle project detail curve')
      : t('Click row to filter journal')}
  />
</div>
