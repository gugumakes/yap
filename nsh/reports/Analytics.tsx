import { savingsRate } from '../dashboard/model';
import { trackScroll } from '../runtime';
import { token, computed, effect, Scroll, signal, Text, View } from 'nsh';
import { Block, Row, Body, ConditionalText, Figure, FinePrint, Meta, Problem } from '../primitives';
import { Dot, Plot, PlotAppearScope, Sankey, type SankeyLink } from 'nsh/base/plot';
import type * as api from '../api/types';
import {
  formatNativeBreakdownLines,
  formatPct,
  formatSignedPct,
  formatValuedCompact,
  formatValuedFull as money,
} from '../lib/charts/format';
import { isNegativeWire } from '../lib/decimal';
import { choices, ledger, systemLabel, resetOn, t } from '../store';
import { Swatch, ToolButton, compact, Icon } from '../ui';
import { Activity } from './Activity';
import { Breakdown } from './Breakdown';
import { nodeDomain, nodeHitRadius, nodeIndex, nodeSpacing, nodeTargets } from './hit';
import { change, flows, netWorthRows, plotValue, type RelatedFlow } from './model';
import {
  reportWidth,
  ReportLabel,
  DottedRow,
  ChartFrame,
  Choices,
  hoverMotion,
  metric,
  Metrics,
  MonthChart,
  palette,
  Range,
  toggleMonth,
  trend,
  Valuation,
} from './parts';

export function Analytics() {
  const scroll = trackScroll('analytics');
  // Tab panels are unmounted between visits. Remember completed plot entrances
  // within the same report scope, while always reading the current report data.
  const scope = computed(() =>
    JSON.stringify([ledger.snapshotVersion, ledger.effectiveAsOfDate, ledger.filter]),
  );
  return (
    <Scroll
      class="flex-1 bg-canvas"
      testID="analytics-page"
      {...scroll}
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
                <FinePrint class="uppercase tabular-nums tracking-[0.72px]">
                  {t(
                    '{0} · as of {1}',
                    ledger.summary?.displayCurrency ?? '',
                    ledger.effectiveAsOfDate,
                  )}
                </FinePrint>
              </View>
              <Row class="gap-2">
                <Block
                  when={ledger.hasActiveFilter}
                  testID="analytics-filtered-stamp"
                  class="rounded-[1.5px] border border-dashed border-accent/60 bg-selected px-1.5 py-[1px]"
                >
                  <ReportLabel tone="accent">{t('FILTERED SCOPE')}</ReportLabel>
                </Block>
                <Block
                  when={ledger.analyticsLoading}
                  class="rounded-[1.5px] border border-dashed border-strong bg-subtle px-1.5 py-[1px]"
                >
                  <ReportLabel role="status">{t('COMPUTING…')}</ReportLabel>
                </Block>
              </Row>
            </View>
            <Choices
              id="analytics-tab"
              label={t('Analytics views')}
              tabs
              options={choices({
                cashflow: 'Cashflow',
                breakdown: 'Breakdown',
                networth: 'Net Worth',
                activity: compact() ? 'Activity' : 'Activity & Projects',
              })}
              value={ledger.analyticsTab}
              onChange={(tab) => ledger.openAnalytics(tab)}
            />
            <If
              when={ledger.analyticsError}
              else={
                <PlotAppearScope id={scope()} role="tabpanel" class="gap-1">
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
                </PlotAppearScope>
              }
            >
              <Row class="justify-between gap-3 rounded-[3px] border border-dashed border-negative/65 bg-negative-soft px-3 py-2">
                <Problem role="alert" class="flex-1">
                  {t('Failed to compute analytics report: {0}', ledger.analyticsError)}
                </Problem>
                <ToolButton label={t('Retry')} onPress={() => ledger.refreshActiveAnalytics()} />
              </Row>
            </If>
          </View>
        </View>
      </View>
    </Scroll>
  );
}

function Cashflow(props: { data: api.CashflowAnalyticsDto }) {
  const showRate = () => ledger.analytics.showRate;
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
          metric(t('Period Income'), money(data().totalIncome, { showPlus: true }), 'positive'),
          metric(t('Period Expenses'), money(data().totalExpenses)),
          metric(
            t('Net Savings'),
            money(data().netSavings, { showPlus: true }),
            isNegativeWire(data().netSavings.amount ?? '0') ? 'negative' : 'positive',
          ),
          metric(
            t('Savings Rate'),
            savingsRate(data().savingsRatePctExact, true) ?? '--',
            data().savingsRatePctExact?.startsWith('-') ? 'negative' : 'accent',
            t('{0} entries', data().matchedTxCount),
          ),
        ]}
      />
      <CashflowMap data={data()} />
      <ChartFrame
        empty={!rows().length && t('No monthly cashflow series available.')}
        title={t('Monthly Cashflow')}
        subtitle={data().displayCurrency}
        total={data().netSavings}
        controls={
          <Row class="gap-2">
            <ToolButton
              label={t('Savings Rate')}
              tone={showRate() ? 'selected' : 'default'}
              onPress={() => ledger.setAnalyticsOption('showRate', !showRate())}
              testID="cashflow-rate"
            />
            <Range report="cashflow" />
          </Row>
        }
      >
        <MonthChart
          id="cashflow"
          title={t('Monthly cashflow and savings rate combo chart')}
          rows={rows()}
          series={[
            { key: 'income', color: token('positive'), label: t('Income') },
            { key: 'expenses', color: token('series-expenses'), label: t('Expenses') },
            ...(showRate() ? [trend('rate', 'Savings Rate', 'accent', { percent: true })] : []),
          ]}
          onSelect={toggleMonth}
          detail={detail}
        />
      </ChartFrame>
    </>
  );
}

const flowColors = {
  income: 'positive',
  hub: 'accent',
  expense: 'warning',
  savings: 'series-savings',
} as const;

export function formatSankeyNodeLabel(
  item: Pick<api.SankeyNodeDto, 'id' | 'column' | 'label' | 'total'>,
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
  const charWidth = (ch: string) => (ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.62);
  const suffix = ' · ' + formatValuedCompact(item.total);
  let room = maxPx;
  for (const ch of suffix) room -= charWidth(ch);

  // Leave room for the ellipsis and preserve the first whole code point.
  let prefix = '';
  let used = 0;
  for (const ch of raw) {
    used += charWidth(ch);
    if (!prefix || used <= room - fontSize * 0.7) prefix += ch;
    if (used > room) return prefix.trimEnd() + '…' + suffix;
  }
  return raw + suffix;
}

function sankeyNodeColor(item: api.SankeyNodeDto): string {
  if (item.total.status === 'unvalued' || item.id === 'income:drawdown') return token('negative');
  if (item.column === 'income' || item.column === 'savings') return token('positive');
  if (item.column === 'hub') return token('accent');
  return token('warning');
}

function SankeyTooltip(props: {
  node: api.SankeyNodeDto | undefined;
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
        const nativeLines = computed(() => {
          const total = item().total;
          const lines = formatNativeBreakdownLines(total);
          if (
            lines.length === 1 &&
            lines[0]?.currency === total.displayCurrency &&
            total.status === 'complete'
          ) {
            return [];
          }
          return lines;
        });
        return (
          <View
            testID="sankey-tooltip"
            class="rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip px-2.5 py-2 shadow-md min-w-[184px] max-w-[272px] gap-1.5"
          >
            <View class="flex-row items-baseline justify-between gap-2 border-b border-dashed border-line pb-1">
              <Text class="text-[13px] font-bold text-ink shrink truncate line-clamp-1">
                {item().label}
              </Text>
              <ReportLabel fixed>{item().column.toUpperCase()}</ReportLabel>
            </View>
            <View class="flex-row items-baseline justify-between gap-2">
              <Text
                class="font-display text-[18px] tabular-nums leading-[20px]"
                style={{ color: sankeyNodeColor(item()) }}
              >
                {money(item().total)}
              </Text>
              <ConditionalText
                when={sharePct() !== null}
                class="text-[11px] font-bold text-muted tabular-nums"
              >
                {formatPct(sharePct())}
              </ConditionalText>
            </View>
            <If when={item().accountPrefix}>
              {(prefix) => <DottedRow kind="account" label={t('Account')} value={prefix()} />}
            </If>
            <Block
              when={props.related.length}
              class="border-t border-dashed border-line pt-1 gap-0.5"
            >
              <Each of={props.related} key={(edge) => edge.direction + ':' + edge.peer.id}>
                {(edge) => (
                  <DottedRow
                    kind="flow"
                    label={(edge().direction === 'in' ? '← ' : '→ ') + edge().peer.label}
                    value={formatValuedCompact(edge().total)}
                  />
                )}
              </Each>
            </Block>
            <Block
              when={nativeLines().length}
              class="border-t border-dashed border-line pt-1 gap-0.5"
            >
              <Each of={nativeLines()} key={(line) => line.currency}>
                {(line) => (
                  <DottedRow kind="currency" label={line().currency} value={line().formatted} />
                )}
              </Each>
            </Block>
            <Valuation total={item().total} />
            <ConditionalText when={item().accountPrefix} class="text-[11px] text-muted">
              {t('Click to show related flows')}
            </ConditionalText>
          </View>
        );
      }}
    </If>
  );
}

function CashflowMap(props: { data: api.CashflowAnalyticsDto }) {
  const expanded = signal(false);
  const full = computed(() => {
    const nodes = props.data.sankeyNodes.map((node) => ({
      ...node,
      label: !node.accountPrefix
        ? systemLabel(node.label)
        : node.id.startsWith('expense-direct:')
          ? t('{0} (Direct)', node.label.replace(/ \(Direct\)$/, ''))
          : node.label,
    }));
    return flows(nodes, props.data.sankeyLinks);
  });
  // Changing depth preserves the selected branch within the same reporting period.
  const selected = computed(() => {
    const flow = ledger.analytics.flow;
    return flow?.version === ledger.snapshotVersion ? flow.node : null;
  });
  const visible = computed(() => {
    const all = full();
    const item = selected();
    if (!item) return all;
    const related = all.branch(item);
    return flows(
      all.nodes.filter((_, i) => related.has(i)),
      props.data.sankeyLinks,
    );
  });
  const nodes = () => visible().nodes;
  // Keep the graph and its layout stable while hover changes the paint.
  const graph = computed(() => {
    const list = nodes();
    const hub = list.find((item) => item.column === 'hub');
    const hubValue = Math.abs(hub ? (plotValue(hub.total) ?? 0) : 0);
    const isCompact = compact();
    const labels = list.map((item) => formatSankeyNodeLabel(item, isCompact));
    const fills = list.map((item) => 'fill-' + flowColors[item.column]);
    return { ...visible(), hubValue, labels, fills };
  });
  const hovered = resetOn<number | null>(nodes, null);
  const node = () => nodes()[hovered() ?? -1];
  const status = () => node() ?? selected();
  const width = signal(0);
  // NSH computes the paths after layout. Let the report paint first and
  // avoid rasterizing one empty canvas for every node and ribbon.
  const ready = signal(false);
  effect(() => {
    if (ready() || width() <= 0) return;
    const frame = requestAnimationFrame(() => ready.set(true));
    return () => cancelAnimationFrame(frame);
  });
  const margin = () => (compact() ? 88 : 146);
  const nodeWidth = () => (compact() ? 8 : 13);
  const height = computed(() =>
    Math.max(204, Math.min(540, nodes().filter((n) => n.column === 'expense').length * 29)),
  );
  const plotWidth = () => Math.max(nodeWidth() + 1, (width() || reportWidth()) - 2 * margin());
  const targets = computed(() => nodeTargets(nodes().length, visible().links, height()));
  const select = (item?: api.SankeyNodeDto) => {
    if (!item?.accountPrefix) return;
    if (item.id !== selected()?.id)
      void ledger.setAnalyticsOption('flow', { node: item, version: ledger.snapshotVersion });
  };
  return (
    <ChartFrame
      empty={
        !graph().links.length &&
        (selected()
          ? t('No matching flows at this depth.')
          : t('No positive valued income or expense flows in this period.'))
      }
      title={t('Cashflow Flow Sankey')}
      subtitle={`${props.data.periodFrom ?? t('Inception')} → ${props.data.periodTo} · ${t('{0} entries', props.data.matchedTxCount)}`}
      bordered={false}
      controls={
        <Row class="gap-2 flex-wrap">
          <ToolButton
            when={selected() !== null}
            icon="x"
            label={t('Clear filter')}
            testID="sankey-reset"
            onPress={() => ledger.setAnalyticsOption('flow', null)}
          />
          <ReportLabel>{t('Depth')}</ReportLabel>
          <Choices
            id="sankey-depth"
            label={t('Sankey account depth')}
            options={[
              [1, '1'],
              [2, '2'],
              [3, '3'],
            ]}
            value={ledger.analytics.sankeyDepth}
            onChange={(depth) => ledger.setAnalyticsOption('sankeyDepth', depth)}
          />
        </Row>
      }
    >
      <View
        onLayout={({ bounds }) => width.set(bounds.size.width)}
        onPress={({ position, clickCount }) => {
          const index =
            hovered() ??
            (clickCount
              ? nodeIndex(targets(), plotWidth(), nodeWidth(), {
                  x: position.x - margin(),
                  y: position.y,
                })
              : -1);
          select(nodes()[index]);
        }}
        class="mt-6"
        style={{ opacity: ready() ? 1 : 0 }}
        testID="sankey-plot"
      >
        <Each of={[graph()]}>
          {(g) => {
            const snap = g();
            // A field label lets NSH measure the final text on the first layout.
            // The callback path first mounts empty labels, then measures them again.
            const points = targets().map((target, i) => ({ ...target, label: snap.labels[i]! }));
            const paint = computed(() => {
              const index = hovered();
              const active = index === null ? null : snap.connected(index);
              const dim = (i: number) => active !== null && !active.has(i);
              return {
                nodeClass: (_: unknown, i: number) => snap.fills[i] + (dim(i) ? '/35' : ''),
                linkClass: ({ source, target }: SankeyLink) =>
                  snap.fills[source] +
                  (!active ? '/48' : dim(source) || dim(target) ? '/7' : '/72'),
                // NSH gives each label slot a single color. Keep both on one baseline.
                nodeLabel: active
                  ? (point: (typeof points)[number], i: number) => (dim(i) ? '' : point.label)
                  : ('label' as const),
                valueLabel: (_: unknown, _value: number, i: number) =>
                  dim(i) ? snap.labels[i]! : '',
              };
            });
            return (
              <Plot
                data={points}
                x="x"
                xScale={{ type: 'linear', domain: nodeDomain(plotWidth(), nodeWidth()) }}
                yScale={{ type: 'linear', domain: [0, height()], reverse: true }}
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
                {/* Marks are hit-tested front to back. Only extend hits outside the actual bars. */}
                <Dot value="y" r={0} hitRadius={nodeHitRadius} />
                <Sankey
                  links={snap.links}
                  nodeWidth={nodeWidth()}
                  nodePadding={nodeSpacing}
                  nodeCornerRadius={0}
                  minLinkWidth={1.5}
                  nodeClass={paint().nodeClass}
                  linkClass={paint().linkClass}
                  nodeLabel={paint().nodeLabel}
                  valueLabel={paint().valueLabel}
                  valueLabelClass="text-ink/35"
                  nodeLabelClass={
                    compact()
                      ? 'flex-row items-center px-1 text-[10.5px] leading-[13px] text-ink tabular-nums'
                      : 'flex-row items-center px-1.5 text-[11.5px] leading-[14px] text-ink tabular-nums'
                  }
                  nodeLabelStyle={{ maxWidth: compact() ? 86 : 140 }}
                />
              </Plot>
            );
          }}
        </Each>
      </View>
      <Row class="gap-2 justify-between pt-2 border-t border-dashed border-line">
        <Meta class="flex-1 tabular-nums" testID="sankey-status">
          {status()
            ? (status()!.accountPrefix ?? status()!.label) + ' · ' + money(status()!.total)
            : t('Total Cashflow') +
              ' · ' +
              money(nodes().find((item) => item.column === 'hub')?.total)}
        </Meta>
        <ToolButton
          label={expanded() ? t('Hide accounts') : t('View accounts')}
          testID="sankey-details"
          onPress={() => expanded.update((open) => !open)}
        />
      </Row>
      <Block when={expanded()} class="border-t border-dashed border-line pt-1">
        <Each of={nodes().filter((n) => n.accountPrefix)} key={(n) => n.id}>
          {(item) => (
            <Row
              role="button"
              onPress={() => select(item())}
              testID={'sankey-' + item().id}
              class="gap-2 rounded-[2px] px-2 py-1.5 hover:bg-hover"
            >
              <Body class="flex-1">{item().accountPrefix}</Body>
              <Figure class="font-medium">{money(item().total)}</Figure>
              <Icon name="filter" size={14} tone="accent" />
            </Row>
          )}
        </Each>
      </Block>
    </ChartFrame>
  );
}

function NetWorth(props: { data: api.NetWorthAnalyticsDto }) {
  const data = () => props.data;
  const rows = computed(() => netWorthRows(data()));
  const delta = computed(() => change(data()));
  const first = () => data().points[0];
  const last = () => data().points.at(-1);
  const inspected = signal<string | undefined>(undefined);
  const point = computed(() => data().points.find((item) => item.month === inspected()) ?? last());
  const series = computed(() => {
    function bars(
      items: api.SeriesKeyDto[],
      stack: 'assets' | 'liabilities',
      key: string,
      colors: string[],
    ) {
      return items.map((item, i) => ({
        item,
        stack,
        key: key + i,
        color: colors[i % colors.length]!,
        label: item.accountPrefix ? item.label : systemLabel(item.label),
      }));
    }
    const debt = [token('series-other'), token('debt-2'), token('debt-3'), token('debt-4')];
    return [
      ...bars(data().assetSeriesKeys, 'assets', 'asset', palette()),
      ...bars(data().liabilitySeriesKeys, 'liabilities', 'liability', debt),
    ];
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
  function amount(item: api.SeriesKeyDto, side: string) {
    const slices = side === 'assets' ? point()?.assetSlices : point()?.liabilitySlices;
    return money(slices?.find((slice) => slice.key === item.key)?.total);
  }

  return (
    <>
      <If when={first() && last()}>
        <Metrics
          items={[
            metric(t('Opening ({0})', first()!.month), money(first()!.netWorth)),
            metric(t('Closing ({0})', last()!.month), money(last()!.netWorth)),
            metric(
              t('Window Change'),
              delta() ? money(delta()!.delta, { showPlus: true }) : t('Unvalued'),
              !delta() ? 'muted' : isNegativeWire(delta()!.delta.amount!) ? 'negative' : 'positive',
            ),
            metric(t('Change in net worth'), formatSignedPct(delta()?.percent)),
          ]}
        />
      </If>
      <ChartFrame
        empty={!last() && t('No balance sheet history in this scope.')}
        title={t('Net worth trajectory')}
        subtitle={data().displayCurrency}
        bordered={false}
        total={last()?.netWorth}
        controls={
          <Row class="flex-wrap gap-2">
            <Choices
              id="networth-group"
              label={t('Group net worth by')}
              options={choices({
                category: 'Category',
                currency: 'Currency',
                owner: ledger.ownerMode && 'Owner',
              })}
              value={data().groupBy}
              onChange={(group) => ledger.setAnalyticsOption('netWorthGroupBy', group)}
            />
            <Range report="networth" />
          </Row>
        }
      >
        <MonthChart
          id="networth"
          title={t('Net worth assets and liabilities stacked trajectory')}
          rows={rows()}
          areas
          series={[...series(), trend('netWorth', 'Net Worth', 'ink')]}
          detail={detail}
          onSelect={toggleMonth}
          onInspect={(i) => inspected.set(data().points[i]?.month)}
        />
      </ChartFrame>
      <Block
        when={series().length}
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
                  class="text-[12px] font-bold uppercase text-ink tracking-[0.72px]"
                >
                  {side() === 'assets' ? t('Assets') : t('Liabilities')}
                </Text>
                <FinePrint class="tabular-nums">{point()?.month}</FinePrint>
              </View>
              <Each of={series().filter((bar) => bar.stack === side())} key={(bar) => bar.key}>
                {(bar) => (
                  <Row
                    class="gap-2 rounded-[2px] px-1 py-1"
                    classList={{ 'hover:bg-hover': !!bar().item.accountPrefix }}
                    testID={'networth-' + bar().key}
                    role={bar().item.accountPrefix ? 'button' : 'row'}
                    onPress={
                      bar().item.accountPrefix
                        ? () => ledger.openAccountView(bar().item.accountPrefix!)
                        : undefined
                    }
                  >
                    <Swatch fixed color={bar().color} />
                    <Body class="flex-1">{bar().label}</Body>
                    <Text class="tabular-nums text-[13px] text-ink font-semibold">
                      {amount(bar().item, side())}
                    </Text>
                    <If when={bar().item.accountPrefix}>
                      <Icon name="arrow-up-right" size={14} tone="accent" />
                    </If>
                  </Row>
                )}
              </Each>
              <View class="h-[3px] border-t border-b border-line mt-1" />
              <Text class="text-right text-ink font-display text-[17px] tabular-nums">
                {money(side() === 'assets' ? point()?.assetsTotal : point()?.liabilitiesTotal)}
              </Text>
            </View>
          )}
        </Each>
      </Block>
    </>
  );
}
