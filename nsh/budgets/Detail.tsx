import {
  computed,
  effect,
  keymap,
  linkedSignal,
  resource,
  signal,
  Text,
  untracked,
  View,
} from 'nsh';
import {
  autoAllocationNotice,
  buildSeries,
  loadEnvelopeSeries,
  projectedAllocations,
  type Movement,
} from '../features/budgets/budgetSeries';
import { envelopeHorizon, type PeriodScope } from '../features/budgets/envelopePeriods';
import { nudgeIsoDate } from '../lib/date';
import { formatExactDecimal, isNegativeWire, isZeroWire, parseExactDecimal } from '../lib/decimal';
import { formatCadenceLabel, isValidPersistedIsoDate } from '../lib/ledger/budget';
import { DayInput, blocked } from '../controls';
import { ledger, t } from '../store';
import { Button, contentWidth, Empty, Field, Section } from '../ui';
import { AmountField, balanceColor, Data, money, Pager, Tick, Value } from './controls';
import { forecast, type Forecast } from './forecast';
import { budget, locked, type Envelope, type Snapshot } from './session';
import { Timeline } from './Timeline';

type Detail = { env: Envelope; snapshot: Snapshot };

function Estimate(props: {
  row: Movement;
  first: string;
  last: string;
  code: string;
  save: (row: Movement) => void;
  close: () => void;
}) {
  const name = signal(props.row.name);
  const date = signal(props.row.date);
  const amount = signal(props.row.amount);
  const error = signal(false);
  function preview() {
    const parsed = parseExactDecimal(amount().trim());
    if (
      !name().trim() ||
      !parsed ||
      parsed.mantissa <= 0n ||
      !isValidPersistedIsoDate(date()) ||
      date() < props.first ||
      date() > props.last
    ) {
      error.set(true);
      return;
    }
    props.save({
      ...props.row,
      name: name().trim(),
      date: date(),
      amount: formatExactDecimal(parsed),
    });
    props.close();
  }
  return (
    <View class="gap-2 bg-subtle rounded-[3px] p-3">
      <View class="flex-row flex-wrap gap-2 items-end">
        <Field
          class="flex-1 min-w-[128px]"
          label={t('Payment')}
          autoFocus
          testID="estimate-name"
          value={name()}
          onChange={name.set}
        />
        <DayInput
          accessibilityLabel={t('Due date')}
          class="min-w-[142px] flex-1"
          max={props.last}
          label={t('Due date')}
          testID="estimate-date"
          value={date()}
          onChange={date.set}
        />
        <AmountField
          class="flex-1 min-w-[122px]"
          label={t('Amount · {0}', props.code)}
          testID="estimate-amount"
          value={amount()}
          onChange={amount.set}
        />
      </View>
      <Text class="text-xs text-muted">
        {t('Preview only. Cleared when you leave this envelope.')}
      </Text>
      <If when={error()}>
        <Text class="text-sm text-negative">
          {t('Enter a name, a future date in this period and a positive amount.')}
        </Text>
      </If>
      <View class="flex-row gap-2 justify-end">
        <Button label={t('Cancel')} small onPress={props.close} />
        <Button
          label={t('Preview')}
          testID="estimate-preview"
          small
          tone="primary"
          onPress={preview}
        />
      </View>
    </View>
  );
}

type Periods = NonNullable<Forecast['timeline']>;
function PeriodPicker(props: { timeline: Periods; jump: (date: string) => void }) {
  const session = budget();
  const picking = signal(false);
  const date = signal('');
  const valid = () => isValidPersistedIsoDate(date()) && date() >= props.timeline.start;
  function apply() {
    if (!valid()) return;
    picking.set(false);
    props.jump(date());
  }
  effect(() => {
    if (!picking() || session.dialog() || blocked()) return;
    return keymap.bind(
      { enter: apply, escape: () => picking.set(false) },
      { when: 'always', overFocused: true },
    );
  });
  return (
    <View class="flex-row max-w-full flex-wrap items-center gap-1">
      <If
        when={picking()}
        else={
          <>
            <Button
              small
              icon="arrow-left"
              label=""
              testID="period-previous"
              accessibilityLabel={t('Previous period')}
              disabled={!props.timeline.previous}
              onPress={() => props.jump(props.timeline.previous!)}
            />
            <Button
              small
              tone="ghost"
              label={props.timeline.from + ' – ' + props.timeline.to}
              testID="period-jump"
              accessibilityLabel={t('Jump to period')}
              icon={contentWidth() < 350 ? undefined : 'calendar'}
              onPress={() => {
                date.set(props.timeline.from);
                picking.set(true);
              }}
            />
            <Button
              small
              icon="arrow-right"
              label=""
              testID="period-next"
              accessibilityLabel={t('Next period')}
              disabled={!props.timeline.next}
              onPress={() => props.jump(props.timeline.next!)}
            />
          </>
        }
      >
        <DayInput
          class="w-[146px]"
          value={date()}
          testID="period-date"
          accessibilityLabel={t('Jump to period')}
          autoFocus
          onChange={date.set}
        />
        <Button
          small
          label={t('Apply')}
          testID="period-apply"
          tone="selected"
          disabled={!valid()}
          onPress={apply}
        />
        <Button
          small
          icon="x"
          label=""
          accessibilityLabel={t('Cancel')}
          tone="ghost"
          onPress={() => picking.set(false)}
        />
      </If>
    </View>
  );
}

function Targets(props: { timeline: Periods; env: Envelope; jump: (date: string) => void }) {
  const size = 12;
  const offset = linkedSignal(() =>
    Math.max(
      0,
      Math.min(
        props.timeline.last - props.timeline.first - size + 1,
        props.timeline.period.k - props.timeline.first - 3,
      ),
    ),
  );
  const rows = computed(() =>
    Array.from(
      { length: Math.min(size, props.timeline.last - props.timeline.first - offset() + 1) },
      (_, i) => props.timeline.summary(props.timeline.first + offset() + i),
    ),
  );
  return (
    <>
      <Text class="text-xs text-muted">
        {t('Current target applied to each period')} · {money(props.env.target, props.env.currency)}
      </Text>
      <Each of={rows()} key={(r) => r.k}>
        {(row) => (
          <View class="flex-row flex-wrap gap-3 border-t border-line pt-2 items-center">
            <Button
              small
              tone="ghost"
              label={row().start + ' – ' + row().end}
              onPress={() => props.jump(row().start)}
            />
            <Value label={t('Net assigned')} amount={row().net} currency={props.env.currency} />
            <Value label={t('Spent')} amount={row().used} currency={props.env.currency} />
            <Value label={t('To target')} amount={row().gap} currency={props.env.currency} />
          </View>
        )}
      </Each>
      <Pager
        size={size}
        total={props.timeline.last - props.timeline.first + 1}
        offset={offset()}
        change={offset.set}
      />
    </>
  );
}

function Activity(
  props: Detail & {
    data: Forecast;
    jump: (date: string) => void;
    estimates: Movement[];
    setEstimates: (items: Movement[]) => void;
    included: boolean;
    toggle: (value: boolean) => void;
    highlight: (date: string | null) => void;
  },
) {
  const session = budget();
  const period = computed(() => props.data.from + '/' + props.data.to);
  const tab = linkedSignal<number>(() => {
    void period();
    return untracked(() =>
      props.data.from > props.snapshot.asOfDate || props.data.upcoming.length ? 0 : 1,
    );
  });
  const names = () => [t('Upcoming'), t('Activity'), t('Allocations'), t('Targets')];
  const label = () => names()[tab()]!;
  const rows = computed(() =>
    tab() === 0
      ? props.data.upcoming
      : props.data.rows
          .filter(
            (e) => e.series === tab() - 1 && (tab() === 2 || e.date <= props.snapshot.asOfDate),
          )
          .reverse(),
  );
  const size = 20;
  const offset = linkedSignal(() => {
    void rows();
    return 0;
  });
  const draft = linkedSignal<Movement | null>(() => {
    // A period change can move the due date outside the newly selected range.
    void period();
    return null;
  });
  effect(() => {
    if (!draft() || session.dialog() || blocked()) return;
    return keymap.bind({ escape: () => draft.set(null) }, { when: 'always', overFocused: true });
  });
  const first = () => [props.data.from, nudgeIsoDate(props.snapshot.asOfDate, 1)].sort()[1]!;
  function edit(row?: Movement) {
    const id = Math.max(0, ...props.estimates.map((r) => r.estimate ?? 0)) + 1;
    draft.set(row ?? { date: first(), name: '', amount: '', series: 0, estimate: id });
  }
  function remove(row: Movement) {
    props.setEstimates(props.estimates.filter((e) => e.estimate !== row.estimate));
  }
  function save(row: Movement) {
    props.setEstimates([...props.estimates.filter((e) => e.estimate !== row.estimate), row]);
    props.toggle(true);
  }
  const code = () => props.env.currency;
  return (
    <View class="border-t border-line pt-2 gap-2">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap max-w-full gap-1">
          <Each of={names()} key="index">
            {(name, index) => (
              <Button
                small
                testID={'activity-tab-' + index()}
                label={name()}
                tone={tab() === index() ? 'selected' : 'ghost'}
                onPress={() => {
                  tab.set(index());
                  draft.set(null);
                }}
              />
            )}
          </Each>
        </View>
        <If when={tab() === 0 && props.data.to > props.snapshot.asOfDate && !props.env.archived}>
          <Button
            small
            icon="plus"
            label={t('Expected expense')}
            testID="expected-expense"
            onPress={() => edit()}
          />
        </If>
        <If when={tab() === 2}>
          <Button
            small
            label={t('Allocation history')}
            icon="history"
            onPress={() => session.history(props.env)}
          />
        </If>
      </View>
      <If when={props.estimates.length}>
        <Tick
          label={t('Include expected expenses')}
          checked={props.included}
          onChange={props.toggle}
        />
      </If>
      <If when={draft()}>
        {(row) => (
          <Estimate
            row={row()}
            first={first()}
            last={props.data.to}
            code={code()}
            save={save}
            close={() => draft.set(null)}
          />
        )}
      </If>
      <If
        when={tab() === 3}
        else={
          <>
            <If when={!rows().length}>
              <Empty text={t('No {0} this period.', label())} />
            </If>
            <Each of={rows().slice(offset(), offset() + size)}>
              {(row) => (
                <View
                  class="flex-row flex-wrap items-center gap-1.5 border-t border-line pt-2"
                  onMouseEnter={() => props.highlight(row().date)}
                  onMouseLeave={() => props.highlight(null)}
                >
                  <View class="flex-1 min-w-[148px] gap-1">
                    <Text class="text-sm font-medium text-ink">
                      {row().estimate ? t('{0} · Expected', row().name) : row().name}
                    </Text>
                    <Text class="text-xs text-muted">{row().date}</Text>
                  </View>
                  <Value
                    label={t('Amount')}
                    currency={code()}
                    amount={row().pending ? null : row().amount}
                  />
                  <If when={props.data.complete && props.data.byDay.has(row().date)}>
                    <Value
                      label={t('Day-end balance')}
                      currency={code()}
                      amount={props.data.balance(props.data.byDay.get(row().date)!)}
                    />
                  </If>
                  <If when={row().estimate}>
                    <Button small label={t('Edit')} onPress={() => edit(row())} />
                    <Button small label={t('Remove')} tone="ghost" onPress={() => remove(row())} />
                  </If>
                  <If when={row().transactionId && row().date <= props.snapshot.asOfDate}>
                    <Button
                      label=""
                      icon="arrow-right"
                      small
                      accessibilityLabel={t('View transaction')}
                      onPress={() => void ledger.openBudgetTransaction(row().transactionId!)}
                    />
                  </If>
                </View>
              )}
            </Each>
            <Pager size={size} offset={offset()} total={rows().length} change={offset.set} />
          </>
        }
      >
        <If
          when={props.data.timeline}
          else={<Value label={t('Target')} amount={props.env.target} currency={code()} />}
        >
          {(timeline) => <Targets timeline={timeline()} env={props.env} jump={props.jump} />}
        </If>
      </If>
    </View>
  );
}

function Outlook(props: Detail & { data: Forecast }) {
  const session = budget();
  const notice = computed(() => (props.data.current ? autoAllocationNotice(props.env) : null));
  const code = () => props.env.currency;
  const ready = () =>
    props.snapshot.pools.find((p) => p.currency === code())?.readyToAssign ?? null;
  const past = () => props.data.to < props.snapshot.asOfDate;
  const amount = () => (!isZeroWire(props.data.gap) ? props.data.gap : props.data.toTarget);
  const title = () =>
    props.data.current
      ? t('Funding outlook')
      : props.data.averages
        ? t('Per period')
        : past()
          ? t('Period close')
          : t('Period forecast');
  return (
    <View class="border-t border-line pt-2 gap-2">
      <Section title={title()}>
        <If when={props.data.firstGap && props.data.complete}>
          <Text class="text-sm font-semibold text-negative">
            {t('Shortfall')} · {props.data.firstGap} · {money(props.data.gap, code())}
          </Text>
        </If>
      </Section>
      <View class="flex-row flex-wrap gap-3">
        <If
          when={props.data.averages}
          else={
            <>
              <If when={!props.data.current && props.data.timeline}>
                <Value
                  label={t('Carry-in')}
                  currency={code()}
                  amount={props.data.timeline?.carry ?? null}
                />
                <Value
                  label={t('Net allocations')}
                  currency={code()}
                  amount={props.data.timeline?.period.net ?? null}
                />
              </If>
              <Value label={t('To reach target')} currency={code()} amount={props.data.toTarget} />
              <If when={!past()}>
                <Value label={t('Scheduled')} currency={code()} amount={props.data.scheduled} />
                <If when={!isZeroWire(props.data.expected)}>
                  <Value label={t('Expected')} currency={code()} amount={props.data.expected} />
                </If>
                <Value
                  label={t('After payments')}
                  currency={code()}
                  amount={props.data.afterPayments}
                />
              </If>
              <Value
                label={past() ? t('Closing balance') : t('Projected balance')}
                currency={code()}
                amount={props.data.closing}
                accent
              />
            </>
          }
        >
          {(averages) => (
            <>
              <Value label={t('Average spending')} currency={code()} amount={averages().spent} />
              <Value label={t('Average funding')} currency={code()} amount={averages().assigned} />
              <Value label={t('Target')} currency={code()} amount={props.env.target} />
              <Value
                label={t('Target less spending')}
                currency={code()}
                amount={averages().difference}
              />
            </>
          )}
        </If>
        <Value label={t('Ready to Assign')} currency={code()} amount={ready()} />
      </View>
      <If when={notice()}>
        {(n) => (
          <Text class="text-sm text-warning">
            {n().label} · {money(n().amount, code())}
          </Text>
        )}
      </If>
      <If
        when={!props.data.complete}
        else={
          <If
            when={
              props.data.current &&
              !props.env.archived &&
              amount() &&
              !isZeroWire(amount()!) &&
              !isNegativeWire(amount()!)
            }
          >
            <View class="flex-row">
              <Button
                label={t('Allocate {0}', money(amount(), code()))}
                tone="selected"
                disabled={locked()}
                onPress={() =>
                  session.open({
                    kind: 'allocation',
                    to: props.env.id,
                    currency: code(),
                    amount: amount()!,
                  })
                }
              />
            </View>
          </If>
        }
      >
        <Button
          label={t('Review pending payments')}
          tone="selected"
          onPress={() => session.review({ envelopeId: props.env.id })}
        />
      </If>
    </View>
  );
}

function ForecastPanel(props: Detail & { events: Movement[] }) {
  const asOf = () => props.snapshot.asOfDate;
  const code = () => props.env.currency;
  const scope = signal<PeriodScope>('period');
  const range = signal(0);
  const date = signal(asOf());
  const projectEnd = () =>
    props.snapshot.projects.find((p) => p.name === props.env.project)?.endDate ?? null;
  const estimates = signal<Movement[]>([]);
  const included = signal(true);
  const highlight = signal<string | null>(null);
  function jump(next: string) {
    date.set(next);
    scope.set('period');
    highlight.set(null);
  }
  const projection = resource(
    () => {
      const env = props.env;
      if (!env.autoAllocateRules?.length || env.cadence.kind === 'total' || scope() === 'history')
        return null;
      const end = envelopeHorizon(
        env.cadence,
        asOf(),
        date(),
        props.events.at(-1)?.date,
        projectEnd(),
      ).end;
      return end > asOf() ? end : null;
    },
    (end) => projectedAllocations(ledger.api, props.snapshot, props.env.id, end),
  );
  const data = computed(() =>
    forecast(
      props.snapshot,
      props.env,
      [...props.events, ...(projection.state() === 'ready' ? projection()! : [])],
      included() ? estimates() : [],
      date(),
      scope(),
      projectEnd(),
    ),
  );
  const points = computed(() => {
    const span = range();
    const { days, rows, from, to, timeline } = data();
    if (!span || timeline) return days;
    const first = [from, nudgeIsoDate(asOf(), -span)].sort()[1]!;
    const last = [to, nudgeIsoDate(asOf(), span)].sort()[0]!;
    return buildSeries(rows, first, asOf(), last, ['0', '0', props.env.target]);
  });
  const modes = () => [
    { key: 'period', name: t('Period') },
    { key: 'history', name: t('History') },
    { key: 'all', name: t('All periods') },
  ];
  const split = () => contentWidth() >= 820;
  return (
    <View class={split() ? 'flex-row items-stretch' : 'gap-2'}>
      <View class={split() ? 'min-w-0 flex-1 pr-3 gap-2' : 'gap-2'}>
        <View class="border-t border-line pt-2 gap-2">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <If
              when={scope() === 'period' ? data().timeline : null}
              else={
                <Text class="text-sm font-medium text-ink tabular-nums">
                  {data().from} – {data().to}
                </Text>
              }
            >
              {(timeline) => <PeriodPicker timeline={timeline()} jump={jump} />}
            </If>
            <If
              when={data().timeline}
              else={
                <View class="flex-row flex-wrap max-w-full gap-1">
                  <Each of={[0, 90, 30]}>
                    {(span) => (
                      <Button
                        label={span() ? t('± {0} days', span()) : t('Full period')}
                        small
                        testID={'chart-days-' + span()}
                        tone={range() === span() ? 'selected' : 'ghost'}
                        onPress={() => range.set(span())}
                      />
                    )}
                  </Each>
                </View>
              }
            >
              <View class="flex-row flex-wrap max-w-full gap-1">
                <Each of={modes()} key={(m) => m.key}>
                  {(mode) => (
                    <Button
                      label={mode().name}
                      testID={'period-' + mode().key}
                      small
                      tone={scope() === mode().key ? 'selected' : 'ghost'}
                      onPress={() => {
                        jump(asOf());
                        scope.set(mode().key as PeriodScope);
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
          <View class="flex-row flex-wrap gap-2 border-b border-line pb-2">
            <Value label={t('Spent')} currency={code()} amount={data().spent} />
            <Value label={t('Assigned')} currency={code()} amount={data().assigned} />
            <Value label={t('Target')} currency={code()} amount={data().target} />
            <View class="min-w-[160px] grow gap-1">
              <Text class="text-xs text-muted">{t('Available')}</Text>
              <Text
                class="text-[22px] font-display tabular-nums"
                style={{ color: balanceColor(data().remaining) }}
              >
                {money(data().remaining, code())}
              </Text>
            </View>
          </View>
          <Timeline points={points()} asOf={asOf()} currency={code()} highlight={highlight()} />
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class="text-xs text-muted">
              {!data().complete
                ? t('Known amounts only')
                : data().to > asOf()
                  ? t('Projected')
                  : t('Posted')}
            </Text>
            <Button
              small
              label={t('View period transactions')}
              icon="arrow-right"
              testID="envelope-transactions"
              disabled={!data().transactions.periodActivityTxIds.length}
              onPress={() => void ledger.drillBudgetEnvelopeToTransactions(data().transactions)}
            />
          </View>
        </View>
        <If
          when={projection.error()}
          else={
            <If
              when={projection.loading()}
              else={<Outlook env={props.env} snapshot={props.snapshot} data={data()} />}
            >
              <Text class="text-sm text-muted">{t('Loading…')}</Text>
            </If>
          }
        >
          <Text class="text-sm text-negative">{String(projection.error())}</Text>
          <Button label={t('Retry')} onPress={() => projection.refetch()} />
        </If>
        <EnvelopeDetails env={props.env} snapshot={props.snapshot} />
      </View>
      <If when={split()}>
        <View class="shrink-0 w-[3px] border-l border-r border-line" testID="detail-spine" />
      </If>
      <View
        testID="detail-activity"
        classList={{ 'pl-3': split() }}
        style={{ width: split() ? Math.max(310, Math.min(380, contentWidth() * 0.26)) : undefined }}
      >
        <Activity
          env={props.env}
          snapshot={props.snapshot}
          data={data()}
          jump={jump}
          estimates={estimates()}
          setEstimates={estimates.set}
          included={included()}
          toggle={included.set}
          highlight={highlight.set}
        />
      </View>
    </View>
  );
}

export function DetailPage(props: Detail) {
  const session = budget();
  const code = () => props.env.currency;
  const cadence = () =>
    formatCadenceLabel(props.env.cadence, props.env.periodStart, props.env.periodEnd);
  const before = () =>
    props.snapshot.budgetStartDate && props.snapshot.budgetStartDate > props.snapshot.asOfDate;
  const activity = resource(
    () => (before() ? null : { snapshot: props.snapshot, env: props.env }),
    ({ snapshot, env }, { signal }) =>
      loadEnvelopeSeries(ledger.api, snapshot, env, signal, env.cadence.kind !== 'total'),
  );
  const visible = session.visible;
  const position = () => visible().findIndex((e) => e.id === props.env.id);
  const step = (by: number) => {
    if (position() < 0) return;
    const next = visible()[position() + by];
    if (next) session.details(next);
  };
  effect(() => {
    if (session.dialog() || ledger.activeModal.kind !== 'none' || blocked()) return;
    return keymap.bind(
      {
        left: () => step(-1),
        right: () => step(1),
        escape: () => session.show('envelopes'),
      },
      { when: 'notEditing' },
    );
  });
  return (
    <>
      <View class="flex-row flex-wrap items-center gap-2">
        <Button
          label={props.env.project ?? t('General')}
          tone="ghost"
          icon="arrow-left"
          testID="envelope-back"
          onPress={() => session.show('envelopes')}
        />
        <Button
          small
          label=""
          icon="chevron-left"
          accessibilityLabel={t('Previous envelope')}
          disabled={position() <= 0}
          onPress={() => step(-1)}
        />
        <Button
          small
          label=""
          icon="chevron-right"
          accessibilityLabel={t('Next envelope')}
          disabled={position() < 0 || position() + 1 >= visible().length}
          onPress={() => step(1)}
        />
        <View class="min-w-[160px] flex-1 gap-1">
          <Text class="text-lg font-semibold text-ink" testID="envelope-detail">
            {props.env.name}
          </Text>
          <Text class="text-xs text-muted">
            {code()} · {cadence().badge}
            {props.env.archived ? ' · ' + t('Archived') : ''}
          </Text>
        </View>
        <Button
          label={t('Edit')}
          icon="pencil"
          disabled={locked()}
          testID="edit-envelope"
          onPress={() =>
            session.open(
              { kind: 'envelope', initial: props.env },
              ledger.budgets.captureSource(props.snapshot),
            )
          }
        />
        <If when={!props.env.archived}>
          <Button
            label={t('Allocate funds')}
            tone="primary"
            disabled={locked()}
            testID="allocate-envelope"
            onPress={() => session.allocate(props.env)}
          />
        </If>
      </View>
      <If
        when={before()}
        else={
          <Data value={activity}>
            {(rows) => <ForecastPanel env={props.env} snapshot={props.snapshot} events={rows()} />}
          </Data>
        }
      >
        <View class="border-t border-line pt-2 gap-2">
          <Text class="text-sm text-ink">
            {t('Budget tracking begins {0}.', props.snapshot.budgetStartDate)}
          </Text>
          <EnvelopeDetails env={props.env} snapshot={props.snapshot} />
        </View>
      </If>
    </>
  );
}

function EnvelopeDetails(props: { env: Envelope; snapshot: Snapshot }) {
  const session = budget();
  const code = () => props.env.currency;
  async function archive() {
    if (
      await ledger.archiveBudgetEnvelope(
        props.env,
        ledger.budgets.captureSource(props.snapshot),
        !props.env.archived,
      )
    )
      session.show('envelopes');
  }
  function remove() {
    const env = props.env;
    const source = ledger.budgets.captureSource(props.snapshot);
    session.open(
      {
        kind: 'confirm',
        title: t('Delete envelope'),
        message: t('Delete envelope “{0}”?', env.name),
        submit: async () => {
          if (!(await ledger.deleteBudgetEnvelope(env.id, source, env.name))) return false;
          session.show('envelopes');
          return true;
        },
      },
      source,
    );
  }
  return (
    <View class="border-t border-line pt-2 gap-2">
      <Section title={t('Envelope details')} />
      <Text class="text-sm text-muted">
        {props.env.matchAllOutflows
          ? t('All outflows')
          : props.env.categories.join(' · ') || t('Savings')}
      </Text>
      <View class="flex-row flex-wrap gap-3">
        <Value label={t('Carry-in')} currency={code()} amount={props.env.carryoverIn} />
        <Value
          label={t('Assigned to date')}
          currency={code()}
          amount={props.env.cumulativeAssigned}
        />
        <Value label={t('Spent to date')} currency={code()} amount={props.env.cumulativeActivity} />
        <Value label={t('Reserved')} currency={code()} amount={props.env.reserved} />
      </View>
      <Each of={props.env.trueBalances.filter((balance) => balance.currency !== code())}>
        {(balance) => (
          <View class="flex-row flex-wrap gap-3">
            <Value
              label={t('Assigned')}
              currency={balance().currency}
              amount={balance().assigned}
            />
            <Value label={t('Spent')} currency={balance().currency} amount={balance().spent} />
            <Value
              label={t('Unpriced')}
              currency={balance().currency}
              amount={balance().overflow}
            />
          </View>
        )}
      </Each>
      <View class="flex-row flex-wrap gap-2">
        <Button
          label={t('All payments')}
          small
          testID="envelope-payments"
          onPress={() => session.review({ envelopeId: props.env.id })}
        />
        <Button
          label={t('Allocation history')}
          small
          testID="envelope-history"
          onPress={() => session.history(props.env)}
        />
        <Button
          label={t('{0} envelope', props.env.archived ? t('Restore') : t('Archive'))}
          small
          disabled={locked()}
          testID="archive-envelope"
          onPress={archive}
        />
        <If when={isZeroWire(props.env.cumulativeAssigned)}>
          <Button
            label={t('Delete envelope')}
            small
            tone="ghost"
            icon="trash-2"
            testID="delete-envelope"
            onPress={remove}
            disabled={locked()}
          />
        </If>
      </View>
    </View>
  );
}
