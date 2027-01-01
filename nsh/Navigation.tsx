import {
  token,
  computed,
  Image,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
  type ViewRef,
} from 'nsh';
import { Block, Row, ConditionalText } from './primitives';
import { Button as Pressable, Tab, Tabs } from 'nsh/base';
import logo from '../assets/yap_black.svg';
import { collapsed, drawerOpen, railWidth, sidebarWidth, toggleSidebar } from './sidebar';
import { primary } from './lib/shortcuts';
import { bindKeys } from './controls';
import { actions, readOnly } from './actions';
import type { GitBackupStatusDto } from './api/types';
import type { AppPage } from './ledgerStore';
import { FilterBar } from './register';
import { ledger, t } from './store';
import { ToolButton, compact, Hint, Icon } from './ui';

export const pages = [
  { id: 'dashboard', name: 'Dashboard', icon: 'dashboard', chord: 'd' },
  { id: 'transactions', name: 'Transactions', icon: 'arrow-left-right', chord: 't' },
  { id: 'budgets', name: 'Budgets', icon: 'pie', chord: 'b' },
  { id: 'accounts', name: 'Accounts', icon: 'wallet', chord: 'a' },
  { id: 'analytics', name: 'Analytics', icon: 'chart-no-axes-combined', chord: 'r' },
] as const;

export const filters = signal(false);
export function workspaceName() {
  const path = ledger.summary?.workspacePath;
  return path?.split(/[\\/]/).filter(Boolean).at(-1) || 'YAP';
}

export function navigate(page: AppPage) {
  drawerOpen.set(false);
  filters.set(false);
  void ledger.navigate(page);
}

function backupLabel(status: GitBackupStatusDto) {
  switch (status.phase) {
    case 'diverged-conflict':
      return t('Git Conflict · Locked');
    case 'diverged-mergeable':
      return t('Git Diverged · Mergeable');
    case 'syncing':
      return t('Git Syncing…');
    case 'local-only':
      return status.hasUncommittedChanges ? t('Git Local · Pending') : t('Git Local');
    case 'needs-upstream':
      return t('Git Local · No Upstream');
    case 'idle': {
      const counts = [status.ahead && '↑' + status.ahead, status.behind && '↓' + status.behind]
        .filter(Boolean)
        .join(' ');
      if (status.hasUncommittedChanges)
        return counts ? t('Git Pending · {0}', counts) : t('Git Pending');
      return counts ? t('Git {0}', counts) : t('Git Synced');
    }
    default:
      return t('Git Attention');
  }
}

const short = () => windowSize().height < 650;
const item = () =>
  (short() ? 'h-[32px]' : 'h-[40px]') +
  ' shrink-0 flex-row items-center gap-[5px] rounded-[3px] px-[10px] active:opacity-70 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent';
const secondary = () => item() + ' hover:bg-hover';

function WorkspaceLabel() {
  const label = () => (ledger.switchingWorkspace ? t('Switching workspace…') : workspaceName());
  return (
    <View
      testID="workspace-label"
      accessibilityLabel={label()}
      classList={{ 'h-[36px] my-1': short(), 'h-[46px] my-[10px]': !short() }}
      class="flex-row gap-[10px] px-[6px] items-center"
    >
      <Image src={logo} class="size-[28px]" style={{ tintColor: token('ink') }} />
      <ConditionalText when={!collapsed()} class="text-ink font-bold text-[15px] flex-1 truncate">
        {label()}
      </ConditionalText>
    </View>
  );
}

function QuickAction(props: {
  action: typeof actions.create;
  id: string;
  label: string;
  primary?: boolean;
  disabled?: boolean;
}) {
  const hint = props.action.hint;
  return (
    <Pressable
      testID={props.id}
      accessibilityLabel={props.action.value}
      disabled={props.disabled}
      onPress={props.action.run}
      tooltip={
        <Hint placement="right" text={props.action.value + (hint ? ' (' + hint + ')' : '')} />
      }
      class={props.primary ? item() + ' bg-ink hover:opacity-90' : secondary()}
      classList={{ 'pr-[5px]': !collapsed() }}
    >
      <Icon name={props.action.icon} size={20} tone={props.primary ? 'slip' : 'ink'} />
      <If when={!collapsed()}>
        <Text
          class="text-[14px] flex-1 truncate"
          classList={{ 'font-bold text-slip': props.primary, 'text-ink': !props.primary }}
        >
          {props.label}
        </Text>
        <ConditionalText
          when={hint}
          class={props.primary ? 'text-canvas text-[12px]' : 'text-muted text-[12px]'}
        >
          {hint}
        </ConditionalText>
      </If>
    </Pressable>
  );
}

function PageTabs() {
  return (
    <View
      role="navigation"
      class="border-t border-line"
      classList={{ 'mt-1.5 pt-1.5': short(), 'mt-[13px] pt-[14px]': !short() }}
    >
      <Tabs orientation="vertical" accessibilityLabel={t('Navigation')} class="gap-[4px]">
        <Each of={pages} key={(page) => page.id}>
          {(page) => {
            const active = () => ledger.activePage === page().id;
            const hint = () => 'g ' + page().chord;
            return (
              <Tab
                testID={'nav-' + page().id}
                accessibilityLabel={t(page().name)}
                selected={active()}
                onPress={() => navigate(page().id)}
                tooltip={<Hint placement="right" text={t(page().name) + ' (' + hint() + ')'} />}
                class={item()}
                classList={{
                  'bg-slip': active(),
                  'hover:bg-hover': !active(),
                  'pr-[5px]': !collapsed(),
                }}
              >
                <Block
                  when={active()}
                  class="absolute inset-y-0 left-0 w-[3px] rounded-l-[2px] bg-ink"
                />
                <Icon name={page().icon} size={20} />
                <If when={!collapsed()}>
                  <Text
                    class="flex-1 text-[14px] truncate"
                    classList={{ 'font-bold text-ink': active(), 'text-secondary': !active() }}
                  >
                    {t(page().name)}
                  </Text>
                  <Text class="text-[12px] text-muted">{hint()}</Text>
                </If>
              </Tab>
            );
          }}
        </Each>
      </Tabs>
    </View>
  );
}

function DiagnosticsStamp() {
  const locked = () => ledger.isMutationsLocked || ledger.health?.isValid === false;
  const label = computed(() => {
    const conflicts = ledger.health?.syncConflictFiles.length ?? 0;
    const diagnostics = ledger.health?.diagnostics.length ?? 0;
    if (locked()) return t('Workspace locked');
    if (ledger.refreshError) return t('Refresh Error');
    if (conflicts) return t('{0} Conflict', conflicts);
    if (diagnostics) return t('{0} Diag', diagnostics);
    return '';
  });
  const tone = () => (locked() || ledger.health?.diagnostics.length ? 'negative' : 'warning');
  return (
    <If when={label()}>
      <Pressable
        testID="toolbar-diagnostics-trigger"
        accessibilityLabel={actions.diagnostics.value}
        accessibilityHint={label()}
        onPress={actions.diagnostics.run}
        tooltip={<Hint text={label()} placement="right" />}
        class={item() + ' hover:opacity-80'}
        classList={{
          'bg-negative-soft': tone() === 'negative',
          'bg-warning-soft': tone() === 'warning',
        }}
      >
        <Icon name="circle-alert" size={20} tone={tone()} />
        <ConditionalText
          when={!collapsed()}
          role="alert"
          class="text-[12px] font-bold shrink truncate"
          style={{ color: token(tone()) }}
        >
          {label()}
        </ConditionalText>
      </Pressable>
    </If>
  );
}

function GitBackupBadge(props: { status: GitBackupStatusDto }) {
  const status = () => props.status;
  const busy = () => ledger.gitBackupBusy || status().phase === 'syncing';
  const tone = computed(() => {
    const { phase, mutationsLocked, hasUncommittedChanges, ahead, behind } = status();
    if (mutationsLocked || phase === 'diverged-conflict') return 'negative';
    if (busy()) return 'accent';
    if (phase !== 'idle' || hasUncommittedChanges || ahead || behind) return 'warning';
    return 'positive';
  });
  return (
    <Pressable
      testID="git-backup-badge"
      accessibilityLabel={actions.git.value}
      accessibilityHint={backupLabel(status())}
      tooltip={<Hint placement="right" text={status().lastError ?? backupLabel(status())} />}
      onPress={actions.git.run}
      class={secondary()}
    >
      <Icon name={busy() ? 'refresh' : 'git-branch'} size={20} />
      <ConditionalText when={!collapsed()} class="flex-1 truncate text-[13px] text-secondary">
        {backupLabel(status())}
      </ConditionalText>
      <View
        class="size-[7px] rounded-full"
        classList={{ 'absolute top-[6px] right-[6px]': collapsed() }}
        style={{ backgroundColor: token(tone()) }}
      />
    </Pressable>
  );
}

const showFilters = () => ledger.activePage !== 'budgets';
const filtersVisible = () => showFilters() && (!compact() || filters());

function HistoryButtons() {
  return (
    <Row
      when={ledger.summary?.canUndo || ledger.summary?.canRedo}
      class="rounded-[2px] self-center bg-slip border border-line"
      classList={{ 'flex-col': collapsed() && !filtersVisible() }}
    >
      <ToolButton
        tone="ghost"
        icon={actions.undo.icon}
        accessibilityLabel={actions.undo.value}
        disabled={!ledger.summary?.canUndo || ledger.busy || ledger.isMutationsLocked}
        onPress={actions.undo.run}
      />
      <ToolButton
        tone="ghost"
        icon={actions.redo.icon}
        accessibilityLabel={actions.redo.value}
        disabled={!ledger.summary?.canRedo || ledger.busy || ledger.isMutationsLocked}
        onPress={actions.redo.run}
      />
    </Row>
  );
}

export function Sidebar() {
  let sidebar: ViewRef | undefined;
  const toggle = () => {
    if (!reduceMotion()) sidebar?.animateLayout({ type: 'easeOut', duration: 180 });
    toggleSidebar();
  };
  bindKeys({ when: 'always' }, () => {
    if (ledger.activeModal.kind !== 'none' || ledger.switchingWorkspace || ledger.hasPageModal)
      return;
    return { 'mod+/': toggle };
  });
  const label = () => (collapsed() ? t('Expand sidebar') : t('Collapse sidebar'));
  return (
    <>
      <Block
        when={drawerOpen()}
        class="absolute inset-0 bg-scrim/15 z-10"
        focusable={false}
        onPress={() => drawerOpen.set(false)}
      />
      <View
        testID="sidebar"
        ref={(node: ViewRef) => {
          sidebar = node;
        }}
        class="shrink-0 bg-subtle"
        classList={{ 'z-20': drawerOpen() }}
        style={{
          width: sidebarWidth(),
          marginRight: drawerOpen() ? railWidth - sidebarWidth() : 0,
        }}
      >
        <Scroll
          class="flex-1 min-h-0"
          contentClass="px-[10px] grow"
          scrollbar={false}
          keyboardShouldPersistTaps="handled"
        >
          <WorkspaceLabel />
          <View class="gap-[5px]">
            <QuickAction
              action={actions.create}
              id="new-transaction"
              label={t('New entry')}
              primary
              disabled={readOnly()}
            />
            <QuickAction
              action={actions.assertion}
              id="new-balance-assertion"
              label={t('New assertion')}
              disabled={readOnly()}
            />
            <QuickAction
              action={actions.palette}
              id="command-palette-trigger"
              label={t('Command')}
            />
          </View>
          <PageTabs />
          <If when={compact() && showFilters()}>
            <Pressable
              testID="filter-toggle"
              class={secondary()}
              classList={{ 'bg-selected': ledger.hasActiveFilter || filters() }}
              accessibilityLabel={t('Filters')}
              expanded={filters()}
              tooltip={<Hint text={t('Filters')} placement="right" />}
              onPress={() => {
                drawerOpen.set(false);
                filters.set(!filters());
              }}
            >
              <Icon
                name="sliders"
                size={20}
                tone={ledger.hasActiveFilter || filters() ? 'accent' : 'ink'}
              />
              <ConditionalText when={!collapsed()} class="text-[14px] text-ink">
                {t('Filters')}
              </ConditionalText>
            </Pressable>
          </If>
          <View class="grow min-h-[14px]" />
          <View class="gap-[5px] pb-[8px]">
            <If when={!filtersVisible()}>
              <HistoryButtons />
            </If>
            <DiagnosticsStamp />
          </View>
        </Scroll>
        <View class="mx-[10px] gap-[5px] pb-[8px]">
          <If
            when={ledger.gitBackup?.phase !== 'disabled' ? ledger.gitBackup : null}
            else={
              <QuickAction id="git-backup-badge" action={actions.git} label={actions.git.value} />
            }
          >
            {(status) => <GitBackupBadge status={status()} />}
          </If>
          <QuickAction
            id="sidebar-settings"
            action={actions.settings}
            label={actions.settings.value}
          />
        </View>
        <View
          class="mx-[10px] border-t border-line"
          classList={{ 'py-1': short(), 'py-[10px]': !short() }}
        >
          <Pressable
            testID="sidebar-toggle"
            expanded={!collapsed()}
            accessibilityLabel={label()}
            tooltip={<Hint text={label() + ' (' + primary + '/)'} placement="right" />}
            class={secondary() + ' justify-center'}
            onPress={toggle}
          >
            <Icon
              name={collapsed() ? 'chevron-right' : 'chevron-left'}
              size={20}
              tone="secondary"
            />
          </Pressable>
        </View>
      </View>
    </>
  );
}

export function PageTools() {
  const mounted = computed<boolean>((previous) => previous || filtersVisible());
  return (
    <Block when={mounted()} classList={{ hidden: !filtersVisible() }}>
      <FilterBar visible={filtersVisible()}>
        <If when={filtersVisible()}>
          <HistoryButtons />
        </If>
      </FilterBar>
    </Block>
  );
}
