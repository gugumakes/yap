import { computeAccountPeriodMetrics } from './period';
import { token, computed, resource, signal, Text, View, windowSize, type Signal } from 'nsh';
import {
  Block,
  Row,
  Body,
  Caption,
  ConditionalText,
  Figure,
  FinePrint,
  Meta,
  Note,
  Problem,
} from '../primitives';
import { Bar, Dot, Grid, Line, Plot } from 'nsh/base/plot';
import type { AccountTreeNodeDto, CurrencyAmount } from '../api/types';
import {
  canComputeExactOpeningBalance,
  computeOpeningBalanceMap,
  computeRowDisplayRunningBalance,
  findAccountTreeNode,
  inferRootTypeFromName,
  isDisplaySignFlipped,
  isFlowAccount,
  type AccountPeriodMetrics,
} from './accountAnalysis';
import { nudgeIsoDate } from '../lib/date';
import { formatCompactCurrencyList as amounts, formatCurrencyMap } from '../lib/ledger/currency';
import { parsePostingAccountDisplay, rootLabel } from '../lib/ledger/account';
import { Register, type StatementAccount } from '../register';
import { choices, ledger, resetOn, t } from '../store';
import { Swatch, rootColor, ToolButton, compact, contentWidth, Icon, Modal, Section } from '../ui';
import { ReportLabel, Choices, Gauge } from './parts';

export function Statement(props: { prefix: string; raw: boolean; onToggleRaw: () => void }) {
  const showDetails = resetOn(() => props.prefix, false);
  const lifetime = resetOn(() => props.prefix, false);
  // Estimate the header and filter bar until the actual bounds arrive.
  const height = signal(windowSize().height - 80);
  // The shared tree reflects every register filter. Under a date window its
  // rollups are movements, so they cannot be used to reconstruct the opening.
  const sliced = () => {
    const f = ledger.filter;
    return !!(
      f.dateFrom ||
      f.project ||
      f.payee ||
      f.tag ||
      f.status ||
      f.kind ||
      f.link ||
      f.search?.trim()
    );
  };
  const snapshot = resource(
    () =>
      sliced()
        ? {
            asOfDate: ledger.effectiveAsOfDate,
            workspace: ledger.summary?.workspacePath,
            version: ledger.registerLoadedVersion,
          }
        : null,
    ({ asOfDate, version }) => ledger.readAccountTree(asOfDate, version),
  );
  const node = computed(() => {
    const tree = sliced() ? snapshot.state() === 'ready' && snapshot() : ledger.accountTree;
    return tree ? findAccountTreeNode(tree, props.prefix) : null;
  });
  const currentAmount = () =>
    node() ? amounts(balances().current) : snapshot.loading() ? t('Loading...') : '—';
  const root = computed(() => node()?.rootType ?? inferRootTypeFromName(props.prefix));
  const flow = () => isFlowAccount(root());
  const exact = computed(() =>
    canComputeExactOpeningBalance(ledger.filter, ledger.effectiveAsOfDate, node()),
  );
  // The register and the account tree arrive separately. An equivalent tree
  // must not invalidate the statement chart.
  const opening = computed(
    () => computeOpeningBalanceMap(node(), ledger.registerFinalBalance, exact()),
    {
      equals: (a, b) => {
        if (a.size !== b.size) return false;
        for (const [currency, value] of a) {
          const other = b.get(currency);
          if (other?.mantissa !== value.mantissa || other.scale !== value.scale) return false;
        }
        return true;
      },
    },
  );
  const account = computed<StatementAccount>(() => ({
    prefix: props.prefix,
    raw: props.raw,
    includeOpening: exact() && (!flow() || lifetime()),
    opening: opening(),
    rootType: root(),
  }));
  const loaded = computed(() => {
    let count = 0;
    const rows = ledger.registerRows;
    const end = ledger.registerPageEnd;
    for (let index = ledger.registerPageStart; index < end; index++) if (rows.has(index)) count++;
    return count;
  });
  const metrics = computed(() => {
    const { rootType, raw, opening, includeOpening } = account();
    return computeAccountPeriodMetrics(
      ledger.registerAccountStats,
      rootType,
      raw,
      opening,
      includeOpening,
    );
  });
  const balances = computed(() => {
    const current = (props.raw ? node()?.rollupBalances : node()?.displayRollupBalances) ?? [];
    const net =
      !ledger.registerAccountStats && ledger.registerFinalBalance?.length
        ? computeRowDisplayRunningBalance(
            ledger.registerFinalBalance,
            account().opening,
            false,
            root(),
            props.raw,
          )
        : metrics().netByCurrency;
    const opening = formatCurrencyMap(account().opening, {
      negateForDisplay: !props.raw && isDisplaySignFlipped(root()),
    });
    return { current, net, opening };
  });
  const progress = () => loaded() + ' / ' + ledger.registerTotalCount;
  const summaryRows = computed<[string, string, 'ink' | 'positive' | 'negative'][]>(() => {
    const m = metrics();
    if (flow())
      return [
        [t('Monthly avg'), m.monthlyAvgFormatted + ' ' + m.primaryCurrency, 'ink'],
        [t('Entries loaded'), progress(), 'ink'],
      ];
    const { inflowByCurrency: received, outflowByCurrency: paid } = m;
    return [
      [t('Inflow'), received.length ? amounts(received, { showPlus: true }) : '0.00', 'positive'],
      [t('Outflow'), paid.length ? amounts(paid) : '0.00', 'negative'],
    ];
  });
  const hero = () => (flow() ? balances().net : balances().current);
  const label = () =>
    !flow()
      ? t('Current Balance (Exact Native)')
      : root() === 'expenses'
        ? t('Period Spend')
        : t('Period Income');
  const small = () => compact() || height() < 530;
  const chartExpanded = signal(true);
  const chartFits = () => height() >= 615 && !compact();
  const showChart = () => chartFits() && chartExpanded();
  const iconButtons = () => small() || contentWidth() < 940;
  const paths = computed(() => {
    const segments = props.prefix.split(':');
    return segments.map((segment, i) => ({
      label: i === 0 ? rootLabel(root()) : segment,
      prefix: segments.slice(0, i + 1).join(':'),
    }));
  });
  const owner = () =>
    parsePostingAccountDisplay(props.prefix, ledger.knownOwners, ledger.ownerEmojis).ownerEmoji;
  const name = () => [owner(), paths().at(-1)?.label].filter(Boolean).join(' ');
  const open = (prefix: string) => {
    showDetails.set(false);
    void ledger.openAccountView(prefix);
  };

  return (
    <View
      class="flex-1 min-h-0 bg-paper"
      testID="account-statement"
      onLayout={({ bounds }) => height.set(bounds.size.height)}
    >
      <View class="px-4 py-2.5 gap-1.5 bg-paper">
        <Row class="flex-wrap justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Row class="flex-wrap gap-1">
              <Row
                role="button"
                accessibilityLabel={t('Clear account filter and show all accounts')}
                class="gap-0.5 px-1 py-0.5 hover:bg-hover rounded-[1.5px] focus-visible:outline-2 focus-visible:outline-accent"
                testID="account-back"
                onPress={() => void ledger.setFilter({ accountPrefix: null })}
              >
                <Icon name="chevron-left" size={12} tone="secondary" />
                <Text class="text-[12px] text-secondary font-bold">{t('Accounts')}</Text>
              </Row>
              <If when={!small()}>
                <Each of={paths().slice(0, -1)} key={(part) => part.prefix}>
                  {(part) => (
                    <Row
                      role="button"
                      onPress={() => open(part().prefix)}
                      class="gap-1 px-0.5 py-0.5 shrink rounded-[1.5px] hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      <Text class="text-[12px] text-muted/60">/</Text>
                      <FinePrint class="line-clamp-1">{part().label}</FinePrint>
                    </Row>
                  )}
                </Each>
              </If>
            </Row>
            <Row class="flex-wrap gap-2">
              <Swatch fixed color={rootColor(root())} />
              <Text
                role="header"
                class="font-display text-ink shrink line-clamp-1"
                style={{ fontSize: small() ? 19 : 22 }}
              >
                {name()}
              </Text>
              <View
                class="rounded-[1.5px] border border-dashed px-1.5 py-[1px]"
                classList={{
                  'border-warning/55 bg-warning-soft': flow(),
                  'border-accent/55 bg-selected': !flow(),
                }}
              >
                <ReportLabel tone={flow() ? 'warning' : 'accent'}>
                  {rootLabel(root())} · {flow() ? t('FLOW') : t('STOCK')}
                </ReportLabel>
              </View>
              <Block
                when={node()?.openDate && !small()}
                class="rounded-[1.5px] border border-line bg-slip px-1.5 py-[1px]"
              >
                <Text class="text-[11px] text-secondary tabular-nums">
                  {t('open {0}', node()?.openDate)}
                </Text>
              </Block>
              <Block
                when={node()?.isClosed}
                class="rounded-[1.5px] border border-dashed border-negative/55 bg-negative-soft px-1.5 py-[1px]"
              >
                <Text class="text-[11px] font-bold uppercase text-negative tabular-nums">
                  {t('closed {0}', node()?.closeDate ?? '')}
                </Text>
              </Block>
            </Row>
          </View>
          <Row class="flex-wrap gap-1.5">
            <Period />
            <If when={flow() && exact() && !small()}>
              <Cumulative lifetime={lifetime} />
            </If>
            <ToolButton
              label={props.raw ? t('Raw ±') : t('Display ±')}
              tone={props.raw ? 'selected' : 'default'}
              testID="statement-sign"
              onPress={props.onToggleRaw}
              accessibilityLabel={t('Toggle Display Sign vs Raw Double-Entry Sign')}
            />
            <ToolButton
              when={chartFits()}
              label={iconButtons() ? '' : showChart() ? t('Hide chart') : t('Show chart')}
              icon="chart-no-axes-combined"
              accessibilityLabel={showChart() ? t('Hide chart') : t('Show chart')}
              testID="statement-chart-toggle"
              tone={showChart() ? 'selected' : 'default'}
              onPress={() => chartExpanded.update((v) => !v)}
            />
            <ToolButton
              label={iconButtons() ? '' : t('Details')}
              icon={small() ? 'chart-no-axes-combined' : 'sliders'}
              accessibilityLabel={t('Account details')}
              testID="statement-details"
              onPress={() => showDetails.set(true)}
            />
            <ToolButton
              label={iconButtons() ? '' : t('Day Cards')}
              accessibilityLabel={t('Day Cards')}
              testID="statement-days"
              icon="list"
              onPress={() => void ledger.drillToTransactions({ accountPrefix: props.prefix })}
            />
            <ToolButton
              when={!flow() && node() && !node()!.isVirtual}
              label={small() ? '' : t('Assert EOD')}
              icon="scale"
              testID="statement-assert"
              accessibilityLabel={t('Add End-of-Day Balance Assertion for {0}', props.prefix)}
              disabled={ledger.isMutationsLocked}
              onPress={() => ledger.openNewBalanceAssertion(props.prefix)}
            />
            <ToolButton
              label={small() ? '' : flow() ? t('Record Flow') : t('Record Entry')}
              icon="plus"
              tone="primary"
              testID="statement-entry"
              accessibilityLabel={t('Record new entry for {0}', props.prefix)}
              disabled={ledger.isMutationsLocked}
              onPress={() => ledger.openNewTransaction(ledger.getSelectedRowDate(), props.prefix)}
            />
          </Row>
        </Row>
      </View>
      <View class="h-[3px] border-t border-b border-line" />
      <Row
        when={sliced() && snapshot.error()}
        class="gap-2 px-4 py-1.5 border-b border-dashed border-negative/60 bg-negative-soft"
      >
        <Problem role="alert" class="flex-1">
          {t('Failed to load workspace as of {0}', ledger.effectiveAsOfDate)}
        </Problem>
        <ToolButton label={t('Retry')} onPress={snapshot.refetch} />
      </Row>
      <View
        testID="statement-kpi"
        class="border-b border-dashed border-line bg-paper px-4"
        style={{ paddingVertical: small() ? 6 : 10 }}
      >
        <View class={compact() ? 'gap-2' : 'flex-row items-start gap-4'}>
          <View class="flex-1 min-w-0 gap-0.5">
            <ReportLabel>{label()}</ReportLabel>
            <Text
              class="font-display text-ink tabular-nums line-clamp-2"
              style={{ fontSize: hero().length > 1 || small() ? 17 : 22 }}
            >
              {flow() ? amounts(hero()) : currentAmount()}
            </Text>
            <FinePrint class="tabular-nums line-clamp-1">
              {flow()
                ? t('Lifetime: {0}', currentAmount())
                : t('Net Δ') + '  ' + amounts(balances().net, { showPlus: true })}
            </FinePrint>
          </View>
          <If when={!compact()}>
            <View class="w-px self-stretch bg-line" />
            <View class="flex-1 min-w-0 gap-0.5">
              <ReportLabel>
                {flow()
                  ? ledger.registerAccountStats
                    ? t('{0} postings', metrics().postingCount)
                    : '—'
                  : t('Entries loaded') + ' · ' + progress()}
              </ReportLabel>
              <Each of={summaryRows()} key="index">
                {(row) => (
                  <View class="flex-row justify-between gap-2">
                    <FinePrint>{row()[0]}</FinePrint>
                    <Text class={`text-[12px] font-bold tabular-nums text-${row()[2]}`}>
                      {row()[1]}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={contentWidth() >= 760}>
            <View class="w-px self-stretch bg-line" />
            <View class="flex-1 min-w-0">
              <Aside flow={flow()} node={node()} metrics={metrics()} />
            </View>
          </If>
        </View>
      </View>
      <Block
        when={showChart()}
        testID="statement-chart"
        class="border-b border-dashed border-line bg-paper px-4 py-2.5"
      >
        <History metrics={metrics()} flow={flow()} includeOpening={account().includeOpening} />
      </Block>
      <View class="flex-1 min-h-0 px-3 py-2">
        <Register account={account()} />
      </View>
      <If when={showDetails()}>
        <Modal title={t('Account details')} onClose={() => showDetails.set(false)} width={585}>
          <View class="gap-1">
            <Text class="text-ink font-semibold">{props.prefix}</Text>
            <Note>
              {[
                flow() ? t('FLOW') : t('STOCK'),
                node()?.openDate && t('open {0}', node()?.openDate),
                node()?.isClosed && t('closed {0}', node()?.closeDate ?? ''),
                ...(node()?.allowedCurrencies ?? []),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Note>
            <Block when={paths().length > 1} class="flex-row flex-wrap gap-1">
              <Each of={paths().slice(0, -1)} key={(part) => part.prefix}>
                {(part) => (
                  <ToolButton
                    label={part().label}
                    tone="ghost"
                    icon="chevron-left"
                    onPress={() => open(part().prefix)}
                  />
                )}
              </Each>
            </Block>
          </View>
          <View class="gap-2">
            <If when={node()}>
              <Amount title={t('Current Balance (Exact Native)')} items={balances().current} />
            </If>
            <If when={exact()}>
              <Amount title={t('Opening balance')} items={balances().opening} />
            </If>
            <Amount title={t('Net Δ')} items={balances().net} signed />
            <Block when={flow() && exact()} class="items-start">
              <Cumulative lifetime={lifetime} />
            </Block>
          </View>
          <View class="border-t border-dashed border-line pt-3 gap-2">
            <Caption class="font-medium">
              {t('Entries loaded')} · {loaded()} / {ledger.registerTotalCount}
              {ledger.registerAccountStats &&
                ' · ' +
                  t('{0} transactions', metrics().txCount) +
                  ' · ' +
                  t('{0} postings', metrics().postingCount)}
            </Caption>
            <Amount title={t('Inflow')} items={metrics().inflowByCurrency} />
            <Amount
              title={flow() ? t('Offsets / refunds') : t('Outflow')}
              items={flow() ? metrics().refundByCurrency : metrics().outflowByCurrency}
            />
            <Note when={flow() && metrics().primaryCurrency}>
              {t('Monthly avg')} · {metrics().monthlyAvgFormatted} {metrics().primaryCurrency}
            </Note>
          </View>
          <History metrics={metrics()} flow={flow()} includeOpening={account().includeOpening} />
          <Aside flow={flow()} node={node()} metrics={metrics()} />
          <If when={node()?.children.length}>
            <Section title={t('Rollup across {0} sub-accounts', node()?.children.length)} />
            <Each of={node()?.children ?? []} key={(child) => child.name}>
              {(child) => (
                <Row
                  role="button"
                  class="gap-2 border-t border-dashed border-line pt-3 hover:bg-hover/60"
                  onPress={() => open(child().name)}
                >
                  <Body class="font-medium flex-1">{child().segment}</Body>
                  <Meta class="tabular-nums max-w-[60%]">
                    {amounts(props.raw ? child().rollupBalances : child().displayRollupBalances)}
                  </Meta>
                  <Icon name="chevron-right" size={14} tone="accent" />
                </Row>
              )}
            </Each>
          </If>
        </Modal>
      </If>
    </View>
  );
}

function Period() {
  const start = () => ({
    '30d': nudgeIsoDate(ledger.effectiveAsOfDate, -30),
    '90d': nudgeIsoDate(ledger.effectiveAsOfDate, -90),
    ytd: ledger.effectiveAsOfDate.slice(0, 4) + '-01-01',
    all: null,
  });
  const ranges = computed(() => choices({ '30d': '30D', '90d': '90D', ytd: 'YTD', all: 'ALL' }));
  const chosen = () =>
    ledger.filter.dateTo === ledger.defaultDateTo
      ? (ranges().find(([key]) => start()[key] === ledger.filter.dateFrom)?.[0] ?? null)
      : null;
  return (
    <Choices
      id="account-period"
      label={t('Account time range')}
      value={chosen()}
      options={ranges()}
      onChange={(key) =>
        void ledger.setFilter({ dateFrom: start()[key], dateTo: ledger.defaultDateTo })
      }
    />
  );
}

function Cumulative(props: { lifetime: Signal<boolean> }) {
  return (
    <Choices
      id="statement-cumulative"
      label={t('Running balance')}
      value={props.lifetime() ? 'all' : 'period'}
      options={choices({ period: 'Period', all: 'Lifetime' })}
      onChange={(key) => props.lifetime.set(key === 'all')}
    />
  );
}

function Amount(props: { title: string; items: CurrencyAmount[]; signed?: boolean }) {
  return (
    <View class="flex-row flex-wrap gap-2 justify-between">
      <Note>{props.title}</Note>
      <Figure class="font-semibold">{amounts(props.items, { showPlus: props.signed })}</Figure>
    </View>
  );
}

function Aside(props: {
  node: AccountTreeNodeDto | null;
  metrics: AccountPeriodMetrics;
  flow: boolean;
}) {
  return (
    <View class="gap-1">
      <ReportLabel>{props.flow ? t('Top Payees') : t('EOD Reconciliation')}</ReportLabel>
      <If
        when={props.flow}
        else={
          <If
            when={props.node?.latestAssertion}
            else={<FinePrint>{t('No EOD assertion recorded')}</FinePrint>}
          >
            {(a) => (
              <View class="gap-1">
                <Row class="gap-1.5 flex-wrap">
                  <View
                    class="rounded-[1.5px] border border-dashed px-1.5 py-[1px]"
                    classList={{
                      'border-positive/55 bg-positive-soft': a().passed,
                      'border-negative/60 bg-negative-soft': !a().passed,
                    }}
                  >
                    <Text
                      class="text-[11px] font-bold uppercase tabular-nums"
                      style={{ color: token(a().passed ? 'positive' : 'negative') }}
                    >
                      {a().passed ? t('Passed') : t('Failed')}
                    </Text>
                  </View>
                  <Text class="text-[12px] text-ink font-bold tabular-nums">{a().date}</Text>
                </Row>
                <Text class="text-[12px] text-ink tabular-nums">
                  {amounts([{ amount: a().actual, currency: a().currency }])}
                </Text>
                <ConditionalText when={!a().passed} class="text-negative text-[12px] tabular-nums">
                  {t('Expected')} {amounts([{ amount: a().expected, currency: a().currency }])} · Δ{' '}
                  {a().difference}
                </ConditionalText>
              </View>
            )}
          </If>
        }
      >
        <FinePrint when={!props.metrics.topPayees.length}>
          {t('No payee breakdown in current window')}
        </FinePrint>
        <Each of={props.metrics.topPayees} key={(p) => p.payee}>
          {(payee) => {
            const filled = () =>
              Math.max(payee().sharePct > 0 ? 1 : 0, Math.round(payee().sharePct / 10));
            return (
              <Row class="gap-1.5">
                <Text class="text-[12px] text-secondary w-20 line-clamp-1">
                  {payee().payee || t('(Unattributed)')}
                </Text>
                <Gauge dense filled={filled()} />
                <Text class="text-[11px] text-muted tabular-nums w-8 text-right">
                  {payee().sharePct}%
                </Text>
              </Row>
            );
          }}
        </Each>
      </If>
    </View>
  );
}

function History(props: { metrics: AccountPeriodMetrics; flow: boolean; includeOpening: boolean }) {
  const series = computed(() =>
    props.flow
      ? props.metrics.monthlyBars.map((p) => ({
          date: p.month,
          value: p.value,
          formatted: p.formatted,
          assertion: null,
        }))
      : props.metrics.stepPoints,
  );
  const selected = resetOn<number | null>(series, null);
  const focus = () => series()[selected() ?? series().length - 1];
  const title = () =>
    props.flow
      ? t('Monthly flow')
      : props.includeOpening
        ? t('Running balance')
        : t('Filtered activity cumulative (from 0)');
  const value = () => {
    const item = focus();
    if (!ledger.registerAccountStats) return '—';
    if (!item) return t('No matching register entries');
    const assertion = item.assertion ? (item.assertion === 'pass' ? t('Passed') : t('Failed')) : '';
    return [item.date, item.formatted + ' ' + props.metrics.primaryCurrency, assertion]
      .filter(Boolean)
      .join(' · ');
  };
  return (
    <View class="gap-1">
      <View class="flex-row items-baseline justify-between gap-2">
        <ReportLabel>{title()}</ReportLabel>
        <Text class="text-[12px] text-ink tabular-nums font-semibold">{value()}</Text>
      </View>
      <If when={series().length}>
        <Plot
          data={series()}
          colorScale={{
            type: 'ordinal',
            domain: ['pass', 'fail', 'none'],
            range: [token('positive'), token('negative'), token('accent')],
          }}
          style={{ height: 58, marginHorizontal: 4 }}
          accessibilityLabel={title()}
          accessibilityValue={{ text: value() }}
          onHoverChange={({ index }) => selected.set(index)}
          crossLineClass="w-px h-full bg-muted/60"
          xScale={
            props.flow
              ? { type: 'band', paddingInner: 0.3, paddingOuter: 0.15, maxBandWidth: 42 }
              : { type: 'point' }
          }
        >
          <Grid ticks={3} class="stroke-line" />
          <Grid y={[0]} class="stroke-strong" />
          <If
            when={props.flow}
            else={
              <Line
                y="value"
                curve="stepAfter"
                style={{ stroke: token('accent'), strokeWidth: 2 }}
              />
            }
          >
            <Bar value="value" cornerRadii={0} class="fill-series-expenses" inactiveOpacity={0.6} />
          </If>
          <If when={props.flow}>
            <Grid
              y={[props.metrics.monthlyAvg]}
              class="stroke-ink/50"
              style={{ strokeDasharray: '4 3' }}
            />
          </If>
          <If when={!props.flow}>
            <Dot
              value="value"
              color={(_, i) => series()[i]?.assertion ?? 'none'}
              r={(_, i) => (series()[i]?.assertion ? 4.5 : 2.5)}
            />
          </If>
        </Plot>
      </If>
    </View>
  );
}
