import { token, computed, Image, Scroll, signal, Text, View } from 'nsh';
import { Block, Row, ConditionalText } from './primitives';
import { Button as Pressable, Tabs } from 'nsh/base';
import logo from '../assets/yap_black.svg';
import { primary } from './lib/shortcuts';
import { actions, readOnly, overlay } from './actions';
import type { GitBackupStatusDto } from './api/types';
import type { AppPage } from './ledgerStore';
import { FilterBar } from './register';
import { ledger, t } from './store';
import { PaperTab, Swatch, ToolButton, compact, contentWidth, Hint, Icon } from './ui';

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
  filters.set(false);
  void ledger.navigate(page);
}

function PageTabs() {
  const wrapped = () => contentWidth() <= 920;
  return (
    <Scroll
      horizontal
      scrollbar={false}
      class={wrapped() ? 'h-[34px]' : 'flex-1 h-[42px]'}
      contentClass="flex-row items-end gap-[3px] pb-px"
    >
      <View role="navigation">
        <Tabs
          orientation="horizontal"
          accessibilityLabel={t('Navigation')}
          class="flex-row items-end gap-[3px]"
        >
          <Each of={pages}>
            {(page) => (
              <PaperTab
                testID={'nav-' + page().id}
                label={t(page().name)}
                active={ledger.activePage === page().id}
                chord={page().chord}
                onPress={() => navigate(page().id)}
              />
            )}
          </Each>
        </Tabs>
      </View>
    </Scroll>
  );
}

function WorkspaceButton() {
  return (
    <Pressable
      testID="workspace-menu-trigger"
      accessibilityLabel={t('Workspace menu')}
      onPress={() => overlay.set('workspace')}
      class="flex-row items-center gap-[6px] rounded-[3px] px-[5px] py-[3px] hover:bg-hover min-w-0 shrink"
      style={{
        maxWidth:
          contentWidth() <= 920 ? contentWidth() * 0.55 : Math.min(380, contentWidth() * 0.21),
      }}
    >
      <Image src={logo} class="size-6" style={{ tintColor: token('ink') }} />
      <Text class="text-ink font-bold text-[15px] shrink truncate">
        {ledger.switchingWorkspace ? t('Switching workspace…') : workspaceName()}
      </Text>
      <Icon name="chevron-down" size={12} tone="muted" />
    </Pressable>
  );
}

function stamp(tone: 'negative' | 'warning' | 'accent' | 'secondary') {
  const color =
    tone === 'negative'
      ? 'border-negative/60 bg-negative-soft'
      : tone === 'warning'
        ? 'border-warning/60 bg-warning-soft'
        : 'border-strong bg-slip';
  return `h-[24px] flex-row items-center gap-[5px] rounded-[1.5px] border border-dashed px-2 hover:opacity-80 focus-visible:ring-1 focus-visible:ring-accent ${color}`;
}
const stampText = 'text-[11px] font-bold tracking-[0.06em] tabular-nums';

function DiagnosticsStamp() {
  const locked = () => ledger.isMutationsLocked || ledger.health?.isValid === false;
  const conflicts = () => ledger.health?.syncConflictFiles.length ?? 0;
  const diagnostics = () => ledger.health?.diagnostics.length ?? 0;
  const tone = () => (locked() || diagnostics() ? 'negative' : 'warning');
  const label = computed(() => {
    if (locked()) return t('Workspace locked');
    if (ledger.refreshError) return t('Refresh Error');
    if (conflicts()) return t('{0} Conflict', conflicts());
    if (diagnostics()) return t('{0} Diag', diagnostics());
    return '';
  });
  return (
    <If when={label()}>
      <Pressable
        testID="toolbar-diagnostics-trigger"
        accessibilityLabel={t('Workspace Diagnostics')}
        onPress={() => overlay.set('health')}
        class={stamp(tone())}
      >
        <Text
          role="alert"
          class={stampText}
          classList={{ uppercase: !locked() }}
          style={{ color: token(tone()) }}
        >
          {label()}
        </Text>
      </Pressable>
    </If>
  );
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

function GitBackupBadge(props: { status: GitBackupStatusDto }) {
  const status = () => props.status;
  const busy = () => ledger.gitBackupBusy || status().phase === 'syncing';
  const tone = computed(() => {
    const { phase, mutationsLocked } = status();
    if (mutationsLocked || phase === 'diverged-conflict') return 'negative';
    if (!['idle', 'local-only', 'syncing', 'needs-upstream'].includes(phase)) return 'warning';
    return busy() ? 'accent' : 'secondary';
  });
  const pending = () => status().hasUncommittedChanges || status().ahead || status().behind;
  return (
    <Pressable
      testID="git-backup-badge"
      accessibilityLabel={t('Git backup')}
      tooltip={<Hint text={status().lastError ?? backupLabel(status())} />}
      onPress={actions.git.run}
      class={stamp(tone())}
    >
      <Swatch color={token(tone() !== 'secondary' ? tone() : pending() ? 'warning' : 'positive')} />
      <Icon name={busy() ? 'refresh' : 'git-branch'} size={11} tone={tone()} />
      <Text class={stampText + ' uppercase'} style={{ color: token(tone()) }}>
        {contentWidth() >= 1100 ? backupLabel(status()) : 'Git'}
      </Text>
    </Pressable>
  );
}

export function Header() {
  const wrapped = () => contentWidth() <= 920;
  const showFilters = () => ledger.activePage !== 'budgets';
  const visible = computed(() => showFilters() && (!compact() || filters()));
  const mounted = computed<boolean>((previous) => previous || visible());
  return (
    <>
      <View class="bg-canvas" testID="top-nav" style={{ paddingHorizontal: wrapped() ? 8 : 11 }}>
        {/* Put the rule behind the tabs so the active ear covers it within the scroll clip. */}
        <View class="absolute bottom-0 inset-x-0 h-px bg-line" />
        <Row class="gap-[8px]" style={{ height: wrapped() ? 38 : 42 }}>
          <WorkspaceButton />
          <If when={!wrapped()} else={<View class="grow" />}>
            <PageTabs />
          </If>
          <Row class="gap-[5px]">
            <If
              when={!compact() && ledger.gitBackup?.phase !== 'disabled' ? ledger.gitBackup : null}
            >
              {(status) => <GitBackupBadge status={status()} />}
            </If>
            <DiagnosticsStamp />
            <Row
              when={(ledger.summary?.canUndo || ledger.summary?.canRedo) && contentWidth() >= 480}
              class="h-[26px] rounded-[1.5px] border border-line bg-slip"
            >
              <ToolButton
                tone="ghost"
                icon={actions.undo.icon}
                accessibilityLabel={actions.undo.value}
                disabled={!ledger.summary?.canUndo || ledger.busy || ledger.isMutationsLocked}
                onPress={actions.undo.run}
              />
              <View class="w-px self-stretch bg-line" />
              <ToolButton
                tone="ghost"
                icon={actions.redo.icon}
                accessibilityLabel={actions.redo.value}
                disabled={!ledger.summary?.canRedo || ledger.busy || ledger.isMutationsLocked}
                onPress={actions.redo.run}
              />
            </Row>
            <ToolButton
              when={compact() && showFilters()}
              tone={ledger.hasActiveFilter || filters() ? 'selected' : 'default'}
              icon="sliders"
              testID="filter-toggle"
              accessibilityLabel={t('Filters')}
              onPress={() => filters.set(!filters())}
            />
            <Pressable
              testID="command-palette-trigger"
              accessibilityLabel={t('Command')}
              onPress={actions.palette.run}
              tooltip={<Hint text={t('Command Palette ({0}K)', primary)} />}
              class="h-[26px] px-[8px] flex-row gap-[4px] items-center border border-line bg-slip hover:bg-hover rounded-[3px]"
            >
              <Icon name="search" size={12} tone="secondary" />
              <ConditionalText when={!compact()} class="text-[14px] text-secondary">
                {t('Command')}
              </ConditionalText>
            </Pressable>
            <Pressable
              testID="new-transaction"
              accessibilityLabel={t('New Transaction')}
              disabled={readOnly()}
              onPress={actions.create.run}
              tooltip={<Hint text={t('New Transaction ({0}N)', primary)} />}
              class="h-[26px] px-[8px] flex-row gap-[4px] items-center border border-ink bg-ink hover:opacity-90 disabled:opacity-40 rounded-[3px]"
            >
              <Icon name="plus" size={13} tone="slip" />
              <Text class="text-[14px] text-slip font-bold">{t('New')}</Text>
            </Pressable>
          </Row>
        </Row>
        <If when={wrapped()}>
          <PageTabs />
        </If>
      </View>
      <Block when={mounted()} classList={{ hidden: !visible() }}>
        <FilterBar visible={visible()} />
      </Block>
    </>
  );
}
