import { savingsRate } from '../dashboard/model';
import { trackScroll } from '../runtime';
import { computed, linkedSignal, Scroll, signal, Text, View } from 'nsh';
import { Plot, Sankey } from 'nsh/base/plot';
import type {
  CashflowAnalyticsDto,
  NetWorthAnalyticsDto,
  SankeyNodeDto,
  SeriesKeyDto,
  ValuedTotalDto,
} from '../api/types';
import {
  formatNativeBreakdownLines,
  formatPct,
  formatSignedPct,
  formatValuedCompact,
  formatValuedFull as money,
} from '../lib/charts/format';
import { isNegativeWire } from '../lib/decimal';
import { ledger, systemLabel, t } from '../store';
import { Button, colors, compact, Empty, Icon } from '../ui';
import { Activity } from './Activity';
import { Breakdown } from './Breakdown';
import { nodeIndex, nodeSpacing } from './hit';
import { change, flows, netWorthRows, plotValue } from './model';
import {
  ChartFrame,
  Choices,
  coral,
  gold,
  hoverMotion,
  Metrics,
  MonthChart,
  palette,
  Range,
  toggleMonth,
  Valuation,
} from './parts';

export function Analytics() {
  const scroll = trackScroll('analytics');
  return (
    <Scroll
      class="flex-1 bg-canvas"
      testID="analytics-page"
      ref={scroll.ref}
      onScroll={scroll.onScroll}
      contentClass="items-center"
    >
      <View class="w-full max-w-[1260px]" style={{ padding: compact() ? 10 : 16 }}>
        <View
          class="rounded-[3px] border border-line bg-paper py-4 shadow-sm"
          style={{ paddingLeft: 18, paddingRight: compact() ? 12 : 20 }}
        >
          <View class="absolute top-0 bottom-0 left-0 w-[14px] bg-linear-to-r from-ink/5 to-transparent border-r border-margin pointer-events-none" />
          <View class="gap-3">
            <View class="flex-row flex-wrap items-baseline justify-between gap-2">
              <View class="flex-row flex-wrap items-baseline gap-2.5 min-w-0 shrink">
                <Text class="font-display text-[22px] text-ink" role="header">
                  {t('Analytics')}
                </Text>
                <Text
                  class="text-[12px] uppercase text-muted tabular-nums"
                  style={{ letterSpacing: 0.72 }}
                >
                  {t(
                    '{0} · as of {1}',
                    ledger.summary?.displayCurrency ?? '',
                    ledger.effectiveAsOfDate,
                  )}
                </Text>
              </View>
              <View class="flex-row items-center gap-2">
                <If when={ledger.hasActiveFilter}>
                  <View
                    testID="analytics-filtered-stamp"
                    class="rounded-[1.5px] border border-dashed border-accent/60 bg-selected px-1.5 py-[1px]"
                  >
                    <Text
                      class="text-[11px] font-bold uppercase text-accent"
                      style={{ letterSpacing: 0.66 }}
                    >
                      {t('FILTERED SCOPE')}
                    </Text>
                  </View>
                </If>
                <If when={ledger.analyticsLoading}>
                  <View class="rounded-[1.5px] border border-dashed border-strong bg-subtle px-1.5 py-[1px]">
                    <Text
                      role="status"
                      class="text-[11px] font-bold uppercase text-muted"
                      style={{ letterSpacing: 0.66 }}
                    >
                      {t('COMPUTING…')}
                    </Text>
                  </View>
                </If>
              </View>
            </View>
            <Choices
              id="analytics-tab"
              label={t('Analytics views')}
              tabs
              options={
                [
                  ['cashflow', t('Cashflow')],
                  ['breakdown', t('Breakdown')],
                  ['networth', t('Net Worth')],
                  ['activity', compact() ? t('Activity') : t('Activity & Projects')],
                ] as const
              }
              value={ledger.analyticsTab}
              onChange={(tab) => ledger.setAnalyticsTab(tab)}
            />
            <If
              when={ledger.analyticsError}
              else={
                <View role="tabpanel" class="gap-1">
                  <If when={ledger.analyticsTab === 'cashflow' ? ledger.cashflowAnalytics : null}>
                    {(data) => <Cashflow data={data()} />}
                  </If>
                  <If when={ledger.analyticsTab === 'breakdown' ? ledger.hierarchyBreakdown : null}>
                    {(data) => <Breakdown data={data()} />}
                  </If>
                  <If when={ledger.analyticsTab === 'networth' ? ledger.netWorthAnalytics : null}>
                    {(data) => <NetWorth data={data()} />}
                  </If>
                  <If when={ledger.analyticsTab === 'activity' ? ledger.activityAnalytics : null}>
                    {(data) => <Activity data={data()} />}
                  </If>
                </View>
              }
            >
              <View class="flex-row items-center justify-between gap-3 rounded-[3px] border border-dashed border-negative/65 bg-negative-soft px-3 py-2">
                <Text role="alert" class="text-negative text-sm flex-1">
                  {t('Failed to compute analytics report: {0}', ledger.analyticsError)}
                </Text>
                <Button small label={t('Retry')} onPress={() => ledger.refreshActiveAnalytics()} />
              </View>
            </If>
          </View>
        </View>
      </View>
    </Scroll>
  );
}

function Cashflow(props: { data: CashflowAnalyticsDto }) {
  const showRate = signal(true);
  const data = () => props.data;
  // A depth change returns a fresh report even when every plotted value is unchanged.
  const rows = computed(
    () =>
      data().monthlySeries.map((point) => ({
        month: point.month,
        income: plotValue(point.income),
        expenses: plotValue(point.expenses),
        rate: point.savingsRatePctExact == null ? null : Number(point.savingsRatePctExact),
      })),
    {
      equals: (prev, next) =>
        prev.length === next.length &&
        prev.every((a, i) => {
          const b = next[i]!;
          return (
            a.month === b.month &&
            a.income === b.income &&
            a.expenses === b.expenses &&
            a.rate === b.rate
          );
        }),
    },
  );
  function detail(index: number) {
    const point = data().monthlySeries[index];
    if (!point) return '';
    const text = [
      t('Income') + ' ' + money(point.income),
      t('Expenses') + ' ' + money(point.expenses),
    ];
    const rate = savingsRate(point.savingsRatePctExact, true);
    if (showRate() && rate) text.push(t('Savings Rate') + ' ' + rate);
    return text.join('   ·   ');
  }
  return (
    <>
      <Metrics
        items={[
          {
            label: t('Period Income'),
            value: money(data().totalIncome, { showPlus: true }),
            color: colors().positive,
          },
          { label: t('Period Expenses'), value: money(data().totalExpenses) },
          {
            label: t('Net Savings'),
            value: money(data().netSavings, { showPlus: true }),
            color: isNegativeWire(data().netSavings.amount ?? '0')
              ? colors().negative
              : colors().positive,
          },
          {
            label: t('Savings Rate'),
            value: savingsRate(data().savingsRatePctExact, true) ?? '--',
            color: data().savingsRatePctExact?.startsWith('-')
              ? colors().negative
              : colors().accent,
            note: t('{0} entries', data().matchedTxCount),
          },
        ]}
      />
      <CashflowMap data={data()} />
      <ChartFrame
        title={t('Monthly Cashflow')}
        subtitle={data().displayCurrency}
        total={data().netSavings}
        controls={
          <View class="flex-row items-center gap-2">
            <Button
              small
              label={t('Savings Rate')}
              tone={showRate() ? 'selected' : 'default'}
              onPress={() => showRate.update((value) => !value)}
              testID="cashflow-rate"
            />
            <Range report="cashflow" />
          </View>
        }
      >
        <If when={rows().length} else={<Empty text={t('No monthly cashflow series available.')} />}>
          <MonthChart
            id="cashflow"
            title={t('Monthly cashflow and savings rate combo chart')}
            rows={rows()}
            bars={[
              { key: 'income', color: colors().positive, label: t('Income') },
              { key: 'expenses', color: gold, label: t('Expenses') },
            ]}
            line={
              showRate()
                ? { key: 'rate', color: colors().accent, label: t('Savings Rate') }
                : undefined
            }
            percent
            onSelect={toggleMonth}
            detail={detail}
          />
        </If>
      </ChartFrame>
    </>
  );
}

const flowColors = {
  income: 'positive',
  hub: 'accent',
  expense: 'warning',
  savings: '[#6894AA]',
} as const;

type RelatedFlow = {
  direction: 'in' | 'out';
  peerId: string;
  peerLabel: string;
  peerColumn: SankeyNodeDto['column'];
  value: number;
  total: ValuedTotalDto;
};

function approxTextWidth(text: string, fontSize = 11.5): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.62;
  }
  return width;
}

export function formatSankeyNodeLabel(
  item: Pick<SankeyNodeDto, 'id' | 'column' | 'label' | 'total'>,
  isCompact: boolean,
): string {
  const raw =
    item.id === 'adjustment:cashflow'
      ? t('Adjustments')
      : item.column === 'hub' && isCompact
        ? t('Total')
        : item.label;
  const fontSize = isCompact ? 10.5 : 11.5;
  const maxPx = isCompact ? 78 : 136;
  const amount = formatValuedCompact(item.total);
  const suffix = ' · ' + amount;
  const full = raw + suffix;
  if (approxTextWidth(full, fontSize) <= maxPx) return full;
  const avail = maxPx - approxTextWidth(suffix, fontSize) - fontSize * 0.7;
  let out = '';
  let used = 0;
  for (const ch of raw) {
    const cw = ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.62;
    // Keep at least one whole code point even when the amount takes all the space.
    if (out && used + cw > avail) break;
    out += ch;
    used += cw;
  }
  return (out ? out.trimEnd() + '…' : '') + suffix;
}

function sankeyNodeColor(item: SankeyNodeDto): string {
  const c = colors();
  if (item.total.status === 'unvalued' || item.id === 'income:drawdown') return c.negative;
  if (item.column === 'income' || item.column === 'savings') return c.positive;
  if (item.column === 'hub') return c.accent;
  return c.warning;
}

function SankeyTooltip(props: {
  node: SankeyNodeDto | undefined;
  related: RelatedFlow[];
  hubValue: number;
}) {
  return (
    <If when={props.node}>
      {(item) => {
        const nodeValue = () => plotValue(item().total);
        const sharePct = () =>
          props.hubValue > 0 && nodeValue() !== null
            ? (Math.abs(nodeValue()!) / props.hubValue) * 100
            : null;
        const nativeLines = () => {
          const lines = formatNativeBreakdownLines(item().total);
          if (
            lines.length === 1 &&
            lines[0]?.currency === item().total.displayCurrency &&
            item().total.status === 'complete'
          ) {
            return [];
          }
          return lines;
        };
        return (
          <View
            testID="sankey-tooltip"
            class="rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip px-2.5 py-2 shadow-md min-w-[184px] max-w-[272px] gap-1.5"
          >
            <View class="flex-row items-baseline justify-between gap-2 border-b border-dashed border-line pb-1">
              <Text
                class="text-[13px] font-bold text-ink shrink truncate"
                style={{ numberOfLines: 1 }}
              >
                {item().label}
              </Text>
              <Text
                class="text-[11px] font-bold uppercase text-muted shrink-0"
                style={{ letterSpacing: 0.66 }}
              >
                {item().column.toUpperCase()}
              </Text>
            </View>
            <View class="flex-row items-baseline justify-between gap-2">
              <Text
                class="font-display text-[18px] tabular-nums"
                style={{ color: sankeyNodeColor(item()), lineHeight: 20 }}
              >
                {money(item().total)}
              </Text>
              <If when={sharePct() !== null}>
                <Text class="text-[11px] font-bold text-muted tabular-nums">
                  {formatPct(sharePct())}
                </Text>
              </If>
            </View>
            <If when={item().accountPrefix}>
              {(prefix) => (
                <View class="flex-row items-baseline gap-1.5">
                  <Text class="text-[12px] text-muted">{t('Account')}</Text>
                  <View
                    class="flex-1 min-w-[8px] border-b border-line"
                    style={{ borderStyle: 'dotted' }}
                  />
                  <Text
                    class="text-[12px] text-secondary shrink truncate"
                    style={{ numberOfLines: 1 }}
                  >
                    {prefix()}
                  </Text>
                </View>
              )}
            </If>
            <If when={props.related.length}>
              <View class="border-t border-dashed border-line pt-1 gap-0.5">
                <Each of={props.related} key={(edge) => edge.direction + ':' + edge.peerId}>
                  {(edge) => (
                    <View class="flex-row items-baseline gap-1.5">
                      <Text
                        class="text-[12px] text-secondary shrink truncate"
                        style={{ numberOfLines: 1 }}
                      >
                        {(edge().direction === 'in' ? '← ' : '→ ') + edge().peerLabel}
                      </Text>
                      <View
                        class="flex-1 min-w-[8px] border-b border-line"
                        style={{ borderStyle: 'dotted' }}
                      />
                      <Text class="text-[12px] font-bold text-ink tabular-nums shrink-0">
                        {formatValuedCompact(edge().total)}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={nativeLines().length}>
              <View class="border-t border-dashed border-line pt-1 gap-0.5">
                <Each of={nativeLines()} key={(line) => line.currency}>
                  {(line) => (
                    <View class="flex-row items-baseline gap-1.5">
                      <Text class="text-[11px] font-bold text-muted">{line().currency}</Text>
                      <View
                        class="flex-1 min-w-[8px] border-b border-line"
                        style={{ borderStyle: 'dotted' }}
                      />
                      <Text class="text-[11px] text-secondary tabular-nums">
                        {line().formatted}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <Valuation total={item().total} />
            <If when={item().accountPrefix}>
              <Text class="text-[11px] text-muted">{t('Click node to drill into journal')}</Text>
            </If>
          </View>
        );
      }}
    </If>
  );
}

function CashflowMap(props: { data: CashflowAnalyticsDto }) {
  const expanded = signal(false);
  const nodes = computed(() =>
    props.data.sankeyNodes.map((node) => ({
      ...node,
      label: !node.accountPrefix
        ? systemLabel(node.label)
        : node.id.startsWith('expense-direct:')
          ? t('{0} (Direct)', node.label.replace(/ \(Direct\)$/, ''))
          : node.label,
    })),
  );
  // Mount nodes, index-based links, adjacency, and stable class accessors together
  // so no render mixes graphs across depth changes and hover never rebuilds closures.
  const graph = computed(() => {
    const list = nodes();
    const links = flows(props.data);
    const indices = new Map(list.map((n, index) => [n.id, index]));
    const adjacency: RelatedFlow[][] = Array.from({ length: list.length }, () => []);
    for (const dto of props.data.sankeyLinks) {
      const source = indices.get(dto.source);
      const target = indices.get(dto.target);
      const value = Number(dto.value);
      if (
        source === undefined ||
        target === undefined ||
        source === target ||
        !Number.isFinite(value) ||
        value <= 0
      )
        continue;
      const srcNode = list[source]!;
      const tgtNode = list[target]!;
      adjacency[source]!.push({
        direction: 'out',
        peerId: tgtNode.id,
        peerLabel: tgtNode.label,
        peerColumn: tgtNode.column,
        value,
        total: dto.total,
      });
      adjacency[target]!.push({
        direction: 'in',
        peerId: srcNode.id,
        peerLabel: srcNode.label,
        peerColumn: srcNode.column,
        value,
        total: dto.total,
      });
    }
    const topRelated = adjacency.map((edges) =>
      edges.sort((a, b) => b.value - a.value).slice(0, 3),
    );
    const hub = list.find((item) => item.column === 'hub');
    const hubValue = Math.abs(hub ? (plotValue(hub.total) ?? 0) : 0);
    const isCompact = compact();
    const nodeClass = (_: unknown, index: number) => 'fill-' + flowColors[list[index]!.column];
    const linkClass = (link: { source: number }) =>
      'fill-' + flowColors[list[link.source]!.column] + '/48';
    const nodeLabel = (item: SankeyNodeDto) => formatSankeyNodeLabel(item, isCompact);
    return { nodes: list, links, topRelated, hubValue, nodeClass, linkClass, nodeLabel };
  });
  const hovered = linkedSignal<number | null>(() => {
    nodes();
    return null;
  });
  const node = () => nodes()[hovered() ?? -1];
  const width = signal(0);
  const margin = () => (compact() ? 88 : 146);
  const nodeWidth = () => (compact() ? 8 : 13);
  const height = () =>
    Math.max(204, Math.min(540, nodes().filter((n) => n.column === 'expense').length * 29));
  const drill = (accountPrefix: string | null | undefined) => {
    if (accountPrefix) void ledger.drillToTransactions({ accountPrefix });
  };
  return (
    <ChartFrame
      title={t('Cashflow Flow Sankey')}
      subtitle={`${props.data.periodFrom ?? t('Inception')} → ${props.data.periodTo} · ${t('{0} entries', props.data.matchedTxCount)}`}
      bordered={false}
      controls={
        <View class="flex-row items-center gap-2">
          <Text class="text-muted text-[11px] font-bold uppercase" style={{ letterSpacing: 0.66 }}>
            {t('Depth')}
          </Text>
          <Choices
            id="sankey-depth"
            label={t('Sankey account depth')}
            options={
              [
                [1, '1'],
                [2, '2'],
                [3, '3'],
              ] as const
            }
            value={ledger.analyticsSankeyDepth}
            onChange={(depth) => ledger.setAnalyticsSankeyDepth(depth)}
          />
        </View>
      }
    >
      <If
        when={graph().links.length}
        else={<Empty text={t('No positive valued income or expense flows in this period.')} />}
      >
        <View
          onLayout={({ bounds }) => width.set(bounds.size.width)}
          onPress={({ position, clickCount }) => {
            const index =
              hovered() ??
              (clickCount
                ? nodeIndex(
                    nodes().length,
                    graph().links,
                    width() - 2 * margin(),
                    height(),
                    nodeWidth(),
                    { x: position.x - margin(), y: position.y },
                  )
                : -1);
            drill(nodes()[index]?.accountPrefix);
          }}
          class="mt-6"
          testID="sankey-plot"
        >
          <Each of={[graph()]}>
            {(g) => {
              const snap = g();
              return (
                <Plot
                  data={snap.nodes}
                  accessibilityLabel={t('Cashflow Sankey diagram')}
                  accessibilityValue={{
                    text: node() && node()!.label + ' · ' + money(node()!.total),
                  }}
                  onHoverChange={({ index }) => hovered.set(index)}
                  motion={hoverMotion}
                  tooltipPlacement="pointer"
                  tooltipOffset={10}
                  tooltipContent={
                    <SankeyTooltip
                      node={node()}
                      related={hovered() !== null ? (snap.topRelated[hovered()!] ?? []) : []}
                      hubValue={snap.hubValue}
                    />
                  }
                  style={{ height: height(), marginHorizontal: margin() }}
                >
                  <Sankey
                    links={snap.links}
                    nodeWidth={nodeWidth()}
                    nodePadding={nodeSpacing}
                    nodeCornerRadius={0}
                    hoverDim={0.82}
                    nodeClass={snap.nodeClass}
                    linkClass={snap.linkClass}
                    nodeLabel={snap.nodeLabel}
                    nodeLabelClass={
                      compact()
                        ? 'px-1 text-[10.5px] text-ink tabular-nums'
                        : 'px-1.5 text-[11.5px] text-ink tabular-nums'
                    }
                    nodeLabelStyle={{ maxWidth: compact() ? 86 : 140 }}
                  />
                </Plot>
              );
            }}
          </Each>
        </View>
        <View class="flex-row items-center gap-2 justify-between pt-2 border-t border-dashed border-line">
          <Text class="flex-1 text-[13px] text-muted tabular-nums" testID="sankey-status">
            {node()
              ? (node()!.accountPrefix ?? node()!.label) + ' · ' + money(node()!.total)
              : t('Total Cashflow') +
                ' · ' +
                money(nodes().find((item) => item.column === 'hub')?.total)}
          </Text>
          <Button
            small
            label={expanded() ? t('Hide accounts') : t('View accounts')}
            testID="sankey-details"
            onPress={() => expanded.update((open) => !open)}
          />
        </View>
        <If when={expanded()}>
          <View class="border-t border-dashed border-line pt-1">
            <Each of={nodes().filter((n) => n.accountPrefix)} key={(n) => n.id}>
              {(item) => (
                <View
                  role="button"
                  onPress={() => drill(item().accountPrefix)}
                  testID={'sankey-' + item().id}
                  class="flex-row items-center gap-2 rounded-[2px] px-2 py-1.5 hover:bg-hover"
                >
                  <Text class="text-sm text-ink flex-1">{item().accountPrefix}</Text>
                  <Text class="text-sm font-medium tabular-nums text-ink">
                    {money(item().total)}
                  </Text>
                  <Icon name="arrow-up-right" size={14} color={colors().accent} />
                </View>
              )}
            </Each>
          </View>
        </If>
      </If>
    </ChartFrame>
  );
}

function NetWorth(props: { data: NetWorthAnalyticsDto }) {
  const data = () => props.data;
  const rows = computed(() => netWorthRows(data()));
  const delta = computed(() => change(data()));
  const first = () => data().points[0];
  const last = () => data().points.at(-1);
  const inspected = signal<string | undefined>(undefined);
  const point = () => data().points.find((item) => item.month === inspected()) ?? last();
  const series = computed(() => {
    const assets = palette();
    const debt = [coral, '#B66570', '#B18C75', '#7A6A53'];
    return [
      ...data().assetSeriesKeys.map((item, i) => ({
        item,
        key: 'asset' + i,
        color: assets[i % assets.length]!,
        stack: 'assets',
      })),
      ...data().liabilitySeriesKeys.map((item, i) => ({
        item,
        key: 'liability' + i,
        color: debt[i % debt.length]!,
        stack: 'liabilities',
      })),
    ].map((bar) => ({
      ...bar,
      label: bar.item.accountPrefix ? bar.item.label : systemLabel(bar.item.label),
    }));
  });
  function detail(i: number) {
    const value = data().points[i];
    return value
      ? [
          t('Assets') + ' ' + money(value.assetsTotal),
          t('Liabilities') + ' ' + money(value.liabilitiesTotal),
          t('Net Worth') + ' ' + money(value.netWorth),
        ].join('   ·   ')
      : '';
  }
  function amount(item: SeriesKeyDto, side: string) {
    const slices = side === 'assets' ? point()?.assetSlices : point()?.liabilitySlices;
    return money(slices?.find((slice) => slice.key === item.key)?.total);
  }

  return (
    <>
      <If when={first() && last()}>
        <Metrics
          items={[
            { label: t('Opening ({0})', first()!.month), value: money(first()!.netWorth) },
            { label: t('Closing ({0})', last()!.month), value: money(last()!.netWorth) },
            {
              label: t('Window Change'),
              value: delta() ? money(delta()!.delta, { showPlus: true }) : t('Unvalued'),
              color: delta()
                ? isNegativeWire(delta()!.delta.amount!)
                  ? colors().negative
                  : colors().positive
                : colors().muted,
            },
            { label: t('Change in net worth'), value: formatSignedPct(delta()?.percent) },
          ]}
        />
      </If>
      <ChartFrame
        title={t('Net worth trajectory')}
        subtitle={data().displayCurrency}
        bordered={false}
        total={last()?.netWorth}
        controls={
          <View class="flex-row flex-wrap items-center gap-2">
            <Choices
              id="networth-group"
              label={t('Group net worth by')}
              options={
                [
                  ['category', t('Category')],
                  ['currency', t('Currency')],
                  ...(ledger.ownerMode ? [['owner', t('Owner')] as const] : []),
                ] as const
              }
              value={data().groupBy}
              onChange={(group) => ledger.setAnalyticsNetWorthGroupBy(group)}
            />
            <Range report="networth" />
          </View>
        }
      >
        <If when={last()} else={<Empty text={t('No balance sheet history in this scope.')} />}>
          <MonthChart
            id="networth"
            title={t('Net worth assets and liabilities stacked trajectory')}
            rows={rows()}
            bars={series()}
            areas
            line={{ key: 'netWorth', color: colors().ink, label: t('Net Worth') }}
            detail={detail}
            onSelect={toggleMonth}
            onInspect={(i) => inspected.set(data().points[i]?.month)}
          />
        </If>
      </ChartFrame>
      <If when={series().length}>
        <View
          class={
            compact()
              ? 'gap-3 border-t border-dashed border-line pt-3'
              : 'flex-row gap-4 items-start border-t border-dashed border-line pt-3'
          }
        >
          <Each of={['assets', 'liabilities']}>
            {(side) => (
              <View
                class={
                  (compact() ? '' : 'flex-1') +
                  ' rounded-[3px] border border-line bg-slip p-3.5 gap-2'
                }
              >
                <View class="flex-row items-baseline justify-between gap-2 border-b border-dashed border-line pb-1.5">
                  <Text
                    role="header"
                    class="text-[12px] font-bold uppercase text-ink"
                    style={{ letterSpacing: 0.72 }}
                  >
                    {side() === 'assets' ? t('Assets') : t('Liabilities')}
                  </Text>
                  <Text class="text-[12px] text-muted tabular-nums">{point()?.month}</Text>
                </View>
                <Each of={series().filter((bar) => bar.stack === side())} key={(bar) => bar.key}>
                  {(bar) => (
                    <View
                      class="flex-row gap-2 items-center rounded-[2px] px-1 py-1"
                      classList={{ 'hover:bg-hover': !!bar().item.accountPrefix }}
                      testID={'networth-' + bar().key}
                      role={bar().item.accountPrefix ? 'button' : 'row'}
                      onPress={
                        bar().item.accountPrefix
                          ? () => ledger.openAccountView(bar().item.accountPrefix!)
                          : undefined
                      }
                    >
                      <View
                        class="size-[5px] rounded-[1px] shrink-0"
                        style={{ backgroundColor: bar().color }}
                      />
                      <Text class="text-sm text-ink flex-1">{bar().label}</Text>
                      <Text class="tabular-nums text-[13px] text-ink font-semibold">
                        {amount(bar().item, side())}
                      </Text>
                      <If when={bar().item.accountPrefix}>
                        <Icon name="arrow-up-right" size={14} color={colors().accent} />
                      </If>
                    </View>
                  )}
                </Each>
                <View class="h-[3px] border-t border-b border-line mt-1" />
                <Text class="text-right text-ink font-display text-[17px] tabular-nums">
                  {money(side() === 'assets' ? point()?.assetsTotal : point()?.liabilitiesTotal)}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </>
  );
}
