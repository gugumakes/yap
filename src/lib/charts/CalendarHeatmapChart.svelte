<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { quantileSorted } from 'd3-array';
  import type { DailyActivityCellDto, IsoDate } from '../../api/types';
  import { daysInMonth, formatIsoWeekday, monthName } from '../date';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import { formatValuedFull, parseWireNumber } from './format';

  let {
    year,
    cells,
    asOfDate,
    displayCurrency = 'CNY',
    width = 760,
    onSelectDate,
  }: {
    year: number;
    cells: DailyActivityCellDto[];
    asOfDate: IsoDate;
    displayCurrency?: string;
    width?: number;
    onSelectDate?: (date: IsoDate) => void;
  } = $props();

  interface DaySquare {
    date: IsoDate;
    col: number;
    row: number; // 0 = Mon .. 6 = Sun
    level: 0 | 1 | 2 | 3 | 4;
    isFuture: boolean;
    hasIncomeOnly: boolean;
    dto: DailyActivityCellDto | null;
  }

  let hoveredDay = $state<DaySquare | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const grid = $derived.by(() => {
    const cellByDate = new Map<IsoDate, DailyActivityCellDto>();
    const positiveVals: number[] = [];
    for (const c of cells) {
      cellByDate.set(c.date, c);
      if (c.expenses.status !== 'unvalued') {
        const v = parseWireNumber(c.expenses.amount);
        if (v > 0) positiveVals.push(v);
      }
    }
    positiveVals.sort((a, b) => a - b);

    const q1 = positiveVals.length > 0 ? (quantileSorted(positiveVals, 0.25) ?? 0) : 0;
    const q2 = positiveVals.length > 0 ? (quantileSorted(positiveVals, 0.5) ?? q1) : 0;
    const q3 = positiveVals.length > 0 ? (quantileSorted(positiveVals, 0.75) ?? q2) : 0;

    const classifyLevel = (val: number): 0 | 1 | 2 | 3 | 4 => {
      if (val <= 0) return 0;
      if (positiveVals.length <= 1 || q3 <= 0) return 3;
      if (val <= q1) return 1;
      if (val <= q2) return 2;
      if (val <= q3) return 3;
      return 4;
    };

    const jan1 = new Date(0);
    jan1.setUTCFullYear(year, 0, 1);
    // Convert JS UTC day (0=Sun..6=Sat) to Monday-first (0=Mon..6=Sun)
    const jan1MonRow = (jan1.getUTCDay() + 6) % 7;

    const squares: DaySquare[] = [];
    const monthLabels: { label: string; col: number }[] = [];
    let dayIndex = 0;

    for (let m = 1; m <= 12; m++) {
      const mStr = String(m).padStart(2, '0');
      const totalDays = daysInMonth(year, m);
      const firstCol = Math.floor((jan1MonRow + dayIndex) / 7);
      monthLabels.push({ label: monthName(m), col: firstCol });

      for (let d = 1; d <= totalDays; d++) {
        const dStr = String(d).padStart(2, '0');
        const iso: IsoDate = `${String(year).padStart(4, '0')}-${mStr}-${dStr}`;
        const slot = jan1MonRow + dayIndex;
        const col = Math.floor(slot / 7);
        const row = slot % 7;
        const dto = cellByDate.get(iso) ?? null;
        const isFuture = iso > asOfDate;
        const expVal =
          dto && dto.expenses.status !== 'unvalued' ? parseWireNumber(dto.expenses.amount) : 0;
        const level = isFuture ? 0 : classifyLevel(expVal);
        const hasIncomeOnly =
          !isFuture &&
          dto !== null &&
          dto.expenses.amount !== null &&
          Number(dto.expenses.amount) === 0 &&
          Number(dto.income.amount) > 0;

        squares.push({
          date: iso,
          col,
          row,
          level,
          isFuture,
          hasIncomeOnly,
          dto,
        });
        dayIndex++;
      }
    }

    const totalCols = Math.max(53, (squares[squares.length - 1]?.col ?? 52) + 1);
    const W = Math.max(460, width);
    const padL = 32;
    const padR = 10;
    const padT = 18;
    const padB = 8;
    const gap = 2;
    const cellSize = Math.max(
      1,
      Math.min(13, Math.floor((W - padL - padR - (totalCols - 1) * gap) / totalCols)),
    );
    const step = cellSize + gap;
    const H = padT + 7 * cellSize + 6 * gap + padB;

    return {
      W,
      H,
      padL,
      padT,
      cellSize,
      step,
      squares,
      monthLabels,
    };
  });

  function cellFill(sq: DaySquare): string {
    if (sq.isFuture) return 'var(--bg-surface-subtle)';
    if (sq.dto?.expenses.status === 'unvalued') return 'var(--semantic-negative-soft)';
    switch (sq.level) {
      case 0:
        return sq.hasIncomeOnly ? 'var(--semantic-positive-soft)' : 'var(--bg-paper)';
      case 1:
        return 'var(--semantic-warning-soft)';
      case 2:
        return 'color-mix(in srgb, var(--semantic-warning) 44%, var(--bg-paper))';
      case 3:
        return 'var(--semantic-warning)';
      case 4:
        return 'var(--text-primary)';
    }
  }

  function cellStroke(sq: DaySquare, isHovered: boolean): string {
    if (isHovered) return 'var(--accent-primary)';
    if (sq.dto?.expenses.status === 'unvalued') return 'var(--semantic-negative)';
    if (sq.hasIncomeOnly) return 'var(--semantic-positive)';
    if (sq.level >= 3) return 'var(--text-primary)';
    return 'var(--border-default)';
  }

  const zeroSpendText = $derived(
    formatValuedFull({
      amount: '0',
      displayCurrency,
      oldestQuoteDate: null,
      status: 'complete',
      nativeBreakdown: [],
      missingCurrencies: [],
      staleCurrencies: [],
    }),
  );

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredDay) return [];
    if (!hoveredDay.dto) {
      return [{ label: t('Transactions'), value: '0' }];
    }
    return [
      { label: t('Transactions'), value: String(hoveredDay.dto.txCount) },
      {
        label: t('Expenses'),
        value: formatValuedFull(hoveredDay.dto.expenses),
        tone: 'warning',
        dotClass: 'bg-warning',
      },
      {
        label: t('Income'),
        value: formatValuedFull(hoveredDay.dto.income, { showPlus: true }),
        tone: 'positive',
        dotClass: 'bg-positive',
      },
      {
        label: t('Net flow'),
        value: formatValuedFull(hoveredDay.dto.net, { showPlus: true }),
      },
    ];
  });
</script>

<div>
  <svg
    viewBox="0 0 {grid.W} {grid.H}"
    class="w-full overflow-visible"
    style="height: {grid.H}px;"
    role="group"
    aria-label={t('{0} daily spending calendar heatmap', year)}
    data-testid="calendar-heatmap-svg"
    onmouseleave={() => (hoveredDay = null)}
  >
    <!-- Month Headers -->
    {#each grid.monthLabels as ml (ml.label)}
      <text
        x={grid.padL + ml.col * grid.step}
        y={11}
        fill="var(--text-muted)"
        font-size="var(--text-caption)"
        class="num"
      >
        {ml.label}
      </text>
    {/each}

    <!-- Mon / Wed / Fri Ticks -->
    {#each [{ row: 0, label: t('Mon') }, { row: 2, label: t('Wed') }, { row: 4, label: t('Fri') }] as wd (wd.label)}
      <text
        x={grid.padL - 5}
        y={grid.padT + wd.row * grid.step + grid.cellSize * 0.78}
        text-anchor="end"
        fill="var(--text-muted)"
        font-size="var(--text-caption)"
        class="num"
      >
        {wd.label}
      </text>
    {/each}

    <!-- 53x7 Day Squares (rx="0") -->
    {#each grid.squares as sq (sq.date)}
      {@const isHovered = hoveredDay?.date === sq.date}
      {@const x = grid.padL + sq.col * grid.step}
      {@const y = grid.padT + sq.row * grid.step}
      {#if !sq.isFuture && onSelectDate}
        <rect
          {x}
          {y}
          width={grid.cellSize}
          height={grid.cellSize}
          rx="0"
          fill={cellFill(sq)}
          stroke={cellStroke(sq, isHovered)}
          stroke-width={isHovered ? '1.5' : '0.85'}
          class="cursor-pointer"
          role="button"
          tabindex="0"
          aria-label="{sq.date}: {sq.dto ? t('{0} entries', sq.dto.txCount) : t('no entries')}"
          data-calendar-date={sq.date}
          data-calendar-level={sq.level}
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredDay = sq;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredDay = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredDay = sq;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onclick={() => onSelectDate(sq.date)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectDate(sq.date);
            }
          }}
        />
      {:else}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <rect
          {x}
          {y}
          width={grid.cellSize}
          height={grid.cellSize}
          rx="0"
          fill={cellFill(sq)}
          stroke={cellStroke(sq, isHovered)}
          stroke-width={isHovered ? '1.5' : '0.85'}
          opacity={sq.isFuture ? '0.32' : '1'}
          aria-label="{sq.date}: {sq.dto ? t('{0} entries', sq.dto.txCount) : t('no entries')}"
          data-calendar-date={sq.date}
          data-calendar-level={sq.level}
          onmouseenter={(e) => {
            focusAnchor = null;
            if (!sq.isFuture) {
              hoveredDay = sq;
              pointerX = e.clientX;
              pointerY = e.clientY;
            }
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
        />
      {/if}
    {/each}
  </svg>

  <!-- 5-Level Ink Density Key -->
  <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-caption text-ink-muted">
    <span>{t("Click any active date to view that day's journal entries.")}</span>
    <div class="num flex items-center gap-1.5">
      <span>{t('Less')}</span>
      <span class="h-[9px] w-[9px] border border-border bg-paper"></span>
      <span class="h-[9px] w-[9px] border border-border bg-warning-soft"></span>
      <span
        class="h-[9px] w-[9px] border border-border"
        style="background: color-mix(in srgb, var(--semantic-warning) 44%, var(--bg-paper));"
      ></span>
      <span class="h-[9px] w-[9px] border border-ink bg-warning"></span>
      <span class="h-[9px] w-[9px] border border-ink bg-ink"></span>
      <span>{t('More')}</span>
    </div>
  </div>

  <ChartTooltip
    anchorEl={focusAnchor}
    open={hoveredDay !== null}
    x={pointerX}
    y={pointerY}
    title={hoveredDay?.date ?? ''}
    subtitle={hoveredDay ? formatIsoWeekday(hoveredDay.date) : null}
    primaryLabel={t('Daily Spend')}
    total={hoveredDay?.dto?.expenses ?? null}
    primaryText={hoveredDay && !hoveredDay.dto ? zeroSpendText : null}
    rows={tooltipRows}
    footerNote={onSelectDate ? t('Click square to filter journal') : null}
  />
</div>
