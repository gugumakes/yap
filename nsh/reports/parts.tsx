import { computed, signal, Text, View, type ViewRef } from 'nsh';
import { Area, Bar, Grid, Line, Plot, PlotAxis } from 'nsh/base/plot';
import type { ValuedTotalDto } from '../api/types';
import { amountTick, monthTicks } from '../axes';
import { valuationStampInfo } from '../lib/charts/format';
import { formatShortMonth, monthDateRange } from '../lib/date';
import { ledger, t } from '../store';
import { colors, compact, contentWidth, Icon } from '../ui';
import { ticks } from './model';

export function Choices<K extends string | number>(props: {
  id: string;
  label: string;
  value: K | null;
  options: readonly (readonly [K, string])[];
  onChange: (value: K) => void;
  tabs?: boolean;
}) {
  const refs = new Map<K, ViewRef>();
  function move(from: number, key: string) {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
    const length = props.options.length;
    const next = props.options[(from + (key === 'ArrowLeft' ? -1 : 1) + length) % length]![0];
    props.onChange(next);
    refs.get(next)?.focus();
  }

  return (
    <View
      role={props.tabs ? 'tablist' : 'group'}
      accessibilityLabel={props.label}
      class={
        props.tabs
          ? contentWidth() < 350
            ? 'flex-row flex-wrap gap-1 border-b border-line'
            : 'flex-row flex-wrap gap-3 border-b border-line'
          : 'flex-row flex-wrap items-center bg-subtle rounded-[3px] p-[3px] gap-px'
      }
    >
      <Each of={props.options} key={(option) => option[0]}>
        {(item, index) => {
          const active = () => item()[0] === props.value;
          return (
            <View
              ref={(ref) => {
                refs.set(item()[0], ref);
              }}
              testID={props.id + '-' + item()[0]}
              role={props.tabs ? 'tab' : 'button'}
              accessibilityState={props.tabs ? { selected: active() } : { pressed: active() }}
              captureKeys={['ArrowLeft', 'ArrowRight']}
              onKeyDown={(event) => move(index(), event.key)}
              onPress={() => props.onChange(item()[0])}
              class="items-center justify-center focus-visible:outline-2 focus-visible:outline-accent"
              classList={{
                'px-1 py-2.5 border-b-2': !!props.tabs,
                'border-accent': !!props.tabs && active(),
                'border-transparent hover:border-line': !!props.tabs && !active(),
                'rounded-md h-[27px]': !props.tabs,
                'px-2.5': !props.tabs && contentWidth() >= 350,
                'px-1.5': !props.tabs && contentWidth() < 350,
                'bg-paper': !props.tabs && active(),
                'hover:bg-paper/60': !props.tabs && !active(),
              }}
            >
              <Text
                class={active() ? 'font-semibold text-accent' : 'font-medium text-muted'}
                style={{ fontSize: props.tabs && !compact() ? 15 : 13 }}
              >
                {item()[1]}
              </Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export function Arrow(props: {
  prev?: boolean;
  disabled?: boolean;
  onPress: () => void;
  label: string;
  testID?: string;
}) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class="size-7 rounded-[3px] items-center justify-center hover:bg-subtle disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-accent"
      testID={props.testID}
    >
      <Icon name={props.prev ? 'chevron-left' : 'chevron-right'} size={15} color={colors().muted} />
    </View>
  );
}

export function Metrics(props: {
  items: { label: string; value: string; color?: string; note?: string }[];
}) {
  return (
    <View class="flex-row flex-wrap bg-paper border border-line rounded-[3px] py-1">
      <Each of={props.items} key="index">
        {(item, index) => (
          <View
            class="min-w-0 py-3 gap-1"
            style={{ width: compact() ? '50%' : '25%', paddingHorizontal: compact() ? 12 : 18 }}
          >
            <If when={index() % (compact() ? 2 : 4) !== 0}>
              <View class="absolute left-0 top-3 bottom-3 w-px bg-line" />
            </If>
            <Text class="text-[12px] font-medium text-muted">{item().label}</Text>
            <Text
              class="font-semibold tabular-nums"
              style={{
                color: item().color ?? colors().ink,
                fontSize: compact() || item().value.length > 13 ? 17 : 22,
              }}
            >
              {item().value}
            </Text>
            <If when={item().note}>
              <Text class="text-xs text-muted tabular-nums">{item().note}</Text>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

export function Valuation(props: { total: ValuedTotalDto }) {
  const info = computed(() =>
    valuationStampInfo(
      props.total.status,
      props.total.missingCurrencies,
      props.total.staleCurrencies,
    ),
  );
  return (
    <If when={info()}>
      {(stamp) => (
        <Text role="status" class="text-xs font-medium" style={{ color: colors()[stamp().tone] }}>
          {stamp().detail ?? stamp().label}
        </Text>
      )}
    </If>
  );
}

export function toggleMonth(month: string) {
  const { from, to } = monthDateRange(month);
  const selected = ledger.filter.dateFrom === from && ledger.filter.dateTo === to;
  void ledger.setFilter({
    dateFrom: selected ? null : from,
    dateTo: selected ? ledger.defaultDateTo : to,
  });
}

export function Range(props: { report: 'cashflow' | 'networth' }) {
  const cashflow = () => props.report === 'cashflow';
  return (
    <If when={!ledger.filter.dateFrom}>
      <Choices
        id={props.report + '-range'}
        label={cashflow() ? t('Cashflow window') : t('Net worth range')}
        options={
          [
            [6, t('6M')],
            [12, t('1Y')],
            [36, t('3Y')],
            [60, t('ALL')],
          ] as const
        }
        value={cashflow() ? ledger.analyticsCashflowMonths : ledger.analyticsNetWorthMonths}
        onChange={(months) =>
          cashflow()
            ? ledger.setAnalyticsCashflowMonths(months)
            : ledger.setAnalyticsNetWorthMonths(months)
        }
      />
    </If>
  );
}

export const gold = '#D69742';
export const coral = '#D87358';
export const palette = () => [
  colors().accent,
  gold,
  '#6894AA',
  coral,
  '#6DAC9A',
  '#8D80B8',
  '#AF936D',
  '#7D9A51',
];

export function Key(props: { color: string; label: string; line?: boolean }) {
  return (
    <View class="flex-row gap-1.5 items-center">
      <View
        class="rounded-sm"
        style={{
          width: props.line ? 15 : 10,
          height: props.line ? 3 : 10,
          backgroundColor: props.color,
        }}
      />
      <Text class="text-[12px] font-medium text-muted">{props.label}</Text>
    </View>
  );
}

export const hoverMotion = {
  enter: { duration: 90 },
  exit: { duration: 120 },
} as const;
export const motion = {
  ...hoverMotion,
  appear: { duration: 340, easing: 'easeOut' },
} as const;
export const axisLabel = 'text-muted text-[11px] tabular-nums';
export type Series = { key: string; color: string; label: string; stack?: string };
export type ChartRow = { month: string; [key: string]: string | number | null };

/** A native plot handles hover, keyboard exploration and the two scales. The stepper
 * keeps every precise value and its drill-down available on touch screens too. */
export function MonthChart(props: {
  id: string;
  title: string;
  rows: ChartRow[];
  bars: Series[];
  line?: Series;
  percent?: boolean;
  areas?: boolean;
  detail: (index: number) => string;
  onSelect: (month: string) => void;
  onInspect?: (index: number) => void;
}) {
  const hovered = signal<number | null>(null);
  // Preserve the inspected month when a grouping change replaces the report.
  const chosen = signal<string | undefined>(undefined);
  const selected = computed(() => {
    const index = props.rows.findIndex((item) => item.month === chosen());
    return index === -1 ? props.rows.length - 1 : index;
  });
  const current = () => Math.max(0, Math.min(hovered() ?? selected(), props.rows.length - 1));
  const month = () => props.rows[current()]?.month;
  const tickLabel = computed(() => monthTicks(props.rows));
  const width = signal(0);
  const percent = () => !!props.line && !!props.percent;
  const right = () => (percent() ? 46 : 22);
  const areas = () => props.areas && props.rows.length > 1;
  const select = (index: number) => {
    chosen.set(props.rows[index]?.month);
    props.onInspect?.(index);
  };

  return (
    <View class="gap-3">
      <View class="flex-row items-center flex-wrap gap-3">
        <Each of={props.areas ? [] : props.bars} key={(bar) => bar.key}>
          {(bar) => <Key color={bar().color} label={bar().label} />}
        </Each>
        <If when={props.line}>
          {(line) => <Key line color={line().color} label={line().label} />}
        </If>
      </View>
      <View
        class="mt-3 mb-6 ml-[50px]"
        style={{ marginRight: right() }}
        testID={props.id + '-plot'}
        onLayout={({ bounds }) => width.set(bounds.size.width)}
        onPress={({ position, clickCount }) => {
          const ratio = position.x / width();
          const index =
            clickCount && width() > 0
              ? areas()
                ? Math.round(ratio * (props.rows.length - 1))
                : Math.floor(ratio * props.rows.length)
              : current();
          const point = props.rows[index];
          if (point) props.onSelect(point.month);
        }}
      >
        <Plot
          data={props.rows}
          accessibilityLabel={props.title}
          accessibilityValue={{ text: month() + ' · ' + props.detail(current()) }}
          xScale={
            areas()
              ? { type: 'point' }
              : {
                  type: 'band',
                  paddingInner: 0.3,
                  paddingOuter: 0.15,
                  groupPadding: 0.1,
                  maxBandWidth: 58,
                }
          }
          motion={motion}
          appearGeneration={props.id}
          crossLineClass={areas() ? 'bg-ink/40 w-px h-full' : 'bg-accent/5 w-full h-full'}
          dotClass="size-2.5 rounded-full border-2 border-paper bg-ink"
          onHoverChange={({ index }) => {
            hovered.set(index);
            props.onInspect?.(current());
          }}
          class="focus-visible:outline-2 focus-visible:outline-accent"
          style={{ height: compact() ? 165 : 205 }}
        >
          <Grid ticks={4} class="stroke-line" />
          <Each of={props.bars} key={(bar) => bar.key}>
            {(bar) => (
              <If
                when={areas()}
                else={
                  <Bar
                    value={bar().key}
                    stack={bar().stack}
                    style={{ fill: bar().color }}
                    inactiveOpacity={0.6}
                    cornerRadii={bar().stack ? 0 : { topLeft: 4, topRight: 4 }}
                  />
                }
              >
                <Area
                  y0={bar().key + 'Base'}
                  y1={bar().key}
                  curve="linear"
                  style={{ fill: bar().color }}
                  hoverDotClass="opacity-0"
                />
              </If>
            )}
          </Each>
          <Grid y={[0]} class="stroke-muted/50" />
          <If when={props.line}>
            {(line) => (
              <Line
                y={line().key}
                curve="linear"
                scale={percent() ? 'y2' : 'y'}
                dot={props.rows.length <= 12}
                dotStyle={{ width: 5, height: 5, borderRadius: 3, backgroundColor: line().color }}
                style={{ stroke: line().color, strokeWidth: 2.2 }}
              />
            )}
          </If>
          <PlotAxis
            placement="left"
            ticks={4}
            format={amountTick()}
            labelClass={axisLabel + ' w-[50px] pr-2 text-right'}
          />
          <If when={percent()}>
            <PlotAxis
              placement="right"
              scale="y2"
              ticks={4}
              format={(v) => Math.round(v) + '%'}
              labelClass={axisLabel + ' pl-2'}
            />
          </If>
          <PlotAxis
            tickValues={ticks(props.rows.length, width())}
            format={tickLabel()}
            labelClass={axisLabel + ' pt-2'}
          />
        </Plot>
      </View>
      <View class="flex-row flex-wrap gap-2 items-center justify-between border-t border-line pt-2">
        <View class="flex-row items-center">
          <Arrow
            prev
            label={t('Previous period')}
            testID={props.id + '-prev'}
            disabled={current() <= 0}
            onPress={() => select(current() - 1)}
          />
          <View
            role="button"
            class="flex-row items-center gap-1 rounded-md hover:bg-selected px-1 py-1.5"
            accessibilityLabel={t('Filter journal to {0}', month())}
            testID={props.id + '-open'}
            onPress={() => props.onSelect(month()!)}
          >
            <Text class="text-accent text-[13px] font-semibold tabular-nums">
              {formatShortMonth(month() ?? '')}
            </Text>
            <Icon name="arrow-up-right" size={13} color={colors().accent} />
          </View>
          <Arrow
            label={t('Next period')}
            testID={props.id + '-next'}
            disabled={current() >= props.rows.length - 1}
            onPress={() => select(current() + 1)}
          />
        </View>
        <Text
          class="text-[13px] tabular-nums text-ink font-medium max-w-full"
          testID={props.id + '-detail'}
        >
          {props.detail(current())}
        </Text>
      </View>
    </View>
  );
}
