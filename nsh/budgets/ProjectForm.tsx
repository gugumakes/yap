import { computed, resource, signal, Text, View } from 'nsh';
import { EMPTY_REGISTER_FILTER } from '../api/types';
import { sumWireDecimals } from '../lib/decimal';
import { addDaysIso, isValidPersistedIsoDate } from '../lib/ledger/budget';
import { positiveAmount } from '../features/budgets/payment';
import { DayInput, Suggest } from '../controls';
import { ledger, t } from '../store';
import { Button, Field, Section } from '../ui';
import { AmountField, Choice, Data, Editor, Tick, money } from './controls';
import { checkProjectDates, projectInput } from './forms';
import { budget, type Project } from './session';

export function ProjectForm(props: { project?: Project }) {
  const session = budget();
  const source = ledger.budgetOverview!;
  const project = props.project;
  const name = signal(project?.name ?? '');
  const description = signal(project?.description ?? '');
  const start = signal(project?.startDate ?? '');
  const end = signal(project?.endDate ?? '');
  const original = project
    ? source.projectCaps.filter((cap) => cap.project === project.name)
    : null;
  const caps = signal<{ currency: string; target: string }[]>(
    original?.map(({ currency, target }) => ({ currency, target })) ?? [],
  );
  function addCap() {
    const codes = [ledger.budgetOverview!.displayCurrency, ...ledger.catalog.currencies];
    const currency =
      codes.find((code) => !caps().some((row) => row.currency.trim().toUpperCase() === code)) ?? '';
    caps.update((rows) => [...rows, { currency, target: '' }]);
  }
  function update(index: number, patch: Partial<{ currency: string; target: string }>) {
    caps.update((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }
  async function save() {
    const input = projectInput(
      {
        name: name(),
        status: project?.status ?? 'active',
        description: description().trim() || null,
        startDate: start().trim() || null,
        endDate: end().trim() || null,
      },
      caps(),
      original,
      source,
      ledger.catalog.projects,
    );
    if (!(await ledger.upsertProjectWithCaps(input, undefined, source.snapshotVersion)))
      return false;
    session.reveal(input.project.name);
    return true;
  }
  return (
    <Editor
      title={project ? t('Edit Project {0}', project.name) : t('New project')}
      label={project ? t('Save changes') : t('Create project')}
      submit={save}
    >
      <Field
        testID="project-name"
        label={t('Name')}
        disabled={!!project}
        autoFocus={!project}
        value={name()}
        onChange={name.set}
      />
      <Field
        testID="project-description"
        label={t('Description')}
        value={description()}
        onChange={description.set}
      />
      <View class="flex-row flex-wrap gap-3">
        <DayInput
          accessibilityLabel={t('Start')}
          class="min-w-[128px] flex-1"
          label={t('Start')}
          testID="project-start"
          value={start()}
          onChange={start.set}
        />
        <DayInput
          accessibilityLabel={t('End')}
          class="min-w-[128px] flex-1"
          label={t('End')}
          testID="project-end"
          value={end()}
          onChange={end.set}
        />
      </View>
      <Section title={t('Budget caps')}>
        <Button testID="add-cap" label={t('Add cap')} icon="plus" small onPress={addCap} />
      </Section>
      <Each of={caps()} key="index">
        {(cap, i) => (
          <View class="flex-row flex-wrap items-end gap-2">
            <Suggest
              items={ledger.catalog.currencies.map((value) => ({ value }))}
              accessibilityLabel={t('Currency')}
              class="w-[100px]"
              label={t('Currency')}
              testID={'cap-currency-' + i()}
              value={cap().currency}
              onChange={(currency) => update(i(), { currency })}
            />
            <AmountField
              class="min-w-[110px] flex-1"
              label={t('Target')}
              testID={'cap-target-' + i()}
              value={cap().target}
              placeholder="0.00"
              onChange={(target) => update(i(), { target })}
            />
            <Button
              tone="ghost"
              icon="x"
              label={t('Remove')}
              onPress={() => caps.update((rows) => rows.filter((_, index) => index !== i()))}
            />
          </View>
        )}
      </Each>
    </Editor>
  );
}

export function CloseProject(props: { project: Project }) {
  const project = props.project;
  const status = signal<'completed' | 'archived'>('completed');
  const date = signal(ledger.budgetAsOfDate);
  const end = signal(project.endDate ?? ledger.budgetAsOfDate);
  const sweep = signal(
    ledger.budgetOverview!.envelopes.some(
      (e) => e.project === project.name && positiveAmount(e.sweepable),
    ),
  );
  const request = computed(() => {
    const closeDate = date().trim(),
      endDate = end().trim() || null;
    if (!isValidPersistedIsoDate(closeDate) || (endDate && !isValidPersistedIsoDate(endDate)))
      return null;
    return {
      input: { name: project.name, closeDate, endDate },
      version: ledger.budgetOverview!.snapshotVersion,
    };
  });
  const preview = resource(request, async ({ input, version }) => {
    const next = addDaysIso(input.closeDate, 1);
    const [result, allocations, register] = await Promise.all([
      ledger.previewCloseProject(input, version),
      next ? ledger.getBudgetAllocations({ project: input.name, dateFrom: next }) : [],
      next
        ? ledger.api.queryRegister({
            filter: { ...EMPTY_REGISTER_FILTER, project: input.name, dateFrom: next, dateTo: null },
            offset: 0,
            limit: 1,
            sortDirection: 'asc',
          })
        : null,
    ]);
    const { snapshotVersion: actual, data: envelopes } = result;
    if (register && register.snapshotVersion !== actual)
      throw Error(t('Refresh the budget to see the latest projections.'));
    const totals = new Map<string, string[]>();
    for (const env of envelopes) {
      if (positiveAmount(env.sweepable))
        totals.set(env.currency, [...(totals.get(env.currency) ?? []), env.sweepable]);
    }
    return {
      input,
      version: actual,
      amounts: [...totals].map(([currency, values]) => money(sumWireDecimals(values), currency)),
      future: allocations.length + (register?.totalCount ?? 0),
    };
  });
  const ready = () =>
    !!request() &&
    preview.state() === 'ready' &&
    preview()?.input === request()?.input &&
    preview()?.version === ledger.budgetOverview?.snapshotVersion;
  async function save() {
    if (!ready()) return false;
    const { input } = request()!;
    checkProjectDates(
      project.name,
      project.startDate,
      input.endDate ?? project.endDate,
      ledger.budgetOverview!,
    );
    return ledger.closeProject(
      { ...input, status: status(), sweepRemainingBalances: sweep() },
      preview()!.version,
    );
  }
  return (
    <Editor
      destructive
      title={t('Close Project {0}', project.name)}
      label={t('Confirm Close Project')}
      submit={save}
      disabled={!ready()}
    >
      <View class="flex-row flex-wrap gap-3">
        <Choice
          label={t('Status')}
          value={status()}
          options={[
            { value: 'completed', title: t('Completed') },
            { value: 'archived', title: t('Archived') },
          ]}
          onChange={(value) => status.set(value === 'archived' ? 'archived' : 'completed')}
        />
        <DayInput
          accessibilityLabel={t('Close / Sweep Date')}
          class="min-w-[138px] flex-1"
          label={t('Close / Sweep Date')}
          testID="project-close-date"
          value={date()}
          onChange={date.set}
        />
        <DayInput
          accessibilityLabel={t('Project End Date')}
          class="min-w-[138px] flex-1"
          label={t('Project End Date')}
          value={end()}
          onChange={end.set}
        />
      </View>
      <Tick
        label={t(
          'Sweep remaining positive balances back to Ready to Assign & archive project envelopes',
        )}
        checked={sweep()}
        onChange={sweep.set}
      />
      <If
        when={request()}
        else={
          <Text class="text-sm text-negative">{t('Please enter a valid YYYY-MM-DD date.')}</Text>
        }
      >
        <Data value={preview}>
          {(value) => (
            <View class="gap-1.5 rounded-[1.5px] bg-subtle p-2.5">
              <Text class="text-xs text-muted">
                {t('Remaining Positive Balances to Return (as of {0})', date())}
              </Text>
              <Text class="font-semibold text-ink text-right tabular-nums">
                {value().amounts.join(' · ') || '—'}
              </Text>
              <If when={value().future}>
                <Text class="text-sm text-warning">
                  {t(
                    '{0} allocations or transactions are scheduled after the close date.',
                    value().future,
                  )}
                </Text>
              </If>
            </View>
          )}
        </Data>
      </If>
    </Editor>
  );
}
