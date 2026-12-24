<script lang="ts">
  import { t, currentLocale } from '../../lib/i18n/index.svelte';
  import { daysBetweenIso, nudgeIsoDate, todayIso } from '../../lib/date';
  import { subWireDecimals as sub } from '../../lib/decimal';
  import { type Point, fmt, stamp } from './budgetSeries';

  let {
    points,
    asOf,
    currency,
    compact = false,
    opening = null,
    highlight = $bindable(null),
  }: {
    points: Point[];
    asOf: string;
    currency: string;
    compact?: boolean;
    opening?: string | null;
    highlight?: string | null;
  } = $props();
  const id = $props.id();
  let width = $state(0);
  let height = $state(0);
  const start = $derived(points[0]!.date);
  const end = $derived(points.at(-1)!.date);
  const span = $derived(daysBetweenIso(start, end));
  const inView = $derived(start <= asOf && asOf <= end);
  const cursor = $derived(inView ? asOf : end);
  const colors = $derived([
    'var(--semantic-positive)',
    'var(--accent-primary)',
    compact ? 'var(--spent-ink)' : 'var(--text-muted)',
  ]);
  const labels = $derived(
    compact ? [t('Funds'), t('Reserved'), t('Outflow')] : [t('Spent'), t('Assigned'), t('Target')],
  );
  const keys = [0, 1, 2] as const;
  const compactNumber = $derived(
    new Intl.NumberFormat(currentLocale(), {
      notation: 'compact',
      maximumFractionDigits: 1,
    }),
  );
  const axis = $derived.by(() => {
    let min = 0,
      max = 0;
    for (const p of points)
      for (const s of p.values) {
        const v = Number(s);
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
    const raw = (max - min || 1) / (compact ? 3 : 5);
    const order = 10 ** Math.floor(Math.log10(raw));
    const tick = ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((n) => n * order >= raw) ?? 10) * order;
    const upper = Math.ceil((max || (!min ? 1 : 0)) / tick),
      lower = Math.floor(min / tick);
    const ticks = Array.from({ length: upper - lower + 1 }, (_, i) => {
      const value = (lower + i) * tick;
      const label =
        Math.abs(value) >= 1e4
          ? compactNumber.format(value).toLowerCase()
          : Number(value.toPrecision(6)).toLocaleString(currentLocale(), {
              maximumSignificantDigits: 6,
            });
      return { value, label };
    });
    return {
      ticks,
      top: upper * tick,
      bottom: lower * tick,
      left: Math.max(...ticks.map((t) => t.label.length)) * 7 + 12,
    };
  });
  const right = $derived(Math.max(width - (compact ? 5 : 12), axis.left + 1));
  const top = $derived(compact ? 25 : 32);
  const bottom = $derived(Math.max(top + 1, height - (compact ? 26 : 31)));
  const x = (d: string) =>
    !span
      ? (axis.left + right) / 2
      : axis.left + (daysBetweenIso(start, d) / span) * (right - axis.left);
  const y = (v: number) => top + ((axis.top - v) / (axis.top - axis.bottom)) * (bottom - top);
  const coordinates = $derived(
    points.map((p) => ({ date: p.date, x: x(p.date), ys: p.values.map((v) => y(Number(v))) })),
  );
  const lines = $derived.by(() =>
    keys.flatMap((k) =>
      [false, true].flatMap((future) => {
        if (future && compact && k === 1) return [];
        const ps = coordinates.filter((p) => (future ? p.date >= asOf : p.date <= asOf));
        if (ps.length < 2) return [];
        return [
          {
            k,
            path: ps
              .map((p, j) => (j ? 'H' + p.x + 'V' + p.ys[k] : 'M' + p.x + ' ' + p.ys[k]))
              .join(' '),
            dashed: future || (!compact && k === 2),
          },
        ];
      }),
    ),
  );
  const dates = $derived.by(() => {
    if (!span) return [start];
    if (compact) return [start, end];
    const n = Math.max(
      1,
      Math.min(span, Math.floor((right - axis.left) / (span >= 365 ? 128 : 85))),
    );
    return Array.from({ length: n + 1 }, (_, i) => nudgeIsoDate(start, Math.round((i * span) / n)));
  });
  const current = $derived(
    highlight && highlight >= start && highlight <= end ? highlight : cursor,
  );
  const reversed = $derived([...points].reverse());
  const picked = $derived(reversed.find((p) => p.date <= current) ?? points[0]!);
  const amount = (index: 0 | 1 | 2) =>
    compact && index === 1 && current > asOf ? '—' : fmt(picked.values[index], currency);
  const inflow = $derived(opening === null ? null : sub(picked.values[0], opening));
  const info = $derived(
    stamp(current, true) +
      ' · ' +
      keys.map((i) => labels[i] + ' ' + amount(i)).join(' · ') +
      (opening === null
        ? ''
        : t(' · Opening {0} · Inflow {1}', fmt(opening, currency), fmt(inflow, currency))),
  );
  function pointAt(e: PointerEvent) {
    const u = e.clientX - (e.currentTarget as HTMLElement).getBoundingClientRect().left;
    highlight = nudgeIsoDate(
      start,
      Math.min(span, Math.max(0, Math.round((span * (u - axis.left)) / (right - axis.left)))),
    );
  }
  function key(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const next =
      e.key === 'ArrowLeft'
        ? (reversed.find((p) => p.date < current)?.date ?? start)
        : e.key === 'ArrowRight'
          ? (points.find((p) => p.date > current)?.date ?? end)
          : e.key === 'Home'
            ? start
            : e.key === 'End'
              ? end
              : e.key === 'Escape'
                ? null
                : undefined;
    if (next !== undefined) {
      e.preventDefault();
      e.stopPropagation();
      highlight = next;
    }
  }
</script>

{#if compact}
  <div class="legend">
    {#each keys as k}
      <span style:color={colors[k]}><small><i></i>{labels[k]}</small><b>{amount(k)}</b></span>
    {/each}
  </div>
{/if}
<div
  class="chart"
  class:compact
  bind:clientWidth={width}
  bind:clientHeight={height}
  role="slider"
  aria-valuemin={0}
  aria-valuemax={span}
  aria-valuenow={daysBetweenIso(start, current)}
  aria-valuetext={info}
  tabindex="0"
  aria-label={t(
    '{0} cumulative {1}. Use arrow keys to inspect changes.',
    currency,
    compact ? t('cash flow') : t('envelope amounts'),
  )}
  onpointermove={pointAt}
  onpointerdown={pointAt}
  onpointerleave={() => (highlight = null)}
  onblur={() => (highlight = null)}
  onkeydown={key}
>
  <span class="sr-only" aria-live="polite">{info}</span>
  {#if width > 0 && height > 0}
    <svg {width} {height} aria-hidden="true">
      {#if asOf < end}
        {@const edge = asOf < start ? axis.left : x(asOf)}
        <rect
          x={edge}
          y={top}
          width={Math.max(0, right - edge)}
          height={bottom - top}
          fill="var(--bg-surface-subtle)"
          opacity=".64"
        />
      {/if}
      {#each axis.ticks as tick}
        <line
          x1={axis.left}
          x2={right}
          y1={y(tick.value)}
          y2={y(tick.value)}
          stroke={tick.value ? 'var(--border-default)' : 'var(--border-strong)'}
          stroke-dasharray={tick.value ? '2 3' : 'none'}
        />
        <text x={axis.left - 8} y={y(tick.value) + 4} text-anchor="end">{tick.label}</text>
      {/each}
      {#if !compact}
        <defs
          ><pattern {id} width="6" height="6" patternUnits="userSpaceOnUse"
            ><path d="M0 6L6 0" stroke="var(--semantic-negative)" stroke-opacity=".35" /></pattern
          ></defs
        >
        {#each coordinates.slice(0, -1) as p, i}
          {#if p.date >= asOf && p.ys[0]! < p.ys[1]!}
            <rect
              x={p.x}
              y={p.ys[0]}
              width={coordinates[i + 1]!.x - p.x}
              height={p.ys[1]! - p.ys[0]!}
              fill={'url(#' + id + ')'}
            />
          {/if}
        {/each}
      {/if}
      {#each dates as date, i}
        <text
          x={x(date)}
          y={bottom + 19}
          text-anchor={!span
            ? 'middle'
            : i === 0
              ? 'start'
              : i === dates.length - 1
                ? 'end'
                : 'middle'}>{stamp(date, span >= 365)}</text
        >
      {/each}
      {#each lines as line}
        <path
          d={line.path}
          stroke={colors[line.k]}
          stroke-width={compact ? 1.9 : 2.3}
          stroke-linejoin="round"
          stroke-dasharray={line.dashed ? '6 4' : 'none'}
          fill="none"
        />
      {/each}
      {#if inView}
        <line x1={x(asOf)} x2={x(asOf)} y1={top - 4} y2={bottom + 3} stroke="var(--text-primary)" />
        <text
          x={Math.max(60, Math.min(width - 60, x(asOf)))}
          y={compact ? 13 : top - 15}
          text-anchor="middle"
          class="strong">{asOf === todayIso() ? t('Today') : t('As of')} · {stamp(asOf)}</text
        >
      {/if}
      {#if current !== cursor}
        <line
          x1={x(current)}
          x2={x(current)}
          y1={top}
          y2={bottom}
          stroke="var(--text-secondary)"
          stroke-dasharray="2 2"
        />
      {/if}
      {#each keys as i}
        {#if !(compact && i === 1 && current > asOf)}
          <circle
            cx={x(current)}
            cy={y(Number(picked.values[i]))}
            r={compact ? 3.5 : 4.5}
            fill={colors[i]}
            stroke="var(--bg-slip)"
          />
        {/if}
      {/each}
    </svg>
    {#if highlight && (!inView || current !== asOf || compact)}
      <div
        class="probe"
        class:alignRight={compact && x(current) < width / 2}
        style:left={compact ? undefined : Math.max(95, Math.min(width - 95, x(current))) + 'px'}
      >
        {stamp(current, true)}
        {#if compact && opening !== null}
          <div>{t('Opening')} <b>{fmt(opening, currency)}</b></div>
          <div>{t('Inflow')} <b>{fmt(inflow, currency)}</b></div>
        {:else if !compact}
          {#each keys as k}
            <div style:color={colors[k]}>{labels[k]} <b>{fmt(picked.values[k], currency)}</b></div>
          {/each}
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .legend {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
    margin: 12px 0 4px;
  }
  .legend span:nth-child(2) {
    text-align: center;
  }
  .legend span:last-child {
    text-align: right;
  }
  small {
    display: block;
    font-size: 12px;
    line-height: 1.65;
  }
  i {
    display: inline-block;
    width: 17px;
    border-top: 2px solid currentColor;
    vertical-align: middle;
    margin-right: 5px;
  }
  b {
    font-size: 14px;
    overflow-wrap: anywhere;
  }
  .chart {
    height: clamp(235px, 33vh, 400px);
    position: relative;
    font-size: 12px;
    line-height: 1.3;
    outline-offset: 1px;
  }
  .compact {
    height: clamp(140px, 18vh, 200px);
    font-size: 11px;
  }
  svg {
    display: block;
    position: absolute;
    inset: 0;
  }
  text {
    fill: var(--text-muted);
  }
  .strong {
    fill: var(--text-primary);
    font-weight: bold;
  }
  .probe {
    position: absolute;
    top: 0;
    transform: translateX(-50%);
    background: var(--bg-slip);
    border: 1px solid var(--border-strong);
    padding: 2px 7px;
    pointer-events: none;
    white-space: nowrap;
    font-size: 12px;
  }
  .compact .probe {
    top: 21px;
    left: 0;
    transform: none;
    width: max-content;
    max-width: min(186px, 100%);
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .compact .probe.alignRight {
    left: auto;
    right: 0;
  }
  .probe div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
</style>
