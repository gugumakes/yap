import { computed, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from 'nsh/base/plot';
import type { OverviewDto, ValuedTotalDto } from '../../src/api/types';
import { amountTick, monthTicks } from '../axes';
import { formatShortMonth } from '../../src/lib/date';
import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../../src/lib/decimal';
import { plotValue, ticks } from '../reports/model';
import { Choices, gold, Key, toggleMonth } from '../reports/parts';
import { ledger, t } from '../store';
import { colors, compact, contentWidth, Empty, Hint, Icon, Panel } from '../ui';

export function valueLabel(total: ValuedTotalDto) {
  if (total.amount === null || total.status === 'unvalued') return t('Unvalued');
  const amount = formatAmountDisplay(total.amount, {
    minDecimals: defaultDisplayDecimals(total.displayCurrency),
  });
  return (
    (amount.startsWith('-') ? '-' : '') +
    currencySymbol(total.displayCurrency) +
    amount.replace(/^-/, '')
  );
}

export const stacked = () => contentWidth() < 920;

export function Trends(props: { data: OverviewDto }) {
  const mode = signal<'networth' | 'cashflow'>('networth');
  const worth = () => !props.data.isFiltered && mode() === 'networth';
  const series = () => props.data.monthlySeries;
  const points = computed(() =>
    series().map((p) => ({
      worth: plotValue(p.netWorth),
      income: plotValue(p.income),
      expenses: plotValue(p.expenses),
      savings: plotValue(p.netSavings),
    })),
  );
  const tickLabel = computed(() => monthTicks(series()));
  const width = signal(0);
  const hovered = signal<number | null>(null);
  const current = () => series()[hovered() ?? -1];
  const detail = () => {
    const point = current();
    if (!point) return '';
    return (
      formatShortMonth(point.month) +
      '  ·  ' +
      (worth()
        ? valueLabel(point.netWorth)
        : [point.income, point.expenses, point.netSavings].map(valueLabel).join(' / '))
    );
  };
  const title = () => (worth() ? t('Net worth') : t('Cash flow'));
  const pick = (x: number) => {
    const at = width() > 0 ? x / width() : 0;
    const n = series().length;
    const index = worth() ? Math.round(at * (n - 1)) : Math.min(n - 1, Math.floor(at * n));
    const point = series()[index];
    if (point) toggleMonth(point.month);
  };
  // Mount each group of marks with its own scale. Changing the scale on the
  // old plot would briefly put the outgoing bars on a point axis.
  function TrendPlot(chart: { netWorth: boolean }) {
    return (
      <Plot
        class="h-[166px]"
        data={points()}
        accessibilityLabel={title()}
        xScale={
          chart.netWorth
            ? { type: 'point' }
            : {
                type: 'band',
                paddingInner: 0.24,
                paddingOuter: 0.12,
                groupPadding: 0.1,
                maxBandWidth: 54,
              }
        }
        accessibilityValue={{ text: detail() }}
        onHoverChange={({ index }) => hovered.set(index)}
        crossLineClass="bg-muted/30 w-px h-full"
        dotClass="size-3 bg-accent border-2 border-paper rounded-full"
      >
        <Grid ticks={4} class="stroke-line" style={{ strokeDasharray: '4 4' }} />
        <If
          when={chart.netWorth}
          else={
            <>
              <Bar value="income" class="fill-accent" cornerRadii={4} />
              <Bar value="expenses" style={{ fill: gold }} cornerRadii={4} />
              <Line y="savings" class="stroke-ink stroke-2" curve="linear" />
            </>
          }
        >
          <Area
            y1="worth"
            backgroundClass="bg-linear-to-b from-accent/25 to-accent/0"
            class="fill-transparent"
            curve="linear"
          />
          <Line
            y="worth"
            curve="linear"
            style={{ stroke: colors().accent, strokeWidth: 2.6 }}
            dot={points().length <= 12}
            dotClass="size-2 rounded-full bg-paper border-2 border-accent"
          />
        </If>
        <PlotAxis
          placement="left"
          ticks={4}
          format={amountTick()}
          labelClass="text-xs text-muted w-11 pr-2 text-right tabular-nums"
        />
        <PlotAxis
          tickValues={ticks(series().length, width())}
          format={tickLabel()}
          labelClass="text-xs text-muted pt-2"
        />
      </Plot>
    );
  }
  return (
    <Panel class={stacked() ? '' : 'flex-1 min-w-0'}>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-4">
          <If when={!props.data.isFiltered}>
            <Pressable
              accessibilityState={{ pressed: worth() }}
              onPress={() => mode.set('networth')}
            >
              <Text class={worth() ? 'font-semibold text-[17px] text-ink' : 'text-sm text-muted'}>
                {t('Net worth')}
              </Text>
            </Pressable>
          </If>
          <Pressable
            accessibilityState={{ pressed: !worth() }}
            onPress={() => mode.set('cashflow')}
          >
            <Text class={worth() ? 'text-sm text-muted' : 'font-semibold text-[17px] text-ink'}>
              {t('Cash flow')}
            </Text>
          </Pressable>
        </View>
        <If when={!ledger.filter.dateFrom}>
          <Choices
            id="dashboard-range"
            label={t('Dashboard chart range')}
            value={ledger.dashboardRangeMonths}
            options={
              [
                [6, t('6M')],
                [12, t('1Y')],
                [60, t('ALL')],
              ] as const
            }
            onChange={(range) => ledger.setDashboardRangeMonths(range)}
          />
        </If>
      </View>
      <If when={points().length} else={<Empty text={t('No transactions')} />}>
        <View class="flex-row items-center gap-3 h-5">
          <If
            when={worth() || current()}
            else={
              <>
                <Key color={colors().accent} label={t('Income')} />
                <Key color={gold} label={t('Expenses')} />
                <Key line color={colors().ink} label={t('Savings')} />
              </>
            }
          >
            <Text class="text-xs text-muted tabular-nums">
              {detail() || t('Monthly balance in {0}', props.data.displayCurrency)}
            </Text>
          </If>
        </View>
        <View
          class="ml-11 mr-1 mt-2 mb-6"
          onLayout={({ bounds }) => width.set(bounds.size.width)}
          testID="dashboard-trend"
          onPress={({ position }) => pick(position.x)}
        >
          <If when={worth()} else={<TrendPlot netWorth={false} />}>
            <TrendPlot netWorth />
          </If>
        </View>
      </If>
    </Panel>
  );
}

const palette = [
  '#127963',
  '#66af91',
  '#efb459',
  '#da7755',
  '#6486a8',
  '#9794bf',
  '#91b253',
  '#c0ac8c',
];

export function Breakdown(props: { data: OverviewDto }) {
  const selection = signal<'assets' | 'expenses'>('assets');
  const assets = () =>
    selection() === 'assets' && (!props.data.isFiltered || !!props.data.assetAllocation.length);
  const items = () => (assets() ? props.data.assetAllocation : props.data.topExpenses);
  const rows = computed(() =>
    items().map((item, i) => ({
      ...item,
      value: Math.max(0, plotValue(item.total) ?? 0),
      color: palette[i % palette.length],
    })),
  );
  const sum = () => rows().reduce((acc, row) => acc + row.value, 0);
  const hovered = signal<number | null>(null);
  const focused = () => rows()[hovered() ?? -1];
  const narrow = () => contentWidth() < 480;
  const title = () => (assets() ? t('Asset allocation') : t('Top expenses'));
  return (
    <Panel class={stacked() ? '' : 'w-[42%]'}>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[17px] font-semibold text-ink" role="header">
          {title()}
        </Text>
        <If when={!props.data.isFiltered || props.data.assetAllocation.length}>
          <Choices
            id="allocation"
            label={t('Breakdown')}
            value={selection()}
            options={
              [
                ['assets', t('Assets')],
                ['expenses', t('Expenses')],
              ] as const
            }
            onChange={selection.set}
          />
        </If>
      </View>
      <If when={items().length} else={<Empty text={t('No activity for this period')} />}>
        <View class={narrow() ? 'items-center gap-4' : 'grow flex-row items-center gap-4'}>
          <If when={sum() > 0}>
            <View
              class="items-center justify-center"
              style={{ width: narrow() ? 156 : '40%', height: compact() ? 154 : 176 }}
            >
              <Plot
                class="absolute inset-0"
                data={rows()}
                onHoverChange={({ index }) => hovered.set(index)}
                accessibilityLabel={title()}
                accessibilityValue={{ text: focused()?.label }}
                colorScale={{
                  type: 'ordinal',
                  domain: rows().map((r) => r.account),
                  range: palette,
                }}
              >
                <Pie
                  value="value"
                  color="account"
                  innerRadius="73%"
                  outerRadius="95%"
                  padAngle={0.009}
                  hoverLift={3}
                  hoverDim={0.2}
                />
              </Plot>
              <View class="pointer-events-none items-center justify-center gap-0.5 w-[62%]">
                <Text class="text-xl font-semibold text-ink tabular-nums">
                  {focused() ? ((100 * focused()!.value) / sum()).toFixed(1) + '%' : rows().length}
                </Text>
                <Text class="text-[11px] text-muted truncate">
                  {focused()?.label ?? (assets() ? t('Accounts') : t('Categories'))}
                </Text>
              </View>
            </View>
          </If>
          <View class={narrow() ? 'self-stretch' : 'flex-1 min-w-0'}>
            <Each of={rows()} key={(item) => item.account}>
              {(row, index) => (
                <Pressable
                  class="flex-row items-center rounded-md gap-2 py-2 px-1 hover:bg-subtle"
                  classList={{ 'bg-subtle': hovered() === index() }}
                  accessibilityLabel={row().account + ' ' + valueLabel(row().total)}
                  tooltip={<Hint text={row().account} />}
                  onPress={() =>
                    assets()
                      ? ledger.openAccountView(row().account)
                      : ledger.drillToTransactions({
                          accountPrefix: row().account,
                          dateFrom: props.data.periodFrom,
                          dateTo: props.data.periodTo,
                        })
                  }
                >
                  <View class="size-2.5 rounded-full" style={{ backgroundColor: row().color }} />
                  <Text class="flex-1 truncate text-[13px] text-muted">
                    {row().label.replaceAll(':', ' · ')}
                  </Text>
                  <Text class="font-medium text-ink text-[13px] tabular-nums">
                    {valueLabel(row().total)}
                  </Text>
                </Pressable>
              )}
            </Each>
          </View>
        </View>
      </If>
      <If
        when={items().some(
          (entry) => entry.total.amount === null || Number(entry.total.amount) < 0,
        )}
      >
        <View class="flex-row items-center gap-1">
          <Icon name="circle-alert" color={colors().warning} size={14} />
          <Text class="text-xs text-warning">
            {t('Chart includes positive valued amounts only.')}
          </Text>
        </View>
      </If>
    </Panel>
  );
}
