import { signal, Text, View, windowSize } from 'nsh';
import { Block, Row, Body, Caption, Note, Problem, Warning } from './primitives';
import { languagePreference, languages, setLanguage } from './i18n';
import { formatCalendarDate, parseCompleteNativeDate, todayIso } from './lib/date';
import { workspaceName } from './Navigation';
import { actions, readOnly, overlay, showOverlay } from './actions';
import { DayInput } from './controls';
import { Choices } from './reports/parts';
import { choices, ledger, t } from './store';
import { Button, ToolButton, Icon, Modal, Section, compact } from './ui';
import { ExchangeRates } from './ExchangeRates';

const close = () => showOverlay(null);
function item(action: keyof typeof actions, dismiss: 'close' | 'stay' = 'close') {
  const { icon, run } = actions[action];
  return {
    icon,
    get label() {
      return actions[action].value;
    },
    onPress() {
      if (dismiss === 'close') close();
      run();
    },
  };
}

export function WorkspaceTools() {
  return (
    <>
      <ToolButton {...item('folder', 'stay')} />
      <ToolButton {...item('terminal', 'stay')} />
    </>
  );
}

function Settings() {
  return (
    <Modal title={t('Settings')} onClose={close} width={480}>
      <Row class="gap-3">
        <View class="size-[30px] items-center justify-center rounded-[3px] bg-selected">
          <Icon name="book-open" tone="accent" size={16} />
        </View>
        <View class="flex-1 gap-1">
          <Text class="text-[16px] font-display text-ink">{workspaceName()}</Text>
          <Caption class="select-text">{ledger.summary?.workspacePath}</Caption>
        </View>
      </Row>
      <Row class="flex-wrap gap-[5px]">
        <ToolButton {...item('switch')} disabled={!ledger.canSwitchWorkspace} />
        <ToolButton {...item('reload')} disabled={ledger.busy} />
        <ToolButton {...item('diagnostics', 'stay')} />
        <WorkspaceTools />
      </Row>
      <View class="h-px bg-line" />
      <Section title={t('Language')}>
        <Choices
          id="language"
          label={t('Language')}
          value={languagePreference()}
          options={[['system', t('System')], ...Object.entries(languages)] as [string, string][]}
          onChange={setLanguage}
        />
      </Section>
      <Section title={t('Appearance')}>
        <Choices
          id="theme"
          label={t('Appearance')}
          value={ledger.theme}
          options={choices({ light: 'Light', dark: 'Dark' })}
          onChange={(theme) => {
            if (theme !== ledger.theme) ledger.toggleTheme();
          }}
        />
      </Section>
      <View class="h-px bg-line" />
      <Row class="flex-wrap gap-[5px]">
        <ToolButton {...item('assertion')} disabled={readOnly()} />
        <ToolButton
          icon="calendar"
          label={
            t('As of') +
            ' ' +
            formatCalendarDate(new Date(ledger.asOfDate + 'T00:00:00Z'), 'fullDate')
          }
          testID="workspace-as-of"
          onPress={() => showOverlay('date')}
        />
        <ToolButton {...item('rates', 'stay')} />
        <ToolButton {...item('git')} testID="workspace-menu-git-backup" />
        <ToolButton {...item('palette')} />
        <ToolButton {...item('shortcuts')} />
        <ToolButton {...item('undo')} disabled={readOnly() || !ledger.summary?.canUndo} />
        <ToolButton {...item('redo')} disabled={readOnly() || !ledger.summary?.canRedo} />
      </Row>
    </Modal>
  );
}

function Diagnostics() {
  return (
    <Modal
      title={t('Workspace Diagnostics')}
      onClose={close}
      width={620}
      footer={
        <>
          <WorkspaceTools />
          <Button {...item('reload', 'stay')} tone="primary" disabled={ledger.busy} />
        </>
      }
    >
      <If when={ledger.refreshError}>
        <Problem role="alert">{ledger.refreshError}</Problem>
        <Button label={t('Dismiss')} onPress={() => ledger.dismissRefreshError()} />
      </If>
      <View class="rounded-[3px] bg-subtle gap-2 px-4 py-3">
        <Text
          class={
            ledger.isMutationsLocked ? 'text-negative font-semibold' : 'text-ink font-semibold'
          }
        >
          {ledger.isMutationsLocked
            ? t('Workspace locked')
            : ledger.health?.isValid
              ? t('Healthy')
              : t('Check workspace')}
        </Text>
        <Note>{ledger.summary?.workspacePath}</Note>
        <Warning when={ledger.health?.usingLkg}>
          {t('Writes are locked while viewing LKG snapshot. Fix diagnostics first.')}
        </Warning>
        <Button {...item('git')} when={ledger.gitBackup?.mutationsLocked} />
      </View>
      <Each of={ledger.health?.syncConflictFiles ?? []}>
        {(file) => <Warning class="select-text">{file()}</Warning>}
      </Each>
      <Each of={ledger.health?.diagnostics ?? []}>
        {(d) => (
          <View class="gap-1">
            <Body class="font-semibold">
              {d().code} · {d().severity}
            </Body>
            <Body class="select-text">{d().message}</Body>
            <Caption when={d().file} class="select-text">
              {d().file}
            </Caption>
          </View>
        )}
      </Each>
    </Modal>
  );
}

function AsOf() {
  const day = signal(ledger.asOfDate);
  const valid = () => parseCompleteNativeDate(day()) !== null;
  function apply(value: string) {
    close();
    void ledger.setAsOfDate(value);
  }
  return (
    <Modal
      title={t('As of')}
      width={400}
      onClose={close}
      footer={
        <>
          <Button label={t('Today')} onPress={() => apply(todayIso())} />
          <Button
            label={t('Apply')}
            tone="primary"
            disabled={!valid()}
            onPress={() => apply(day())}
          />
        </>
      }
    >
      <DayInput
        class="w-full"
        accessibilityLabel={t('As of')}
        testID="as-of-input"
        model={day}
        autoFocus
      />
      <Text class={valid() ? 'text-muted text-sm' : 'text-negative text-sm'}>
        {valid()
          ? t('View balances and transactions through this date.')
          : t('Enter a valid date in YYYY-MM-DD format.')}
      </Text>
    </Modal>
  );
}

export function WorkspaceDialogs() {
  return (
    <>
      <If when={overlay() === 'workspace'}>
        <Settings />
      </If>
      <If when={overlay() === 'date'}>
        <AsOf />
      </If>
      <If when={overlay() === 'rates'}>
        <ExchangeRates onClose={close} />
      </If>
      <If when={overlay() === 'health'}>
        <Diagnostics />
      </If>
      <If when={ledger.discardConfirmOpen}>
        <Modal
          title={t('Discard changes?')}
          onClose={() => ledger.cancelDiscardDraft()}
          width={430}
          footer={
            <>
              <Button label={t('Keep editing')} onPress={() => ledger.cancelDiscardDraft()} />
              <Button
                label={t('Discard')}
                tone="danger"
                onPress={() => ledger.confirmDiscardDraft()}
              />
            </>
          }
        >
          <Body>{t('Your unsaved edits will be lost.')}</Body>
        </Modal>
      </If>
      <If when={ledger.switchingWorkspace}>
        <Modal title={t('Switch workspace')} onClose={() => {}}>
          <Text class="text-muted">{t('Select a folder in the system dialog.')}</Text>
        </Modal>
      </If>
    </>
  );
}

export function ToastStack() {
  return (
    <Block
      when={ledger.toasts.length}
      class="absolute right-4 gap-2 pointer-events-none"
      style={{ bottom: 24, width: Math.min(400, windowSize().width - 32) }}
    >
      <Each of={ledger.toasts.slice(compact() ? -1 : -3)} key={(notice) => notice.id}>
        {(notice) => (
          <Row
            role="alert"
            class="shadow-lg gap-2 rounded-[3px] border border-line border-t-2 pl-[10px] pr-[5px] py-[5px]"
            classList={{
              'bg-negative-soft border-t-negative': notice().tone === 'error',
              'bg-warning-soft border-t-warning': notice().tone === 'warning',
              'bg-positive-soft border-t-positive': notice().tone === 'success',
              'bg-slip border-t-ink': notice().tone === 'info',
            }}
          >
            <Body class="flex-1">{notice().message}</Body>
            <ToolButton
              class="pointer-events-auto"
              icon="x"
              accessibilityLabel={t('Dismiss')}
              tone="ghost"
              onPress={() => ledger.dismissToast(notice().id)}
            />
          </Row>
        )}
      </Each>
    </Block>
  );
}
