import { Image, Scroll, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import logo from '../src-tauri/icons/128x128.png';
import type { AppPage } from '../src/state/ledger.svelte';
import { todayIso, formatCalendarDate } from '../src/lib/date';
import { RegisterSearch, FilterBar } from './register';
import { ledger, t } from './store';
import { Button, colors, compact, contentWidth, Hint, Icon, sidebarWidth } from './ui';

export const pages = [
  { id: 'dashboard', name: 'Dashboard', icon: 'dashboard', chord: 'd' },
  { id: 'transactions', name: 'Transactions', icon: 'arrow-left-right', chord: 't' },
  { id: 'budgets', name: 'Budgets', icon: 'pie', chord: 'b' },
  { id: 'accounts', name: 'Accounts', icon: 'wallet', chord: 'a' },
  { id: 'analytics', name: 'Analytics', icon: 'chart-no-axes-combined', chord: 'r' },
] as const;

export const overlay = signal<'workspace' | 'rates' | 'date' | 'health' | null>(null);
export const filters = signal(false);
export const workspaceName = () =>
  ledger.summary?.workspacePath
    .replace(/\s*\(Demo\)\s*$/, '')
    .split(/[\\/]/)
    .filter(Boolean)
    .at(-1) || 'YAP';

export function navigate(page: AppPage) {
  filters.set(false);
  void ledger.navigate(page);
}

function NavItem(props: { id: AppPage; label: string; icon: string; mobile?: boolean }) {
  const active = () => ledger.activePage === props.id;
  return (
    <Pressable
      role="button"
      testID={'nav-' + props.id}
      accessibilityLabel={props.label}
      accessibilityState={{ current: active() ? 'page' : false }}
      tooltip={sidebarWidth() === 68 ? <Hint text={props.label} /> : undefined}
      onPress={() => navigate(props.id)}
      class={`items-center rounded-lg focus-visible:ring-2 focus-visible:ring-accent ${props.mobile ? 'flex-1 gap-1 py-2' : 'h-11 flex-row gap-3 px-3'}`}
      classList={{ 'bg-selected': active() && !props.mobile, 'hover:bg-subtle': !active() }}
    >
      <Icon name={props.icon} size={19} color={active() ? colors().accent : colors().muted} />
      <If when={props.mobile || sidebarWidth() > 68}>
        <Text
          class={`${active() ? 'text-accent font-semibold' : 'text-ink font-medium'} ${props.mobile ? 'text-[10px]' : 'text-[14px]'}`}
        >
          {props.label}
        </Text>
      </If>
    </Pressable>
  );
}

function Tool(props: {
  icon: string;
  label: string;
  onPress: () => void;
  testID?: string;
  hint?: string;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      tooltip={sidebarWidth() === 68 ? <Hint text={props.label} /> : undefined}
      onPress={props.onPress}
      testID={props.testID}
      class="h-10 flex-row items-center rounded-lg gap-3 px-3 hover:bg-subtle focus-visible:ring-2 focus-visible:ring-accent"
    >
      <Icon name={props.icon} color={colors().muted} size={18} />
      <If when={sidebarWidth() > 68}>
        <Text class="text-[14px] font-medium text-ink flex-1 truncate">{props.label}</Text>
        <If when={props.hint}>
          <Text class="text-[11px] text-muted">{props.hint}</Text>
        </If>
      </If>
    </Pressable>
  );
}

export function Sidebar() {
  const expanded = () => sidebarWidth() > 68;
  return (
    <View class="bg-paper border-r border-line py-3 px-3" style={{ width: sidebarWidth() }}>
      <Pressable
        class="flex-row items-center h-11 gap-2 mb-5 hover:opacity-80"
        style={{ paddingLeft: expanded() ? 8 : 4 }}
        accessibilityLabel="YAP"
        onPress={() => navigate('dashboard')}
      >
        <Image src={logo} class="size-9" />
        <If when={expanded()}>
          <Text class="text-ink text-[25px] tracking-tight font-bold">YAP</Text>
        </If>
      </Pressable>
      <Pressable
        testID="workspace-menu-trigger"
        accessibilityLabel={t('Workspace menu')}
        onPress={() => overlay.set('workspace')}
        class="flex-row gap-2 px-3 py-2.5 mb-6 border border-line rounded-lg hover:bg-subtle items-center"
      >
        <Icon name="book-open" size={18} color={colors().accent} />
        <If when={expanded()}>
          <View class="flex-1 gap-0.5">
            <Text class="text-ink font-semibold text-[13px] truncate">{workspaceName()}</Text>
            <Text class="text-muted text-[11px]">
              {ledger.api.mode === 'demo' ? t('Demo workspace') : t('Local workspace')}
            </Text>
          </View>
          <Icon name="chevron-down" size={14} color={colors().muted} />
        </If>
      </Pressable>
      <Scroll class="flex-1" contentClass="gap-1" scrollbar={false}>
        <View role="navigation" class="gap-1">
          <Each of={pages}>
            {(page) => <NavItem id={page().id} label={t(page().name)} icon={page().icon} />}
          </Each>
        </View>
        <View class="h-px bg-line mx-2 my-3" />
        <Tool label={t('Exchange rates')} icon="globe" onPress={() => overlay.set('rates')} />
        <Tool
          label={t('Git backup')}
          icon="git-branch"
          onPress={() => ledger.openGitBackupModal()}
        />
      </Scroll>
      <View class="gap-0.5">
        <Tool
          label={t('Commands')}
          icon="command"
          testID="command-palette-trigger"
          onPress={() => ledger.openCommandPalette()}
        />
        <Tool
          label={t('Shortcuts')}
          icon="help"
          hint="?"
          onPress={() => ledger.openShortcutsHelp()}
        />
        <Tool
          label={ledger.theme === 'light' ? t('Dark mode') : t('Light mode')}
          icon={ledger.theme === 'light' ? 'moon' : 'sun'}
          onPress={() => ledger.toggleTheme()}
        />
        <View class="h-px mx-2 mt-3 mb-2 bg-line" />
        <Tool label={t('Settings')} icon="settings" onPress={() => overlay.set('workspace')} />
      </View>
    </View>
  );
}

export function BottomNav() {
  return (
    <View
      role="navigation"
      class="flex-row bg-paper border-t border-line pt-1 pb-[env(safe-area-inset-bottom)]"
    >
      <Each of={pages}>
        {(page) => <NavItem mobile id={page().id} label={t(page().name)} icon={page().icon} />}
      </Each>
    </View>
  );
}

export function Header() {
  const dashboard = () => ledger.activePage === 'dashboard';
  const budgets = () => ledger.activePage === 'budgets';
  return (
    <>
      <View class="bg-paper border-b border-line" testID="top-nav">
        <View
          class="flex-row items-center gap-2"
          style={{ paddingHorizontal: compact() ? 14 : 24, height: compact() ? 60 : 68 }}
        >
          <If when={!sidebarWidth()}>
            <Pressable
              testID="workspace-menu-trigger"
              accessibilityLabel={t('Workspace menu')}
              onPress={() => overlay.set('workspace')}
            >
              <Image src={logo} class="size-8" />
            </Pressable>
          </If>
          <If when={dashboard()}>
            <Text
              class="text-ink font-semibold tracking-tight mr-3"
              style={{ fontSize: compact() ? 21 : 26 }}
              role="header"
            >
              {t('Dashboard')}
            </Text>
          </If>
          <If when={!compact() && !budgets()}>
            <RegisterSearch class="max-w-[300px] flex-1" />
          </If>
          <If when={!budgets()}>
            <Button
              tone={ledger.hasActiveFilter || filters() ? 'selected' : 'ghost'}
              icon="sliders"
              testID="filter-toggle"
              label=""
              accessibilityLabel={t('Filters')}
              onPress={() => filters.set(!filters())}
            />
          </If>
          <View class="grow" />
          <If when={contentWidth() > 1020 || (!dashboard() && !compact())}>
            <View class="flex-row items-center">
              <Button
                tone="ghost"
                icon="undo"
                disabled={!ledger.summary?.canUndo || ledger.busy || ledger.isMutationsLocked}
                label=""
                accessibilityLabel={t('Undo')}
                onPress={() => ledger.undo()}
              />
              <Button
                tone="ghost"
                icon="redo"
                disabled={!ledger.summary?.canRedo || ledger.busy || ledger.isMutationsLocked}
                label=""
                accessibilityLabel={t('Redo')}
                onPress={() => ledger.redo()}
              />
            </View>
            <View class="h-6 w-px bg-line mx-1" />
          </If>
          <If when={!budgets()}>
            <Button
              tone={ledger.asOfDate !== todayIso() ? 'selected' : 'default'}
              icon="calendar"
              testID="as-of-date"
              accessibilityLabel={t('As of') + ' ' + ledger.asOfDate}
              label={
                compact()
                  ? ''
                  : formatCalendarDate(new Date(ledger.asOfDate + 'T00:00:00Z'), 'fullDate')
              }
              onPress={() => overlay.set('date')}
            />
          </If>
          <Button
            tone="primary"
            icon="plus"
            testID="new-transaction"
            accessibilityLabel={t('New Transaction')}
            label={compact() ? '' : t('New transaction')}
            disabled={ledger.isMutationsLocked || ledger.busy || ledger.loading}
            onPress={() => ledger.openNewTransaction(undefined, ledger.filter.accountPrefix)}
          />
        </View>
        <If when={filters() && !budgets()}>
          <FilterBar includeSearch={compact()} />
        </If>
        <If when={!filters() && ledger.hasActiveFilter && !budgets()}>
          <View class="flex-row items-center gap-3 px-4 pb-2">
            <Text class="text-muted text-[13px] flex-1 truncate">
              {t('Filtered')} ·{' '}
              {ledger.overview?.matchedTxCount === 1
                ? t('1 transaction')
                : t('{0} transactions', ledger.overview?.matchedTxCount ?? 0)}
            </Text>
            <Button small label={t('Filters')} tone="ghost" onPress={() => filters.set(true)} />
            <Button
              small
              tone="selected"
              label={t('Clear')}
              icon="x"
              onPress={() => ledger.resetFilterBar()}
            />
          </View>
        </If>
      </View>
    </>
  );
}
