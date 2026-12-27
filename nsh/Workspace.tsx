import { signal, Text, View, windowSize } from 'nsh';
import { languagePreference, languages, setLanguage } from './i18n';
import { formatCalendarDate, parseCompleteNativeDate, todayIso } from './lib/date';
import { overlay, workspaceName } from './Navigation';
import { DayInput } from './controls';
import { Choices } from './reports/parts';
import { ledger, t } from './store';
import { Button, colors, Icon, Modal, Section, compact } from './ui';
import { ExchangeRates } from './ExchangeRates';

const close = () => overlay.set(null);
function launch(action: () => void) {
  close();
  action();
}

export function WorkspaceTools() {
  return (
    <>
      <Button
        small
        icon="folder"
        label={t('Open folder')}
        onPress={() => ledger.openWorkspaceInFolder()}
      />
      <Button
        small
        icon="terminal"
        label={t('Open terminal')}
        onPress={() => ledger.openWorkspaceInTerminal()}
      />
    </>
  );
}

function Settings() {
  const locked = () => ledger.isMutationsLocked || ledger.busy || ledger.loading;
  return (
    <Modal title={t('Settings')} onClose={close} width={480}>
      <View class="flex-row gap-3 items-center">
        <View class="size-[30px] items-center justify-center rounded-[3px] bg-selected">
          <Icon name="book-open" color={colors().accent} size={16} />
        </View>
        <View class="flex-1 gap-1">
          <Text class="text-[16px] font-display text-ink">{workspaceName()}</Text>
          <Text class="text-xs text-muted select-text">{ledger.summary?.workspacePath}</Text>
        </View>
      </View>
      <View class="flex-row flex-wrap items-center gap-[5px]">
        <Button
          small
          icon="arrow-left-right"
          label={t('Switch workspace')}
          disabled={!ledger.canSwitchWorkspace}
          onPress={() => launch(() => ledger.switchWorkspace())}
        />
        <Button
          small
          icon="refresh"
          disabled={ledger.busy}
          label={t('Reload workspace')}
          onPress={() => launch(() => ledger.reload())}
        />
        <Button
          small
          icon="circle-check"
          label={t('Workspace Diagnostics')}
          onPress={() => overlay.set('health')}
        />
        <WorkspaceTools />
      </View>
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
          options={
            [
              ['light', t('Light')],
              ['dark', t('Dark')],
            ] as const
          }
          onChange={(theme) => {
            if (theme !== ledger.theme) ledger.toggleTheme();
          }}
        />
      </Section>
      <View class="h-px bg-line" />
      <View class="flex-row flex-wrap items-center gap-[5px]">
        <Button
          small
          icon="scale"
          label={t('New Balance Assertion')}
          disabled={locked()}
          onPress={() => launch(() => ledger.openNewBalanceAssertion(ledger.filter.accountPrefix))}
        />
        <Button
          small
          icon="calendar"
          label={
            t('As of') +
            ' ' +
            formatCalendarDate(new Date(ledger.asOfDate + 'T00:00:00Z'), 'fullDate')
          }
          testID="workspace-as-of"
          onPress={() => overlay.set('date')}
        />
        <Button
          small
          icon="globe"
          label={t('Exchange rates')}
          onPress={() => overlay.set('rates')}
        />
        <Button
          small
          icon="git-branch"
          testID="workspace-menu-git-backup"
          label={t('Git backup')}
          onPress={() => launch(() => ledger.openGitBackupModal())}
        />
        <Button
          small
          icon="command"
          label={t('Commands')}
          onPress={() => launch(() => ledger.openCommandPalette())}
        />
        <Button
          small
          icon="help"
          label={t('Shortcuts')}
          onPress={() => launch(() => ledger.openShortcutsHelp())}
        />
        <Button
          small
          icon="undo"
          label={t('Undo')}
          disabled={locked() || !ledger.summary?.canUndo}
          onPress={() => launch(() => ledger.undo())}
        />
        <Button
          small
          icon="redo"
          label={t('Redo')}
          disabled={locked() || !ledger.summary?.canRedo}
          onPress={() => launch(() => ledger.redo())}
        />
      </View>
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
          <Button
            icon="refresh"
            tone="primary"
            label={t('Reload workspace')}
            disabled={ledger.busy}
            onPress={() => ledger.reload()}
          />
        </>
      }
    >
      <If when={ledger.refreshError}>
        <Text role="alert" class="text-negative text-sm">
          {ledger.refreshError}
        </Text>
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
        <Text class="text-sm text-muted">{ledger.summary?.workspacePath}</Text>
        <If when={ledger.health?.usingLkg}>
          <Text class="text-warning text-sm">
            {t('Writes are locked while viewing LKG snapshot. Fix diagnostics first.')}
          </Text>
        </If>
        <If when={ledger.gitBackup?.mutationsLocked}>
          <Button
            icon="git-branch"
            label={t('Git backup')}
            onPress={() => launch(() => ledger.openGitBackupModal())}
          />
        </If>
      </View>
      <Each of={ledger.health?.syncConflictFiles ?? []}>
        {(file) => <Text class="text-sm text-warning select-text">{file()}</Text>}
      </Each>
      <Each of={ledger.health?.diagnostics ?? []}>
        {(d) => (
          <View class="gap-1">
            <Text class="text-sm font-semibold text-ink">
              {d().code} · {d().severity}
            </Text>
            <Text class="text-sm text-ink select-text">{d().message}</Text>
            <If when={d().file}>
              <Text class="text-xs text-muted select-text">{d().file}</Text>
            </If>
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
        value={day()}
        onChange={day.set}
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
          <Text class="text-ink text-sm">{t('Your unsaved edits will be lost.')}</Text>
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
    <If when={ledger.toasts.length}>
      <View
        class="absolute right-4 gap-2 pointer-events-none"
        style={{ bottom: 24, width: Math.min(400, windowSize().width - 32) }}
      >
        <Each of={ledger.toasts.slice(compact() ? -1 : -3)} key={(notice) => notice.id}>
          {(notice) => (
            <View
              role="alert"
              class="shadow-lg flex-row items-center gap-2 rounded-[3px] border border-line border-t-2 pl-[10px] pr-[5px] py-[5px]"
              classList={{
                'bg-negative-soft border-t-negative': notice().tone === 'error',
                'bg-warning-soft border-t-warning': notice().tone === 'warning',
                'bg-positive-soft border-t-positive': notice().tone === 'success',
                'bg-slip border-t-ink': notice().tone === 'info',
              }}
            >
              <Text class="text-sm text-ink flex-1">{notice().message}</Text>
              <Button
                class="pointer-events-auto"
                label=""
                icon="x"
                accessibilityLabel={t('Dismiss')}
                tone="ghost"
                small
                onPress={() => ledger.dismissToast(notice().id)}
              />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
