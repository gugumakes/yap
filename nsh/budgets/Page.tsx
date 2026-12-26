import { trackScroll } from '../runtime';
import { computed, effect, Scroll, linkedSignal, Text, View, type ScrollRef } from 'nsh';
import { todayIso } from '../../src/lib/date';
import { isValidPersistedIsoDate } from '../../src/lib/ledger/budget';
import { DayInput } from '../controls';
import { ledger, t } from '../store';
import { Button, compact, contentWidth, Empty, Heading, Panel } from '../ui';
import {
  budget,
  createSession,
  locked,
  Session,
  type BudgetDialog,
  type Pane,
  type Snapshot,
} from './session';
import { Payments, PaymentDialog } from './Payments';
import { History } from './History';
import { Cash } from './Cash';
import { DetailPage } from './Detail';
import { Editor } from './controls';
import { CloseProject, ProjectForm } from './ProjectForm';
import { AllocationForm } from './AllocationForm';
import { EnvelopeForm } from './EnvelopeForm';
import { AccountsForm, Settings } from './Settings';
import { Pools, Register } from './Register';

function Dialogs(props: { dialog: BudgetDialog }) {
  function render(dialog: BudgetDialog) {
    switch (dialog.kind) {
      case 'allocation':
        return <AllocationForm dialog={dialog} />;
      case 'payment':
        return <PaymentDialog id={dialog.id} />;
      case 'project':
        return <ProjectForm project={dialog.project} />;
      case 'close':
        return <CloseProject project={dialog.project} />;
      case 'envelope':
        return <EnvelopeForm dialog={dialog} />;
      case 'settings':
        return <Settings />;
      case 'accounts':
        return <AccountsForm />;
      case 'confirm':
        return (
          <Editor destructive title={dialog.title} label={t('Delete')} submit={dialog.submit}>
            <Text class="text-sm text-ink">{dialog.message}</Text>
          </Editor>
        );
      default:
        return null;
    }
  }
  return <>{render(props.dialog)}</>;
}

function AsOfDate() {
  const date = linkedSignal(() => ledger.budgetAsOfDate);
  const apply = () => {
    if (isValidPersistedIsoDate(date())) void ledger.setBudgetAsOfDate(date());
  };
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <Text class="text-xs text-muted">{t('As of')}</Text>
      <DayInput
        class="w-[148px]"
        testID="budget-as-of"
        value={date()}
        accessibilityLabel={t('As of')}
        onChange={date.set}
      />
      <If when={date() !== ledger.budgetAsOfDate}>
        <Button
          small
          testID="apply-budget-date"
          label={t('Apply')}
          tone="selected"
          onPress={apply}
          disabled={!isValidPersistedIsoDate(date())}
        />
      </If>
      <If when={date() !== todayIso()}>
        <Button
          small
          tone="ghost"
          label={t('Today')}
          onPress={() => {
            date.set(todayIso());
            apply();
          }}
        />
      </If>
    </View>
  );
}

function Screen(props: { snapshot: Snapshot }) {
  const session = budget();
  const current = computed(() => props.snapshot.envelopes.find((e) => e.id === session.opened()));
  const pending = () => Object.values(props.snapshot.pendingCounts).reduce((n, v) => n + v, 0);
  const tabs = () => [
    { key: 'envelopes', label: t('Envelopes') },
    { key: 'cash', label: t('Cash flow') },
    { key: 'payments', label: t('Payments{0}', pending() ? ' · ' + pending() : '') },
    { key: 'history', label: t('History') },
  ];
  return (
    <>
      <Heading title={t('Budgets')}>
        <Button
          label=""
          icon="settings"
          accessibilityLabel={t('Budget settings')}
          testID="budget-settings"
          onPress={() => session.dialog.set({ kind: 'settings' })}
        />
        <Button
          label={compact() ? '' : t('Allocate')}
          accessibilityLabel={t('Allocate')}
          icon="arrow-left-right"
          testID="allocate"
          disabled={locked()}
          onPress={() => session.allocate()}
        />
        <Button
          small={compact()}
          label={t('New project')}
          testID="new-project"
          disabled={locked()}
          onPress={() => session.dialog.set({ kind: 'project' })}
        />
        <Button
          small={compact()}
          label={t('New envelope')}
          icon={contentWidth() < 350 ? undefined : 'plus'}
          tone="primary"
          testID="new-envelope"
          disabled={locked()}
          onPress={() => {
            ledger.selectedBudgetProject = null;
            session.dialog.set({ kind: 'envelope' });
          }}
        />
      </Heading>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap max-w-full gap-1">
          <Each of={tabs()} key={(tab) => tab.key}>
            {(tab) => (
              <Button
                small={compact()}
                label={tab().label}
                testID={'budget-' + tab().key}
                tone={tab().key === session.pane() ? 'selected' : 'ghost'}
                onPress={() => session.show(tab().key as Pane)}
              />
            )}
          </Each>
        </View>
        <AsOfDate />
      </View>
      <If when={!props.snapshot.onBudgetAccounts.length}>
        <Panel>
          <Text class="text-sm font-semibold text-ink">
            {t('Define Your On-Budget Cash & Credit Card Boundary')}
          </Text>
          <Button
            tone="primary"
            label={t('Choose On-Budget Accounts')}
            disabled={locked()}
            onPress={() => session.dialog.set({ kind: 'accounts' })}
          />
        </Panel>
      </If>
      <If when={session.pane() === 'payments'}>
        <Payments snapshot={props.snapshot} />
      </If>
      <If when={session.pane() === 'history'}>
        <History snapshot={props.snapshot} />
      </If>
      <If when={session.pane() === 'cash'}>
        <Cash snapshot={props.snapshot} />
      </If>
      <If when={session.pane() === 'envelopes'}>
        <If
          when={current()}
          else={
            <>
              <Pools snapshot={props.snapshot} />
              <Register snapshot={props.snapshot} />
            </>
          }
        >
          {(selected) => (
            <Each of={[selected()]} key={(env) => env.id + ':' + props.snapshot.asOfDate}>
              {(env) => <DetailPage env={env()} snapshot={props.snapshot} />}
            </Each>
          )}
        </If>
      </If>
    </>
  );
}

function StaleBudget() {
  const loaded = () => ledger.budgetOverview?.asOfDate;
  const wrongDate = () => loaded() && loaded() !== ledger.budgetAsOfDate;
  return (
    <View
      class="flex-row flex-wrap items-center gap-2 rounded-[3px] bg-paper p-3"
      testID="budget-stale"
    >
      <View class="min-w-[162px] flex-1 gap-1">
        <Text role="alert" class="text-sm text-negative">
          {ledger.budgetError
            ? t(
                'Failed to evaluate budgets for {0}: {1}',
                ledger.budgetAsOfDate,
                ledger.budgetError,
              )
            : t('Refresh the budget to see the latest projections.')}
        </Text>
        <If when={wrongDate()}>
          <Text class="text-sm text-muted">
            {t('Viewing balances as of')} {loaded()}
          </Text>
        </If>
      </View>
      <Button label={t('Retry')} onPress={() => void ledger.refreshBudgetOverview()} />
      <If when={wrongDate() || ledger.budgetAsOfDate !== todayIso()}>
        <Button
          label={t('Reset Date ({0})', wrongDate() ? loaded() : t('Today'))}
          onPress={() => void ledger.setBudgetAsOfDate(wrongDate() ? loaded()! : todayIso())}
        />
      </If>
    </View>
  );
}

export function Budgets() {
  const position = trackScroll('budgets');
  const session = createSession();
  let scroll: ScrollRef | undefined;
  let registerOffset = 0;
  const inRegister = () => session.pane() === 'envelopes' && !session.opened();
  effect(() => {
    const id = session.opened();
    const pane = session.pane();
    scroll?.scrollTo({ y: pane === 'envelopes' && !id ? registerOffset : 0, animated: false });
  });
  if (!ledger.budgetOverview && !ledger.budgetLoading && !ledger.budgetError)
    void ledger.refreshBudgetOverview();
  return (
    <Session.Provider value={session}>
      <View class="flex-1" testID="budgets-page">
        <Scroll
          testID="budgets-scroll"
          ref={(view) => {
            scroll = view;
            position.ref(view);
          }}
          onScroll={(event) => {
            position.onScroll(event);
            if (inRegister()) registerOffset = event.offset.y;
          }}
          class="flex-1"
          contentClass={compact() ? 'gap-4 px-[14px] pt-[18px] pb-8' : 'gap-4 px-6 pt-[18px] pb-8'}
          keyboardShouldPersistTaps="handled"
        >
          <If when={ledger.budgetSnapshotStale && !ledger.budgetLoading}>
            <StaleBudget />
          </If>
          <If
            when={ledger.budgetOverview}
            else={<Empty text={ledger.budgetLoading ? t('Loading…') : t('Budgets')} />}
          >
            {(snapshot) => <Screen snapshot={snapshot()} />}
          </If>
        </Scroll>
        <If when={session.dialog()}>{(dialog) => <Dialogs dialog={dialog()} />}</If>
      </View>
    </Session.Provider>
  );
}
