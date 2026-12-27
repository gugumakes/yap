import { trackScroll } from '../runtime';
import { computed, effect, Scroll, linkedSignal, Text, View, type ScrollRef } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { todayIso } from '../lib/date';
import { isValidPersistedIsoDate } from '../lib/ledger/budget';
import { DayInput } from '../controls';
import { ledger, t } from '../store';
import { Button, compact, contentWidth, Empty } from '../ui';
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
        class="w-[132px]"
        boxClass="h-[26px] flex-row items-center rounded-[2px] border border-line bg-slip pl-2 pr-1 focus-within:border-accent"
        testID="budget-as-of"
        value={date()}
        accessibilityLabel={t('As of')}
        onChange={date.set}
      />
      <If when={date() !== ledger.budgetAsOfDate}>
        <Button
          small
          class="h-[26px]"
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
          class="h-[26px]"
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

function Toolbar(props: { snapshot: Snapshot }) {
  const session = budget();
  const pending = computed(() =>
    Object.values(props.snapshot.pendingCounts).reduce((n, v) => n + v, 0),
  );
  const tabs = computed(() => [
    { key: 'envelopes', label: t('Envelopes') },
    { key: 'cash', label: t('Cash flow') },
    { key: 'payments', label: t('Payments{0}', pending() ? ' · ' + pending() : '') },
    { key: 'history', label: t('History') },
  ]);
  return (
    <View
      testID="budget-toolbar"
      class="shrink-0 flex-row flex-wrap-reverse items-start justify-between bg-paper border-b border-line px-3.5 pt-1.5 gap-1"
    >
      <View class="flex-row flex-wrap max-w-full items-end">
        <Each of={tabs()} key={(tab) => tab.key}>
          {(tab) => {
            const active = () => tab().key === session.pane();
            return (
              <Pressable
                class="rounded-t-[3px] border h-[30px] items-center justify-center focus-visible:ring-2 focus-visible:ring-accent"
                classList={{
                  'border-line border-t-2 border-t-ink border-b-paper bg-paper -mb-px': active(),
                  'border-transparent hover:bg-hover': !active(),
                }}
                style={{ paddingHorizontal: contentWidth() < 400 ? 3 : 8 }}
                accessibilityLabel={tab().label}
                accessibilityState={{ selected: active() }}
                testID={'budget-' + tab().key}
                onPress={() => session.show(tab().key as Pane)}
              >
                <Text
                  class={active() ? 'font-bold text-ink' : 'text-secondary'}
                  style={{ fontSize: contentWidth() < 400 ? 11 : 12 }}
                >
                  {tab().label}
                </Text>
              </Pressable>
            );
          }}
        </Each>
      </View>
      <View class="flex-row flex-wrap max-w-full items-center gap-1 pb-1">
        <AsOfDate />
        <Button
          small
          class="h-[26px]"
          label=""
          icon="settings"
          accessibilityLabel={t('Budget settings')}
          testID="budget-settings"
          onPress={() => session.dialog.set({ kind: 'settings' })}
        />
        <Button
          small
          class="h-[26px]"
          label={compact() ? '' : t('Allocate')}
          accessibilityLabel={t('Allocate')}
          icon="arrow-left-right"
          testID="allocate"
          disabled={locked()}
          onPress={() => session.allocate()}
        />
        <View class="flex-row items-center gap-1">
          <Button
            small
            class="h-[26px] px-1 gap-1"
            label={t('Project')}
            icon="plus"
            accessibilityLabel={t('New project')}
            testID="new-project"
            disabled={locked()}
            onPress={() => session.dialog.set({ kind: 'project' })}
          />
          <Button
            small
            class="h-[26px] px-1 gap-1"
            label={t('New envelope')}
            icon="plus"
            tone="primary"
            testID="new-envelope"
            disabled={locked()}
            onPress={() => {
              ledger.selectedBudgetProject = null;
              session.dialog.set({ kind: 'envelope' });
            }}
          />
        </View>
      </View>
    </View>
  );
}

function Screen(props: { snapshot: Snapshot }) {
  const session = budget();
  const current = computed(() => props.snapshot.envelopes.find((e) => e.id === session.opened()));
  const wide = () => contentWidth() >= 960;
  const cash = () => session.pane() === 'cash';
  const position = trackScroll('budgets');
  const cashPosition = trackScroll('budget-cash');
  let scroll: ScrollRef | undefined;
  let registerOffset = 0;
  const inRegister = () => session.pane() === 'envelopes' && !session.opened();
  effect(() => {
    const id = session.opened();
    const pane = session.pane();
    scroll?.scrollTo({ y: pane === 'envelopes' && !id ? registerOffset : 0, animated: false });
  });

  return (
    <>
      <Toolbar snapshot={props.snapshot} />
      <View class="flex-row flex-1 min-h-0">
        <If when={wide() || cash()}>
          <Scroll
            testID="budget-cash-pane"
            ref={cashPosition.ref}
            onScroll={cashPosition.onScroll}
            class={cash() ? 'bg-slip flex-1' : 'bg-slip shrink-0'}
            style={{
              width: cash() ? undefined : Math.max(305, Math.min(340, contentWidth() * 0.31)),
            }}
            contentClass="px-3.5 pt-2 pb-6 gap-2"
            keyboardShouldPersistTaps="handled"
          >
            <Pools snapshot={props.snapshot} />
            <Cash snapshot={props.snapshot} condensed={!cash()} />
          </Scroll>
        </If>
        <If when={wide() && !cash()}>
          <View testID="budget-spine" class="w-[3px] shrink-0 border-l border-r border-line" />
        </If>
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
          class={cash() ? 'hidden' : 'flex-1 min-w-0 bg-paper'}
          contentClass="gap-2 px-3.5 pt-2 pb-8"
          keyboardShouldPersistTaps="handled"
        >
          <If when={!props.snapshot.onBudgetAccounts.length}>
            <View class="gap-2 border-b border-line pb-2">
              <Text class="text-sm font-semibold text-ink">
                {t('Define Your On-Budget Cash & Credit Card Boundary')}
              </Text>
              <Button
                tone="primary"
                label={t('Choose On-Budget Accounts')}
                disabled={locked()}
                onPress={() => session.dialog.set({ kind: 'accounts' })}
              />
            </View>
          </If>
          <If when={session.pane() === 'payments'}>
            <Payments snapshot={props.snapshot} />
          </If>
          <If when={session.pane() === 'history'}>
            <History snapshot={props.snapshot} />
          </If>

          <If when={session.pane() === 'envelopes'}>
            <If
              when={current()}
              else={
                <>
                  <If when={!wide()}>
                    <Pools snapshot={props.snapshot} />
                  </If>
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
        </Scroll>
      </View>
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
  const session = createSession();
  return (
    <Session.Provider value={session}>
      <View class="flex-1 bg-paper" testID="budgets-page">
        <If when={ledger.budgetSnapshotStale && !ledger.budgetLoading}>
          <StaleBudget />
        </If>
        <If
          when={ledger.budgetOverview}
          else={<Empty text={ledger.budgetLoading ? t('Loading…') : t('Budgets')} />}
        >
          {(snapshot) => <Screen snapshot={snapshot()} />}
        </If>
        <If when={session.dialog()}>{(dialog) => <Dialogs dialog={dialog()} />}</If>
      </View>
    </Session.Provider>
  );
}
