import { computed, resource, signal, Text, View } from 'nsh';
import type { AccountTreeNodeDto, CurrencyAmount } from '../api/types';
import { todayIso } from '../lib/date';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import { DayInput } from '../controls';
import { ledger, t } from '../store';
import { Button, Field } from '../ui';
import { Editor, Tick, money } from './controls';
import { budget } from './session';

export function Settings() {
  const session = budget();
  const date = signal(ledger.budgetOverview!.budgetStartDate ?? '');
  const changed = () => (date().trim() || null) !== ledger.budgetOverview?.budgetStartDate;
  async function save() {
    const start = date().trim() || null;
    if (start && !isValidPersistedIsoDate(start))
      throw Error(t('Budget start date must be a valid YYYY-MM-DD date.'));
    return !changed() || ledger.setBudgetStartDate(start);
  }
  return (
    <Editor title={t('Budget settings')} submit={save}>
      <Button
        label={t('On-Budget Accounts ({0})', ledger.budgetOverview?.onBudgetAccounts.length ?? 0)}
        testID="open-budget-accounts"
        disabled={changed()}
        onPress={() => session.dialog.set({ kind: 'accounts' })}
      />
      <View class="gap-1.5">
        <DayInput
          class="self-stretch"
          accessibilityLabel={t('Budget start date')}
          label={t('Budget start date')}
          testID="budget-start-date"
          value={date()}
          onChange={date.set}
        />
        <View class="flex-row gap-2">
          <Button small label={t('Today')} onPress={() => date.set(todayIso())} />
          <Button small label={t('All history')} onPress={() => date.set('')} />
        </View>
        <Text class="text-xs text-muted">
          {t('Earlier transactions are included in your opening cash balance.')}
        </Text>
      </View>
    </Editor>
  );
}

type Candidate = { name: string; selected: boolean; amounts?: CurrencyAmount[] };

export function AccountsForm() {
  const initial = ledger.budgetOverview!;
  const firstTime = !initial.onBudgetAccounts.length && !initial.budgetStartDate;
  const start = signal(firstTime ? todayIso() : '');
  const search = signal('');
  const toggled = signal(new Map<string, boolean>());
  const data = resource(
    () => ledger.budgetOverview,
    (snapshot) => ledger.api.getAccountTree({ asOfDate: snapshot.asOfDate, filter: null }),
  );
  const accounts = computed(() => {
    const result = new Map<string, Candidate>();
    for (const acc of ledger.catalog.accounts) {
      if (acc.rootType === 'assets' || acc.rootType === 'liabilities') {
        result.set(acc.name, { name: acc.name, selected: acc.onBudget });
      }
    }
    function visit(nodes: AccountTreeNodeDto[]) {
      for (const node of nodes) {
        if ((node.rootType === 'assets' || node.rootType === 'liabilities') && !node.isVirtual) {
          result.set(node.name, {
            name: node.name,
            selected: result.get(node.name)?.selected ?? node.onBudget,
            amounts: node.directBalances,
          });
        }
        visit(node.children);
      }
    }
    if (data.state() === 'ready') visit(data()!);
    return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
  });
  const checked = (acc: Candidate) => toggled().get(acc.name) ?? acc.selected;
  function toggle(acc: Candidate, next: boolean) {
    const updates = new Map(toggled());
    if (next === acc.selected) updates.delete(acc.name);
    else updates.set(acc.name, next);
    toggled.set(updates);
  }
  async function save() {
    const updates = accounts()
      .filter((acc) => checked(acc) !== acc.selected)
      .map((acc) => ({ name: acc.name, onBudget: checked(acc) }));
    if (!updates.length) return true;
    if (firstTime && !ledger.budgetOverview!.budgetStartDate) {
      const date = start().trim() || null;
      if (date && !isValidPersistedIsoDate(date))
        throw Error(t('Budget start date must be a valid YYYY-MM-DD date.'));
      return ledger.setAccountsOnBudget(updates, date);
    }
    return ledger.setAccountsOnBudget(updates);
  }
  return (
    <Editor
      title={t('Configure On-Budget Accounts')}
      label={t('Save Account Boundary')}
      submit={save}
    >
      <Text class="text-sm text-muted">
        {t('Select the cash accounts and credit cards you use for everyday spending.')}
      </Text>
      <If when={firstTime}>
        <DayInput
          class="self-stretch"
          accessibilityLabel={t('Budget start date')}
          testID="onboarding-start"
          label={t('Budget start date')}
          value={start()}
          onChange={start.set}
        />
      </If>
      <Field
        testID="budget-account-search"
        value={search()}
        placeholder={t('Search accounts')}
        onChange={search.set}
      />
      <Text class="text-sm font-semibold text-ink">
        {t('On-Budget Accounts ({0})', accounts().filter(checked).length)}
      </Text>
      <If when={data.error()}>
        <Button label={t('Retry')} small onPress={() => data.refetch()} />
      </If>
      <View class="border-t border-line pt-1">
        <Each
          of={accounts().filter((a) =>
            a.name.toLowerCase().includes(search().trim().toLowerCase()),
          )}
          key={(acc) => acc.name}
        >
          {(acc) => (
            <Tick
              testID={'budget-account-' + acc().name}
              label={acc().name}
              checked={checked(acc())}
              onChange={(next) => toggle(acc(), next)}
              detail={
                acc()
                  .amounts?.map((a) => money(a.amount, a.currency))
                  .join(' · ') ?? '—'
              }
            />
          )}
        </Each>
      </View>
    </Editor>
  );
}
