import { computed, signal, Text, View } from 'nsh';
import { Grid, Line, Plot, PlotAxis } from 'nsh/base/plot';
import { fmt, type Point } from '../../src/features/budgets/budgetSeries';
import { amountTick } from '../axes';
import { t } from '../store';
import { colors, compact } from '../ui';

/** Follow exact ledger values for labels. Numbers only position the native marks. */
export function Timeline(props: {
  points: Point[];
  currency: string;
  asOf: string;
  cash?: boolean;
  highlight?: string | null;
}) {
  const hovered = signal<number | null>(null);
  const legend = () =>
    props.cash
      ? [t('Funds'), t('Reserved'), t('Outflow')]
      : [t('Spent'), t('Assigned'), t('Target')];
  const palette = () => [
    props.cash ? '#6894AA' : '#D87358',
    colors().accent,
    props.cash ? '#D87358' : '#D69742',
  ];
  const points = computed(() =>
    props.points.map(({ date, values }) => ({
      time: Date.parse(date + 'T00:00:00Z'),
      first: Number(values[0]),
      second: props.cash && date > props.asOf ? null : Number(values[1]),
      third: Number(values[2]),
    })),
  );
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
    <View class="gap-3" testID="budget-timeline">
      <View class="flex-row flex-wrap gap-3 items-center">
        <Text class="font-semibold text-sm text-ink tabular-nums">
          {current().date}
          {current().date > props.asOf ? '  ·  ' + t('Future') : ''}
        </Text>
        <Each of={legend()} key="index">
          {(label, i) => (
            <View class="flex-row gap-1.5 items-center">
              <View class="w-3 h-[3px] rounded-full" style={{ backgroundColor: palette()[i()] }} />
              <Text class="text-xs text-muted">{label()}</Text>
              <Text class="text-xs font-semibold tabular-nums text-ink">{amount(i())}</Text>
            </View>
          )}
        </Each>
      </View>
      <View class="ml-[52px] mr-2 mt-1 gap-1.5">
        <Plot
          data={points()}
          x="time"
          xScale={{ type: 'linear' }}
          style={{ height: compact() ? 145 : 185 }}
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
          dotClass="size-2.5 rounded-full border-2 border-paper bg-ink"
          onHoverChange={({ index }) => hovered.set(index)}
        >
          <Grid ticks={4} class="stroke-line" />
          <Grid y={[0]} class="stroke-muted/50" />
          <Grid x={[Date.parse(props.asOf + 'T00:00:00Z')]} class="stroke-muted/50" />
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
