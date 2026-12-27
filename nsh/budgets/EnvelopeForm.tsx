import { computed, signal, Text, View } from 'nsh';
import { rankFuzzyItems, type FuzzyItem } from '../lib/fuzzy';
import { DayInput, Suggest } from '../controls';
import { ledger, t } from '../store';
import { Button, Field } from '../ui';
import { AmountField, Choice, Editor, Tick } from './controls';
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
  const env = props.dialog.initial;
  const draft = signal(
    envelopeDraft(
      props.dialog,
      session.currency(),
      ledger.selectedBudgetProject,
      ledger.budgetAsOfDate,
    ),
  );
  const change = (patch: Partial<EnvelopeDraft>) => draft.update((d) => ({ ...d, ...patch }));
  const grant = computed(() => funding(draft(), ledger.budgetOverview!, env));
  const prefixes = computed(() => {
    const blocked = new Set(ledger.budgetOverview?.onBudgetAccounts);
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
    const input = envelopeInput(draft(), ledger.budgetOverview!, env);
    if (!(await ledger.upsertBudgetEnvelope(input))) return false;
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
          label={t('Name')}
          autoFocus
          testID="envelope-name"
          class="min-w-[172px] flex-1"
          placeholder={t('e.g. Groceries & Dining')}
          value={draft().name}
          onChange={(name) => change({ name })}
        />
        <Choice
          label={t('Project')}
          testID="envelope-project"
          options={[
            { value: '', title: t('General (Everyday)') },
            ...(ledger.budgetOverview?.projects ?? [])
              .filter((p) => p.status === 'active' || p.name === draft().project)
              .map((p) => ({ value: p.name, title: p.name })),
          ]}
          value={draft().project}
          onChange={(project) => change({ project })}
        />
      </View>
      <View class="flex-row flex-wrap gap-3">
        <AmountField
          label={t('Target')}
          class="min-w-[116px] flex-1"
          testID="envelope-target"
          placeholder="0.00"
          value={draft().target}
          onChange={(target) => change({ target })}
        />
        <Suggest
          items={ledger.catalog.currencies.map((value) => ({ value }))}
          accessibilityLabel={t('Currency')}
          label={t('Currency')}
          class="w-[110px]"
          testID="envelope-currency"
          value={draft().currency}
          onChange={(currency) => change({ currency })}
        />
        <Choice
          label={t('Period')}
          testID="envelope-period"
          value={draft().kind}
          options={[
            { value: 'months', title: t('Months') },
            { value: 'weeks', title: t('Weeks') },
            { value: 'days', title: t('days') },
            { value: 'years', title: t('Years') },
            { value: 'total', title: t('Total') },
          ]}
          onChange={(kind) => change({ kind: kind as EnvelopeDraft['kind'] })}
        />
      </View>
      <If
        when={draft().kind === 'total'}
        else={
          <View class="gap-1.5 rounded-[1.5px] bg-subtle p-2.5">
            <View class="flex-row flex-wrap gap-3">
              <Field
                label={t('Every')}
                class="w-[98px]"
                testID="cadence-count"
                value={draft().count}
                onChange={(count) => change({ count })}
              />
              <DayInput
                accessibilityLabel={t('Starting')}
                label={t('Starting')}
                class="min-w-[140px] flex-1"
                testID="cadence-anchor"
                value={draft().anchor}
                onChange={(anchor) => change({ anchor })}
              />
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
            <Text class="text-xs text-muted">
              {t(
                'Fill to target once per period from available funds. Manual adjustments apply afterward.',
              )}
            </Text>
          </View>
        }
      >
        <View class="flex-row flex-wrap gap-3">
          <DayInput
            accessibilityLabel={t('Start')}
            label={t('Start')}
            class="min-w-[136px] flex-1"
            value={draft().start}
            onChange={(start) => change({ start })}
          />
          <DayInput
            accessibilityLabel={t('End')}
            label={t('End')}
            class="min-w-[136px] flex-1"
            value={draft().end}
            onChange={(end) => change({ end })}
          />
        </View>
        <If when={env?.autoAllocateRules?.length}>
          <Text class="text-sm text-warning">
            {t('Switching to Total removes all Autoallocate rules and recalculates past funding.')}
          </Text>
        </If>
      </If>
      <View class="gap-2">
        <Text class="text-xs font-medium text-muted">{t('Track')}</Text>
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
          <If when={draft().categories.length}>
            <View class="flex-row flex-wrap gap-1">
              <Each of={draft().categories}>
                {(category) => (
                  <Button
                    small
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
            </View>
          </If>
          <View class="flex-row items-center gap-2">
            <Field
              class="flex-1"
              testID="envelope-category"
              placeholder={t('Expense category')}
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
          </View>
          <View class="flex-row flex-wrap gap-1">
            <Each of={suggestions()}>
              {(name) => (
                <Button
                  small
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
