import { computed, linkedSignal, resource, signal, Text, View, windowSize } from 'nsh';
import { Bar, Dot, Grid, Line, Plot } from 'nsh/base/plot';
import type { AccountTreeNodeDto, CurrencyAmount, RegisterRowDto } from '../api/types';
import {
  canComputeExactOpeningBalance,
  computeAccountPeriodMetrics,
  computeOpeningBalanceMap,
  computeRowDisplayRunningBalance,
  findAccountTreeNode,
  inferRootTypeFromName,
  isFlowAccount,
  isDisplaySignFlipped,
  type AccountPeriodMetrics,
} from '../features/accounts/accountAnalysis';
import { nudgeIsoDate } from '../lib/date';
import { formatCompactCurrencyList as amounts, formatCurrencyMap } from '../lib/ledger/currency';
import { parsePostingAccountDisplay, rootLabel } from '../lib/ledger/account';
import { Register, type StatementAccount } from '../register';
import { ledger, t } from '../store';
import { Button, colors, compact, contentWidth, Icon, Modal, Section } from '../ui';
import { Choices, gold } from './parts';

export function Statement(props: { prefix: string; raw: boolean; onToggleRaw: () => void }) {
  const showDetails = linkedSignal(() => {
    void props.prefix;
    return false;
  });
  const lifetime = linkedSignal(() => {
    void props.prefix;
    return false;
  });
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
    ({ asOfDate }) => ledger.api.getAccountTree({ asOfDate }),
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
  // must not invalidate the statement or its chronological posting scan.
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
  const entries = computed(() => {
    const rows: RegisterRowDto[] = [];
    const source = ledger.registerRows;
    const end = ledger.registerPageEnd;
    for (let index = ledger.registerPageStart; index < end; index++) {
      const row = source.get(index);
      if (row) rows.push(row);
    }
    return rows;
  });
  // Only the fallback currency is read from the node by computeAccountPeriodMetrics.
  const fallbackCurrency = (n: AccountTreeNodeDto | null) =>
    n?.rollupBalances[0]?.currency ?? n?.allowedCurrencies[0];
  const metricsNode = computed(node, {
    equals: (a, b) => fallbackCurrency(a) === fallbackCurrency(b),
  });
  const metrics = computed(() => {
    const { prefix, rootType, raw, opening, includeOpening } = account();
    return computeAccountPeriodMetrics(
      entries(),
      prefix,
      rootType,
      raw,
      opening,
      includeOpening,
      metricsNode(),
    );
  });
  const balances = computed(() => {
    const current = (props.raw ? node()?.rollupBalances : node()?.displayRollupBalances) ?? [];
    const net = ledger.registerFinalBalance?.length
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
  const partialPage = () => entries().length < ledger.registerTotalCount;
  const name = () => [owner(), paths().at(-1)?.label].filter(Boolean).join(' ');
  const open = (prefix: string) => {
    showDetails.set(false);
    void ledger.openAccountView(prefix);
  };

  return (
    <View
      class="flex-1 min-h-0"
      testID="account-statement"
      onLayout={({ bounds }) => height.set(bounds.size.height)}
      style={{
        paddingHorizontal: compact() ? 14 : 24,
        paddingVertical: small() ? 10 : 18,
        gap: small() ? 8 : 12,
      }}
    >
      <View class="flex-row items-center gap-2">
        <View class="flex-1 gap-1">
          <View class="flex-row items-center gap-1">
            <View
              role="button"
              accessibilityLabel={t('Clear account filter and show all accounts')}
              class="flex-row gap-1 py-1 items-center hover:bg-selected rounded-md focus-visible:outline-2 focus-visible:outline-accent"
              testID="account-back"
              onPress={() => void ledger.setFilter({ accountPrefix: null })}
            >
              <Icon name="arrow-left" size={14} color={colors().accent} />
              <Text class="text-[13px] text-accent font-semibold">{t('Accounts')}</Text>
            </View>
            <If when={!small()}>
              <Each of={paths().slice(0, -1)} key={(part) => part.prefix}>
                {(part) => (
                  <View
                    role="button"
                    onPress={() => open(part().prefix)}
                    class="flex-row items-center gap-1 py-1 shrink rounded-md hover:bg-selected focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    <Icon name="chevron-right" size={12} color={colors().muted} />
                    <Text class="text-[13px] text-muted" style={{ numberOfLines: 1 }}>
                      {part().label}
                    </Text>
                  </View>
                )}
              </Each>
            </If>
          </View>
          <Text
            role="header"
            class="font-semibold text-ink"
            style={{ numberOfLines: 1, fontSize: small() ? 21 : 26 }}
          >
            {name()}
          </Text>
        </View>
        <Button
          label={iconButtons() ? '' : t('Day Cards')}
          accessibilityLabel={t('Day Cards')}
          testID="statement-days"
          icon="list"
          small={small()}
          onPress={() => void ledger.drillToTransactions({ accountPrefix: props.prefix })}
        />
        <If when={!flow() && node() && !node()!.isVirtual}>
          <Button
            label={small() ? '' : t('Assert EOD')}
            icon="scale"
            small={small()}
            testID="statement-assert"
            accessibilityLabel={t('Add End-of-Day Balance Assertion for {0}', props.prefix)}
            disabled={ledger.isMutationsLocked}
            onPress={() => ledger.openNewBalanceAssertion(props.prefix)}
          />
        </If>
        <Button
          label={small() ? '' : flow() ? t('Record Flow') : t('Record Entry')}
          icon="plus"
          small={small()}
          tone="primary"
          testID="statement-entry"
          accessibilityLabel={t('Record new entry for {0}', props.prefix)}
          disabled={ledger.isMutationsLocked}
          onPress={() => ledger.openNewTransaction(ledger.getSelectedRowDate(), props.prefix)}
        />
      </View>
      <View class="flex-row items-center flex-wrap gap-2">
        <Period />
        <If when={flow() && exact() && !small()}>
          <Cumulative value={lifetime()} onChange={lifetime.set} />
        </If>
        <View class="grow" />
        <Button
          label={props.raw ? t('Raw ±') : t('Display ±')}
          tone={props.raw ? 'selected' : 'default'}
          small
          testID="statement-sign"
          onPress={props.onToggleRaw}
          accessibilityLabel={t('Toggle Display Sign vs Raw Double-Entry Sign')}
        />
        <If when={chartFits()}>
          <Button
            label={iconButtons() ? '' : showChart() ? t('Hide chart') : t('Show chart')}
            icon="chart-no-axes-combined"
            small
            accessibilityLabel={showChart() ? t('Hide chart') : t('Show chart')}
            testID="statement-chart-toggle"
            tone={showChart() ? 'selected' : 'default'}
            onPress={() => chartExpanded.update((v) => !v)}
          />
        </If>
        <Button
          label={iconButtons() ? '' : t('Details')}
          small
          icon={small() ? 'chart-no-axes-combined' : 'sliders'}
          accessibilityLabel={t('Account details')}
          testID="statement-details"
          onPress={() => showDetails.set(true)}
        />
      </View>
      <If when={sliced() && snapshot.error()}>
        <View class="flex-row items-center gap-2">
          <Text role="alert" class="text-sm text-negative flex-1">
            {t('Failed to load workspace as of {0}', ledger.effectiveAsOfDate)}
          </Text>
          <Button small label={t('Retry')} onPress={snapshot.refetch} />
        </View>
      </If>
      <If
        when={showChart()}
        else={
          <If when={height() > 415}>
            <Text
              class="text-[14px] font-medium text-ink tabular-nums"
              style={{ numberOfLines: 2 }}
            >
              {label()} · {flow() ? amounts(hero()) : currentAmount()}
            </Text>
          </If>
        }
      >
        <View
          testID="statement-chart"
          class="flex-row gap-4 items-center rounded-[3px] border border-line bg-paper py-4 px-5"
        >
          <View class="flex-1 gap-1.5">
            <Text class="text-xs text-muted font-medium">{label()}</Text>
            <Text
              class="text-ink font-semibold tabular-nums"
              style={{ fontSize: hero().length > 1 ? 16 : 21, numberOfLines: 3 }}
            >
              {flow() ? amounts(hero()) : currentAmount()}
            </Text>
            <Text class="text-[13px] text-muted tabular-nums" style={{ numberOfLines: 2 }}>
              {flow()
                ? t('Lifetime: {0}', currentAmount())
                : t('Net Δ') + '  ' + amounts(balances().net, { showPlus: true })}
            </Text>
          </View>
          <View class="w-px self-stretch bg-line" />
          <View class="flex-1">
            <History
              metrics={metrics()}
              flow={flow()}
              includeOpening={account().includeOpening}
              partial={partialPage()}
            />
          </View>
          <If when={contentWidth() >= 950}>
            <View class="w-px self-stretch bg-line" />
            <View class="flex-1">
              <Aside flow={flow()} node={node()} metrics={metrics()} />
            </View>
          </If>
        </View>
      </If>
      <Register account={account()} />
      <If when={showDetails()}>
        <Modal title={t('Account details')} onClose={() => showDetails.set(false)} width={585}>
          <View class="gap-1">
            <Text class="text-ink font-semibold">{props.prefix}</Text>
            <Text class="text-muted text-sm">
              {[
                flow() ? t('FLOW') : t('STOCK'),
                node()?.openDate && t('open {0}', node()?.openDate),
                node()?.isClosed && t('closed {0}', node()?.closeDate ?? ''),
                ...(node()?.allowedCurrencies ?? []),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <If when={paths().length > 1}>
              <View class="flex-row flex-wrap gap-1">
                <Each of={paths().slice(0, -1)} key={(part) => part.prefix}>
                  {(part) => (
                    <Button
                      small
                      label={part().label}
                      tone="ghost"
                      icon="chevron-left"
                      onPress={() => open(part().prefix)}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
          <View class="gap-2">
            <If when={node()}>
              <Amount title={t('Current Balance (Exact Native)')} items={balances().current} />
            </If>
            <If when={exact()}>
              <Amount title={t('Opening balance')} items={balances().opening} />
            </If>
            <Amount title={t('Net Δ')} items={balances().net} signed />
            <If when={flow() && exact()}>
              <View class="items-start">
                <Cumulative value={lifetime()} onChange={lifetime.set} />
              </View>
            </If>
          </View>
          <View class="border-t border-line pt-3 gap-2">
            <Text class="text-xs font-medium text-muted">
              {t('Entries loaded')} · {entries().length} / {ledger.registerTotalCount} ·{' '}
              {t('{0} postings', metrics().postingCount)}
            </Text>
            <Amount title={t('Inflow')} items={metrics().inflowByCurrency} />
            <Amount
              title={flow() ? t('Offsets / refunds') : t('Outflow')}
              items={flow() ? metrics().refundByCurrency : metrics().outflowByCurrency}
            />
            <If when={flow() && metrics().primaryCurrency}>
              <Text class="text-sm text-muted">
                {t('Monthly avg')} · {metrics().monthlyAvgFormatted} {metrics().primaryCurrency}
              </Text>
            </If>
          </View>
          <History
            metrics={metrics()}
            flow={flow()}
            includeOpening={account().includeOpening}
            partial={partialPage()}
          />
          <Aside flow={flow()} node={node()} metrics={metrics()} />
          <If when={node()?.children.length}>
            <Section title={t('Rollup across {0} sub-accounts', node()?.children.length)} />
            <Each of={node()?.children ?? []} key={(child) => child.name}>
              {(child) => (
                <View
                  role="button"
                  class="flex-row items-center gap-2 border-t border-line pt-3 hover:bg-subtle"
                  onPress={() => open(child().name)}
                >
                  <Text class="text-ink font-medium text-sm flex-1">{child().segment}</Text>
                  <Text class="text-muted text-[13px] tabular-nums max-w-[60%]">
                    {amounts(props.raw ? child().rollupBalances : child().displayRollupBalances)}
                  </Text>
                  <Icon name="chevron-right" size={14} color={colors().accent} />
                </View>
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
  const ranges = [
    ['30d', '30D'],
    ['90d', '90D'],
    ['ytd', 'YTD'],
    ['all', 'ALL'],
  ] as const;
  const chosen = () => ranges.find(([key]) => start()[key] === ledger.filter.dateFrom)?.[0] ?? null;
  return (
    <Choices
      id="account-period"
      label={t('Account time range')}
      value={chosen()}
      options={ranges.map(([key, label]) => [key, t(label)] as const)}
      onChange={(key) =>
        void ledger.setFilter({ dateFrom: start()[key], dateTo: ledger.defaultDateTo })
      }
    />
  );
}

function Cumulative(props: { value: boolean; onChange: (value: boolean) => void }) {
  return (
    <Choices
      id="statement-cumulative"
      label={t('Running balance')}
      value={props.value ? 'all' : 'period'}
      options={
        [
          ['period', t('Period')],
          ['all', t('Lifetime')],
        ] as const
      }
      onChange={(key) => props.onChange(key === 'all')}
    />
  );
}

function Amount(props: { title: string; items: CurrencyAmount[]; signed?: boolean }) {
  return (
    <View class="flex-row flex-wrap gap-2 justify-between">
      <Text class="text-sm text-muted">{props.title}</Text>
      <Text class="text-sm font-semibold text-ink tabular-nums">
        {amounts(props.items, { showPlus: props.signed })}
      </Text>
    </View>
  );
}

function Aside(props: {
  node: AccountTreeNodeDto | null;
  metrics: AccountPeriodMetrics;
  flow: boolean;
}) {
  return (
    <View class="gap-2">
      <Text class="text-xs text-muted font-medium">
        {props.flow ? t('Top Payees') : t('EOD Reconciliation')}
      </Text>
      <If
        when={props.flow}
        else={
          <If
            when={props.node?.latestAssertion}
            else={<Text class="text-[13px] text-muted">{t('No EOD assertion recorded')}</Text>}
          >
            {(a) => (
              <View class="gap-1.5">
                <View class="flex-row items-center gap-2">
                  <Icon
                    name={a().passed ? 'circle-check' : 'circle-alert'}
                    size={16}
                    color={a().passed ? colors().positive : colors().negative}
                  />
                  <Text class="text-sm text-ink font-semibold tabular-nums">{a().date}</Text>
                  <Text
                    class="text-xs font-medium"
                    style={{ color: a().passed ? colors().positive : colors().negative }}
                  >
                    {a().passed ? t('Passed') : t('Failed')}
                  </Text>
                </View>
                <Text class="text-sm text-ink tabular-nums">
                  {amounts([{ amount: a().actual, currency: a().currency }])}
                </Text>
                <If when={!a().passed}>
                  <Text class="text-negative text-[13px] tabular-nums">
                    {t('Expected')} {amounts([{ amount: a().expected, currency: a().currency }])} ·
                    Δ {a().difference}
                  </Text>
                </If>
              </View>
            )}
          </If>
        }
      >
        <If when={!props.metrics.topPayees.length}>
          <Text class="text-[13px] text-muted">{t('No payee breakdown in current window')}</Text>
        </If>
        <Each of={props.metrics.topPayees} key={(p) => p.payee}>
          {(payee) => (
            <View class="flex-row items-center gap-2">
              <Text class="text-[13px] text-ink flex-1" style={{ numberOfLines: 1 }}>
                {payee().payee || t('(Unattributed)')}
              </Text>
              <Text class="text-[13px] text-ink tabular-nums font-medium">
                {payee().amount} {payee().currency}
              </Text>
              <Text class="text-xs text-muted tabular-nums">{payee().sharePct}%</Text>
            </View>
          )}
        </Each>
      </If>
    </View>
  );
}

function History(props: {
  metrics: AccountPeriodMetrics;
  flow: boolean;
  includeOpening: boolean;
  partial: boolean;
}) {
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
  const selected = linkedSignal<number | null>(() => {
    series();
    return null;
  });
  const focus = () => series()[selected() ?? series().length - 1];
  const title = () =>
    props.flow
      ? t('Monthly flow')
      : props.includeOpening
        ? t('Running balance')
        : t('Filtered activity cumulative (from 0)');
  const value = () => {
    const item = focus();
    if (!item) return t('No matching register entries');
    const assertion = item.assertion ? (item.assertion === 'pass' ? t('Passed') : t('Failed')) : '';
    return [item.date, item.formatted + ' ' + props.metrics.primaryCurrency, assertion]
      .filter(Boolean)
      .join(' · ');
  };
  return (
    <View class="gap-1.5">
      <Text class="text-xs text-muted font-medium">
        {title()}
        {props.partial ? ' · ' + t('Entries loaded') : ''}
      </Text>
      <If when={series().length}>
        <Plot
          data={series()}
          colorScale={{
            type: 'ordinal',
            domain: ['pass', 'fail', 'none'],
            range: [colors().positive, colors().negative, colors().accent],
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
          <Grid y={[0]} class="stroke-muted/50" />
          <If
            when={props.flow}
            else={
              <Line
                y="value"
                curve="stepAfter"
                style={{ stroke: colors().accent, strokeWidth: 2 }}
              />
            }
          >
            <Bar
              value="value"
              cornerRadii={{ topLeft: 3, topRight: 3 }}
              style={{ fill: gold }}
              inactiveOpacity={0.6}
            />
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
      <Text class="text-[13px] text-ink tabular-nums font-medium">{value()}</Text>
    </View>
  );
}
