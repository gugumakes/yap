import { positiveAmount } from '../../src/features/budgets/payment';
import { computed, linkedSignal, resource, signal, Text, untracked, View, type Signal } from 'nsh';
import { Block, Row, Body, Caption, Figure, Note, Problem, Warning } from '../primitives';
import {
  autoAllocationNotice,
  buildSeries,
  loadEnvelopeSeries,
  projectedAllocations,
  type Movement,
} from '../../src/features/budgets/budgetSeries';
import { envelopeHorizon, type PeriodScope } from '../../src/features/budgets/envelopePeriods';
import { nudgeIsoDate } from '../../src/lib/date';
import { formatExactDecimal, isZeroWire, parseExactDecimal } from '../../src/lib/decimal';
import { formatCadenceLabel, isValidPersistedIsoDate } from '../../src/lib/ledger/budget';
import { DayInput, bindKeys } from '../controls';
import { choices, ledger, resetOn, t } from '../store';
import { Button, ToolButton, contentWidth, Empty, Field, Section } from '../ui';
import {
  EditButton,
  EditTool,
  balanceColor,
  Data,
  Filters,
  money,
  Pager,
  Tick,
  Values,
  type Metric,
} from './controls';
import { forecast, type Forecast } from './forecast';
import { budget, type Envelope, type Snapshot } from './session';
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
          model={name}
        />
        <DayInput
          class="min-w-[142px] flex-1"
          max={props.last}
          label={t('Due date')}
          testID="estimate-date"
          model={date}
        />
        <Field
          amount
          class="flex-1 min-w-[122px]"
          label={t('Amount · {0}', props.code)}
          testID="estimate-amount"
          model={amount}
        />
      </View>
      <Caption>{t('Preview only. Cleared when you leave this envelope.')}</Caption>
      <Problem when={error()}>
        {t('Enter a name, a future date in this period and a positive amount.')}
      </Problem>
      <View class="flex-row gap-2 justify-end">
        <ToolButton label={t('Cancel')} onPress={props.close} />
        <ToolButton
          label={t('Preview')}
          testID="estimate-preview"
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
  bindKeys({ when: 'always', overFocused: true }, () => {
    if (!picking() || session.dialog()) return;
    return { enter: apply, escape: () => picking.set(false) };
  });
  return (
    <Row class="max-w-full flex-wrap gap-1">
      <If
        when={picking()}
        else={
          <>
            <ToolButton
              icon="arrow-left"
              testID="period-previous"
              accessibilityLabel={t('Previous period')}
              disabled={!props.timeline.previous}
              onPress={() => props.jump(props.timeline.previous!)}
            />
            <ToolButton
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
            <ToolButton
              icon="arrow-right"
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
          model={date}
          testID="period-date"
          accessibilityLabel={t('Jump to period')}
          autoFocus
        />
        <ToolButton
          label={t('Apply')}
          testID="period-apply"
          tone="selected"
          disabled={!valid()}
          onPress={apply}
        />
        <ToolButton
          icon="x"
          accessibilityLabel={t('Cancel')}
          tone="ghost"
          onPress={() => picking.set(false)}
        />
      </If>
    </Row>
  );
}

function Targets(props: { timeline: Periods; env: Envelope; jump: (date: string) => void }) {
  const size = 12;
  const total = () => props.timeline.last - props.timeline.first + 1;
  const offset = linkedSignal(() => {
    const current = props.timeline.period.k - props.timeline.first;
    return Math.max(0, Math.min(total() - size, current - 3));
  });
  const rows = computed(() =>
    Array.from({ length: Math.min(size, total() - offset()) }, (_, i) =>
      props.timeline.summary(props.timeline.first + offset() + i),
    ),
  );
  return (
    <>
      <Caption>
        {t('Current target applied to each period')} · {money(props.env.target, props.env.currency)}
      </Caption>
      <Each of={rows()} key={(r) => r.k}>
        {(row) => (
          <Row class="flex-wrap gap-3 border-t border-line pt-2">
            <ToolButton
              tone="ghost"
              label={row().start + ' – ' + row().end}
              onPress={() => props.jump(row().start)}
            />
            <Values
              currency={props.env.currency}
              items={[
                [t('Net assigned'), row().net],
                [t('Spent'), row().used],
                [t('To target'), row().gap],
              ]}
            />
          </Row>
        )}
      </Each>
      <Pager size={size} total={total()} offset={offset} />
    </>
  );
}

function Activity(
  props: Detail & {
    data: Forecast;
    jump: (date: string) => void;
    estimates: Signal<Movement[]>;
    included: Signal<boolean>;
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
  function amounts(row: ReturnType<typeof rows>[number]) {
    const items: Metric[] = [[t('Amount'), row.pending ? null : row.amount]];
    const day = props.data.byDay.get(row.date);
    if (props.data.complete && day) items.push([t('Day-end balance'), props.data.balance(day)]);
    return items;
  }
  const offset = resetOn(rows, 0);
  // A period change can move the due date outside the newly selected range.
  const draft = resetOn<Movement | null>(period, null);
  bindKeys({ when: 'always', overFocused: true }, () => {
    if (!draft() || session.dialog()) return;
    return { escape: () => draft.set(null) };
  });
  const first = () => [props.data.from, nudgeIsoDate(props.snapshot.asOfDate, 1)].sort()[1]!;
  function edit(row?: Movement) {
    const id = Math.max(0, ...props.estimates().map((r) => r.estimate ?? 0)) + 1;
    draft.set(row ?? { date: first(), name: '', amount: '', series: 0, estimate: id });
  }
  function remove(row: Movement) {
    props.estimates.update((rows) => rows.filter((e) => e.estimate !== row.estimate));
  }
  function save(row: Movement) {
    props.estimates.update((rows) => [...rows.filter((e) => e.estimate !== row.estimate), row]);
    props.included.set(true);
  }
  const code = () => props.env.currency;
  return (
    <View class="border-t border-line pt-2 gap-2">
      <Row class="flex-wrap justify-between gap-2">
        <Filters
          id="activity-tab"
          value={tab()}
          options={names().map((name, i) => [i, name] as const)}
          onChange={(next) => {
            tab.set(next);
            draft.set(null);
          }}
        />
        <ToolButton
          when={tab() === 0 && props.data.to > props.snapshot.asOfDate && !props.env.archived}
          icon="plus"
          label={t('Expected expense')}
          testID="expected-expense"
          onPress={() => edit()}
        />
        <ToolButton
          when={tab() === 2}
          label={t('Allocation history')}
          icon="history"
          onPress={() => session.history(props.env)}
        />
      </Row>
      <If when={props.estimates().length}>
        <Tick
          label={t('Include expected expenses')}
          checked={props.included()}
          onChange={props.included.set}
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
            <Empty when={!rows().length} text={t('No {0} this period.', label())} />
            <Each of={rows().slice(offset(), offset() + size)}>
              {(row) => (
                <Row
                  class="flex-wrap gap-1.5 border-t border-line pt-2"
                  onMouseEnter={() => props.highlight(row().date)}
                  onMouseLeave={() => props.highlight(null)}
                >
                  <View class="flex-1 min-w-[148px] gap-1">
                    <Body class="font-medium">
                      {row().estimate ? t('{0} · Expected', row().name) : row().name}
                    </Body>
                    <Caption>{row().date}</Caption>
                  </View>
                  <Values currency={code()} items={amounts(row())} />
                  <If when={row().estimate}>
                    <ToolButton label={t('Edit')} onPress={() => edit(row())} />
                    <ToolButton label={t('Remove')} tone="ghost" onPress={() => remove(row())} />
                  </If>
                  <ToolButton
                    when={row().transactionId && row().date <= props.snapshot.asOfDate}
                    icon="arrow-right"
                    accessibilityLabel={t('View transaction')}
                    onPress={() => void ledger.openBudgetTransaction(row().transactionId!)}
                  />
                </Row>
              )}
            </Each>
            <Pager size={size} offset={offset} total={rows().length} />
          </>
        }
      >
        <If
          when={props.data.timeline}
          else={<Values currency={code()} items={[[t('Target'), props.env.target]]} />}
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
  const metrics = computed<Metric[]>(() => {
    const { averages, current, timeline, toTarget, scheduled, expected, afterPayments, closing } =
      props.data;
    const items: Metric[] = [];
    if (averages) {
      items.push(
        [t('Average spending'), averages.spent],
        [t('Average funding'), averages.assigned],
        [t('Target'), props.env.target],
        [t('Target less spending'), averages.difference],
      );
    } else {
      if (!current && timeline) {
        items.push([t('Carry-in'), timeline.carry], [t('Net allocations'), timeline.period.net]);
      }
      items.push([t('To reach target'), toTarget]);
      if (!past()) {
        items.push([t('Scheduled'), scheduled]);
        if (!isZeroWire(expected)) items.push([t('Expected'), expected]);
        items.push([t('After payments'), afterPayments]);
      }
      items.push([past() ? t('Closing balance') : t('Projected balance'), closing, true]);
    }
    items.push([t('Ready to Assign'), ready()]);
    return items;
  });
  return (
    <View class="border-t border-line pt-2 gap-2">
      <Section title={title()}>
        <Problem when={props.data.firstGap && props.data.complete} class="font-semibold">
          {t('Shortfall')} · {props.data.firstGap} · {money(props.data.gap, code())}
        </Problem>
      </Section>
      <View class="flex-row flex-wrap gap-3">
        <Values currency={code()} items={metrics()} />
      </View>
      <If when={notice()}>
        {(n) => (
          <Warning>
            {n().label} · {money(n().amount, code())}
          </Warning>
        )}
      </If>
      <Button
        when={!props.data.complete}
        label={t('Review pending payments')}
        tone="selected"
        onPress={() => session.review({ envelopeId: props.env.id })}
      />
      <Block
        when={
          props.data.complete &&
          props.data.current &&
          !props.env.archived &&
          positiveAmount(amount())
        }
        class="flex-row"
      >
        <EditButton
          label={t('Allocate {0}', money(amount(), code()))}
          tone="selected"
          onPress={() => session.allocate(props.env, code(), amount()!)}
        />
      </Block>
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
  const split = () => contentWidth() >= 820;
  return (
    <View class={split() ? 'flex-row items-stretch' : 'gap-2'}>
      <View class={split() ? 'min-w-0 flex-1 pr-3 gap-2' : 'gap-2'}>
        <View class="border-t border-line pt-2 gap-2">
          <Row class="flex-wrap justify-between gap-2">
            <If
              when={scope() === 'period' ? data().timeline : null}
              else={
                <Figure class="font-medium">
                  {data().from} – {data().to}
                </Figure>
              }
            >
              {(timeline) => <PeriodPicker timeline={timeline()} jump={jump} />}
            </If>
            <If
              when={data().timeline}
              else={
                <Filters
                  id="chart-days"
                  value={range()}
                  onChange={range.set}
                  options={[0, 90, 30].map(
                    (span) => [span, span ? t('± {0} days', span) : t('Full period')] as const,
                  )}
                />
              }
            >
              <Filters
                id="period"
                value={scope()}
                options={choices({ period: 'Period', history: 'History', all: 'All periods' })}
                onChange={(next) => {
                  jump(asOf());
                  scope.set(next);
                }}
              />
            </If>
          </Row>
          <View class="flex-row flex-wrap gap-2 border-b border-line pb-2">
            <Values
              currency={code()}
              items={[
                [t('Spent'), data().spent],
                [t('Assigned'), data().assigned],
                [t('Target'), data().target],
              ]}
            />
            <View class="min-w-[160px] grow gap-1">
              <Caption>{t('Available')}</Caption>
              <Text
                class="text-[22px] font-display tabular-nums"
                style={{ color: balanceColor(data().remaining) }}
              >
                {money(data().remaining, code())}
              </Text>
            </View>
          </View>
          <Timeline points={points()} asOf={asOf()} currency={code()} highlight={highlight()} />
          <Row class="flex-wrap justify-between gap-2">
            <Caption>
              {!data().complete
                ? t('Known amounts only')
                : data().to > asOf()
                  ? t('Projected')
                  : t('Posted')}
            </Caption>
            <ToolButton
              label={t('View period transactions')}
              icon="arrow-right"
              testID="envelope-transactions"
              disabled={!data().transactions.periodActivityTxIds.length}
              onPress={() => void ledger.drillBudgetEnvelopeToTransactions(data().transactions)}
            />
          </Row>
        </View>
        <If
          when={projection.error()}
          else={
            <If when={projection.loading()} else={<Outlook {...props} data={data()} />}>
              <Note>{t('Loading…')}</Note>
            </If>
          }
        >
          <Problem>{String(projection.error())}</Problem>
          <Button label={t('Retry')} onPress={() => projection.refetch()} />
        </If>
        <EnvelopeDetails {...props} />
      </View>
      <Block
        when={split()}
        class="shrink-0 w-[3px] border-l border-r border-line"
        testID="detail-spine"
      />
      <View
        testID="detail-activity"
        classList={{ 'pl-3': split() }}
        style={{ width: split() ? Math.max(310, Math.min(380, contentWidth() * 0.26)) : undefined }}
      >
        <Activity
          {...props}
          data={data()}
          jump={jump}
          estimates={estimates}
          included={included}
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
  bindKeys({ when: 'notEditing' }, () => {
    if (session.dialog() || ledger.activeModal.kind !== 'none') return;
    return {
      left: () => step(-1),
      right: () => step(1),
      escape: () => session.show('envelopes'),
    };
  });
  return (
    <>
      <Row class="flex-wrap gap-2">
        <Button
          label={props.env.project ?? t('General')}
          tone="ghost"
          icon="arrow-left"
          testID="envelope-back"
          onPress={() => session.show('envelopes')}
        />
        <ToolButton
          icon="chevron-left"
          accessibilityLabel={t('Previous envelope')}
          disabled={position() <= 0}
          onPress={() => step(-1)}
        />
        <ToolButton
          icon="chevron-right"
          accessibilityLabel={t('Next envelope')}
          disabled={position() < 0 || position() + 1 >= visible().length}
          onPress={() => step(1)}
        />
        <View class="min-w-[160px] flex-1 gap-1">
          <Text class="text-lg font-semibold text-ink" testID="envelope-detail">
            {props.env.name}
          </Text>
          <Caption>
            {code()} · {cadence().badge}
            {props.env.archived ? ' · ' + t('Archived') : ''}
          </Caption>
        </View>
        <EditButton
          label={t('Edit')}
          icon="pencil"
          testID="edit-envelope"
          onPress={() =>
            session.open(
              { kind: 'envelope', initial: props.env },
              ledger.captureSource(props.snapshot),
            )
          }
        />
        <EditButton
          when={!props.env.archived}
          label={t('Allocate funds')}
          tone="primary"
          testID="allocate-envelope"
          onPress={() => session.allocate(props.env)}
        />
      </Row>
      <If
        when={before()}
        else={
          <Data value={activity}>{(rows) => <ForecastPanel {...props} events={rows()} />}</Data>
        }
      >
        <View class="border-t border-line pt-2 gap-2">
          <Body>{t('Budget tracking begins {0}.', props.snapshot.budgetStartDate)}</Body>
          <EnvelopeDetails {...props} />
        </View>
      </If>
    </>
  );
}

function EnvelopeDetails(props: Detail) {
  const session = budget();
  const code = () => props.env.currency;
  async function archive() {
    if (
      await ledger.archiveBudgetEnvelope(
        props.env,
        ledger.captureSource(props.snapshot),
        !props.env.archived,
      )
    )
      session.show('envelopes');
  }
  function remove() {
    const env = props.env;
    const source = ledger.captureSource(props.snapshot);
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
      <Note>
        {props.env.matchAllOutflows
          ? t('All outflows')
          : props.env.categories.join(' · ') || t('Savings')}
      </Note>
      <View class="flex-row flex-wrap gap-3">
        <Values
          currency={code()}
          items={[
            [t('Carry-in'), props.env.carryoverIn],
            [t('Assigned to date'), props.env.cumulativeAssigned],
            [t('Spent to date'), props.env.cumulativeActivity],
            [t('Reserved'), props.env.reserved],
          ]}
        />
      </View>
      <Each of={props.env.trueBalances.filter((balance) => balance.currency !== code())}>
        {(balance) => (
          <View class="flex-row flex-wrap gap-3">
            <Values
              currency={balance().currency}
              items={[
                [t('Assigned'), balance().assigned],
                [t('Spent'), balance().spent],
                [t('Unpriced'), balance().overflow],
              ]}
            />
          </View>
        )}
      </Each>
      <View class="flex-row flex-wrap gap-2">
        <ToolButton
          label={t('All payments')}
          testID="envelope-payments"
          onPress={() => session.review({ envelopeId: props.env.id })}
        />
        <ToolButton
          label={t('Allocation history')}
          testID="envelope-history"
          onPress={() => session.history(props.env)}
        />
        <EditTool
          label={t('{0} envelope', props.env.archived ? t('Restore') : t('Archive'))}
          testID="archive-envelope"
          onPress={archive}
        />
        <EditTool
          when={isZeroWire(props.env.cumulativeAssigned)}
          label={t('Delete envelope')}
          tone="ghost"
          icon="trash-2"
          testID="delete-envelope"
          onPress={remove}
        />
      </View>
    </View>
  );
}
