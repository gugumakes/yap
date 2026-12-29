import { token, computed, signal, Text, View, type JSX, type ViewRef } from 'nsh';
import { Block, Row, ConditionalText, FinePrint } from '../primitives';
import { Area, Bar, Grid, Line, Plot, PlotAxis, PlotLabel } from 'nsh/base/plot';
import type { AccountRootType, ValuedTotalDto } from '../api/types';
import { amountTick, monthTicks } from '../axes';
import { valuationStampInfo } from '../lib/charts/format';
import { formatShortMonth, monthDateRange } from '../lib/date';
import { ledger, t } from '../store';
import type { Label } from '../i18n';
import type { ColorToken } from '../icons';
import { rootColor, compact, contentWidth, Empty, Icon } from '../ui';
import { ticks } from './model';

const description = 'text-[12px] text-secondary shrink truncate line-clamp-1';
const leaders = {
  account: ['text-[12px] text-muted', description],
  flow: [description, 'text-[12px] font-bold text-ink tabular-nums shrink-0'],
  currency: ['text-[11px] font-bold text-muted', 'text-[11px] text-secondary tabular-nums'],
  exposure: ['text-[12px] text-muted tabular-nums', 'text-[12px] text-secondary tabular-nums'],
} as const;

export function DottedRow(props: { kind: keyof typeof leaders; label: string; value: string }) {
  return (
    <View class="flex-row items-baseline gap-1.5">
      <Text class={leaders[props.kind][0]}>{props.label}</Text>
      <View class="flex-1 min-w-[8px] border-b border-line border-dotted" />
      <Text class={leaders[props.kind][1]}>{props.value}</Text>
    </View>
  );
}

const gaugeCells = Array.from({ length: 20 }, (_, i) => i);
const denseCells = gaugeCells.slice(0, 10);

export function Gauge(props: { filled: number; dense?: boolean; below?: boolean }) {
  return (
    <View
      class="flex-row gap-[2px]"
      classList={{ 'absolute bottom-[3px] left-0 right-0': props.below, 'flex-1': !props.below }}
    >
      <Each of={props.dense ? denseCells : gaugeCells}>
        {(cell) => (
          <View
            class={props.dense ? 'flex-1 h-[6px]' : 'flex-1 h-[9px]'}
            classList={{
              'bg-ink': cell() < props.filled,
              'group-hover:bg-warning': !props.dense && cell() < props.filled,
              'border border-line/80 bg-slip': cell() >= props.filled,
            }}
          />
        )}
      </Each>
    </View>
  );
}

export function ReportLabel(props: {
  children: JSX.Element;
  role?: 'status';
  tone?: 'warning' | 'negative' | 'accent';
  fixed?: boolean;
  tabular?: boolean;
}) {
  return (
    <Text
      role={props.role}
      class="text-[11px] font-bold uppercase tracking-[0.66px]"
      classList={{ 'shrink-0': !!props.fixed, 'tabular-nums': !!props.tabular }}
      style={{ color: token(props.tone ?? 'muted') }}
    >
      {props.children}
    </Text>
  );
}

export function rootTitleColor(rootType: AccountRootType) {
  return rootType === 'equity' ? token('secondary') : rootColor(rootType);
}

export function Choices<K extends string | number>(props: {
  id: string;
  label: string;
  value: K | null;
  options: readonly (readonly [K, string])[];
  onChange: (value: K) => void;
  size?: 'small' | 'dense';
  tabs?: boolean;
  borderless?: boolean;
}) {
  const narrow = () => contentWidth() < 350;
  const sizing = () => {
    if (props.size === 'dense') return { height: 20, paddingHorizontal: 4.69 };
    if (props.size === 'small') return { height: 22, paddingHorizontal: 7.81 };
    return undefined;
  };
  const itemClass = (active: boolean, first: boolean) => {
    if (props.tabs) {
      return [
        'rounded-t-[3px] border items-center',
        narrow() ? 'px-1.5' : 'px-2.5',
        active
          ? '-mb-px h-8 border-line border-t-2 border-t-ink border-b-paper bg-paper'
          : 'h-7 border-transparent hover:border-line/75 hover:bg-hover/60',
      ].join(' ');
    }
    return [
      first ? '' : 'border-l border-line',
      props.size ? '' : narrow() ? 'items-center h-[26px] px-1.5' : 'items-center h-[26px] px-2',
      active ? 'bg-ink' : props.size ? 'hover:bg-subtle' : 'hover:bg-hover',
    ].join(' ');
  };
  const refs = new Map<K, ViewRef>();
  function move(from: number, key: string) {
    if (props.size || (key !== 'ArrowLeft' && key !== 'ArrowRight')) return;
    const length = props.options.length;
    const next = props.options[(from + (key === 'ArrowLeft' ? -1 : 1) + length) % length]![0];
    props.onChange(next);
    refs.get(next)?.focus();
  }

  return (
    <View
      role={props.tabs ? 'tablist' : 'group'}
      accessibilityLabel={props.label}
      class="flex-row"
      classList={{
        'flex-wrap': !props.size,
        'items-end': !!props.tabs,
        'gap-0.5': !!props.tabs && narrow(),
        'gap-1': !!props.tabs && !narrow(),
        'border-b border-line': !!props.tabs && !props.borderless,
        'overflow-hidden rounded-[1.5px] border border-line bg-slip': !props.tabs,
        'items-center': !props.tabs && !props.size,
      }}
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
              captureKeys={props.size ? undefined : ['ArrowLeft', 'ArrowRight']}
              onKeyDown={(event) => move(index(), event.key)}
              onPress={() => props.onChange(item()[0])}
              class={`justify-center focus-visible:outline-2 focus-visible:outline-accent ${itemClass(active(), index() === 0)}`}
              style={sizing()}
            >
              <Text
                class={
                  !active()
                    ? 'text-secondary'
                    : props.tabs
                      ? 'font-bold text-ink'
                      : 'font-bold text-slip'
                }
                style={{
                  fontSize: props.tabs ? (compact() ? 13 : 14) : props.size === 'small' ? 13 : 12,
                }}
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

export function ChartFrame(props: {
  title: string;
  subtitle?: string | null;
  bordered?: boolean;
  total?: ValuedTotalDto | null;
  controls?: JSX.Element;
  empty?: string | false;
  children?: JSX.Element;
}) {
  return (
    <View
      class={
        props.bordered === false
          ? 'py-3 gap-2.5'
          : 'border-t border-dashed border-line pt-4 pb-3 gap-2.5'
      }
    >
      <Row class="flex-wrap justify-between gap-2">
        <Row class="flex-wrap gap-2 min-w-0 shrink">
          <Text role="header" class="text-[12px] font-bold uppercase text-ink tracking-[0.72px]">
            {props.title}
          </Text>
          <FinePrint when={props.subtitle} class="tabular-nums">
            · {props.subtitle}
          </FinePrint>
          <If when={props.total}>{(total) => <Valuation total={total()} />}</If>
        </Row>
        <Row when={'controls' in props} class="flex-wrap gap-2.5">
          {props.controls}
        </Row>
      </Row>
      <If when={!props.empty} else={<Empty text={props.empty || ''} />}>
        {props.children}
      </If>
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
      class="size-7 rounded-[2px] items-center justify-center hover:bg-hover disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-accent"
      testID={props.testID}
    >
      <Icon name={props.prev ? 'chevron-left' : 'chevron-right'} size={15} tone="muted" />
    </View>
  );
}

export function metric(label: string, value: string, tone: ColorToken = 'ink', note?: string) {
  return { label, value, color: token(tone), note };
}

export function Metrics(props: { items: ReturnType<typeof metric>[] }) {
  return (
    <View class="gap-0">
      <View class="flex-row flex-wrap pb-3">
        <Each of={props.items} key="index">
          {(item, index) => (
            <View
              class="min-w-0 py-1.5 gap-1"
              style={{
                width: compact() ? '50%' : '25%',
                paddingLeft: index() % (compact() ? 2 : 4) === 0 ? 0 : compact() ? 10 : 14,
                paddingRight: compact() ? 10 : 14,
              }}
            >
              <Block
                when={index() % (compact() ? 2 : 4) !== 0}
                class="absolute left-0 top-1.5 bottom-1.5 w-px bg-line"
              />
              <Text class="text-[11px] font-bold uppercase text-muted tracking-[0.72px]">
                {item().label}
              </Text>
              <Text
                class="font-display tabular-nums"
                style={{
                  color: item().color,
                  fontSize: compact() || item().value.length > 13 ? 18 : 22,
                }}
              >
                {item().value}
              </Text>
              <ConditionalText when={item().note} class="text-[11px] text-muted tabular-nums">
                {item().note}
              </ConditionalText>
            </View>
          )}
        </Each>
      </View>
      <View class="h-[3px] border-t border-b border-line" />
    </View>
  );
}

export function valuation(total: ValuedTotalDto) {
  return valuationStampInfo(total.status, total.missingCurrencies, total.staleCurrencies);
}

export function Valuation(props: { total: ValuedTotalDto; plain?: true }) {
  const info = computed(() => valuation(props.total));
  if ('plain' in props)
    return (
      <ConditionalText when={info()} class="text-[12px]" style={{ color: token(info()!.tone) }}>
        {info()!.detail ?? info()!.label}
      </ConditionalText>
    );
  return (
    <If when={info()}>
      {(stamp) => (
        <View
          role="status"
          class="rounded-[1.5px] border border-dashed px-1.5 py-[1px] self-start"
          classList={{
            'border-negative/65 bg-negative-soft': stamp().tone === 'negative',
            'border-warning/65 bg-warning-soft': stamp().tone === 'warning',
          }}
        >
          <ReportLabel tone={stamp().tone} tabular>
            {stamp().detail ?? stamp().label}
          </ReportLabel>
        </View>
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

const monthLabels = { 6: '6M', 12: '1Y', 36: '3Y', 60: 'ALL' } as const;
export function monthOptions<K extends keyof typeof monthLabels>(...months: K[]) {
  const label = (n: keyof typeof monthLabels) => t(monthLabels[n]);
  return months.map((n) => [n, label(n)] as const);
}

export function Range(props: { report: 'cashflow' | 'networth' }) {
  const cashflow = () => props.report === 'cashflow';
  return (
    <If when={!ledger.filter.dateFrom}>
      <Choices
        id={props.report + '-range'}
        label={cashflow() ? t('Cashflow window') : t('Net worth range')}
        options={monthOptions(6, 12, 36, 60)}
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

export const palette = computed(() => [
  token('accent'),
  token('series-expenses'),
  token('series-savings'),
  token('series-other'),
  token('series-5'),
  token('series-6'),
  token('series-7'),
  token('series-8'),
]);

function Key(props: { item: Series }) {
  return (
    <Row class="gap-1.5">
      <If
        when={props.item.line && props.item.dashed}
        else={
          <View
            class="rounded-[1px]"
            style={{
              width: props.item.line ? 14 : 9,
              height: props.item.line ? 2 : 9,
              backgroundColor: props.item.color,
            }}
          />
        }
      >
        <View class="w-3.5 border-t-2 border-dashed" style={{ borderColor: props.item.color }} />
      </If>
      <FinePrint class="font-medium">{props.item.label}</FinePrint>
    </Row>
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
type TrendStyle = { dashed?: boolean; percent?: boolean; dots?: boolean };
export function trend(key: string, label: Label, tone: ColorToken, style?: TrendStyle) {
  return { key, label: t(label), color: token(tone), line: true as const, ...style };
}
type Series = { key: string; color: string; label: string } & (
  | ({ line: true } & TrendStyle)
  | { line?: false; stack?: string }
);
export type ChartRow = { month: string; [key: string]: string | number | null };

// Seed plots with the width inside Analytics' outer padding, border and paper
// margins. Native layout remains authoritative for resizing and scrollbars.
export function reportWidth() {
  return Math.min(contentWidth(), 1260) - (compact() ? 20 + 2 + 18 + 12 : 32 + 2 + 18 + 20);
}

/** A native plot handles hover, keyboard exploration and the two scales. The stepper
 * keeps every precise value and its drill-down available on touch screens too. */
export function MonthChart(props: {
  id: string;
  title: string;
  rows: ChartRow[];
  series: Series[];
  boundary?: { x: number; y: number; label: string };
  areas?: boolean;
  detail: (index: number) => string;
  onSelect: (month: string, index: number) => void;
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
  const lines = computed(() => props.series.filter((item) => item.line === true));
  const bars = computed(() => props.series.filter((item) => !item.line));
  const percent = () => lines().some((line) => line.percent);
  const right = () => (percent() ? 46 : 22);
  const width = signal(reportWidth() - 50 - right());
  const detail = computed(() => props.detail(current()));
  const areas = () => props.areas && props.rows.length > 1;
  const select = (index: number) => {
    chosen.set(props.rows[index]?.month);
    props.onInspect?.(index);
  };

  return (
    <View class="gap-2.5">
      <Row class="flex-wrap gap-3">
        <Each of={props.areas ? lines() : props.series} key={(series) => series.key}>
          {(item) => <Key item={item()} />}
        </Each>
      </Row>
      <View
        class="mt-2 mb-5 ml-[50px]"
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
          if (point) props.onSelect(point.month, index);
        }}
      >
        <Plot
          data={props.rows}
          accessibilityLabel={props.title}
          accessibilityValue={{ text: month() + ' · ' + detail() }}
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
          crossLineClass={areas() ? 'bg-ink/40 w-px h-full' : 'bg-hover/50 w-full h-full'}
          dotClass="size-2 rounded-[1px] border border-ink bg-paper"
          onHoverChange={({ index }) => {
            hovered.set(index);
            props.onInspect?.(current());
          }}
          class="focus-visible:outline-2 focus-visible:outline-accent"
          style={{ height: compact() ? 165 : 205 }}
        >
          <Grid ticks={4} class="stroke-line" />
          <If when={props.boundary}>
            {(mark) => (
              <>
                <Grid y={[0]} class="stroke-strong" />
                <Grid x={[mark().x]} class="stroke-strong" style={{ strokeDasharray: '4 3' }} />
                <PlotLabel
                  texts={[
                    {
                      text: mark().label,
                      x: mark().x,
                      y: mark().y,
                      align: 'center',
                      class: 'text-[10px] font-bold uppercase text-muted bg-paper px-1',
                    },
                  ]}
                />
              </>
            )}
          </If>
          <Each of={bars()} key={(bar) => bar.key}>
            {(bar) => (
              <If
                when={areas()}
                else={
                  <Bar
                    value={bar().key}
                    stack={bar().stack}
                    style={{ fill: bar().color }}
                    inactiveOpacity={0.6}
                    cornerRadii={0}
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
          <If when={!props.boundary}>
            <Grid y={[0]} class="stroke-strong" />
          </If>
          <Each of={lines()} key={(line) => line.key}>
            {(line) => (
              <Line
                y={line().key}
                curve="linear"
                scale={line().percent ? 'y2' : 'y'}
                dot={line().dots ?? props.rows.length <= 12}
                dotStyle={{ width: 5, height: 5, borderRadius: 0, backgroundColor: line().color }}
                style={{
                  stroke: line().color,
                  strokeWidth: 2,
                  strokeDasharray: line().dashed ? '5 3' : undefined,
                }}
              />
            )}
          </Each>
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
      <Row class="flex-wrap gap-2 justify-between border-t border-dashed border-line pt-2">
        <Row>
          <Arrow
            prev
            label={t('Previous period')}
            testID={props.id + '-prev'}
            disabled={current() <= 0}
            onPress={() => select(current() - 1)}
          />
          <Row
            role="button"
            class="gap-1 rounded-[2px] hover:bg-selected px-1.5 py-1"
            accessibilityLabel={t('Filter journal to {0}', month())}
            testID={props.id + '-open'}
            onPress={() => props.onSelect(month()!, current())}
          >
            <Text class="text-accent text-[13px] font-bold tabular-nums">
              {formatShortMonth(month() ?? '')}
            </Text>
            <Icon name="arrow-up-right" size={13} tone="accent" />
          </Row>
          <Arrow
            label={t('Next period')}
            testID={props.id + '-next'}
            disabled={current() >= props.rows.length - 1}
            onPress={() => select(current() + 1)}
          />
        </Row>
        <Text
          class="text-[13px] tabular-nums text-ink font-medium max-w-full"
          testID={props.id + '-detail'}
        >
          {detail()}
        </Text>
      </Row>
    </View>
  );
}
