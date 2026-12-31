import { computed, resource, View } from 'nsh';
import { Row, Body, Caption, Figure } from '../primitives';
import type { BudgetAllocationDto, BudgetAllocationFilterDto } from '../api/types';
import { resetOn, t } from '../store';
import { ToolButton, Empty, Panel, Section } from '../ui';
import { EditTool, Choice, Data, money, Pager } from './controls';
import { budget, type BudgetSource, type Envelope, type Snapshot } from './session';

const size = 25;

function AllocationRow(props: { entry: BudgetAllocationDto; source: BudgetSource }) {
  const session = budget();
  const label = () =>
    (props.entry.fromEnvelopeName ?? t('Ready to Assign')) +
    ' → ' +
    (props.entry.toEnvelopeName ?? t('Ready to Assign'));
  function remove() {
    const { entry, source } = props;
    session.open(
      {
        kind: 'confirm',
        title: t('Delete allocation?'),
        message: [entry.date, label(), money(entry.amount, entry.currency), entry.memo]
          .filter(Boolean)
          .join(' · '),
        submit: () => session.deleteBudgetAllocation(entry.id, source),
      },
      source,
    );
  }
  return (
    <Row testID={'allocation-' + props.entry.id} class="flex-wrap gap-2 border-t border-line pt-3">
      <View class="flex-1 min-w-[148px] gap-1">
        <Body class="font-medium">{label()}</Body>
        <Caption>{[props.entry.date, props.entry.memo].filter(Boolean).join(' · ')}</Caption>
      </View>
      <Figure class="font-semibold">{money(props.entry.amount, props.entry.currency)}</Figure>
      <EditTool
        icon="pencil"
        testID={'edit-allocation-' + props.entry.id}
        accessibilityLabel={t('Edit allocation')}
        onPress={() =>
          session.open(
            {
              kind: 'allocation',
              initial: props.entry,
              currency: props.entry.currency,
            },
            props.source,
          )
        }
      />
      <EditTool
        icon="trash-2"
        testID={'delete-allocation-' + props.entry.id}
        accessibilityLabel={t('Delete allocation')}
        tone="ghost"
        onPress={remove}
      />
    </Row>
  );
}

function HistoryRow(props: { row: { date: string; name?: string; amount: string; id?: number } }) {
  const session = budget();
  return (
    <Row class="flex-wrap gap-2 border-t border-line pt-2">
      <Body class="flex-1">
        {props.row.date} · {props.row.name}
      </Body>
      <Figure class="font-semibold">{props.row.amount}</Figure>
      <ToolButton
        when={props.row.id != null}
        label={'#' + props.row.id}
        onPress={() => session.open({ kind: 'payment', id: props.row.id! })}
      />
    </Row>
  );
}

function ResolutionHistory(props: { snapshot: Snapshot; envelopes: Envelope[] }) {
  const session = budget();
  const offset = resetOn(() => props.envelopes, 0);
  const page = computed(async () => {
    const names = new Map(props.envelopes.map((env) => [env.id, env.name]));
    const result = await session.paymentPage(props.snapshot, {
      historyEnvelopeIds: [...names.keys()],
      offset: offset(),
      limit: size,
    });
    const rows = result.items
      .flatMap((item) =>
        item.history.flatMap((entry) =>
          entry.parts
            .filter((part) => part.envelopeId && names.has(part.envelopeId))
            .map((part) => ({
              id: item.transactionId,
              date: entry.date,
              name: names.get(part.envelopeId!),
              amount: money(part.targetAmount, part.targetCurrency ?? ''),
            })),
        ),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
    return { rows, total: result.total };
  });
  return (
    <Panel>
      <Section title={t('Confirmed payments')} />
      <Data value={page}>
        {(data) => (
          <>
            <Each of={data().rows}>{(row) => <HistoryRow row={row()} />}</Each>
            <Empty when={!data().rows.length} text={t('No matching payments.')} />
            <Pager total={data().total} offset={offset} size={size} />
          </>
        )}
      </Data>
    </Panel>
  );
}

export function History(props: { snapshot: Snapshot }) {
  const session = budget();
  const envelope = session.option('historyEnvelope');
  const { value: scope, onChange: setScope } = session.option('historyScope');
  const { value: code, onChange: setCode } = session.option('historyCurrency');
  const filter = computed<BudgetAllocationFilterDto>(() => {
    if (envelope.value()) return { envelopeId: envelope.value() };
    return {
      currency: code() || null,
      project: scope().startsWith('project:') ? scope().slice(8) : null,
      generalOnly: scope() === 'general',
    };
  });
  const envelopes = computed(() =>
    props.snapshot.envelopes.filter((env) => {
      const f = filter();
      if (f.envelopeId) return env.id === f.envelopeId;
      if (f.currency && env.currency !== f.currency) return false;
      if (f.generalOnly) return !env.project;
      return !f.project || f.project === env.project;
    }),
  );
  const automatic = computed(() =>
    envelopes()
      .flatMap((env) =>
        (env.autoAllocations ?? []).map((grant) => ({
          name: env.name,
          date: grant.date,
          amount: money(grant.amount, env.currency),
        })),
      )
      .sort((a, b) => b.date.localeCompare(a.date)),
  );
  const offset = resetOn(() => [filter(), props.snapshot.snapshotVersion], 0);
  const autoOffset = resetOn(automatic, 0);
  const entries = resource(
    // Allocation reads have no version field. Keep the requesting overview
    // with the result so an old row can never borrow a newer overview.
    () => ({ source: session.captureSource(props.snapshot), filter: filter() }),
    async ({ source, filter }) => ({
      source,
      rows: await session.deps.api.getBudgetAllocations(filter),
    }),
  );
  return (
    <>
      <Panel>
        <Section title={t('Allocation history')} />
        <If
          when={envelope.value()}
          else={
            <View class="flex-row flex-wrap gap-3">
              <Choice
                label={t('Project')}
                value={scope()}
                onChange={setScope}
                items={[
                  { value: 'all', title: t('All Projects') },
                  { value: 'general', title: t('General') },
                  ...props.snapshot.projects.map((p) => ({
                    value: 'project:' + p.name,
                    title: p.name,
                  })),
                ]}
              />
              <Choice
                label={t('Currency')}
                value={code()}
                onChange={setCode}
                items={[
                  { value: '', title: t('All currencies') },
                  ...props.snapshot.pools.map((p) => ({ value: p.currency, title: p.currency })),
                ]}
              />
            </View>
          }
        >
          <View class="flex-row">
            <ToolButton
              tone="selected"
              icon="x"
              label={envelopes()[0]?.name ?? t('Clear filter')}
              onPress={() => envelope.onChange(undefined)}
            />
          </View>
        </If>
        <Data value={entries}>
          {(list) => (
            <>
              <Empty when={!list().rows.length} text={t('No allocations yet.')} />
              <Each of={list().rows.slice(offset(), offset() + size)} key={(row) => row.id}>
                {(row) => <AllocationRow entry={row()} source={list().source} />}
              </Each>
              <Pager total={list().rows.length} offset={offset} size={size} />
            </>
          )}
        </Data>
      </Panel>
      <If when={automatic().length}>
        <Panel>
          <Section title={t('Autoallocate')} />
          <Each of={automatic().slice(autoOffset(), autoOffset() + size)}>
            {(row) => <HistoryRow row={row()} />}
          </Each>
          <Pager total={automatic().length} offset={autoOffset} size={size} />
        </Panel>
      </If>
      <If when={session.deps.hasBudgetResolutions && envelopes().length}>
        <ResolutionHistory snapshot={props.snapshot} envelopes={envelopes()} />
      </If>
    </>
  );
}
