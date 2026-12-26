import { trackScroll } from '../runtime';
import { computed, effect, Scroll, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import type { BudgetEnvelopeEvaluationDto, OverviewDto, TransactionDto } from '../../src/api/types';
import { autoAllocationNotice } from '../../src/features/budgets/budgetSeries';
import { formatCalendarDate, formatShortMonth } from '../../src/lib/date';
import { formatAmountDisplay } from '../../src/lib/decimal';
import { recentAmounts, recentTransactions, savingsRate } from './model';
import { ledger, t } from '../store';
import { Button, colors, compact, contentWidth, Empty, Icon, Panel, Section } from '../ui';
import { Breakdown, stacked, Trends, valueLabel } from './Charts';
import { Landscape } from './Landscape';

type Data = { data: OverviewDto };

function Summary(props: Data & { showRates: () => void }) {
  const total = () => (props.data.isFiltered ? props.data.monthlyNetSavings : props.data.netWorth);
  const stats = computed(() =>
    props.data.isFiltered
      ? [
          [t('Income'), valueLabel(props.data.monthlyIncome)],
          [t('Expenses'), valueLabel(props.data.monthlyExpenses)],
        ]
      : [
          [t('Assets'), valueLabel(props.data.assets)],
          [t('Liabilities'), valueLabel(props.data.liabilities)],
        ],
  );
  const narrow = () => contentWidth() < 580;
  return (
    <View class="overflow-hidden rounded-2xl bg-[#104e43]">
      <Landscape />
      <If when={narrow()}>
        <View class="absolute inset-0 bg-linear-to-r from-[#0a453c] to-[#0a453c]/25" />
      </If>
      <View
        class="items-start gap-2"
        style={{ paddingHorizontal: narrow() ? 18 : 28, paddingVertical: narrow() ? 18 : 23 }}
      >
        <View class="flex-row items-center gap-2">
          <Text class="text-[15px] font-medium text-[#d2eade]">
            {props.data.isFiltered ? t('Filtered Net Impact') : t('Net worth')}
          </Text>
          <Text class="text-[11px] font-semibold text-[#edfff4] bg-white/15 px-1.5 py-0.5 rounded">
            {props.data.displayCurrency}
          </Text>
        </View>
        <Text
          class="text-white font-semibold tracking-tight tabular-nums"
          testID="dashboard-total"
          adjustsFontSizeToFit
          style={{
            fontSize: narrow() ? 32 : 42,
            numberOfLines: 1,
            maxWidth: narrow() ? '100%' : '54%',
          }}
        >
          {valueLabel(total())}
        </Text>
        <View class="flex-row items-center gap-6 mt-2">
          <Each of={stats()} key="index">
            {(stat, i) => (
              <>
                <If when={i()}>
                  <View class="w-px h-8 bg-white/25" />
                </If>
                <View class="gap-0.5 min-w-0 shrink">
                  <Text class="text-[13px] text-[#cce6d9]">{stat()[0]}</Text>
                  <Text
                    class="text-white font-medium tabular-nums"
                    adjustsFontSizeToFit
                    style={{ numberOfLines: 1, fontSize: narrow() ? 16 : 18 }}
                  >
                    {stat()[1]}
                  </Text>
                </View>
              </>
            )}
          </Each>
        </View>
        <If when={props.data.fxCoverageStatus !== 'complete'}>
          <Pressable
            class="mt-1 flex-row items-center gap-1.5 hover:opacity-80"
            onPress={props.showRates}
          >
            <View class="size-1.5 bg-[#ffd18b] rounded-full" />
            <Text class="text-xs text-[#ffe0aa]">
              {props.data.fxCoverageStatus === 'stale'
                ? t('Stale FX quote')
                : t('Incomplete exchange rates')}
            </Text>
            <Icon name="chevron-right" color="#ffe0aa" size={12} />
          </Pressable>
        </If>
      </View>
    </View>
  );
}

function Recent(props: Data) {
  const entries = signal<TransactionDto[]>([]);
  const error = signal('');
  effect(() => {
    const version = ledger.summary?.snapshotVersion;
    const filter = { ...ledger.filter, dateTo: ledger.filter.dateTo ?? ledger.registerCutoff };
    let valid = true;
    entries.set([]);
    error.set('');
    if (version === undefined) return;
    void recentTransactions(
      (offset) => ledger.api.queryRegister({ filter, offset, limit: 32, sortDirection: 'desc' }),
      version,
      props.data.matchedTxCount,
      () => valid,
    )
      .then((list) => {
        if (valid) entries.set(list);
      })
      .catch((err) => {
        if (valid) error.set(String(err));
      });
    return () => {
      valid = false;
    };
  });
  return (
    <Panel class={stacked() ? 'gap-1' : 'flex-1 min-w-0 gap-1'}>
      <Section title={t('Recent transactions')}>
        <If when={props.data.pendingTxCount}>
          <Button
            small
            tone="selected"
            icon="clock"
            label={t('{0} pending', props.data.pendingTxCount)}
            onPress={() => ledger.drillToTransactions({ status: 'pending' })}
          />
        </If>
        <Button
          small
          tone="ghost"
          label={t('View all')}
          onPress={() => ledger.navigate('transactions')}
        />
      </Section>
      <If when={error()}>
        <Text role="alert" class="text-negative text-sm">
          {error()}
        </Text>
      </If>
      <If when={!error() && props.data.matchedTxCount === 0}>
        <Empty text={t('No transactions')} />
      </If>
      <Each of={entries()} key={(tx) => tx.id}>
        {(tx) => {
          const summary = computed(() => recentAmounts(tx()));
          const posting = () => summary().first;
          const outflow = () => summary().amounts[0]?.amount.startsWith('-');
          return (
            <Pressable
              class="flex-row items-center gap-3 rounded-lg hover:bg-subtle py-2"
              onPress={() => ledger.openEditTransaction(tx())}
            >
              <View class="size-9 items-center justify-center bg-subtle rounded-full">
                <Icon
                  name={
                    summary().transfer
                      ? 'arrow-left-right'
                      : outflow()
                        ? 'arrow-up-right'
                        : 'arrow-down-left'
                  }
                  color={
                    summary().transfer
                      ? colors().muted
                      : outflow()
                        ? colors().negative
                        : colors().positive
                  }
                  size={17}
                />
              </View>
              <View class="min-w-0 flex-1 gap-1">
                <Text class="truncate font-medium text-sm text-ink">
                  {tx().memo || posting()?.payee || t('Journal Entry')}
                </Text>
                <Text class="truncate text-xs text-muted">
                  {formatCalendarDate(new Date(tx().date + 'T00:00:00Z'), 'date')} ·{' '}
                  {posting()?.account}
                </Text>
              </View>
              <View class="items-end gap-1 max-w-[52%]">
                <Each of={summary().amounts} key="index">
                  {(amount) => (
                    <Text
                      class="text-sm font-medium tabular-nums"
                      adjustsFontSizeToFit
                      style={{
                        numberOfLines: 1,
                        color:
                          !summary().transfer && !amount().amount.startsWith('-')
                            ? colors().positive
                            : colors().ink,
                      }}
                    >
                      {formatAmountDisplay(amount().amount, { showPlus: !summary().transfer })}{' '}
                      {amount().currency}
                    </Text>
                  )}
                </Each>
                <If when={tx().status === 'pending'}>
                  <Text class="text-xs text-warning">{t('Pending')}</Text>
                </If>
              </View>
            </Pressable>
          );
        }}
      </Each>
    </Panel>
  );
}

function Notices(props: Data) {
  const warnings = signal<{ env: BudgetEnvelopeEvaluationDto; label: string; amount: string }[]>(
    [],
  );
  const failed = signal(false);
  effect(() => {
    const date = props.data.asOfDate;
    const version = ledger.summary?.snapshotVersion;
    warnings.set([]);
    failed.set(false);
    if (!ledger.summary?.hasAutoAllocateRules) return;
    let valid = true;
    void ledger.api
      .getBudgetOverview({ asOfDate: date })
      .then((snapshot) => {
        if (!valid || snapshot.snapshotVersion !== version || snapshot.asOfDate !== date) return;
        warnings.set(
          snapshot.envelopes.flatMap((env) => {
            if (env.archived && (!env.archivedAt || env.archivedAt <= date)) return [];
            const warning = autoAllocationNotice(env);
            return warning ? [{ env, ...warning }] : [];
          }),
        );
      })
      .catch(() => {
        if (valid) failed.set(true);
      });
    return () => {
      valid = false;
    };
  });
  return (
    <If when={warnings().length || props.data.failedAssertions.length || failed()}>
      <Panel>
        <Section title={t('Needs attention')} />
        <If when={failed()}>
          <Text class="text-warning">{t('Could not load budget notices.')}</Text>
        </If>
        <Each of={warnings()}>
          {(notice) => (
            <Pressable
              onPress={() => ledger.reviewBudgetEnvelope(notice().env, props.data.asOfDate)}
            >
              <Text class="text-warning text-sm">
                {notice().env.name} · {notice().label} · {formatAmountDisplay(notice().amount)}{' '}
                {notice().env.currency}
              </Text>
            </Pressable>
          )}
        </Each>
        <Each of={props.data.failedAssertions}>
          {(a) => (
            <Pressable onPress={() => ledger.openAccountView(a().account)}>
              <Text class="text-negative text-sm">
                {a().date} · {a().account} · {t('Difference')} {a().difference} {a().currency}
              </Text>
            </Pressable>
          )}
        </Each>
      </Panel>
    </If>
  );
}

function Flow(props: Data & { showRates: () => void }) {
  const rate = computed(() =>
    savingsRate(props.data.monthlyNetSavings.amount, props.data.monthlyIncome.amount),
  );
  const flow = computed(() => [
    {
      name: t('Income'),
      total: props.data.monthlyIncome,
      icon: 'arrow-down-left',
      color: colors().positive,
    },
    {
      name: t('Expenses'),
      total: props.data.monthlyExpenses,
      icon: 'arrow-up-right',
      color: colors().negative,
    },
    {
      name: t('Net Savings'),
      total: props.data.monthlyNetSavings,
      icon: 'wallet',
      color: colors().accent,
    },
  ]);
  return (
    <View class={stacked() ? 'gap-4' : 'w-[42%] gap-4'}>
      <Panel>
        <Section title={t('Cash flow')}>
          <Text class="text-xs text-muted">
            {props.data.isFiltered
              ? [props.data.periodFrom, props.data.periodTo].filter(Boolean).join(' – ')
              : formatShortMonth(props.data.month)}
          </Text>
        </Section>
        <Each of={flow()}>
          {(row) => (
            <View class="flex-row items-center gap-3 py-1">
              <Icon name={row().icon} size={18} color={row().color} />
              <Text class="flex-1 text-sm text-muted">{row().name}</Text>
              <Text class="text-base font-medium text-ink tabular-nums">
                {valueLabel(row().total)}
              </Text>
            </View>
          )}
        </Each>
        <If when={rate()}>
          <Text class="text-[13px] text-muted">
            {t('Savings Rate')} · {rate()}
          </Text>
        </If>
      </Panel>
      <If when={props.data.upcomingExpensesCount}>
        <Panel>
          <Section title={t('Upcoming')}>
            <Text class="text-sm text-ink">{valueLabel(props.data.upcomingExpensesTotal)}</Text>
          </Section>
          <Each of={props.data.upcomingExpenses}>
            {(row) => (
              <Pressable
                class="flex-row items-center gap-2"
                onPress={() => ledger.drillToFutureDate(row().date)}
              >
                <Text class="text-sm text-muted">{row().date}</Text>
                <Text class="text-sm text-ink flex-1 truncate">{row().label}</Text>
                <Text class="text-sm text-ink">{valueLabel(row().total)}</Text>
              </Pressable>
            )}
          </Each>
        </Panel>
      </If>
      <Panel class="p-3">
        <Pressable
          onPress={props.showRates}
          class="flex-row items-center gap-3 p-1.5 rounded-lg hover:bg-subtle"
        >
          <Icon name="globe" color={colors().accent} />
          <View class="flex-1 gap-1">
            <Text class="font-medium text-sm text-ink">{t('Exchange rates')}</Text>
            <Text class="text-xs text-muted">
              {props.data.fxQuotes.map((q) => q.currency).join(' · ') || props.data.displayCurrency}
            </Text>
          </View>
          <Icon name="chevron-right" color={colors().muted} />
        </Pressable>
      </Panel>
    </View>
  );
}

export function Dashboard(props: { showRates: () => void }) {
  const scroll = trackScroll('dashboard');
  return (
    <Scroll
      class="flex-1"
      testID="dashboard-page"
      ref={scroll.ref}
      onScroll={scroll.onScroll}
      contentClass="gap-4 pt-5 pb-8"
      contentStyle={{ paddingHorizontal: compact() ? 14 : 24 }}
    >
      <If
        when={ledger.overview}
        else={
          <Empty text={ledger.loading ? t('Loading workspace...') : t('No overview available')} />
        }
      >
        {(data) => (
          <>
            <Summary data={data()} showRates={props.showRates} />
            <Notices data={data()} />
            <View class={stacked() ? 'gap-4' : 'gap-4 flex-row'}>
              <Trends data={data()} />
              <Breakdown data={data()} />
            </View>
            <View class={stacked() ? 'gap-4' : 'gap-4 flex-row'}>
              <Recent data={data()} />
              <Flow data={data()} showRates={props.showRates} />
            </View>
          </>
        )}
      </If>
    </Scroll>
  );
}
