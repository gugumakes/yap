import { overlay } from '../actions';
import { token, computed, Scroll, Text, View } from 'nsh';
import { Block, Row, ConditionalText, FinePrint, Meta, Secondary } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import type { OverviewDto, ValuedTotalDto } from '../api/types';
import { formatValuedFull as amount } from '../../src/lib/charts/format';
import { formatShortMonth } from '../../src/lib/date';
import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../../src/lib/decimal';
import { formatCompactCurrencyList } from '../../src/lib/ledger/currency';
import { trackScroll } from '../runtime';
import { ledger, t } from '../store';
import { Swatch, contentWidth, Hint } from '../ui';
import { Breakdown, Trends } from './Charts';
import { Notes } from './Notes';
import { Stamp } from './Paper';
import { savingsRate } from './model';

type Data = { data: OverviewDto };

function Balances(props: Data) {
  const filtered = () => props.data.isFiltered;
  const hero = () => (filtered() ? props.data.monthlyNetSavings : props.data.netWorth);
  const unvalued = () => hero().status === 'unvalued' || hero().amount === null;
  const split = computed(() => {
    const value = amount(hero());
    const dot = value.lastIndexOf('.');
    return dot < 0 ? [value, ''] : [value.slice(0, dot), value.slice(dot)];
  });
  return (
    <View class="min-w-0" style={{ flex: splitSummary() ? 1.35 : undefined }}>
      <Row class="flex-wrap justify-between gap-1.5">
        <Stamp
          muted
          tracked
          testID={filtered() ? 'dashboard-filtered-impact' : 'dashboard-net-worth'}
        >
          {filtered() ? t('Filtered Net Impact') : t('Net Worth')}
        </Stamp>
        <If
          when={filtered()}
          else={
            <Pressable
              testID="as-of-date"
              onPress={() => overlay.set('date')}
              class="hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
            >
              <Stamp muted>{t('as of {0}', props.data.asOfDate)}</Stamp>
            </Pressable>
          }
        >
          <Stamp muted>
            {t(
              '{0} matching {1}',
              props.data.matchedTxCount,
              props.data.matchedTxCount === 1 ? t('entry') : t('entries'),
            )}
          </Stamp>
        </If>
      </Row>
      <View class="mt-[6px] flex-row flex-wrap items-baseline gap-x-[6px]">
        <Text
          testID="dashboard-total"
          adjustsFontSizeToFit
          class="font-display text-[34px] max-w-full line-clamp-1 leading-[36px] tracking-[0.34px]"
          style={{ color: token(unvalued() ? 'muted' : 'ink') }}
        >
          {split()[0]}
          <Text class="text-[22px] font-display text-secondary">{split()[1]}</Text>
        </Text>
        <Meta when={!unvalued()} class="uppercase font-bold">
          {hero().displayCurrency}
        </Meta>
      </View>
      <Row when={!filtered()} class="mt-[9px] flex-wrap gap-x-4 gap-y-1">
        <Balance kind="Assets" total={props.data.assets} />
        <Balance kind="Liabilities" total={props.data.liabilities} />
      </Row>
      <ConditionalText
        when={hero().missingCurrencies.length}
        class="text-negative text-[13px] font-bold mt-1"
      >
        {t('Excluding unpriced: {0}', hero().missingCurrencies.join(', '))}
      </ConditionalText>
      <Block
        when={hero().nativeBreakdown.length}
        testID="dashboard-hero-native-breakdown"
        class="flex-row flex-wrap items-baseline mt-[6px] gap-x-[6px] gap-y-[3px]"
      >
        <Each of={hero().nativeBreakdown} key={(leg) => leg.currency}>
          {(leg) => (
            <View class="flex-row items-baseline gap-[3px] bg-subtle/80 px-[5px] py-px rounded-[1.5px]">
              <Secondary class="leading-[17px]">
                {formatAmountDisplay(leg().amount, {
                  minDecimals: defaultDisplayDecimals(leg().currency),
                })}
              </Secondary>
              <FinePrint>{leg().currency}</FinePrint>
            </View>
          )}
        </Each>
      </Block>
    </View>
  );
}

function Balance(props: { kind: 'Assets' | 'Liabilities'; total: ValuedTotalDto }) {
  const assets = () => props.kind === 'Assets';
  const title = () =>
    t(
      assets() ? 'Assets native: {0}' : 'Liabilities native: {0}',
      formatCompactCurrencyList(props.total.nativeBreakdown),
    );
  return (
    <Pressable
      class="flex-row items-center gap-[5px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
      tooltip={<Hint text={title()} />}
      onPress={() => void ledger.navigate('accounts')}
    >
      <Swatch color={token(assets() ? 'accent' : 'negative')} />
      <Text class="text-[14px] text-muted leading-[20px]">{t(props.kind)}</Text>
      <Text class="text-[14px] font-bold text-ink">{amount(props.total)}</Text>
    </Pressable>
  );
}

function FlowAmount(props: { total: ValuedTotalDto; kind: 'Income' | 'Expenses' | 'Net Savings' }) {
  const color = () => {
    if (props.kind === 'Expenses') return 'ink';
    if (props.kind === 'Net Savings' && isNegativeWire(props.total.amount ?? '0'))
      return 'negative';
    return 'positive';
  };
  return (
    <Text
      class="text-[17px] font-display shrink line-clamp-1 leading-[24px]"
      adjustsFontSizeToFit
      style={{ color: token(color()) }}
    >
      {amount(props.total, { showPlus: props.kind !== 'Expenses' })}
    </Text>
  );
}

function FlowRow(props: { kind: 'Income' | 'Expenses'; total: ValuedTotalDto }) {
  const income = () => props.kind === 'Income';
  const native = () => formatCompactCurrencyList(props.total.nativeBreakdown, { emptyLabel: '0' });
  return (
    <Pressable
      class="flex-row items-center gap-[5px] py-[2px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
      testID={'dashboard-flow-' + props.kind.toLowerCase()}
      tooltip={
        <Hint
          text={t(
            income() ? 'View income transactions ({0})' : 'View expense transactions ({0})',
            native(),
          )}
        />
      }
      onPress={() => void ledger.drillToTransactions({ accountPrefix: props.kind })}
    >
      <Swatch color={token(income() ? 'positive' : 'warning')} />
      <Text class="text-[15px] text-secondary">{t(props.kind)}</Text>
      <View class="flex-1 min-w-[10px] self-end mb-[6px] border-b border-dashed border-strong" />
      <FlowAmount total={props.total} kind={props.kind} />
    </Pressable>
  );
}

const splitSummary = () => contentWidth() >= 768;

function Summary(props: Data & { title: string }) {
  const saved = computed(() => savingsRate(props.data.savingsRatePctExact));
  return (
    <>
      <View class="gap-4 pb-[13px]" classList={{ 'flex-row': splitSummary() }}>
        <Balances data={props.data} />
        <View
          class="gap-[6px] justify-between min-w-0 border-line border-dashed"
          style={{ borderLeftWidth: splitSummary() ? 1 : 0, flex: splitSummary() ? 1 : undefined }}
        >
          <Row class="gap-[6px] justify-between flex-wrap" classList={{ 'ml-4': splitSummary() }}>
            <Stamp muted>{props.title}</Stamp>
            <If when={saved()}>
              {(rate) => (
                <Text class="rounded-[1.5px] border border-positive/50 bg-positive-soft px-[5px] py-px text-[12px] font-bold text-positive uppercase border-dashed">
                  {t('{0}% saved', rate().slice(0, -1))}
                </Text>
              )}
            </If>
          </Row>
          <View class="gap-[3px] mt-[3px]" classList={{ 'ml-4': splitSummary() }}>
            <FlowRow kind="Income" total={props.data.monthlyIncome} />
            <FlowRow kind="Expenses" total={props.data.monthlyExpenses} />
            <Row class="border-t border-line pt-[5px] justify-between gap-[6px]">
              <Text class="text-[15px] text-secondary font-bold">{t('Net Savings')}</Text>
              <FlowAmount total={props.data.monthlyNetSavings} kind="Net Savings" />
            </Row>
          </View>
        </View>
      </View>
      <View class="h-[3px] border-t border-b border-line" />
    </>
  );
}

function Sheet(props: Data) {
  const title = () => {
    const data = props.data;
    if (data.isFiltered && !data.periodFrom) return t('Filtered Flow');
    if (ledger.filter.dateFrom)
      return (data.periodFrom ?? ledger.filter.dateFrom) + ' → ' + data.periodTo;
    return t('{0} Flow', formatShortMonth(data.month));
  };
  return (
    <View
      testID="dashboard-ledger"
      class="min-w-0 rounded-[3px] border border-line bg-paper py-[15.5px] pl-[18px] pr-[15.5px] shadow-sm"
      classList={{ 'flex-1': sideBySide() }}
    >
      <View class="absolute top-0 bottom-0 left-0 w-[14px] bg-linear-to-r from-ink/5 to-transparent border-r border-margin pointer-events-none" />
      <Summary data={props.data} title={title()} />
      <If when={props.data.monthlySeries.length}>
        <Trends data={props.data} />
      </If>
      <Breakdown data={props.data} title={title()} />
    </View>
  );
}

const sideBySide = () => contentWidth() >= 1024;

export function Dashboard() {
  const scroll = trackScroll('dashboard');
  return (
    <Scroll
      class="flex-1 bg-canvas"
      testID="dashboard-page"
      {...scroll}
      contentClass="items-center"
    >
      <View
        testID="dashboard-overview"
        class="w-full max-w-[1260px] p-[12.5px] gap-[13px]"
        classList={{ 'flex-row items-start': sideBySide() }}
      >
        <If
          when={ledger.overview}
          else={
            <>
              <View
                class="rounded-[3px] border border-line bg-paper p-4 gap-[13px]"
                classList={{ 'flex-1': sideBySide() }}
              >
                <View class="h-[75px] bg-subtle" />
                <View class="h-[138px] bg-subtle" />
              </View>
              <View
                class="bg-slip h-[150px] border border-line rounded-[3px]"
                classList={{ 'w-[300px]': sideBySide() }}
              />
            </>
          }
        >
          {(data) => (
            <>
              <Sheet data={data()} />
              <View class="min-w-0 gap-[11px]" classList={{ 'w-[300px]': sideBySide() }}>
                <Notes data={data()} />
              </View>
            </>
          )}
        </If>
      </View>
    </Scroll>
  );
}
