import { computed, linkedSignal, signal, Text, View } from 'nsh';
import { Plot, Treemap } from 'nsh/base/plot';
import type { HierarchyBreakdownDto, HierarchyBreakdownNodeDto } from '../../src/api/types';
import {
  formatPct,
  formatValuedCompact,
  formatValuedFull as money,
} from '../../src/lib/charts/format';
import { rootLabel } from '../../src/lib/ledger/account';
import { formatCompactCurrencyList } from '../../src/lib/ledger/currency';
import { ledger, t } from '../store';
import { colors, compact, contentWidth, Empty, Icon, Panel, Section } from '../ui';
import { Choices, motion, palette, Valuation } from './parts';
import { tileIndex, tileSpacing } from './hit';
import { branchPath, plotValue } from './model';

function Exposure(props: { data: HierarchyBreakdownDto }) {
  const rows = () => props.data.currencyExposure;
  return (
    <Panel>
      <Section title={t('Currency exposure')} />
      <Text class="text-[13px] text-muted">
        {t('{0} base', props.data.displayCurrency)} · {rootLabel(props.data.rootType)}
      </Text>
      <If when={rows().length} else={<Empty text={t('No currency exposure in scope.')} />}>
        <If when={rows().some((row) => (row.sharePct ?? 0) > 0)}>
          <View class="flex-row h-3 overflow-hidden rounded-full gap-0.5">
            <Each of={rows()}>
              {(item, i) => (
                <If when={(item().sharePct ?? 0) > 0}>
                  <View
                    style={{
                      flexGrow: item().sharePct ?? 0,
                      backgroundColor: palette()[i() % palette().length],
                    }}
                  />
                </If>
              )}
            </Each>
          </View>
        </If>
        <Each of={rows()} key={(item) => item.currency}>
          {(item, i) => (
            <View class="gap-1 border-t border-line pt-3">
              <View class="flex-row items-center gap-2">
                <View
                  class="size-2.5 rounded-sm"
                  style={{ backgroundColor: palette()[i() % palette().length] }}
                />
                <Text class="text-sm font-semibold text-ink flex-1">{item().currency}</Text>
                <Text class="text-sm font-semibold text-ink tabular-nums">
                  {formatPct(item().sharePct)}
                </Text>
              </View>
              <View class="flex-row items-center flex-wrap justify-between gap-2">
                <Text class="text-[13px] text-muted tabular-nums">
                  {formatCompactCurrencyList([
                    { amount: item().nativeAmount, currency: item().currency },
                  ])}
                </Text>
                <Text class="text-[13px] text-ink tabular-nums">{money(item().valuedTotal)}</Text>
              </View>
              <Valuation total={item().valuedTotal} />
            </View>
          )}
        </Each>
      </If>
    </Panel>
  );
}

export function Breakdown(props: { data: HierarchyBreakdownDto }) {
  const data = () => props.data;
  const stock = () => ['assets', 'liabilities'].includes(data().rootType);
  const period = () =>
    stock() && !data().periodFrom && !data().isFiltered
      ? t('Stock as of {0}', data().asOfDate)
      : (data().periodFrom ?? t('Inception')) + ' → ' + data().periodTo;
  const zoom = signal<string | null>(null);
  const path = computed(() => branchPath(data().root, zoom()));
  const branch = () => path().at(-1)!;
  const tiles = computed(() =>
    branch().children.map((node, i) => ({
      node,
      id: node.account,
      label: node.segment === '(Direct)' ? t('(Direct)') : node.segment,
      value: plotValue(node.total),
      formatted: formatValuedCompact(node.total),
      color: palette()[i % palette().length]!,
    })),
  );
  const valued = computed(() => tiles().filter((tile) => (tile.value ?? 0) > 0));
  const hover = linkedSignal<number | null>(() => {
    valued();
    return null;
  });
  const width = signal(0);
  const height = () => (compact() ? 218 : 270);
  const shown = () => valued()[hover() ?? -1]?.node ?? branch();
  const wide = () => contentWidth() >= 930;
  function open(node?: HierarchyBreakdownNodeDto) {
    if (!node) return;
    if (node.children.length) zoom.set(node.account);
    else if (stock()) void ledger.openAccountView(node.account);
    else void ledger.drillToTransactions({ accountPrefix: node.account });
  }

  return (
    <View class="gap-4">
      <View class="flex-row flex-wrap items-center justify-between gap-3">
        <Choices
          id="breakdown-root"
          label={t('Breakdown root category')}
          options={
            [
              ['expenses', t('Expenses')],
              ['assets', t('Assets')],
              ['liabilities', t('Liabilities')],
              ['income', t('Income')],
            ] as const
          }
          value={ledger.analyticsBreakdownRoot}
          onChange={(root) => {
            zoom.set(null);
            void ledger.setAnalyticsBreakdownRoot(root);
          }}
        />
        <Text class="text-muted text-[13px] tabular-nums">{period()}</Text>
      </View>
      <View class={wide() ? 'flex-row gap-4 items-start' : 'gap-4'}>
        <View class={wide() ? 'flex-1 min-w-0' : ''}>
          <Panel>
            <View class="flex-row flex-wrap justify-between items-center gap-2">
              <View class="flex-row items-center gap-1 flex-wrap">
                <Each of={path()} key={(node) => node.account}>
                  {(node, index) => (
                    <>
                      <If when={index() > 0}>
                        <Icon name="chevron-right" size={14} color={colors().muted} />
                      </If>
                      <View
                        role="button"
                        testID={'breakdown-path-' + node().account}
                        onPress={() => zoom.set(node().account)}
                        class="py-1.5 hover:bg-selected rounded-md"
                      >
                        <Text
                          class={
                            node() === branch()
                              ? 'text-[17px] font-semibold text-ink'
                              : 'text-sm font-medium text-accent'
                          }
                        >
                          {index() === 0 ? rootLabel(data().rootType) : node().segment}
                        </Text>
                      </View>
                    </>
                  )}
                </Each>
              </View>
              <Text class="text-[20px] tabular-nums text-ink font-semibold">
                {money(branch().total)}
              </Text>
            </View>
            <Valuation total={branch().total} />
            <If
              when={tiles().length}
              else={
                <Empty text={t('No positive {0} balances in this scope.', t(data().rootType))} />
              }
            >
              <If when={valued().length}>
                <View
                  onLayout={({ bounds }) => width.set(bounds.size.width)}
                  onPress={({ position, clickCount }) => {
                    const index =
                      hover() ??
                      (clickCount
                        ? tileIndex(
                            valued().map((d) => d.value),
                            width(),
                            height(),
                            position,
                          )
                        : -1);
                    open(valued()[index]?.node);
                  }}
                  testID="breakdown-map"
                >
                  <Plot
                    data={valued()}
                    colorScale={{
                      type: 'ordinal',
                      domain: valued().map((d) => d.id),
                      range: valued().map((d) => d.color),
                    }}
                    accessibilityLabel={t('{0} Hierarchy Treemap', rootLabel(data().rootType))}
                    accessibilityValue={{
                      text:
                        shown().account +
                        ' · ' +
                        money(shown().total) +
                        ' · ' +
                        formatPct(shown().sharePct),
                    }}
                    onHoverChange={({ index }) => hover.set(index)}
                    appearGeneration={branch().account}
                    motion={motion}
                    style={{ height: height() }}
                  >
                    <Treemap
                      id="id"
                      value="value"
                      sort="value"
                      color="id"
                      paddingInner={tileSpacing}
                      cornerRadii={6}
                      inactiveOpacity={0.62}
                      label="label"
                      valueLabel={(_, _total, i) => valued()[i]?.formatted ?? ''}
                      labelClass="p-2 text-[#17241f] data-dark:text-white font-semibold text-[13px]"
                      valueLabelClass="font-medium text-[12px] tabular-nums"
                      hoverStyle={{ outlineWidth: 2, outlineColor: colors().ink, borderRadius: 6 }}
                    />
                  </Plot>
                </View>
                <Text class="text-muted text-xs tabular-nums">
                  {shown().account} · {money(shown().total)} · {formatPct(shown().sharePct)}{' '}
                  {t('of total')}
                </Text>
              </If>
              <View>
                <Each of={tiles()} key={(tile) => tile.id}>
                  {(tile) => (
                    <View
                      role="button"
                      accessibilityLabel={t('Open {0}', tile().node.account)}
                      testID={'breakdown-item-' + tile().id}
                      class="flex-row items-center border-t border-line hover:bg-subtle gap-2 px-1 py-3 focus-visible:outline-2 focus-visible:outline-accent"
                      onPress={() => open(tile().node)}
                    >
                      <View class="size-2.5 rounded-sm" style={{ backgroundColor: tile().color }} />
                      <View class="flex-1 gap-0.5">
                        <Text class="text-ink font-medium text-sm">{tile().label}</Text>
                        <If when={tile().node.total.status === 'unvalued'}>
                          <Text class="text-muted text-xs">
                            {formatCompactCurrencyList(tile().node.total.nativeBreakdown)}
                          </Text>
                        </If>
                      </View>
                      <Text class="tabular-nums text-ink text-sm font-semibold">
                        {money(tile().node.total)}
                      </Text>
                      <Text class="tabular-nums text-muted text-[13px] text-right w-14">
                        {formatPct(tile().node.sharePct)}
                      </Text>
                      <Icon
                        name={tile().node.children.length ? 'chevron-right' : 'arrow-up-right'}
                        size={15}
                        color={colors().accent}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </Panel>
        </View>
        <View style={{ width: wide() ? 298 : '100%' }}>
          <Exposure data={data()} />
        </View>
      </View>
    </View>
  );
}
