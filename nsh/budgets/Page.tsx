import { trackScroll } from '../runtime';
import { computed, effect, Scroll, linkedSignal, View, type ScrollRef } from 'nsh';
import { Block, Row, Body, Caption, Note, Problem } from '../primitives';
import { todayIso } from '../../src/lib/date';
import { isValidPersistedIsoDate } from '../../src/lib/ledger/budget';
import { DayInput } from '../controls';
import { ledger, t } from '../store';
import { PaperTab, Button, ToolButton, compact, contentWidth, Empty } from '../ui';
import { budget, createSession, Session, type OpenBudgetDialog, type Snapshot } from './session';
import { Payments, PaymentDialog } from './Payments';
import { History } from './History';
import { Cash } from './Cash';
import { DetailPage } from './Detail';
import { EditTool, EditButton, Editor } from './controls';
import { CloseProject, ProjectForm } from './ProjectForm';
import { AllocationForm } from './AllocationForm';
import { EnvelopeForm } from './EnvelopeForm';
import { AccountsForm, Settings } from './Settings';
import { Pools, Register } from './Register';

function Dialogs(props: { dialog: OpenBudgetDialog }) {
  function render(dialog: OpenBudgetDialog) {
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
            <Body>{dialog.message}</Body>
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
    <Row class="flex-wrap gap-1.5">
      <Caption>{t('As of')}</Caption>
      <DayInput
        class="w-[132px]"
        boxClass="h-[26px] flex-row items-center rounded-[2px] border border-line bg-slip pl-2 pr-1 focus-within:border-accent"
        testID="budget-as-of"
        model={date}
        accessibilityLabel={t('As of')}
      />
      <ToolButton
        when={date() !== ledger.budgetAsOfDate}
        class="h-[26px]"
        testID="apply-budget-date"
        label={t('Apply')}
        tone="selected"
        onPress={apply}
        disabled={!isValidPersistedIsoDate(date())}
      />
      <ToolButton
        when={date() !== todayIso()}
        class="h-[26px]"
        tone="ghost"
        label={t('Today')}
        onPress={() => {
          date.set(todayIso());
          apply();
        }}
      />
    </Row>
  );
}

function Toolbar(props: { snapshot: Snapshot }) {
  const session = budget();
  const pending = computed(() =>
    Object.values(props.snapshot.pendingCounts).reduce((n, v) => n + v, 0),
  );
  const tabs = computed(
    () =>
      [
        { key: 'envelopes', label: t('Envelopes') },
        { key: 'cash', label: t('Cash flow') },
        { key: 'payments', label: t('Payments{0}', pending() ? ' · ' + pending() : '') },
        { key: 'history', label: t('History') },
      ] as const,
  );
  return (
    <View
      testID="budget-toolbar"
      class="shrink-0 flex-row flex-wrap-reverse items-start justify-between bg-paper border-b border-line px-3.5 pt-1.5 gap-1"
    >
      <View class="flex-row flex-wrap max-w-full items-end">
        <Each of={tabs()} key={(tab) => tab.key}>
          {(tab) => (
            <PaperTab
              testID={'budget-' + tab().key}
              label={tab().label}
              active={session.pane() === tab().key}
              onPress={() => session.show(tab().key)}
            />
          )}
        </Each>
      </View>
      <Row class="flex-wrap max-w-full gap-1 pb-1">
        <AsOfDate />
        <ToolButton
          class="h-[26px]"
          icon="settings"
          accessibilityLabel={t('Budget settings')}
          testID="budget-settings"
          onPress={() => session.open({ kind: 'settings' })}
        />
        <EditTool
          class="h-[26px]"
          label={compact() ? '' : t('Allocate')}
          accessibilityLabel={t('Allocate')}
          icon="arrow-left-right"
          testID="allocate"
          onPress={() => session.allocate()}
        />
        <Row class="gap-1">
          <EditTool
            class="h-[26px] px-1 gap-1"
            label={t('Project')}
            icon="plus"
            accessibilityLabel={t('New project')}
            testID="new-project"
            onPress={() => session.open({ kind: 'project' })}
          />
          <EditTool
            class="h-[26px] px-1 gap-1"
            label={t('New envelope')}
            icon="plus"
            tone="primary"
            testID="new-envelope"
            onPress={() => session.newEnvelope()}
          />
        </Row>
      </Row>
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
            {...cashPosition}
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
        <Block
          when={wide() && !cash()}
          testID="budget-spine"
          class="w-[3px] shrink-0 border-l border-r border-line"
        />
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
          <Block
            when={!props.snapshot.onBudgetAccounts.length}
            class="gap-2 border-b border-line pb-2"
          >
            <Body class="font-semibold">
              {t('Define Your On-Budget Cash & Credit Card Boundary')}
            </Body>
            <EditButton
              tone="primary"
              label={t('Choose On-Budget Accounts')}
              onPress={() => session.open({ kind: 'accounts' })}
            />
          </Block>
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
    <Row class="flex-wrap gap-2 rounded-[3px] bg-paper p-3" testID="budget-stale">
      <View class="min-w-[162px] flex-1 gap-1">
        <Problem role="alert">
          {ledger.budgetError
            ? t(
                'Failed to evaluate budgets for {0}: {1}',
                ledger.budgetAsOfDate,
                ledger.budgetError,
              )
            : t('Refresh the budget to see the latest projections.')}
        </Problem>
        <Note when={wrongDate()}>
          {t('Viewing balances as of')} {loaded()}
        </Note>
      </View>
      <Button label={t('Retry')} onPress={() => void ledger.refreshBudgetOverview()} />
      <Button
        when={wrongDate() || ledger.budgetAsOfDate !== todayIso()}
        label={t('Reset Date ({0})', wrongDate() ? loaded() : t('Today'))}
        onPress={() => void ledger.setBudgetAsOfDate(wrongDate() ? loaded()! : todayIso())}
      />
    </Row>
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
