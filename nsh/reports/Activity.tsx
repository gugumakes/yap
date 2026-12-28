import { token, computed, linkedSignal, signal, Text, View } from 'nsh';
import { Block, Row, Body, Caption, ConditionalText, Figure, FinePrint } from '../primitives';
import { Area, Cell, Grid, Line, Plot, PlotAxis } from 'nsh/base/plot';
import type * as api from '../api/types';
import { amountTick } from '../axes';
import { formatValuedFull as money } from '../../src/lib/charts/format';
import { formatIsoWeekday, monthName } from '../../src/lib/date';
import { sumWireDecimals } from '../../src/lib/decimal';
import { choices, ledger, t } from '../store';
import { Swatch, ToolButton, compact, Empty, Icon } from '../ui';
import { calendar, plotValue } from './model';
import {
  ReportLabel,
  Arrow,
  axisLabel,
  ChartFrame,
  Choices,
  MonthChart,
  toggleMonth,
  trend,
  Valuation,
} from './parts';

type Report = { data: api.ActivityAnalyticsDto };
type Calendar = ReturnType<typeof calendar>;
const weekdays = Array.from({ length: 7 }, (_, i) => String(i));
const levels = ['future', 'empty', 'income', 'unvalued', '1', '2', '3', '4'];

/** Paper -> warm ochre -> deep ink for spending intensity, emerald for income-only days. */
export const heatmapPalette = computed(() => [
  token('heat-future'),
  token('heat-empty'),
  token('positive'),
  token('negative'),
  token('heat-1'),
  token('heat-2'),
  token('heat-3'),
  token('heat-4'),
]);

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
        colorScale={{ type: 'ordinal', domain: levels, range: heatmapPalette() }}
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
          hoverCellStyle={{ outlineWidth: 1.5, outlineColor: token('accent'), borderRadius: 0 }}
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
        <Row class="gap-1">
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
        </Row>
      }
    >
      <Row class="flex-wrap gap-2 justify-between">
        <FinePrint>{t('{0} active days', active().length)}</FinePrint>
        <Row class="gap-1" testID="activity-heatmap-legend">
          <View class="size-[9px] rounded-[1px] border border-positive bg-positive" />
          <Caption class="mr-3">{t('Income only')}</Caption>
          <Caption>{t('Less')}</Caption>
          <View
            class="size-[9px] rounded-[1px] border border-line"
            style={{ backgroundColor: heatmapPalette()[1] }}
          />
          <Each of={heatmapPalette().slice(-4)}>
            {(color) => (
              <View
                class="size-[9px] rounded-[1px] border border-line"
                style={{ backgroundColor: color() }}
              />
            )}
          </Each>
          <Caption>{t('More')}</Caption>
        </Row>
      </Row>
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
      <Row class="gap-2 flex-wrap justify-between border-t border-dashed border-line pt-2">
        <Row when={active().length}>
          <Arrow
            prev
            label={t('Previous active day')}
            testID="activity-day-prev"
            disabled={previous() == null}
            onPress={() => cursor.set(previous()!)}
          />
          <ToolButton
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
        </Row>
        <Text class="text-[13px] tabular-nums text-ink max-w-full">{label()}</Text>
      </Row>
    </ChartFrame>
  );
}

function Project(props: { detail: api.ProjectDetailSeriesDto }) {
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
      <Row class="flex-wrap gap-2">
        <Body class="font-bold grow">{detail().project}</Body>
        <FinePrint class="tabular-nums">
          {[detail().startDate, detail().endDate].filter(Boolean).join(' → ')}
        </FinePrint>
        <ToolButton
          label={t('Transactions')}
          icon="arrow-up-right"
          testID="activity-project-open"
          onPress={() => ledger.drillToTransactions({ project: detail().project })}
        />
      </Row>
      <If when={point()}>
        {(p) => (
          <>
            <Row class="flex-wrap justify-between gap-1">
              <ReportLabel>{t('Cumulative Net Spend Curve')}</ReportLabel>
              <Text class="tabular-nums text-[12px] text-ink max-w-full">
                {p().date} · {p().total} · {t('Daily Spend')} {p().daily}
              </Text>
            </Row>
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
          <Row
            role="button"
            class="gap-2 py-1 px-1 rounded-[1.5px] hover:bg-hover/60"
            onPress={() =>
              ledger.drillToTransactions({
                project: detail().project,
                accountPrefix: category().account,
              })
            }
          >
            <Swatch fixed color={token('warning')} />
            <Body class="flex-1">{category().label}</Body>
            <Figure class="font-semibold">{money(category().total)}</Figure>
            <Icon name="arrow-up-right" size={14} tone="accent" />
          </Row>
        )}
      </Each>
    </View>
  );
}

function Dimensions(props: Report) {
  const data = () => props.data;
  const project = () => data().dimension === 'project';
  const expanded = (item: api.DimensionBreakdownItemDto) =>
    project() && item.key === ledger.analyticsSelectedProject;
  const max = computed(() =>
    data().dimensionItems.reduce(
      (high, item) =>
        Math.max(high, plotValue(item.grossExpenses) ?? 0, plotValue(item.netExpenses) ?? 0),
      1,
    ),
  );
  function activate(item: api.DimensionBreakdownItemDto) {
    if (project()) void ledger.setAnalyticsSelectedProject(expanded(item) ? null : item.key);
    else void ledger.drillToTransactions({ [data().dimension]: item.key });
  }
  function label(item: api.DimensionBreakdownItemDto) {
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
          options={choices({ project: 'Projects', tag: 'Tags', payee: 'Payees' })}
          value={data().dimension}
          onChange={(key) => ledger.setAnalyticsActivityDimension(key)}
        />
      }
    >
      <Empty
        when={!data().dimensionItems.length}
        text={t('No {0} activity recorded in this scope.', t(data().dimension))}
      />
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
                  <Row class="gap-2">
                    <Body class="flex-1 font-bold">{label(item())}</Body>
                    <Figure class="font-bold">{money(item().netExpenses)}</Figure>
                    <Icon
                      name={
                        project()
                          ? expanded(item())
                            ? 'chevron-down'
                            : 'chevron-right'
                          : 'arrow-up-right'
                      }
                      size={14}
                      tone="accent"
                    />
                  </Row>
                  <View class="h-[9px] bg-slip border border-line/80 overflow-hidden">
                    <Block
                      when={gross() > net()}
                      class="absolute left-0 top-0 bottom-0 bg-selected border-r border-accent"
                      style={{ width: (100 * gross() + '%') as `${number}%` }}
                    />
                    <View
                      class="h-full bg-ink"
                      style={{ width: (100 * net() + '%') as `${number}%` }}
                    />
                  </View>
                  <Row class="flex-wrap gap-2">
                    <Caption class="tabular-nums grow">
                      {t('{0} transactions', item().txCount)}
                      {item().status ? ' · ' + t(item().status!) : ''}
                    </Caption>
                    <ConditionalText
                      when={gross() > net()}
                      class="tabular-nums text-accent text-xs font-bold"
                    >
                      {t('Gross {0}', money(item().grossExpenses))}
                    </ConditionalText>
                    <ConditionalText
                      when={(plotValue(item().income) ?? 0) > 0}
                      class="tabular-nums text-positive text-xs"
                    >
                      {t('Income')} {money(item().income)}
                    </ConditionalText>
                    <Valuation total={item().netExpenses} />
                  </Row>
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

type RunwayData = Pick<
  api.ActivityAnalyticsDto,
  'asOfDate' | 'displayCurrency' | 'year' | 'dailyCalendar' | 'upcomingCommitments'
>;

// Use only this report. Other tabs may have been read with a different filter.
// Keep months with no valued days, so the chart shows a gap instead of zero.
function monthlyExpenses(data: RunwayData, from: string | null) {
  const months = new Map<string, api.ValuedTotalDto[]>();
  if (data.year !== Number(data.asOfDate.slice(0, 4))) return months;
  for (const { date, expenses } of data.dailyCalendar) {
    if (date > data.asOfDate || (from && date < from)) continue;
    const month = date.slice(0, 7);
    const days = months.get(month);
    if (days) days.push(expenses);
    else months.set(month, [expenses]);
  }
  return months;
}

export function buildRunwaySeries(data: RunwayData, filterDateFrom: string | null) {
  const future = data.upcomingCommitments;
  const byMonth = monthlyExpenses(data, filterDateFrom);
  const past = [...byMonth.keys()]
    .filter((month) => future.length && month < future[0]!.month)
    .sort()
    .slice(-3);
  const boundary = Math.max(0, past.length - 1);

  function actual(month: string) {
    const days = byMonth.get(month);
    if (!days) return { value: null, detail: '' };
    const amounts = days.flatMap((d) =>
      d.status === 'unvalued' || d.amount === null ? [] : [d.amount],
    );
    const partial = amounts.length < days.length || days.some((d) => d.status === 'partial');
    const stale = days.some((d) => d.status === 'stale');
    const total: Pick<api.ValuedTotalDto, 'amount' | 'status' | 'displayCurrency'> = {
      displayCurrency: data.displayCurrency,
      amount: amounts.length ? sumWireDecimals(amounts) : null,
      status: !amounts.length ? 'unvalued' : partial ? 'partial' : stale ? 'stale' : 'complete',
    };
    return { value: plotValue(total), detail: t('Expenses') + ' ' + money(total) };
  }

  const rows = [...past, ...future].map((point, index) => {
    const projected = typeof point !== 'string';
    const month = projected ? point.month : point;
    const spent = !projected || month === data.asOfDate.slice(0, 7) ? actual(month) : null;
    const value = spent?.value ?? null;
    const detail = spent?.detail ? [spent.detail] : [];
    if (projected) {
      detail.push(
        t('Installment') + ' ' + money(point.installment),
        t('Recurring') + ' ' + money(point.recurring),
        t('Other') + ' ' + money(point.other),
        t('Total') + ' ' + money(point.total),
      );
    }
    return {
      month,
      kind: projected ? ('future' as const) : ('actual' as const),
      actual: value,
      forecast: projected ? plotValue(point.total) : index === boundary ? value : null,
      installment: projected ? plotValue(point.installment) : null,
      recurring: projected ? plotValue(point.recurring) : null,
      other: projected ? plotValue(point.other) : null,
      detailText: detail.join('   ·   '),
    };
  });
  if (!rows.length) return { rows, boundary: -1, ceiling: 100 };
  const ceiling = Math.max(1, ...rows.map((r) => Math.max(r.actual ?? 0, r.forecast ?? 0)));
  return { rows, boundary, ceiling };
}

function Upcoming(props: Report) {
  function commitment(key: string, label: string, color: string) {
    return { key, label, color, stack: 'commitments' };
  }
  const runway = computed(() => buildRunwaySeries(props.data, ledger.filter.dateFrom));
  function openMonth(month: string, index: number) {
    const row = runway().rows[index];
    if (!row) return;
    if (row.kind === 'future') void ledger.drillToFutureMonth(month);
    else toggleMonth(month);
  }

  return (
    <ChartFrame
      empty={!runway().rows.length && t('No upcoming commitments in this period.')}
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
          options={[
            [6, t('{0}M', 6)],
            [12, t('{0}M', 12)],
          ]}
          onChange={(count) => ledger.setAnalyticsUpcomingMonths(count)}
        />
      }
    >
      <MonthChart
        id="upcoming"
        title={t('Upcoming scheduled commitments runway')}
        rows={runway().rows}
        boundary={{ x: runway().boundary, y: runway().ceiling, label: props.data.asOfDate }}
        series={[
          trend('actual', 'Expenses', 'ink', { dots: true }),
          trend('forecast', 'Scheduled Outflow', 'accent', { dots: true, dashed: true }),
          commitment('installment', t('Installment'), token('accent')),
          commitment('recurring', t('Recurring'), token('series-expenses')),
          commitment('other', t('Other'), token('series-other')),
        ]}
        detail={(i) => runway().rows[i]?.detailText ?? ''}
        onSelect={openMonth}
      />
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
