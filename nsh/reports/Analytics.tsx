import { trackScroll } from '../runtime';
import { computed, linkedSignal, Scroll, signal, Text, View } from 'nsh';
import { Plot, Sankey } from 'nsh/base/plot';
import type { CashflowAnalyticsDto, NetWorthAnalyticsDto, SeriesKeyDto } from '../api/types';
import {
  formatSignedPct,
  formatValuedCompact,
  formatValuedFull as money,
} from '../lib/charts/format';
import { isNegativeWire } from '../lib/decimal';
import { ledger, systemLabel, t } from '../store';
import { Button, colors, compact, Empty, Heading, Icon, Panel, Section } from '../ui';
import { Activity } from './Activity';
import { Breakdown } from './Breakdown';
import { nodeIndex, nodeSpacing } from './hit';
import { change, flows, netWorthRows, plotValue } from './model';
import {
  Choices,
  coral,
  gold,
  Metrics,
  MonthChart,
  hoverMotion,
  palette,
  Range,
  toggleMonth,
  Valuation,
} from './parts';

export function Analytics() {
  const scroll = trackScroll('analytics');
  return (
    <Scroll class="flex-1" testID="analytics-page" ref={scroll.ref} onScroll={scroll.onScroll}>
      <View class="gap-4 pb-8" style={{ paddingHorizontal: compact() ? 14 : 24, paddingTop: 18 }}>
        <Heading
          title={t('Analytics')}
          subtitle={t(
            '{0} · as of {1}',
            ledger.summary?.displayCurrency ?? '',
            ledger.effectiveAsOfDate,
          )}
        >
          <If when={ledger.hasActiveFilter}>
            <Button
              small
              tone="selected"
              label={t('Clear Global Filters')}
              onPress={() => ledger.resetFilter()}
            />
          </If>
          <If when={ledger.analyticsLoading}>
            <Text role="status" class="text-muted text-xs">
              {t('COMPUTING…')}
            </Text>
          </If>
        </Heading>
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
            <View role="tabpanel" class="gap-4">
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
          <Panel>
            <Text role="alert" class="text-negative text-sm">
              {t('Failed to compute analytics report: {0}', ledger.analyticsError)}
            </Text>
            <Button label={t('Retry')} onPress={() => ledger.refreshActiveAnalytics()} />
          </Panel>
        </If>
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
        rate: point.savingsRatePct,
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
    if (showRate()) text.push(t('Savings Rate') + ' ' + formatSignedPct(point.savingsRatePct));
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
            value: formatSignedPct(data().savingsRatePct),
            color: (data().savingsRatePct ?? 0) < 0 ? colors().negative : colors().ink,
          },
        ]}
      />
      <Panel>
        <Section title={t('Monthly Cashflow')}>
          <Button
            small
            label={t('Savings Rate')}
            tone={showRate() ? 'selected' : 'default'}
            onPress={() => showRate.update((value) => !value)}
            testID="cashflow-rate"
          />
          <Range report="cashflow" />
        </Section>
        <Valuation total={data().netSavings} />
        <If when={rows().length} else={<Empty text={t('No monthly cashflow series available.')} />}>
          <MonthChart
            id="cashflow"
            title={t('Monthly cashflow and savings rate combo chart')}
            rows={rows()}
            bars={[
              { key: 'income', color: colors().accent, label: t('Income') },
              { key: 'expenses', color: gold, label: t('Expenses') },
            ]}
            line={
              showRate()
                ? { key: 'rate', color: colors().ink, label: t('Savings Rate') }
                : undefined
            }
            percent
            onSelect={toggleMonth}
            detail={detail}
          />
        </If>
      </Panel>
      <CashflowMap data={data()} />
    </>
  );
}

const flowColors = {
  income: 'positive',
  hub: 'accent',
  expense: '[#D69742]',
  savings: '[#6894AA]',
} as const;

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
  // Mount nodes and their index-based links together so no render can mix
  // graphs from different depths while an updated report arrives.
  const graph = computed(() => ({ nodes: nodes(), links: flows(props.data) }));
  function diagramLabel(item: ReturnType<typeof nodes>[number]) {
    if (item.id === 'adjustment:cashflow') return t('Adjustments');
    if (item.column === 'hub' && compact()) return t('Total');
    const max = compact() ? 11 : 18;
    return item.label.length > max ? item.label.slice(0, max - 2) + '…' : item.label;
  }
  const hovered = linkedSignal<number | null>(() => {
    nodes();
    return null;
  });
  const node = () => nodes()[hovered() ?? -1];
  const width = signal(0);
  const margin = () => (compact() ? 72 : 118);
  const nodeWidth = () => (compact() ? 8 : 13);
  const height = () =>
    Math.max(204, Math.min(540, nodes().filter((n) => n.column === 'expense').length * 29));
  const drill = (accountPrefix: string | null | undefined) => {
    if (accountPrefix) void ledger.drillToTransactions({ accountPrefix });
  };
  return (
    <Panel>
      <Section title={t('Cashflow Sankey diagram')}>
        <View class="flex-row items-center gap-2">
          <Text class="text-muted text-xs">{t('Depth')}</Text>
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
      </Section>
      <Text class="text-[13px] text-muted tabular-nums">
        {props.data.periodFrom ?? t('Inception')} → {props.data.periodTo} ·{' '}
        {t('{0} entries', props.data.matchedTxCount)}
      </Text>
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
          class="mt-7"
          testID="sankey-plot"
        >
          <Each of={[graph()]}>
            {(g) => (
              <Plot
                data={g().nodes}
                accessibilityLabel={t('Cashflow Sankey diagram')}
                accessibilityValue={{
                  text: node() && node()!.label + ' · ' + money(node()!.total),
                }}
                onHoverChange={({ index }) => hovered.set(index)}
                motion={hoverMotion}
                style={{ height: height(), marginHorizontal: margin() }}
              >
                <Sankey
                  links={g().links}
                  nodeWidth={nodeWidth()}
                  nodePadding={nodeSpacing}
                  nodeCornerRadius={3}
                  hoverDim={0.68}
                  nodeClass={(_, index) => 'fill-' + flowColors[g().nodes[index]!.column]}
                  linkClass={(link) => 'fill-' + flowColors[g().nodes[link.source]!.column] + '/40'}
                  nodeLabel={diagramLabel}
                  nodeLabelClass={
                    compact() ? 'px-1 text-[11px] text-muted' : 'px-1.5 text-[12px] text-muted'
                  }
                  nodeLabelStyle={{ maxWidth: compact() ? 72 : 112 }}
                  valueLabel={
                    compact() || g().nodes.length > 12
                      ? undefined
                      : (item) => formatValuedCompact(item.total)
                  }
                  valueLabelClass="text-ink font-semibold tabular-nums"
                />
              </Plot>
            )}
          </Each>
        </View>
        <View class="flex-row items-center gap-2 justify-between pt-2 border-t border-line">
          <Text class="flex-1 text-[13px] text-muted tabular-nums">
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
          <Each of={nodes().filter((node) => node.accountPrefix)} key={(n) => n.id}>
            {(item) => (
              <View
                role="button"
                onPress={() => drill(item().accountPrefix)}
                testID={'sankey-' + item().id}
                class="flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-subtle"
              >
                <Text class="text-sm text-ink flex-1">{item().accountPrefix}</Text>
                <Text class="text-sm font-medium tabular-nums text-ink">{money(item().total)}</Text>
                <Icon name="arrow-up-right" size={14} color={colors().accent} />
              </View>
            )}
          </Each>
        </If>
      </If>
    </Panel>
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
    const debt = [coral, '#B66570', '#B18C75', '#A175A6'];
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
      <Panel>
        <Section title={t('Net worth trajectory')}>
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
        </Section>
        <If when={last()} else={<Empty text={t('No balance sheet history in this scope.')} />}>
          {(closing) => (
            <>
              <Valuation total={closing().netWorth} />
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
            </>
          )}
        </If>
      </Panel>
      <If when={series().length}>
        <View class={compact() ? 'gap-4' : 'flex-row gap-4 items-start'}>
          <Each of={['assets', 'liabilities']}>
            {(side) => (
              <View class={compact() ? '' : 'flex-1'}>
                <Panel>
                  <Section title={side() === 'assets' ? t('Assets') : t('Liabilities')}>
                    <Text class="text-sm text-muted tabular-nums">{point()?.month}</Text>
                  </Section>
                  <Each of={series().filter((bar) => bar.stack === side())} key={(bar) => bar.key}>
                    {(bar) => (
                      <View
                        class="flex-row gap-2 items-center rounded-md px-1 py-1.5"
                        classList={{ 'hover:bg-subtle': !!bar().item.accountPrefix }}
                        testID={'networth-' + bar().key}
                        role={bar().item.accountPrefix ? 'button' : 'row'}
                        onPress={
                          bar().item.accountPrefix
                            ? () => ledger.openAccountView(bar().item.accountPrefix!)
                            : undefined
                        }
                      >
                        <View
                          class="size-2.5 rounded-sm"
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
                  <Text class="pt-2 border-t border-line text-right text-ink font-semibold text-[16px] tabular-nums">
                    {money(side() === 'assets' ? point()?.assetsTotal : point()?.liabilitiesTotal)}
                  </Text>
                </Panel>
              </View>
            )}
          </Each>
        </View>
      </If>
    </>
  );
}
