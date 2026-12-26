import { signal, Text, View, windowSize } from 'nsh';
import { languagePreference, languages, setLanguage } from '../src/lib/i18n/index.svelte';
import { formatCalendarDate, parseCompleteNativeDate, todayIso } from '../src/lib/date';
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
    <If when={ledger.api.mode === 'tauri'}>
      <Button
        icon="folder"
        label={t('Open folder')}
        onPress={() => ledger.openWorkspaceInFolder()}
      />
      <Button
        icon="terminal"
        label={t('Open terminal')}
        onPress={() => ledger.openWorkspaceInTerminal()}
      />
    </If>
  );
}

function Settings() {
  const locked = () => ledger.isMutationsLocked || ledger.busy || ledger.loading;
  return (
    <Modal title={t('Settings')} onClose={close} width={560}>
      <View class="flex-row gap-3 items-center">
        <View class="size-11 items-center justify-center rounded-[3px] bg-selected">
          <Icon name="book-open" color={colors().accent} size={22} />
        </View>
        <View class="flex-1 gap-1">
          <Text class="text-lg font-semibold text-ink">{workspaceName()}</Text>
          <Text class="text-xs text-muted select-text">{ledger.summary?.workspacePath}</Text>
        </View>
      </View>
      <If when={ledger.api.mode === 'demo'}>
        <Text class="text-sm text-muted">
          {t('This demo keeps changes in memory until you reload.')}
        </Text>
      </If>
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={!!ledger.api.switchWorkspace}>
          <Button
            icon="arrow-left-right"
            label={t('Switch workspace')}
            disabled={!ledger.canSwitchWorkspace}
            onPress={() => launch(() => ledger.switchWorkspace())}
          />
        </If>
        <Button
          icon="refresh"
          disabled={ledger.busy}
          label={t('Reload workspace')}
          onPress={() => launch(() => ledger.reload())}
        />
        <Button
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
      <View class="flex-row flex-wrap items-center gap-2">
        <Button
          icon="scale"
          label={t('New Balance Assertion')}
          disabled={locked()}
          onPress={() => launch(() => ledger.openNewBalanceAssertion(ledger.filter.accountPrefix))}
        />
        <Button
          icon="calendar"
          label={
            t('As of') +
            ' ' +
            formatCalendarDate(new Date(ledger.asOfDate + 'T00:00:00Z'), 'fullDate')
          }
          testID="workspace-as-of"
          onPress={() => overlay.set('date')}
        />
        <Button icon="globe" label={t('Exchange rates')} onPress={() => overlay.set('rates')} />
        <Button
          icon="git-branch"
          testID="workspace-menu-git-backup"
          label={t('Git backup')}
          onPress={() => launch(() => ledger.openGitBackupModal())}
        />
        <Button
          icon="command"
          label={t('Commands')}
          onPress={() => launch(() => ledger.openCommandPalette())}
        />
        <Button
          icon="help"
          label={t('Shortcuts')}
          onPress={() => launch(() => ledger.openShortcutsHelp())}
        />
        <Button
          icon="undo"
          label={t('Undo')}
          disabled={locked() || !ledger.summary?.canUndo}
          onPress={() => launch(() => ledger.undo())}
        />
        <Button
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
      <If when={ledger.api.mode === 'demo'}>
        <View class="gap-2 items-start">
          <Text class="text-xs text-muted">{t('Simulate workspace health')}</Text>
          <Choices
            id="demo-health"
            label={t('Simulate workspace health')}
            value={ledger.demoHealthMode}
            options={
              [
                ['healthy', t('Healthy')],
                ['sync-conflict', t('Sync conflict')],
                ['lkg-invalid', t('Invalid workspace')],
              ] as const
            }
            onChange={(mode) => ledger.switchDemoHealthMode(mode)}
          />
        </View>
      </If>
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
              class="bg-paper shadow-lg flex-row items-center gap-2 rounded-[3px] border border-line pl-4 pr-2 py-2"
            >
              <Icon
                name={
                  notice().tone === 'error' || notice().tone === 'warning'
                    ? 'circle-alert'
                    : 'circle-check'
                }
                size={18}
                color={
                  notice().tone === 'error'
                    ? colors().negative
                    : notice().tone === 'warning'
                      ? colors().warning
                      : colors().accent
                }
              />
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
