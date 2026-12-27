import { computed, linkedSignal, resource, signal, Text, View } from 'nsh';
import { loadCashActivity, loadCashFlow, type CashFlow } from '../features/budgets/budgetSeries';
import { subWireDecimals as sub } from '../lib/decimal';
import { ledger, t } from '../store';
import { Button, Empty, Section } from '../ui';
import { Data, money, Pager, Value } from './controls';
import { budget, locked, type Pool, type Snapshot } from './session';
import { Timeline } from './Timeline';

function Outflows(props: { pool: Pool; asOf: string }) {
  const session = budget();
  return (
    <View class="gap-2 border-t border-line pt-2">
      <Section title={t('Unbudgeted Outflow ({0})', props.pool.unbudgetedItems.length)}>
        <Text class="text-sm font-semibold text-warning tabular-nums">
          {money(props.pool.unbudgetedOutflowTotal, props.pool.currency)}
        </Text>
      </Section>
      <Each of={props.pool.unbudgetedItems}>
        {(item) => (
          <View class="flex-row flex-wrap items-center gap-2 border-t border-line pt-3">
            <View class="flex-1 min-w-[162px] gap-1">
              <Text class="text-sm font-medium text-ink">{item().account}</Text>
              <Text class="text-xs text-muted">
                {item().project ?? t('General')} · {item().txCount} {t('Transactions')}
              </Text>
            </View>
            <Text class="text-sm font-semibold text-ink tabular-nums">
              {money(item().amount, props.pool.currency)}
            </Text>
            <Button
              label={t('View Txs')}
              small
              onPress={() => void ledger.drillUnbudgetedToTransactions(item(), props.asOf)}
            />
            <Button
              label={t('Envelope')}
              icon="plus"
              small
              disabled={locked()}
              onPress={() => {
                ledger.selectedBudgetProject = item().project;
                session.dialog.set({
                  kind: 'envelope',
                  preset: {
                    currency: props.pool.currency,
                    name: item().account.split(':').at(-1),
                    categories: [item().account],
                  },
                });
              }}
            />
          </View>
        )}
      </Each>
    </View>
  );
}

function Flow(props: {
  snapshot: Snapshot;
  pool: Pool;
  flow: CashFlow;
  horizon: number;
  condensed: boolean;
}) {
  const session = budget();
  const code = () => props.pool.currency;
  const asOf = () => props.snapshot.asOfDate;
  const last = () => props.flow.points.at(-1)!;
  const now = () => props.flow.points.find((p) => p.date === asOf())!;
  const highlight = signal<string | null>(null);
  const fullOffset = linkedSignal(() => {
    void props.flow;
    return 0;
  });
  const offset = computed(() => (props.condensed ? 0 : fullOffset()));
  const limit = 20;
  const activity = resource(
    () => ({
      currency: code(),
      asOfDate: asOf(),
      expectedVersion: props.snapshot.snapshotVersion,
      horizon: props.horizon,
      offset: offset(),
      limit,
    }),
    (request, { signal }) => loadCashActivity(ledger.api, request, signal),
  );
  const labels = () => [t('Inflow'), t('Assigned'), t('Outflow')];
  return (
    <>
      <View class="gap-2 border-t border-line pt-2">
        <If when={!props.condensed}>
          <Section title={code() + '  ·  ' + t('Cash flow')}>
            <Button
              small
              label={t('Show {0} envelopes', code())}
              onPress={() => {
                ledger.selectedBudgetCurrency = code();
                session.show('envelopes');
              }}
            />
            <Button
              small
              disabled={locked()}
              label={t('Allocate')}
              onPress={() => session.allocate(undefined, code())}
            />
          </Section>
          <View class="flex-row flex-wrap gap-3 border-b border-line pb-3">
            <Value
              currency={code()}
              label={t('Opening · {0}', props.flow.points[0]!.date)}
              amount={props.flow.opening}
            />
            <Value currency={code()} label={t('On-budget balance')} amount={props.pool.cashPool} />
            <Value currency={code()} label={t('Reserved')} amount={props.pool.reservedTotal} />
            <Value
              currency={code()}
              label={t('Ready to assign')}
              amount={props.pool.readyToAssign}
              accent
            />
          </View>
        </If>
        <Timeline
          condensed={props.condensed}
          points={props.flow.points}
          asOf={asOf()}
          currency={code()}
          cash
          highlight={highlight()}
        />
        <If when={!props.condensed}>
          <View class="flex-row flex-wrap gap-3 border-t border-line pt-3">
            <Value
              currency={code()}
              label={t('Future inflow')}
              amount={sub(last().values[0], now().values[0])}
            />
            <Value
              currency={code()}
              label={t('Scheduled outflow')}
              amount={sub(last().values[2], now().values[2])}
            />
            <Value
              currency={code()}
              label={t('Balance · {0}', last().date)}
              amount={sub(last().values[0], last().values[2])}
            />
          </View>
        </If>
      </View>
      <If when={!props.condensed && props.pool.unbudgetedItems.length}>
        <Outflows pool={props.pool} asOf={asOf()} />
      </If>
      <View class="gap-2 border-t border-line pt-2">
        <View class="flex-row justify-between items-center">
          <Text class="text-sm font-bold text-ink">{t('Activity')}</Text>
          <If when={props.condensed}>
            <Button
              small
              tone="ghost"
              label={t('Cash flow')}
              icon="arrow-right"
              onPress={() => session.show('cash')}
            />
          </If>
        </View>
        <Data value={activity}>
          {(page) => (
            <>
              <If when={!props.condensed}>
                <Pager
                  offset={offset()}
                  total={page().total}
                  size={limit}
                  change={fullOffset.set}
                />
              </If>
              <If when={!page().rows.length}>
                <Empty text={t('No activity in this range.')} />
              </If>
              <Each of={props.condensed ? page().rows.slice(0, 5) : page().rows}>
                {(row, i) => (
                  <>
                    <If
                      when={
                        !i() || (page().rows[i() - 1]?.date ?? '') > asOf() !== row().date > asOf()
                      }
                    >
                      <Text class="text-sm font-semibold text-ink">
                        {row().date > asOf() ? t('Upcoming') : t('Posted')}
                      </Text>
                    </If>
                    <View
                      class="flex-row flex-wrap gap-2 items-center border-t border-line pt-2"
                      onMouseEnter={() => highlight.set(row().date)}
                      onMouseLeave={() => highlight.set(null)}
                    >
                      <View class="min-w-[136px] flex-1 gap-1">
                        <Text class="text-sm text-ink">{row().name}</Text>
                        <Text class="text-xs text-muted">
                          {row().date} · {labels()[row().series]}
                        </Text>
                      </View>
                      <Text
                        class={
                          row().series === 0
                            ? 'text-sm font-medium text-positive tabular-nums'
                            : 'text-sm font-medium text-ink tabular-nums'
                        }
                      >
                        {money(row().amount, code())}
                      </Text>
                    </View>
                  </>
                )}
              </Each>
              <If when={!props.condensed}>
                <Pager
                  offset={offset()}
                  total={page().total}
                  size={limit}
                  change={fullOffset.set}
                />
              </If>
            </>
          )}
        </Data>
      </View>
    </>
  );
}

export function Cash(props: { snapshot: Snapshot; condensed: boolean }) {
  const horizon = signal(90);
  const currency = linkedSignal(() => ledger.selectedBudgetCurrency);
  const pool = computed(
    () => props.snapshot.pools.find((p) => p.currency === currency()) ?? props.snapshot.pools[0],
  );
  const data = resource(
    () => ({ snapshot: props.snapshot, horizon: horizon() }),
    (request, { signal }) => loadCashFlow(ledger.api, request.snapshot, request.horizon, signal),
  );
  return (
    <>
      <View class="flex-row flex-wrap justify-between items-center gap-2">
        <View class="flex-row flex-wrap max-w-full gap-1">
          <Each of={props.snapshot.pools} key={(p) => p.currency}>
            {(p) => (
              <Button
                small
                label={p().currency}
                testID={'cash-' + p().currency}
                tone={p().currency === pool()?.currency ? 'selected' : 'default'}
                onPress={() => currency.set(p().currency)}
              />
            )}
          </Each>
        </View>
        <View class="flex-row flex-wrap max-w-full gap-1">
          <Each of={[30, 90, 180]}>
            {(days) => (
              <Button
                small
                label={props.condensed ? '±' + days() : t('± {0} days', days())}
                tone={days() === horizon() ? 'selected' : 'ghost'}
                onPress={() => horizon.set(days())}
              />
            )}
          </Each>
        </View>
      </View>
      <If when={pool()} else={<Empty text={t('No activity in this range.')} />}>
        {(p) => (
          <Data value={data}>
            {(entries) => (
              <If
                when={entries().get(p().currency)}
                else={<Empty text={t('No activity in this range.')} />}
              >
                {(flow) => (
                  <Flow
                    snapshot={props.snapshot}
                    pool={p()}
                    flow={flow()}
                    horizon={horizon()}
                    condensed={props.condensed}
                  />
                )}
              </If>
            )}
          </Data>
        )}
      </If>
    </>
  );
}
