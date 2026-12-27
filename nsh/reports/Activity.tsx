import { computed, linkedSignal, signal, Text, View } from 'nsh';
import { Area, Bar, Cell, Grid, Line, Plot, PlotAxis, PlotLabel } from 'nsh/base/plot';
import type {
  ActivityAnalyticsDto,
  DimensionBreakdownItemDto,
  ProjectDetailSeriesDto,
  ValuedTotalDto,
} from '../api/types';
import { amountTick, monthTicks } from '../axes';
import { formatValuedFull as money } from '../lib/charts/format';
import { formatIsoWeekday, formatShortMonth, monthName } from '../lib/date';
import { sumWireDecimals } from '../lib/decimal';
import { ledger, t } from '../store';
import { Button, colors, compact, Empty, Icon } from '../ui';
import { calendar, plotValue, ticks } from './model';
import {
  Arrow,
  axisLabel,
  ChartFrame,
  Choices,
  coral,
  gold,
  Key,
  motion,
  toggleMonth,
  Valuation,
} from './parts';

type Report = { data: ActivityAnalyticsDto };
type Calendar = ReturnType<typeof calendar>;
const weekdays = Array.from({ length: 7 }, (_, i) => String(i));
const levels = ['future', 'empty', 'income', 'unvalued', '1', '2', '3', '4'];

/** Paper -> warm ochre -> deep ink for spending intensity, emerald for income-only days. */
export function heatmapPalette(theme: string) {
  const c = colors();
  return [
    theme === 'dark' ? '#1B1A18' : '#EFEBE0',
    theme === 'dark' ? '#2A2723' : '#E2DCD0',
    c.positive,
    c.negative,
    ...(theme === 'dark'
      ? ['#473521', '#8A5A28', '#E2A050', '#EFE9DC']
      : ['#ECD7B8', '#CE934E', '#9E5614', '#1C1916']),
  ];
}
const scale = () => heatmapPalette(ledger.theme);

function CalendarGrid(props: {
  calendar: Calendar;
  firstWeek: number;
  weeks: number;
  onHover: (index: number | null) => void;
  onChoose: (index: number) => void;
  current: number;
  description: string;
}) {
  const width = signal(0);
  const height = () => (compact() ? 103 : 134);
  const offset = () => Math.max(0, props.firstWeek * 7 - props.calendar.start);
  const rows = computed(() =>
    props.calendar.days.slice(offset(), (props.firstWeek + props.weeks) * 7 - props.calendar.start),
  );
  const activeCell = () => {
    const selected = props.calendar.days[props.current];
    if (!selected || selected.level === 'future' || !width()) return null;
    const column = Number(selected.week) - props.firstWeek;
    if (column < 0 || column >= props.weeks) return null;
    const w = width() / props.weeks;
    const h = height() / 7;
    return { left: column * w, top: Number(selected.day) * h, width: w, height: h };
  };
  const domain = computed(() =>
    Array.from({ length: props.weeks }, (_, i) => String(i + props.firstWeek)),
  );
  const weekLabels = computed(() => {
    const labels = weekdays.map((_, i) => formatIsoWeekday('2024-01-0' + (i + 1)));
    return (i: number) => labels[i] ?? '';
  });
  const monthLabels = computed(() => {
    const labels = new Map(
      props.calendar.monthTicks.map((col, i) => [col - props.firstWeek, monthName(i + 1)]),
    );
    return (i: number) => labels.get(i) ?? '';
  });
  const months = computed(() =>
    props.calendar.monthTicks
      .map((col) => col - props.firstWeek)
      .filter((col) => col >= 0 && col < props.weeks),
  );
  return (
    <View
      class="ml-9 mr-2 mt-5"
      testID={'activity-weeks-' + props.firstWeek}
      onLayout={({ bounds }) => width.set(bounds.size.width)}
      onPress={({ position, clickCount }) => {
        const col = props.firstWeek + Math.floor((position.x / width()) * props.weeks);
        const row = Math.floor((position.y / height()) * 7);
        props.onChoose(clickCount ? col * 7 + row - props.calendar.start : props.current);
      }}
    >
      <Plot
        data={rows()}
        xScale={{ type: 'band', domain: domain(), paddingInner: 0.16, paddingOuter: 0.08 }}
        yScale={{ type: 'band', domain: weekdays, paddingInner: 0.16, paddingOuter: 0.08 }}
        colorScale={{ type: 'ordinal', domain: levels, range: scale() }}
        accessibilityLabel={t('Annual Daily Spending Heatmap')}
        accessibilityValue={{ text: props.description }}
        onHoverChange={({ index }) => props.onHover(index === null ? null : offset() + index)}
        style={{ height: height() }}
      >
        <Cell
          x="week"
          y="day"
          color="level"
          cornerRadii={0}
          hoverCellStyle={{ outlineWidth: 1.5, outlineColor: colors().accent, borderRadius: 0 }}
        />
        <PlotAxis
          placement="top"
          tickValues={months()}
          format={monthLabels()}
          labelClass={axisLabel + ' pb-1.5'}
        />
        <PlotAxis
          placement="left"
          tickValues={[0, 2, 4, 6]}
          format={weekLabels()}
          labelClass={axisLabel + ' pr-2 w-9 text-right'}
        />
      </Plot>
      <If when={activeCell()}>
        {(cell) => (
          <View
            class="absolute rounded-[1px] border-2 border-ink pointer-events-none"
            style={cell()}
          />
        )}
      </If>
    </View>
  );
}

function CalendarPanel(props: Report) {
  const data = () => props.data;
  const grid = computed(() => calendar(data()));
  const years = computed(() =>
    [...new Set([...data().availableYears, data().year])].sort((a, b) => a - b),
  );
  const yearIndex = () => years().indexOf(data().year);
  const active = computed(() =>
    grid().days.flatMap((day, i) => (day.activity && day.level !== 'future' ? [i] : [])),
  );
  const cursor = linkedSignal(() => active().at(-1) ?? -1);
  const hover = signal<number | null>(null);
  const current = () => hover() ?? cursor();
  const day = () => grid().days[current()];
  const previous = () => active().findLast((index) => index < current());
  const next = () => active().find((index) => index > current());
  const label = () => {
    const value = day()?.activity;
    if (!value) return t('no entries');
    return [
      t('{0} transactions', value.txCount),
      t('Income') + ' ' + money(value.income),
      t('Expenses') + ' ' + money(value.expenses),
      t('Net flow') + ' ' + money(value.net),
    ].join('   ·   ');
  };
  function choose(index: number) {
    const selected = grid().days[index];
    if (selected && selected.level !== 'future') void ledger.drillToSingleDate(selected.date);
  }
  const half = () => grid().monthTicks[6]!;
  return (
    <ChartFrame
      title={t('Annual Daily Spending Heatmap')}
      subtitle={`${data().year} · ${t('{0} active days', active().length)}`}
      bordered={false}
      controls={
        <View class="flex-row items-center gap-1">
          <Arrow
            prev
            label={t('Previous year')}
            disabled={yearIndex() <= 0}
            onPress={() => ledger.setAnalyticsActivityYear(years()[yearIndex() - 1]!)}
          />
          <Text class="text-[14px] text-ink font-bold tabular-nums">{data().year}</Text>
          <Arrow
            label={t('Next year')}
            disabled={yearIndex() >= years().length - 1}
            onPress={() => ledger.setAnalyticsActivityYear(years()[yearIndex() + 1]!)}
          />
        </View>
      }
    >
      <View class="flex-row flex-wrap items-center gap-2 justify-between">
        <Text class="text-muted text-[12px]">{t('{0} active days', active().length)}</Text>
        <View class="flex-row items-center gap-1" testID="activity-heatmap-legend">
          <View
            class="size-[9px] rounded-[1px] border border-positive"
            style={{ backgroundColor: colors().positive }}
          />
          <Text class="text-muted text-xs mr-3">{t('Income only')}</Text>
          <Text class="text-muted text-xs">{t('Less')}</Text>
          <View
            class="size-[9px] rounded-[1px] border border-line"
            style={{ backgroundColor: scale()[1] }}
          />
          <Each of={scale().slice(-4)}>
            {(color) => (
              <View
                class="size-[9px] rounded-[1px] border border-line"
                style={{ backgroundColor: color() }}
              />
            )}
          </Each>
          <Text class="text-muted text-xs">{t('More')}</Text>
        </View>
      </View>
      <Each of={compact() ? [0, half()] : [0]}>
        {(first) => (
          <CalendarGrid
            calendar={grid()}
            firstWeek={first()}
            weeks={first() === 0 && compact() ? half() : grid().weeks - first()}
            onHover={hover.set}
            onChoose={choose}
            current={current()}
            description={(day()?.date ?? '') + ' · ' + label()}
          />
        )}
      </Each>
      <View class="flex-row items-center gap-2 flex-wrap justify-between border-t border-dashed border-line pt-2">
        <If when={active().length}>
          <View class="flex-row items-center">
            <Arrow
              prev
              label={t('Previous active day')}
              testID="activity-day-prev"
              disabled={previous() == null}
              onPress={() => cursor.set(previous()!)}
            />
            <Button
              small
              label={day()?.date ?? ''}
              disabled={!day() || day()?.level === 'future'}
              tone="ghost"
              icon="arrow-up-right"
              testID="activity-day-open"
              onPress={() => choose(current())}
            />
            <Arrow
              label={t('Next active day')}
              testID="activity-day-next"
              disabled={next() == null}
              onPress={() => cursor.set(next()!)}
            />
          </View>
        </If>
        <Text class="text-[13px] tabular-nums text-ink max-w-full">{label()}</Text>
      </View>
    </ChartFrame>
  );
}

function Project(props: { detail: ProjectDetailSeriesDto }) {
  const detail = () => props.detail;
  const points = computed(() =>
    detail().cumulativeSeries.map((point) => ({
      date: point.date,
      daily: money(point.dailyExpenses),
      total: money(point.cumulativeExpenses),
      value: plotValue(point.cumulativeExpenses),
      time: Date.parse(point.date),
    })),
  );
  const hover = signal<number | null>(null);
  const point = () => points()[hover() ?? -1] ?? points().at(-1);
  return (
    <View
      class="p-3 bg-slip border border-dashed border-line rounded-[2px] gap-2.5"
      testID="activity-project-detail"
    >
      <View class="flex-row items-center flex-wrap gap-2">
        <Text class="text-ink text-sm font-bold grow">{detail().project}</Text>
        <Text class="text-muted text-[12px] tabular-nums">
          {[detail().startDate, detail().endDate].filter(Boolean).join(' → ')}
        </Text>
        <Button
          small
          label={t('Transactions')}
          icon="arrow-up-right"
          testID="activity-project-open"
          onPress={() => ledger.drillToTransactions({ project: detail().project })}
        />
      </View>
      <If when={point()}>
        {(p) => (
          <>
            <View class="flex-row flex-wrap items-center justify-between gap-1">
              <Text
                class="text-[11px] font-bold uppercase text-muted"
                style={{ letterSpacing: 0.66 }}
              >
                {t('Cumulative Net Spend Curve')}
              </Text>
              <Text class="tabular-nums text-[12px] text-ink max-w-full">
                {p().date} · {p().total} · {t('Daily Spend')} {p().daily}
              </Text>
            </View>
            <Plot
              data={points()}
              x="time"
              xScale={{ type: 'linear' }}
              y="value"
              accessibilityLabel={t('Cumulative Net Spend Curve')}
              accessibilityValue={{ text: p().date + ' · ' + p().total }}
              onHoverChange={({ index }) => hover.set(index)}
              crossLineClass="w-px h-full bg-muted/40"
              dotClass="size-2 rounded-[1px] bg-accent border border-paper"
              class="h-32 ml-12 mt-1 mr-2"
            >
              <Grid ticks={3} class="stroke-line" />
              <Area backgroundClass="bg-linear-to-b from-accent/15 to-transparent" curve="linear" />
              <Line
                class="stroke-accent stroke-2"
                curve="linear"
                dot={points().length <= 12}
                dotClass="size-[5px] rounded-[0px] bg-paper border border-accent"
              />
              <PlotAxis
                placement="left"
                ticks={3}
                format={amountTick()}
                labelClass={axisLabel + ' w-12 text-right pr-2'}
              />
            </Plot>
          </>
        )}
      </If>
      <Each of={detail().categoryBreakdown} key={(category) => category.account}>
        {(category) => (
          <View
            role="button"
            class="flex-row items-center gap-2 py-1 px-1 rounded-[1.5px] hover:bg-hover/60"
            onPress={() =>
              ledger.drillToTransactions({
                project: detail().project,
                accountPrefix: category().account,
              })
            }
          >
            <View
              class="size-[5px] rounded-[1px] shrink-0"
              style={{ backgroundColor: colors().warning }}
            />
            <Text class="flex-1 text-sm text-ink">{category().label}</Text>
            <Text class="tabular-nums text-sm text-ink font-semibold">
              {money(category().total)}
            </Text>
            <Icon name="arrow-up-right" size={14} color={colors().accent} />
          </View>
        )}
      </Each>
    </View>
  );
}

function Dimensions(props: Report) {
  const data = () => props.data;
  const project = () => data().dimension === 'project';
  const expanded = (item: DimensionBreakdownItemDto) =>
    project() && item.key === ledger.analyticsSelectedProject;
  const max = computed(() =>
    data().dimensionItems.reduce(
      (high, item) =>
        Math.max(high, plotValue(item.grossExpenses) ?? 0, plotValue(item.netExpenses) ?? 0),
      1,
    ),
  );
  function activate(item: DimensionBreakdownItemDto) {
    if (project()) void ledger.setAnalyticsSelectedProject(expanded(item) ? null : item.key);
    else void ledger.drillToTransactions({ [data().dimension]: item.key });
  }
  function label(item: DimensionBreakdownItemDto) {
    return (project() ? '' : data().dimension === 'tag' ? '#' : '@') + item.label;
  }

  return (
    <ChartFrame
      title={t('Spending breakdown')}
      subtitle={`${t('as of {0}', data().asOfDate)} · ${data().displayCurrency}`}
      controls={
        <Choices
          id="activity-dim"
          label={t('Activity breakdown dimension')}
          options={
            [
              ['project', t('Projects')],
              ['tag', t('Tags')],
              ['payee', t('Payees')],
            ] as const
          }
          value={data().dimension}
          onChange={(key) => ledger.setAnalyticsActivityDimension(key)}
        />
      }
    >
      <If when={!data().dimensionItems.length}>
        <Empty text={t('No {0} activity recorded in this scope.', t(data().dimension))} />
      </If>
      <View class="gap-1">
        <Each of={data().dimensionItems} key={(item) => item.key}>
          {(item) => {
            const net = () => Math.max(0, plotValue(item().netExpenses) ?? 0) / max();
            const gross = () => Math.max(0, plotValue(item().grossExpenses) ?? 0) / max();
            return (
              <>
                <View
                  role="button"
                  class="gap-1.5 rounded-[1.5px] hover:bg-hover/60 px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-accent"
                  testID={'dimension-row-' + item().key}
                  accessibilityLabel={label(item())}
                  accessibilityState={project() ? { expanded: expanded(item()) } : undefined}
                  onPress={() => activate(item())}
                >
                  <View class="flex-row items-center gap-2">
                    <Text class="flex-1 text-sm text-ink font-bold">{label(item())}</Text>
                    <Text class="tabular-nums text-sm text-ink font-bold">
                      {money(item().netExpenses)}
                    </Text>
                    <Icon
                      name={
                        project()
                          ? expanded(item())
                            ? 'chevron-down'
                            : 'chevron-right'
                          : 'arrow-up-right'
                      }
                      size={14}
                      color={colors().accent}
                    />
                  </View>
                  <View class="h-[9px] bg-slip border border-line/80 overflow-hidden">
                    <If when={gross() > net()}>
                      <View
                        class="absolute left-0 top-0 bottom-0 bg-selected border-r border-accent"
                        style={{ width: (100 * gross() + '%') as `${number}%` }}
                      />
                    </If>
                    <View
                      class="h-full bg-ink"
                      style={{ width: (100 * net() + '%') as `${number}%` }}
                    />
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="tabular-nums text-muted text-xs grow">
                      {t('{0} transactions', item().txCount)}
                      {item().status ? ' · ' + t(item().status!) : ''}
                    </Text>
                    <If when={gross() > net()}>
                      <Text class="tabular-nums text-accent text-xs font-bold">
                        {t('Gross {0}', money(item().grossExpenses))}
                      </Text>
                    </If>
                    <If when={(plotValue(item().income) ?? 0) > 0}>
                      <Text class="tabular-nums text-positive text-xs">
                        {t('Income')} {money(item().income)}
                      </Text>
                    </If>
                    <Valuation total={item().netExpenses} />
                  </View>
                </View>
                <If
                  when={
                    expanded(item()) && data().projectDetail?.project === item().key
                      ? data().projectDetail
                      : null
                  }
                >
                  {(detail) => <Project detail={detail()} />}
                </If>
              </>
            );
          }}
        </Each>
      </View>
    </ChartFrame>
  );
}

type RunwayRow = {
  month: string;
  kind: 'actual' | 'future';
  actual: number | null;
  forecast: number | null;
  installment: number | null;
  recurring: number | null;
  other: number | null;
  detailText: string;
};

function aggregateCalendarExpensesByMonth(
  data: Pick<ActivityAnalyticsDto, 'asOfDate' | 'displayCurrency' | 'year' | 'dailyCalendar'>,
  filterDateFrom: string | null,
): Map<string, ValuedTotalDto> {
  const result = new Map<string, ValuedTotalDto>();
  // Only derive recent actuals when dailyCalendar covers the asOfDate year;
  // never reuse stale cross-tab Cashflow/Overview caches that may not match active filters.
  if (data.year !== Number(data.asOfDate.slice(0, 4))) return result;
  const buckets = new Map<
    string,
    {
      amounts: string[];
      unvaluedCount: number;
      partialCount: number;
      staleCount: number;
      missing: Set<string>;
      stale: Set<string>;
    }
  >();
  for (const day of data.dailyCalendar) {
    if (day.date > data.asOfDate) continue;
    if (filterDateFrom && day.date < filterDateFrom) continue;
    const month = day.date.slice(0, 7);
    let bucket = buckets.get(month);
    if (!bucket) {
      bucket = {
        amounts: [],
        unvaluedCount: 0,
        partialCount: 0,
        staleCount: 0,
        missing: new Set(),
        stale: new Set(),
      };
      buckets.set(month, bucket);
    }
    const exp = day.expenses;
    for (const c of exp.missingCurrencies) bucket.missing.add(c);
    for (const c of exp.staleCurrencies) bucket.stale.add(c);
    if (exp.status === 'unvalued' || exp.amount === null) {
      bucket.unvaluedCount += 1;
    } else {
      bucket.amounts.push(exp.amount);
      if (exp.status === 'partial') bucket.partialCount += 1;
      if (exp.status === 'stale') bucket.staleCount += 1;
    }
  }
  for (const [month, bucket] of buckets.entries()) {
    const status =
      bucket.amounts.length === 0 && bucket.unvaluedCount > 0
        ? 'unvalued'
        : bucket.unvaluedCount > 0 || bucket.partialCount > 0
          ? 'partial'
          : bucket.staleCount > 0
            ? 'stale'
            : 'complete';
    result.set(month, {
      displayCurrency: data.displayCurrency,
      amount: status === 'unvalued' ? null : sumWireDecimals(bucket.amounts),
      status,
      missingCurrencies: [...bucket.missing],
      staleCurrencies: [...bucket.stale],
      nativeBreakdown: [],
      oldestQuoteDate: null,
    });
  }
  return result;
}

export function buildRunwaySeries(
  data: Pick<
    ActivityAnalyticsDto,
    'asOfDate' | 'displayCurrency' | 'year' | 'dailyCalendar' | 'upcomingCommitments'
  >,
  filterDateFrom: string | null,
) {
  const future = data.upcomingCommitments;
  if (!future.length) return { rows: [] as RunwayRow[], boundary: -1, ceiling: 100 };
  const asOfMonth = data.asOfDate.slice(0, 7);
  const firstFuture = future[0]!.month;
  const minMonth = filterDateFrom ? filterDateFrom.slice(0, 7) : null;
  const byMonth = aggregateCalendarExpensesByMonth(data, filterDateFrom);
  const pastMonths = [...byMonth.keys()]
    .filter(
      (month) => month <= asOfMonth && month < firstFuture && (!minMonth || month >= minMonth),
    )
    .sort()
    .slice(-3);
  const rows: RunwayRow[] = pastMonths.map((month, idx) => {
    const total = byMonth.get(month)!;
    const value = plotValue(total);
    return {
      month,
      kind: 'actual',
      actual: value,
      forecast: idx === pastMonths.length - 1 ? value : null,
      installment: null,
      recurring: null,
      other: null,
      detailText: t('Expenses') + ' ' + money(total),
    };
  });
  const boundary = pastMonths.length > 0 ? pastMonths.length - 1 : 0;
  for (const point of future) {
    const sameMonthActual = point.month === asOfMonth ? byMonth.get(point.month) : undefined;
    const detailParts = [
      ...(sameMonthActual ? [t('Expenses') + ' ' + money(sameMonthActual)] : []),
      t('Installment') + ' ' + money(point.installment),
      t('Recurring') + ' ' + money(point.recurring),
      t('Other') + ' ' + money(point.other),
      t('Total') + ' ' + money(point.total),
    ];
    rows.push({
      month: point.month,
      kind: 'future',
      actual: sameMonthActual ? plotValue(sameMonthActual) : null,
      forecast: plotValue(point.total),
      installment: plotValue(point.installment),
      recurring: plotValue(point.recurring),
      other: plotValue(point.other),
      detailText: detailParts.join('   ·   '),
    });
  }
  const ceiling = Math.max(1, ...rows.map((r) => Math.max(r.actual ?? 0, r.forecast ?? 0)));
  return { rows, boundary, ceiling };
}

function Upcoming(props: Report) {
  const runway = computed(() => buildRunwaySeries(props.data, ledger.filter.dateFrom));
  const hovered = signal<number | null>(null);
  const chosen = signal<string | undefined>(undefined);
  const selected = computed(() => {
    const list = runway().rows;
    const index = list.findIndex((item) => item.month === chosen());
    return index === -1 ? list.length - 1 : index;
  });
  const current = () =>
    Math.max(0, Math.min(hovered() ?? selected(), Math.max(0, runway().rows.length - 1)));
  const currentRow = () => runway().rows[current()];
  const tickLabel = computed(() => monthTicks(runway().rows));
  const width = signal(0);
  const openMonth = (row?: RunwayRow) => {
    if (!row) return;
    if (row.kind === 'future') void ledger.drillToFutureMonth(row.month);
    else toggleMonth(row.month);
  };

  return (
    <ChartFrame
      title={t('Upcoming Commitments Runway')}
      subtitle={t(
        'Scheduled after {0} · {1}M horizon',
        props.data.asOfDate,
        ledger.analyticsUpcomingMonths,
      )}
      controls={
        <Choices
          id="upcoming-months"
          label={t('Upcoming runway horizon')}
          value={ledger.analyticsUpcomingMonths}
          options={
            [
              [6, t('{0}M', 6)],
              [12, t('{0}M', 12)],
            ] as const
          }
          onChange={(count) => ledger.setAnalyticsUpcomingMonths(count)}
        />
      }
    >
      <If
        when={runway().rows.length}
        else={<Empty text={t('No upcoming commitments in this period.')} />}
      >
        <View class="gap-2.5">
          <View class="flex-row items-center flex-wrap gap-3">
            <Key line color={colors().ink} label={t('Expenses')} />
            <Key line dashed color={colors().accent} label={t('Scheduled Outflow')} />
            <Key color={colors().accent} label={t('Installment')} />
            <Key color={gold} label={t('Recurring')} />
            <Key color={coral} label={t('Other')} />
          </View>
          <View
            class="mt-2 mb-5 ml-[50px] mr-[22px]"
            testID="upcoming-plot"
            onLayout={({ bounds }) => width.set(bounds.size.width)}
            onPress={({ position, clickCount }) => {
              const rows = runway().rows;
              const index =
                clickCount && width() > 0
                  ? Math.floor((position.x / width()) * rows.length)
                  : current();
              openMonth(rows[index]);
            }}
          >
            <Plot
              data={runway().rows}
              accessibilityLabel={t('Upcoming scheduled commitments runway')}
              accessibilityValue={{
                text: (currentRow()?.month ?? '') + ' · ' + (currentRow()?.detailText ?? ''),
              }}
              xScale={{
                type: 'band',
                paddingInner: 0.3,
                paddingOuter: 0.15,
                groupPadding: 0.1,
                maxBandWidth: 58,
              }}
              motion={motion}
              appearGeneration="upcoming"
              crossLineClass="bg-hover/50 w-full h-full"
              dotClass="size-2 rounded-[1px] border border-ink bg-paper"
              onHoverChange={({ index }) => hovered.set(index)}
              class="focus-visible:outline-2 focus-visible:outline-accent"
              style={{ height: compact() ? 165 : 205 }}
            >
              <Grid ticks={4} class="stroke-line" />
              <Grid y={[0]} class="stroke-strong" />
              <If when={runway().boundary >= 0}>
                <Grid
                  x={[runway().boundary]}
                  class="stroke-strong"
                  style={{ strokeDasharray: '4 3' }}
                />
                <PlotLabel
                  texts={[
                    {
                      text: props.data.asOfDate,
                      x: runway().boundary,
                      y: runway().ceiling,
                      align: 'center',
                      class: 'text-[10px] font-bold uppercase text-muted bg-paper px-1',
                    },
                  ]}
                />
              </If>
              <Bar
                value="installment"
                stack="commitments"
                style={{ fill: colors().accent }}
                inactiveOpacity={0.6}
                cornerRadii={0}
              />
              <Bar
                value="recurring"
                stack="commitments"
                style={{ fill: gold }}
                inactiveOpacity={0.6}
                cornerRadii={0}
              />
              <Bar
                value="other"
                stack="commitments"
                style={{ fill: coral }}
                inactiveOpacity={0.6}
                cornerRadii={0}
              />
              <Line
                y="actual"
                curve="linear"
                dot
                dotStyle={{ width: 5, height: 5, borderRadius: 0, backgroundColor: colors().ink }}
                style={{ stroke: colors().ink, strokeWidth: 2 }}
              />
              <Line
                y="forecast"
                curve="linear"
                dot
                dotStyle={{
                  width: 5,
                  height: 5,
                  borderRadius: 0,
                  backgroundColor: colors().accent,
                }}
                style={{ stroke: colors().accent, strokeWidth: 2, strokeDasharray: '5 3' }}
              />
              <PlotAxis
                placement="left"
                ticks={4}
                format={amountTick()}
                labelClass={axisLabel + ' w-[50px] pr-2 text-right'}
              />
              <PlotAxis
                tickValues={ticks(runway().rows.length, width())}
                format={tickLabel()}
                labelClass={axisLabel + ' pt-2'}
              />
            </Plot>
          </View>
          <View class="flex-row flex-wrap gap-2 items-center justify-between border-t border-dashed border-line pt-2">
            <View class="flex-row items-center">
              <Arrow
                prev
                label={t('Previous period')}
                testID="upcoming-prev"
                disabled={current() <= 0}
                onPress={() => chosen.set(runway().rows[current() - 1]?.month)}
              />
              <View
                role="button"
                class="flex-row items-center gap-1 rounded-[2px] hover:bg-selected px-1.5 py-1"
                accessibilityLabel={t('Filter journal to {0}', currentRow()?.month ?? '')}
                testID="upcoming-open"
                onPress={() => openMonth(currentRow())}
              >
                <Text class="text-accent text-[13px] font-bold tabular-nums">
                  {formatShortMonth(currentRow()?.month ?? '')}
                </Text>
                <Icon name="arrow-up-right" size={13} color={colors().accent} />
              </View>
              <Arrow
                label={t('Next period')}
                testID="upcoming-next"
                disabled={current() >= runway().rows.length - 1}
                onPress={() => chosen.set(runway().rows[current() + 1]?.month)}
              />
            </View>
            <Text
              class="text-[13px] tabular-nums text-ink font-medium max-w-full"
              testID="upcoming-detail"
            >
              {currentRow()?.detailText ?? ''}
            </Text>
          </View>
        </View>
      </If>
    </ChartFrame>
  );
}

export function Activity(props: Report) {
  return (
    <>
      <CalendarPanel data={props.data} />
      <Dimensions data={props.data} />
      <Upcoming data={props.data} />
    </>
  );
}
