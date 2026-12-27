import { computed, linkedSignal, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { Plot, Treemap } from 'nsh/base/plot';
import type { HierarchyBreakdownDto, HierarchyBreakdownNodeDto } from '../api/types';
import { formatPct, formatValuedCompact, formatValuedFull as money } from '../lib/charts/format';
import { rootLabel } from '../lib/ledger/account';
import { formatCompactCurrencyList } from '../lib/ledger/currency';
import { ledger, t } from '../store';
import { colors, compact, contentWidth, Empty, Icon } from '../ui';
import { ChartFrame, Choices, motion, palette, Valuation } from './parts';
import { tileIndex, tileSpacing } from './hit';
import { branchPath, plotValue } from './model';

function Exposure(props: { data: HierarchyBreakdownDto }) {
  const rows = () => props.data.currencyExposure;
  return (
    <View
      testID="currency-exposure-panel"
      class="rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-3 gap-2.5 shadow-sm"
    >
      <View class="flex-row items-baseline justify-between gap-2 border-b border-dashed border-line pb-1.5">
        <Text
          role="header"
          class="text-[12px] font-bold uppercase text-ink"
          style={{ letterSpacing: 0.96 }}
        >
          {t('CURRENCY EXPOSURE')}
        </Text>
        <Text class="text-[11px] text-muted tabular-nums">
          {t('{0} base', props.data.displayCurrency)}
        </Text>
      </View>
      <If when={rows().length} else={<Empty text={t('No currency exposure in scope.')} />}>
        <If when={rows().some((row) => (row.sharePct ?? 0) > 0)}>
          <View class="flex-row h-[12px] overflow-hidden border border-ink bg-paper">
            <Each of={rows()}>
              {(item, i) => (
                <If when={(item().sharePct ?? 0) > 0}>
                  <View
                    classList={{ 'border-l border-paper': i() > 0 }}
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
        <View class="gap-2">
          <Each of={rows()} key={(item) => item.currency}>
            {(item, i) => (
              <View
                class="gap-1 pt-2"
                classList={{ 'border-t border-dashed border-line': i() > 0 }}
              >
                <View class="flex-row items-center gap-1.5">
                  <View
                    class="size-[5px] rounded-[1px] shrink-0"
                    style={{ backgroundColor: palette()[i() % palette().length] }}
                  />
                  <Text class="text-[13px] font-bold text-ink flex-1 tabular-nums">
                    {item().currency}
                  </Text>
                  <Text class="text-[13px] font-bold text-ink tabular-nums">
                    {formatPct(item().sharePct)}
                  </Text>
                </View>
                <View class="flex-row items-baseline gap-1.5">
                  <Text class="text-[12px] text-muted tabular-nums">
                    {formatCompactCurrencyList([
                      { amount: item().nativeAmount, currency: item().currency },
                    ])}
                  </Text>
                  <View
                    class="flex-1 min-w-[8px] border-b border-line"
                    style={{ borderStyle: 'dotted' }}
                  />
                  <Text class="text-[12px] text-secondary tabular-nums">
                    {money(item().valuedTotal)}
                  </Text>
                </View>
                <Valuation total={item().valuedTotal} />
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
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
  const parentBranch = () => (path().length > 1 ? path()[path().length - 2]! : null);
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
  const unvaluedCount = computed(() => tiles().length - valued().length);
  const hover = linkedSignal<number | null>(() => {
    valued();
    return null;
  });
  const width = signal(0);
  const height = () => (compact() ? 218 : 270);
  const shown = () => valued()[hover() ?? -1]?.node ?? branch();
  const wide = () => contentWidth() >= 930;
  function drill(account: string) {
    if (stock()) void ledger.openAccountView(account);
    else void ledger.drillToTransactions({ accountPrefix: account });
  }
  function open(node?: HierarchyBreakdownNodeDto) {
    if (!node) return;
    if (node.children.length) zoom.set(node.account);
    else drill(node.account);
  }

  return (
    <View class="gap-3">
      <View class="gap-2.5">
        <View class="flex-row flex-wrap items-center justify-between gap-2.5">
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
          <View class="flex-row flex-wrap items-baseline gap-2.5">
            <Text
              class="text-muted text-[12px] uppercase tabular-nums"
              style={{ letterSpacing: 0.66 }}
            >
              {period()}
            </Text>
            <Text class="font-display text-[22px] text-ink tabular-nums">
              {money(data().root.total)}
            </Text>
          </View>
        </View>
        <View class="h-[3px] border-t border-b border-line" />
      </View>
      <View class={wide() ? 'flex-row gap-4 items-start' : 'gap-4'}>
        <View class={wide() ? 'flex-1 min-w-0' : ''}>
          <ChartFrame
            title={t('{0} Hierarchy Treemap', rootLabel(data().rootType))}
            bordered={false}
            total={branch().total}
          >
            <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-[1.5px] border border-dashed border-line bg-slip px-2.5 py-1.5">
              <View class="flex-row items-center gap-1 flex-wrap min-w-0 shrink">
                <If when={parentBranch()}>
                  {(parent) => (
                    <Pressable
                      testID="breakdown-back"
                      accessibilityLabel={t('Open {0}', parent().account)}
                      onPress={() => zoom.set(parent().account)}
                      class="flex-row items-center gap-1 rounded-[1.5px] border border-line bg-paper px-1.5 py-0.5 mr-1 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      <Icon name="arrow-left" size={12} color={colors().accent} />
                      <Text class="text-[12px] font-bold text-accent">
                        {path().length === 2 ? rootLabel(data().rootType) : parent().segment}
                      </Text>
                    </Pressable>
                  )}
                </If>
                <Each of={path()} key={(node) => node.account}>
                  {(node, index) => (
                    <>
                      <If when={index() > 0}>
                        <Text class="text-[12px] text-muted">/</Text>
                      </If>
                      <View
                        role="button"
                        testID={'breakdown-path-' + node().account}
                        onPress={() => zoom.set(node().account)}
                        class="px-1 py-0.5 hover:bg-hover rounded-[1.5px]"
                      >
                        <Text
                          class={
                            node() === branch()
                              ? 'text-[13px] font-bold text-ink'
                              : 'text-[13px] font-medium text-accent'
                          }
                        >
                          {index() === 0 ? rootLabel(data().rootType) : node().segment}
                        </Text>
                      </View>
                    </>
                  )}
                </Each>
              </View>
              <View class="flex-row items-center gap-2">
                <Text class="text-[13px] tabular-nums text-ink font-bold">
                  {formatValuedCompact(branch().total)}
                </Text>
                <If when={path().length > 1}>
                  <Pressable
                    testID="breakdown-drill-branch"
                    onPress={() => drill(branch().account)}
                    class="rounded-[1.5px] border border-line bg-paper px-1.5 py-0.5 hover:border-accent"
                  >
                    <Text class="text-[11px] font-bold text-accent">{t('Drill branch →')}</Text>
                  </Pressable>
                </If>
              </View>
            </View>
            <If when={unvaluedCount() > 0}>
              <View
                testID="breakdown-unvalued-note"
                class="rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2 py-1"
              >
                <Text class="text-[12px] font-bold text-negative tabular-nums">
                  {t('Unvalued')}: {unvaluedCount()}
                </Text>
              </View>
            </If>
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
                      cornerRadii={0}
                      inactiveOpacity={0.62}
                      label="label"
                      valueLabel={(_, _total, i) => valued()[i]?.formatted ?? ''}
                      labelClass="p-2 text-[#17241f] data-dark:text-white font-semibold text-[13px]"
                      valueLabelClass="font-medium text-[12px] tabular-nums"
                      hoverStyle={{ outlineWidth: 2, outlineColor: colors().ink, borderRadius: 0 }}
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
                      class="flex-row items-center border-t border-dashed border-line hover:bg-hover/60 gap-2 px-1 py-2 focus-visible:outline-2 focus-visible:outline-accent"
                      onPress={() => open(tile().node)}
                    >
                      <View
                        class="size-[5px] rounded-[1px] shrink-0"
                        style={{ backgroundColor: tile().color }}
                      />
                      <View class="flex-1 gap-0.5 min-w-0">
                        <Text class="text-ink font-medium text-sm">{tile().label}</Text>
                        <If when={tile().node.total.status === 'unvalued'}>
                          <Text class="text-negative text-xs">
                            {t('Unvalued')} ·{' '}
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
          </ChartFrame>
        </View>
        <View style={{ width: wide() ? 292 : '100%' }}>
          <Exposure data={data()} />
        </View>
      </View>
    </View>
  );
}
