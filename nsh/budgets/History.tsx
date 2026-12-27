import { computed, linkedSignal, resource, signal, Text, View } from 'nsh';
import type { BudgetAllocationDto, BudgetAllocationFilterDto } from '../api/types';
import { ledger, t } from '../store';
import { Button, Empty, Panel, Section } from '../ui';
import { Choice, Data, money, Pager } from './controls';
import { budget, locked, type BudgetSource, type Envelope, type Snapshot } from './session';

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
        submit: () => ledger.deleteBudgetAllocation(entry.id, source),
      },
      source,
    );
  }
  return (
    <View
      testID={'allocation-' + props.entry.id}
      class="flex-row flex-wrap items-center gap-2 border-t border-line pt-3"
    >
      <View class="flex-1 min-w-[148px] gap-1">
        <Text class="text-sm font-medium text-ink">{label()}</Text>
        <Text class="text-xs text-muted">
          {[props.entry.date, props.entry.memo].filter(Boolean).join(' · ')}
        </Text>
      </View>
      <Text class="text-sm text-ink font-semibold tabular-nums">
        {money(props.entry.amount, props.entry.currency)}
      </Text>
      <Button
        label=""
        icon="pencil"
        testID={'edit-allocation-' + props.entry.id}
        accessibilityLabel={t('Edit allocation')}
        small
        disabled={locked()}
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
      <Button
        label=""
        icon="trash-2"
        testID={'delete-allocation-' + props.entry.id}
        accessibilityLabel={t('Delete allocation')}
        small
        tone="ghost"
        disabled={locked()}
        onPress={remove}
      />
    </View>
  );
}

function ResolutionHistory(props: { snapshot: Snapshot; envelopes: Envelope[] }) {
  const session = budget();
  const offset = linkedSignal(() => {
    void props.envelopes;
    return 0;
  });
  const page = resource(
    () => ({
      expected: props.snapshot.snapshotVersion,
      asOfDate: props.snapshot.asOfDate,
      historyEnvelopeIds: props.envelopes.map((e) => e.id),
      offset: offset(),
      limit: size,
    }),
    async ({ expected, ...request }) => {
      const result = await ledger.api.getBudgetResolutionItems(request);
      if (result.snapshotVersion !== expected || result.asOfDate !== request.asOfDate)
        throw Error(t('Refresh payments'));
      const names = new Map(props.envelopes.map((env) => [env.id, env.name]));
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
    },
  );
  return (
    <Panel>
      <Section title={t('Confirmed payments')} />
      <Data value={page}>
        {(data) => (
          <>
            <Each of={data().rows}>
              {(row) => (
                <View class="flex-row flex-wrap items-center gap-2 border-t border-line pt-2">
                  <Text class="text-sm text-ink flex-1">
                    {row().date} · {row().name}
                  </Text>
                  <Text class="text-sm text-ink font-semibold tabular-nums">{row().amount}</Text>
                  <Button
                    small
                    label={'#' + row().id}
                    onPress={() => session.open({ kind: 'payment', id: row().id })}
                  />
                </View>
              )}
            </Each>
            <If when={!data().rows.length}>
              <Empty text={t('No matching payments.')} />
            </If>
            <Pager total={data().total} offset={offset()} size={size} change={offset.set} />
          </>
        )}
      </Data>
    </Panel>
  );
}

export function History(props: { snapshot: Snapshot }) {
  const session = budget();
  const scope = signal(
    ledger.selectedBudgetProject ? 'project:' + ledger.selectedBudgetProject : 'general',
  );
  const code = signal(ledger.selectedBudgetCurrency ?? '');
  const filter = computed<BudgetAllocationFilterDto>(() => {
    if (session.historyEnvelope()) return { envelopeId: session.historyEnvelope() };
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
  const offset = linkedSignal(() => {
    void filter();
    void props.snapshot.snapshotVersion;
    return 0;
  });
  const autoOffset = linkedSignal(() => {
    void automatic();
    return 0;
  });
  const entries = resource(
    // Allocation reads have no version field. Keep the requesting overview
    // with the result so an old row can never borrow a newer overview.
    () => ({ source: ledger.budgets.captureSource(props.snapshot), filter: filter() }),
    async ({ source, filter }) => ({ source, rows: await ledger.getBudgetAllocations(filter) }),
  );
  return (
    <>
      <Panel>
        <Section title={t('Allocation history')} />
        <If
          when={session.historyEnvelope()}
          else={
            <View class="flex-row flex-wrap gap-3">
              <Choice
                label={t('Project')}
                value={scope()}
                onChange={scope.set}
                options={[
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
                onChange={code.set}
                options={[
                  { value: '', title: t('All currencies') },
                  ...props.snapshot.pools.map((p) => ({ value: p.currency, title: p.currency })),
                ]}
              />
            </View>
          }
        >
          <View class="flex-row">
            <Button
              small
              tone="selected"
              icon="x"
              label={envelopes()[0]?.name ?? t('Clear filter')}
              onPress={() => session.historyEnvelope.set(undefined)}
            />
          </View>
        </If>
        <Data value={entries}>
          {(list) => (
            <>
              <If when={!list().rows.length}>
                <Empty text={t('No allocations yet.')} />
              </If>
              <Each of={list().rows.slice(offset(), offset() + size)} key={(row) => row.id}>
                {(row) => <AllocationRow entry={row()} source={list().source} />}
              </Each>
              <Pager total={list().rows.length} offset={offset()} size={size} change={offset.set} />
            </>
          )}
        </Data>
      </Panel>
      <If when={automatic().length}>
        <Panel>
          <Section title={t('Autoallocate')} />
          <Each of={automatic().slice(autoOffset(), autoOffset() + size)}>
            {(row) => (
              <View class="flex-row items-center flex-wrap gap-2 border-t border-line pt-2">
                <Text class="flex-1 text-sm text-ink">
                  {row().date} · {row().name}
                </Text>
                <Text class="text-sm text-ink font-semibold tabular-nums">{row().amount}</Text>
              </View>
            )}
          </Each>
          <Pager
            total={automatic().length}
            offset={autoOffset()}
            size={size}
            change={autoOffset.set}
          />
        </Panel>
      </If>
      <If when={ledger.summary?.hasBudgetResolutions && envelopes().length}>
        <ResolutionHistory snapshot={props.snapshot} envelopes={envelopes()} />
      </If>
    </>
  );
}
