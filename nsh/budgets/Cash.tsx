import { computed, resource, signal, Text, View } from 'nsh';
import { Block, Row, Body, Caption, Figure, Warning } from '../primitives';
import { loadCashActivity, loadCashFlow, type CashFlow } from './budgetSeries';
import { subWireDecimals as sub } from '../lib/decimal';
import { resetOn, t } from '../store';
import { ToolButton, Empty, Section } from '../ui';
import { EditTool, Data, Filters, money, Pager, Values } from './controls';
import { budget, type Pool, type Snapshot } from './session';
import { Timeline } from './Timeline';

function Outflows(props: { pool: Pool; asOf: string }) {
  const session = budget();
  return (
    <View class="gap-2 border-t border-line pt-2">
      <Section title={t('Unbudgeted Outflow ({0})', props.pool.unbudgetedItems.length)}>
        <Warning class="font-semibold tabular-nums">
          {money(props.pool.unbudgetedOutflowTotal, props.pool.currency)}
        </Warning>
      </Section>
      <Each of={props.pool.unbudgetedItems}>
        {(item) => (
          <Row class="flex-wrap gap-2 border-t border-line pt-3">
            <View class="flex-1 min-w-[162px] gap-1">
              <Body class="font-medium">{item().account}</Body>
              <Caption>
                {item().project ?? t('General')} · {item().txCount} {t('Transactions')}
              </Caption>
            </View>
            <Figure class="font-semibold">{money(item().amount, props.pool.currency)}</Figure>
            <ToolButton
              label={t('View Txs')}
              onPress={() => void session.drillUnbudgetedToTransactions(item(), props.asOf)}
            />
            <EditTool
              label={t('Envelope')}
              icon="plus"
              onPress={() =>
                session.newEnvelope(item().project, {
                  currency: props.pool.currency,
                  name: item().account.split(':').at(-1),
                  categories: [item().account],
                })
              }
            />
          </Row>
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
  const fullOffset = resetOn(() => props.flow, 0);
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
    (request, { signal }) => loadCashActivity(session.deps.api, request, signal),
  );
  const labels = () => [t('Inflow'), t('Assigned'), t('Outflow')];
  return (
    <>
      <View class="gap-2 border-t border-line pt-2">
        <If when={!props.condensed}>
          <Section title={code() + '  ·  ' + t('Cash flow')}>
            <ToolButton
              label={t('Show {0} envelopes', code())}
              onPress={() => {
                session.show('envelopes', { currency: code(), cashCurrency: null });
              }}
            />
            <EditTool label={t('Allocate')} onPress={() => session.allocate(undefined, code())} />
          </Section>
          <View class="flex-row flex-wrap gap-3 border-b border-line pb-3">
            <Values
              currency={code()}
              items={[
                [t('Opening · {0}', props.flow.points[0]!.date), props.flow.opening],
                [t('On-budget balance'), props.pool.cashPool],
                [t('Reserved'), props.pool.reservedTotal],
                [t('Ready to assign'), props.pool.readyToAssign, true],
              ]}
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
        <Block when={!props.condensed} class="flex-row flex-wrap gap-3 border-t border-line pt-3">
          <Values
            currency={code()}
            items={[
              [t('Future inflow'), sub(last().values[0], now().values[0])],
              [t('Scheduled outflow'), sub(last().values[2], now().values[2])],
              [t('Balance · {0}', last().date), sub(last().values[0], last().values[2])],
            ]}
          />
        </Block>
      </View>
      <If when={!props.condensed && props.pool.unbudgetedItems.length}>
        <Outflows pool={props.pool} asOf={asOf()} />
      </If>
      <View class="gap-2 border-t border-line pt-2">
        <Row class="justify-between">
          <Body class="font-bold">{t('Activity')}</Body>
          <ToolButton
            when={props.condensed}
            tone="ghost"
            label={t('Cash flow')}
            icon="arrow-right"
            onPress={() => session.show('cash')}
          />
        </Row>
        <Data value={activity}>
          {(page) => (
            <>
              <If when={!props.condensed}>
                <Pager offset={fullOffset} total={page().total} size={limit} />
              </If>
              <Empty when={!page().rows.length} text={t('No activity in this range.')} />
              <Each of={props.condensed ? page().rows.slice(0, 5) : page().rows}>
                {(row, i) => (
                  <>
                    <Body
                      when={
                        !i() || (page().rows[i() - 1]?.date ?? '') > asOf() !== row().date > asOf()
                      }
                      class="font-semibold"
                    >
                      {row().date > asOf() ? t('Upcoming') : t('Posted')}
                    </Body>
                    <Row
                      class="flex-wrap gap-2 border-t border-line pt-2"
                      onMouseEnter={() => highlight.set(row().date)}
                      onMouseLeave={() => highlight.set(null)}
                    >
                      <View class="min-w-[136px] flex-1 gap-1">
                        <Body>{row().name}</Body>
                        <Caption>
                          {row().date} · {labels()[row().series]}
                        </Caption>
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
                    </Row>
                  </>
                )}
              </Each>
              <If when={!props.condensed}>
                <Pager offset={fullOffset} total={page().total} size={limit} />
              </If>
            </>
          )}
        </Data>
      </View>
    </>
  );
}

export function Cash(props: { snapshot: Snapshot; condensed: boolean }) {
  const session = budget();
  const { value: horizon, onChange: setHorizon } = session.option('horizon');
  const { value: currency, onChange: setCurrency } = session.option('cashCurrency');
  const pool = computed(
    () =>
      props.snapshot.pools.find(
        (p) => p.currency === (currency() ?? session.selectedCurrency.value()),
      ) ?? props.snapshot.pools[0],
  );
  const data = resource(
    () => ({ snapshot: props.snapshot, horizon: horizon() }),
    (request, { signal }) =>
      loadCashFlow(session.deps.api, request.snapshot, request.horizon, signal),
  );
  return (
    <>
      <Row class="flex-wrap justify-between gap-2">
        <Filters
          id="cash"
          outlined
          value={pool()?.currency}
          onChange={setCurrency}
          options={props.snapshot.pools.map(({ currency }) => [currency, currency] as const)}
        />
        <Filters
          value={horizon()}
          onChange={setHorizon}
          options={[30, 90, 180].map(
            (days) => [days, props.condensed ? '±' + days : t('± {0} days', days)] as const,
          )}
        />
      </Row>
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
