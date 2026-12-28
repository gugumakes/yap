import { computed, signal, View } from 'nsh';
import { Block, Row, Caption, Warning } from '../primitives';
import { rankFuzzyItems, type FuzzyItem } from '../../src/lib/fuzzy';
import type { Label } from '../i18n';
import { DayInput, Suggest } from '../controls';
import { selectItems, ledger, t } from '../store';
import { Button, ToolButton, Field } from '../ui';
import { Choice, Editor, Tick } from './controls';
import {
  envelopeDraft,
  envelopeInput,
  funding,
  type EnvelopeDialog,
  type EnvelopeDraft,
} from './forms';
import { budget } from './session';

export function EnvelopeForm(props: { dialog: EnvelopeDialog }) {
  const session = budget();
  const { initial: env, source } = props.dialog;
  const draft = signal(
    envelopeDraft(
      props.dialog,
      session.currency(),
      ledger.selectedBudgetProject,
      source.snapshot.asOfDate,
    ),
  );
  const change = (patch: Partial<EnvelopeDraft>) => draft.update((d) => ({ ...d, ...patch }));
  type TextKey = Exclude<keyof EnvelopeDraft, 'automatic' | 'categories' | 'kind' | 'mode'>;
  function field(key: TextKey, label: Label, prefix = 'envelope') {
    return {
      testID: key === 'start' || key === 'end' ? undefined : prefix + '-' + key,
      get label() {
        return t(label);
      },
      get value() {
        return draft()[key];
      },
      onChange: (value: string) => change({ [key]: value }),
    };
  }
  const grant = computed(() => funding(draft(), source.snapshot, env));
  const prefixes = computed(() => {
    const blocked = new Set(source.snapshot.onBudgetAccounts);
    const candidates = new Map<string, FuzzyItem>();
    for (const account of ledger.catalog.accounts) {
      if (account.onBudget || account.rootType === 'income' || account.rootType === 'equity')
        continue;
      const parts = account.name.split(':');
      for (let length = 2; length <= parts.length; length++) {
        const value = parts.slice(0, length).join(':');
        if (blocked.has(value)) continue;
        const prior = candidates.get(value);
        const usageCount = (prior?.usageCount ?? 0) + account.usageCount;
        const lastUsedDate = [prior?.lastUsedDate ?? '', account.lastUsedDate ?? ''].sort()[1];
        candidates.set(value, { value, usageCount, lastUsedDate });
      }
    }
    return [...candidates.values()];
  });
  const suggestions = computed(() =>
    rankFuzzyItems(
      prefixes().filter(({ value }) => !draft().categories.includes(value)),
      draft().category,
      5,
    ).map(({ item }) => item.value),
  );
  function addCategory(value: string) {
    const name = value.trim();
    if (name) change({ categories: [...new Set([...draft().categories, name])], category: '' });
  }
  async function save() {
    const input = envelopeInput(draft(), source.snapshot, env);
    if (!(await ledger.upsertBudgetEnvelope(input, source))) return false;
    if (!env) session.reveal(input.project, input.currency);
    else ledger.selectedBudgetProject = input.project;
    return true;
  }

  return (
    <Editor
      title={env ? t('Edit envelope') : t('New envelope')}
      label={env ? t('Save changes') : t('Create envelope')}
      submit={save}
    >
      <View class="flex-row flex-wrap gap-3">
        <Field
          autoFocus
          class="min-w-[172px] flex-1"
          placeholder={t('e.g. Groceries & Dining')}
          {...field('name', 'Name')}
        />
        <Choice
          items={[
            { value: '', title: t('General (Everyday)') },
            ...source.snapshot.projects
              .filter((p) => p.status === 'active' || p.name === draft().project)
              .map((p) => ({ value: p.name, title: p.name })),
          ]}
          {...field('project', 'Project')}
        />
      </View>
      <View class="flex-row flex-wrap gap-3">
        <Field
          amount
          class="min-w-[116px] flex-1"
          placeholder="0.00"
          {...field('target', 'Target')}
        />
        <Suggest
          items={ledger.catalog.currencies.map((value) => ({ value }))}
          class="w-[110px]"
          {...field('currency', 'Currency')}
        />
        <Choice
          label={t('Period')}
          testID="envelope-period"
          value={draft().kind}
          items={selectItems({
            months: 'Months',
            weeks: 'Weeks',
            days: 'days',
            years: 'Years',
            total: 'Total',
          })}
          onChange={(kind) => change({ kind: kind as EnvelopeDraft['kind'] })}
        />
      </View>
      <If
        when={draft().kind === 'total'}
        else={
          <View class="gap-1.5 rounded-[1.5px] bg-subtle p-2.5">
            <View class="flex-row flex-wrap gap-3">
              <Field class="w-[98px]" {...field('count', 'Every', 'cadence')} />
              <DayInput class="min-w-[140px] flex-1" {...field('anchor', 'Starting', 'cadence')} />
            </View>
            <Tick
              label={t('Autoallocate')}
              checked={grant()?.enabled ?? false}
              testID="autoallocate-toggle"
              detail={
                grant()?.enabled || grant()?.active
                  ? t('{0} from {1}', grant()?.enabled ? t('Applies') : t('Stops'), grant()?.from)
                  : undefined
              }
              onChange={(automatic) => change({ automatic })}
            />
            <Caption>
              {t(
                'Fill to target once per period from available funds. Manual adjustments apply afterward.',
              )}
            </Caption>
          </View>
        }
      >
        <View class="flex-row flex-wrap gap-3">
          <DayInput class="min-w-[136px] flex-1" {...field('start', 'Start')} />
          <DayInput class="min-w-[136px] flex-1" {...field('end', 'End')} />
        </View>
        <Warning when={env?.autoAllocateRules?.length}>
          {t('Switching to Total removes all Autoallocate rules and recalculates past funding.')}
        </Warning>
      </If>
      <View class="gap-2">
        <Caption class="font-medium">{t('Track')}</Caption>
        <View class="flex-row flex-wrap gap-2">
          <Each
            of={[
              { key: 'categories', label: t('Categories') },
              { key: 'catch-all', label: t('All outflows') },
              { key: 'savings', label: t('Savings') },
            ]}
            key={(mode) => mode.key}
          >
            {(mode) => (
              <Button
                testID={'envelope-mode-' + mode().key}
                label={mode().label}
                tone={draft().mode === mode().key ? 'selected' : 'default'}
                onPress={() => change({ mode: mode().key as EnvelopeDraft['mode'] })}
              />
            )}
          </Each>
        </View>
        <If when={draft().mode === 'categories'}>
          <Block when={draft().categories.length} class="flex-row flex-wrap gap-1">
            <Each of={draft().categories}>
              {(category) => (
                <ToolButton
                  class="max-w-full"
                  icon="x"
                  label={category()}
                  tone="selected"
                  accessibilityLabel={t('Remove {0}', category())}
                  onPress={() =>
                    change({
                      categories: draft().categories.filter((item) => item !== category()),
                    })
                  }
                />
              )}
            </Each>
          </Block>
          <Row class="gap-2">
            <Field
              class="flex-1"
              placeholder={t('Expense category')}
              testID="envelope-category"
              value={draft().category}
              onChange={(category) => change({ category })}
              onSubmit={() => addCategory(draft().category)}
            />
            <Button
              label={t('Add')}
              icon="plus"
              onPress={() => addCategory(draft().category)}
              disabled={!draft().category.trim()}
            />
          </Row>
          <View class="flex-row flex-wrap gap-1">
            <Each of={suggestions()}>
              {(name) => (
                <ToolButton
                  class="max-w-full"
                  tone="ghost"
                  label={name()}
                  onPress={() => addCategory(name())}
                />
              )}
            </Each>
          </View>
        </If>
      </View>
    </Editor>
  );
}
