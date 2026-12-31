import { positiveAmount } from './payment';
import { computed, linkedSignal, resource, signal, Text, untracked, View, type Signal } from 'nsh';
import {
  Block,
  Row,
  Body,
  Caption,
  Figure,
  MemoTitle,
  Note,
  Problem,
  Warning,
} from '../primitives';
import { autoAllocationNotice, clipSeries } from './budgetSeries';
import type { BudgetEstimate, BudgetPeriodScope, EnvelopeDetail as Forecast } from '../api/types';
import { nudgeIsoDate } from '../lib/date';
import {
  defaultDisplayDecimals,
  formatExactDecimal,
  isZeroWire,
  parseExactDecimal,
} from '../lib/decimal';
import { formatCadenceLabel, isValidPersistedIsoDate } from '../lib/ledger/budget';
import { DayInput, bindKeys } from '../controls';
import { choices, resetOn, t } from '../store';
import { Button, ToolButton, contentWidth, Empty, Field, Section } from '../ui';
import {
  Data,
  EditButton,
  EditTool,
  balanceColor,
  Filters,
  money,
  Pager,
  Tick,
  Values,
  type Metric,
} from './controls';
import { budget, type Envelope, type Snapshot } from './session';
import { Timeline } from './Timeline';

type EstimateDraft = BudgetEstimate & { name: string };
type Movement = Forecast['rows'][number];
type Detail = { env: Envelope; snapshot: Snapshot };

function Estimate(props: {
  row: EstimateDraft;
  first: string;
  last: string;
  code: string;
  save: (row: EstimateDraft) => void;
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
function PeriodPicker(props: {
  from: string;
  to: string;
  timeline: Periods;
  jump: (date: string) => void;
}) {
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
    if (!picking() || !session.canNavigate()) return;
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
              label={props.from + ' – ' + props.to}
              testID="period-jump"
              accessibilityLabel={t('Jump to period')}
              icon={contentWidth() < 350 ? undefined : 'calendar'}
              onPress={() => {
                date.set(props.from);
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

function Targets(props: {
  timeline: Periods;
  env: Envelope;
  jump: (date: string) => void;
  page: (offset: number) => void;
}) {
  return (
    <>
      <Caption>
        {t('Current target applied to each period')} · {money(props.env.target, props.env.currency)}
      </Caption>
      <Each of={props.timeline.targets} key={(r) => r.start}>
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
      <Pager
        size={12}
        total={props.timeline.total}
        offset={props.timeline.offset}
        onChange={props.page}
      />
    </>
  );
}

function Activity(
  props: Detail & {
    data: Forecast;
    jump: (date: string) => void;
    estimates: Signal<EstimateDraft[]>;
    page: (offset: number) => void;
    included: Signal<boolean>;
    highlight: (date: string | null) => void;
  },
) {
  const session = budget();
  const period = computed(() => props.data.from + '/' + props.data.to);
  const spending = (row: Movement) => row.kind === 'payment' || row.kind === 'estimate';
  const upcoming = computed(() =>
    props.data.rows.filter((row) => spending(row) && row.date > props.snapshot.asOfDate),
  );
  function labelFor(row: Movement) {
    switch (row.kind) {
      case 'automatic':
        return t('Autoallocate');
      case 'from':
        return t('From {0}', row.name || t('unassigned funds'));
      case 'to':
        return t('To {0}', row.name || t('unassigned funds'));
      case 'estimate':
        return t(
          '{0} · Expected',
          props.estimates().find((e) => e.estimate === row.estimate)?.name ?? '',
        );
      default:
        return row.name;
    }
  }
  const tab = linkedSignal<number>(() => {
    void period();
    return untracked(() =>
      props.data.from > props.snapshot.asOfDate || upcoming().length ? 0 : 1,
    );
  });
  const names = () => [t('Upcoming'), t('Activity'), t('Allocations'), t('Targets')];
  const label = () => names()[tab()]!;
  const rows = computed(() =>
    tab() === 0
      ? upcoming()
      : props.data.rows
          .filter((e) =>
            tab() === 2 ? !spending(e) : spending(e) && e.date <= props.snapshot.asOfDate,
          )
          .reverse(),
  );
  const size = 20;
  function amounts(row: ReturnType<typeof rows>[number]) {
    const items: Metric[] = [[t('Amount'), row.pending ? null : row.amount]];
    if (row.balance !== null) items.push([t('Day-end balance'), row.balance]);
    return items;
  }
  const offset = resetOn(rows, 0);
  // A period change can move the due date outside the newly selected range.
  const draft = resetOn<EstimateDraft | null>(period, null);
  bindKeys({ when: 'always', overFocused: true }, () => {
    if (!draft() || !session.canNavigate()) return;
    return { escape: () => draft.set(null) };
  });
  const first = () => [props.data.from, nudgeIsoDate(props.snapshot.asOfDate, 1)].sort()[1]!;
  function edit(estimate?: number) {
    draft.set(
      props.estimates().find((e) => e.estimate === estimate) ?? {
        date: first(),
        name: '',
        amount: '',
        estimate: Math.max(0, ...props.estimates().map((e) => e.estimate)) + 1,
      },
    );
  }
  function remove(estimate: number) {
    props.estimates.update((rows) => rows.filter((e) => e.estimate !== estimate));
  }
  function save(row: EstimateDraft) {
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
                    <MemoTitle>{labelFor(row())}</MemoTitle>
                    <Caption>{row().date}</Caption>
                  </View>
                  <Values currency={code()} items={amounts(row())} />
                  <If when={row().estimate}>
                    <ToolButton label={t('Edit')} onPress={() => edit(row().estimate!)} />
                    <ToolButton
                      label={t('Remove')}
                      tone="ghost"
                      onPress={() => remove(row().estimate!)}
                    />
                  </If>
                  <ToolButton
                    when={row().transactionId && row().date <= props.snapshot.asOfDate}
                    icon="arrow-right"
                    accessibilityLabel={t('View transaction')}
                    onPress={() => void session.openTransaction(row().transactionId!)}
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
          {(timeline) => (
            <Targets timeline={timeline()} env={props.env} jump={props.jump} page={props.page} />
          )}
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
        items.push([t('Carry-in'), timeline.carry], [t('Net allocations'), timeline.net]);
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

function ForecastPanel(props: Detail) {
  const session = budget();
  const asOf = () => props.snapshot.asOfDate;
  const code = () => props.env.currency;
  const period = session.option('period');
  const scope = () => period.value()?.scope ?? 'period';
  const { value: range, onChange: setRange } = session.option('chartDays');
  const date = () => period.value()?.date ?? asOf();
  const targetOffset = signal<number | undefined>(undefined);
  const estimates = signal<EstimateDraft[]>([]);
  const included = signal(true);
  const highlight = signal<string | null>(null);
  function jump(next: string, mode: BudgetPeriodScope = 'period') {
    targetOffset.set(undefined);
    if (next !== date() || mode !== scope()) period.onChange({ date: next, scope: mode });
    highlight.set(null);
  }
  const detail = resource(
    () => ({
      asOfDate: asOf(),
      expectedVersion: props.snapshot.snapshotVersion,
      envelopeId: props.env.id,
      scope: scope(),
      selected: date(),
      displayScale: defaultDisplayDecimals(code()),
      estimates: included()
        ? estimates().map(({ estimate, date, amount }) => ({ estimate, date, amount }))
        : [],
      targetOffset: targetOffset(),
    }),
    (request) => session.deps.api.readEnvelopeDetail(request),
  );
  return (
    <Data value={detail} retain>
      {render}
    </Data>
  );

  function render(data: () => Forecast) {
    const split = () => contentWidth() >= 820;
    const points = computed(() => {
      const span = range();
      const { days, from, to, timeline } = data();
      if (!span || timeline) return days;
      const first = [from, nudgeIsoDate(asOf(), -span)].sort()[1]!;
      const last = [to, nudgeIsoDate(asOf(), span)].sort()[0]!;
      return clipSeries(days, first, last);
    });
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
                {(timeline) => (
                  <PeriodPicker
                    from={data().from}
                    to={data().to}
                    timeline={timeline()}
                    jump={jump}
                  />
                )}
              </If>
              <If
                when={data().timeline}
                else={
                  <Filters
                    id="chart-days"
                    value={range()}
                    onChange={setRange}
                    options={[0, 90, 30].map(
                      (span) => [span, span ? t('± {0} days', span) : t('Full period')] as const,
                    )}
                  />
                }
              >
                <Filters
                  id="period"
                  value={scope()}
                  options={choices({
                    period: 'Period',
                    history: 'History',
                    all: 'All periods',
                  })}
                  onChange={(next) => jump(asOf(), next)}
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
                disabled={!data().transactionIds.length}
                onPress={() => void session.drillEnvelopeToTransactions(props.env, data())}
              />
            </Row>
          </View>
          <Outlook {...props} data={data()} />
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
          style={{
            width: split() ? Math.max(310, Math.min(380, contentWidth() * 0.26)) : undefined,
          }}
        >
          <Activity
            {...props}
            data={data()}
            jump={jump}
            page={targetOffset.set}
            estimates={estimates}
            included={included}
            highlight={highlight.set}
          />
        </View>
      </View>
    );
  }
}

export function DetailPage(props: Detail) {
  const session = budget();
  const code = () => props.env.currency;
  const before = () =>
    props.snapshot.budgetStartDate && props.snapshot.budgetStartDate > props.snapshot.asOfDate;
  const visible = session.visibleEnvelopes;
  const position = () => visible().findIndex((e) => e.id === props.env.id);
  const step = (by: number) => {
    if (position() < 0) return;
    const next = visible()[position() + by];
    if (next) session.details(next);
  };
  bindKeys({ when: 'notEditing' }, () => {
    if (!session.canNavigate()) return;
    return {
      left: () => step(-1),
      right: () => step(1),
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
            {code()} · {formatCadenceLabel(props.env.cadence)}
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
              session.captureSource(props.snapshot),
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
      <If when={before()} else={<ForecastPanel {...props} />}>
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
      await session.archiveBudgetEnvelope(
        props.env,
        session.captureSource(props.snapshot),
        !props.env.archived,
      )
    )
      session.show('envelopes');
  }
  function remove() {
    const env = props.env;
    const source = session.captureSource(props.snapshot);
    session.open(
      {
        kind: 'confirm',
        title: t('Delete envelope'),
        message: t('Delete envelope “{0}”?', env.name),
        submit: async () => {
          if (!(await session.deleteBudgetEnvelope(env.id, source, env.name))) return false;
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
