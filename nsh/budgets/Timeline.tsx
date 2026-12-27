import { computed, signal, Text, View } from 'nsh';
import { Grid, Line, Plot, PlotAxis } from 'nsh/base/plot';
import { fmt, type Point } from '../features/budgets/budgetSeries';
import { amountTick } from '../axes';
import { ledger, t } from '../store';
import { barPalette } from './Register';
import { colors, compact } from '../ui';

/** Follow exact ledger values for labels. Numbers only position the native marks. */
export function Timeline(props: {
  points: Point[];
  currency: string;
  asOf: string;
  cash?: boolean;
  condensed?: boolean;
  highlight?: string | null;
}) {
  const hovered = signal<number | null>(null);
  const legend = () =>
    props.cash
      ? [t('Funds'), t('Reserved'), t('Outflow')]
      : [t('Spent'), t('Assigned'), t('Target')];
  const palette = computed(() => [
    colors().positive,
    colors().accent,
    props.cash ? barPalette(ledger.theme).spentInk : colors().muted,
  ]);
  const boundary = () => Date.parse(props.asOf + 'T00:00:00Z');
  // buildSeries includes the as-of point in both segments so their steps meet.
  const points = computed(() =>
    props.points.map(({ date, values }) => {
      const posted = date <= props.asOf;
      const future = date >= props.asOf;
      return {
        time: Date.parse(date + 'T00:00:00Z'),
        first: posted ? Number(values[0]) : null,
        second: posted ? Number(values[1]) : null,
        third: posted ? Number(values[2]) : null,
        futureFirst: future ? Number(values[0]) : null,
        futureSecond: future && !props.cash ? Number(values[1]) : null,
        futureThird: future ? Number(values[2]) : null,
      };
    }),
  );
  const start = () => points()[0]!.time;
  const end = () => points().at(-1)!.time;
  const forecastWidth = () =>
    boundary() <= start() ? 100 : (100 * (end() - boundary())) / (end() - start());
  const height = () => (props.condensed ? 116 : compact() ? 145 : 185);
  const dashed = (index: number) => ({
    stroke: palette()[index],
    strokeWidth: index === 2 ? 1.8 : 2.2,
    strokeDasharray: '6 4',
  });
  const current = computed(() => {
    const index = hovered();
    if (index !== null && props.points[index]) return props.points[index]!;
    const date = props.highlight ?? props.asOf;
    return props.points.findLast((p) => p.date <= date) ?? props.points[0]!;
  });
  const amount = (i: number) =>
    props.cash && i === 1 && current().date > props.asOf
      ? '—'
      : fmt(current().values[i]!, props.currency);
  return (
    <View class="gap-2" testID={props.condensed ? 'cash-mini-timeline' : 'budget-timeline'}>
      <View class="flex-row flex-wrap gap-2 items-center">
        <Text class="font-semibold text-sm text-ink tabular-nums">
          {current().date}
          {current().date > props.asOf ? '  ·  ' + t('Future') : ''}
        </Text>
        <Each of={legend()} key="index">
          {(label, i) => (
            <View class="flex-row gap-1.5 items-center">
              <View class="w-3 h-[2px]" style={{ backgroundColor: palette()[i()] }} />
              <Text class="text-xs text-muted">{label()}</Text>
              <Text class="text-xs font-semibold tabular-nums text-ink">{amount(i())}</Text>
            </View>
          )}
        </Each>
      </View>
      <View class="ml-[52px] mr-2 mt-1 gap-1.5">
        <If when={end() > boundary()}>
          <View
            testID={props.condensed ? 'cash-mini-forecast' : 'budget-forecast'}
            class="absolute top-0 right-0 bg-subtle pointer-events-none"
            style={{ width: `${forecastWidth()}%`, height: height() }}
          />
        </If>
        <Plot
          data={points()}
          x="time"
          xScale={{ type: 'linear' }}
          style={{ height: height() }}
          class="focus-visible:outline-2 focus-visible:outline-accent"
          accessibilityLabel={props.cash ? t('Cash flow') : t('Period forecast')}
          accessibilityValue={{
            text:
              current().date +
              ' · ' +
              legend()
                .map((l, index) => l + ' ' + amount(index))
                .join(' · '),
          }}
          crossLineClass="w-px h-full bg-muted/60"
          dotClass="size-[5px] border-2 border-paper bg-ink"
          onHoverChange={({ index }) => hovered.set(index)}
        >
          <Grid ticks={4} class="stroke-line" />
          <Grid y={[0]} class="stroke-muted/50" />
          <If when={boundary() >= start() && boundary() <= end()}>
            <Grid x={[boundary()]} class="stroke-ink" />
          </If>
          <If when={end() > boundary()}>
            <Line y="futureThird" curve="stepAfter" style={dashed(2)} />
            <If when={!props.cash}>
              <Line y="futureSecond" curve="stepAfter" style={dashed(1)} />
            </If>
            <Line y="futureFirst" curve="stepAfter" style={dashed(0)} />
          </If>
          <Line y="third" curve="stepAfter" style={{ stroke: palette()[2], strokeWidth: 1.8 }} />
          <Line y="second" curve="stepAfter" style={{ stroke: palette()[1], strokeWidth: 2.2 }} />
          <Line y="first" curve="stepAfter" style={{ stroke: palette()[0], strokeWidth: 2.2 }} />
          <PlotAxis
            placement="left"
            ticks={4}
            format={amountTick()}
            labelClass="text-muted text-[11px] tabular-nums w-12 pr-2 text-right"
          />
        </Plot>
        <View class="flex-row items-center justify-between gap-1">
          <Text class="text-[11px] text-muted tabular-nums">{props.points[0]?.date}</Text>
          <Text class="text-[11px] text-muted tabular-nums">{props.points.at(-1)?.date}</Text>
        </View>
      </View>
    </View>
  );
}
