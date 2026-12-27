import { computed, Image, Scroll, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import logo from '../assets/yap_black.svg';
import { isMacPlatform } from './lib/shortcuts';
import type { GitBackupStatusDto } from './api/types';
import type { AppPage } from './ledgerStore';
import { FilterBar } from './register';
import { ledger, t } from './store';
import { Button, colors, compact, contentWidth, Hint, Icon } from './ui';

export const pages = [
  { id: 'dashboard', name: 'Dashboard', icon: 'dashboard', chord: 'd' },
  { id: 'transactions', name: 'Transactions', icon: 'arrow-left-right', chord: 't' },
  { id: 'budgets', name: 'Budgets', icon: 'pie', chord: 'b' },
  { id: 'accounts', name: 'Accounts', icon: 'wallet', chord: 'a' },
  { id: 'analytics', name: 'Analytics', icon: 'chart-no-axes-combined', chord: 'r' },
] as const;

export const overlay = signal<'workspace' | 'rates' | 'date' | 'health' | null>(null);
export const filters = signal(false);
export function workspaceName() {
  const path = ledger.summary?.workspacePath;
  return path?.split(/[\\/]/).filter(Boolean).at(-1) || 'YAP';
}

export function navigate(page: AppPage) {
  filters.set(false);
  void ledger.navigate(page);
}

function Tabs() {
  const wrapped = () => contentWidth() <= 920;
  return (
    <Scroll
      horizontal
      scrollbar={false}
      class={wrapped() ? 'h-[34px]' : 'flex-1 h-[42px]'}
      contentClass="flex-row items-end gap-[3px] pb-px"
    >
      <View role="navigation" class="flex-row items-end gap-[3px]">
        <Each of={pages}>
          {(page) => {
            const active = () => ledger.activePage === page().id;
            return (
              <Pressable
                testID={'nav-' + page().id}
                accessibilityLabel={t(page().name)}
                accessibilityState={{ current: active() ? 'page' : false }}
                tooltip={<Hint text={t(page().name) + ' (G ' + page().chord.toUpperCase() + ')'} />}
                onPress={() => navigate(page().id)}
                class="shrink-0 items-center justify-center rounded-t-[3px] border focus-visible:ring-2 focus-visible:ring-accent"
                classList={{
                  '-mb-px border-line border-t-2 border-t-ink border-b-paper bg-paper h-[34px]':
                    active(),
                  'border-transparent hover:bg-hover h-[31px]': !active(),
                }}
                style={{ paddingHorizontal: wrapped() ? Math.min(9, contentWidth() * 0.01) : 9 }}
              >
                <Text
                  class={active() ? 'text-ink font-bold' : 'text-secondary'}
                  style={{ fontSize: Math.max(11, Math.min(15, contentWidth() * 0.03)) }}
                >
                  {t(page().name)}
                </Text>
              </Pressable>
            );
          }}
        </Each>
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
      <Image src={logo} class="size-6" style={{ tintColor: colors().ink }} />
      <Text class="text-ink font-bold text-[15px] shrink truncate">
        {ledger.switchingWorkspace ? t('Switching workspace…') : workspaceName()}
      </Text>
      <Icon name="chevron-down" size={12} color={colors().muted} />
    </Pressable>
  );
}

const modifier = isMacPlatform() ? '⌘' : 'Ctrl+';
const stamp =
  'h-[24px] flex-row items-center gap-[5px] rounded-[1.5px] border border-dashed px-2 hover:opacity-80 focus-visible:ring-1 focus-visible:ring-accent';
const stampText = 'text-[11px] font-bold tracking-[0.06em] tabular-nums';

function DiagnosticsStamp() {
  const locked = () => ledger.isMutationsLocked || ledger.health?.isValid === false;
  const conflicts = () => ledger.health?.syncConflictFiles.length ?? 0;
  const diagnostics = () => ledger.health?.diagnostics.length ?? 0;
  const error = () => locked() || diagnostics() > 0;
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
        class={stamp}
        classList={{
          'border-negative/60 bg-negative-soft': error(),
          'border-warning/60 bg-warning-soft': !error(),
        }}
      >
        <Text
          role="alert"
          class={stampText}
          classList={{ uppercase: !locked() }}
          style={{ color: error() ? colors().negative : colors().warning }}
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
  const error = () => status().mutationsLocked || status().phase === 'diverged-conflict';
  const warning = () =>
    !error() && !['idle', 'local-only', 'syncing', 'needs-upstream'].includes(status().phase);
  const busy = () => ledger.gitBackupBusy || status().phase === 'syncing';
  const tone = () =>
    error()
      ? colors().negative
      : warning()
        ? colors().warning
        : busy()
          ? colors().accent
          : colors().secondary;
  return (
    <Pressable
      testID="git-backup-badge"
      accessibilityLabel={t('Git backup')}
      tooltip={<Hint text={status().lastError ?? backupLabel(status())} />}
      onPress={() => ledger.openGitBackupModal()}
      class={stamp}
      classList={{
        'bg-negative-soft border-negative/60': error(),
        'bg-warning-soft border-warning/60': warning(),
        'border-strong bg-slip': !error() && !warning(),
      }}
    >
      <View
        class="size-[5px] rounded-[1px]"
        style={{
          backgroundColor:
            error() || warning() || busy()
              ? tone()
              : status().hasUncommittedChanges || status().ahead || status().behind
                ? colors().warning
                : colors().positive,
        }}
      />
      <Icon name={busy() ? 'refresh' : 'git-branch'} size={11} color={tone()} />
      <Text class={stampText + ' uppercase'} style={{ color: tone() }}>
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
        <View class="flex-row items-center gap-[8px]" style={{ height: wrapped() ? 38 : 42 }}>
          <WorkspaceButton />
          <If when={!wrapped()} else={<View class="grow" />}>
            <Tabs />
          </If>
          <View class="flex-row items-center gap-[5px]">
            <If
              when={!compact() && ledger.gitBackup?.phase !== 'disabled' ? ledger.gitBackup : null}
            >
              {(status) => <GitBackupBadge status={status()} />}
            </If>
            <DiagnosticsStamp />
            <If
              when={(ledger.summary?.canUndo || ledger.summary?.canRedo) && contentWidth() >= 480}
            >
              <View class="h-[26px] flex-row items-center rounded-[1.5px] border border-line bg-slip">
                <Button
                  tone="ghost"
                  small
                  icon="undo"
                  label=""
                  accessibilityLabel={t('Undo')}
                  disabled={!ledger.summary?.canUndo || ledger.busy || ledger.isMutationsLocked}
                  onPress={() => ledger.undo()}
                />
                <View class="w-px self-stretch bg-line" />
                <Button
                  tone="ghost"
                  small
                  icon="redo"
                  label=""
                  accessibilityLabel={t('Redo')}
                  disabled={!ledger.summary?.canRedo || ledger.busy || ledger.isMutationsLocked}
                  onPress={() => ledger.redo()}
                />
              </View>
            </If>
            <If when={compact() && showFilters()}>
              <Button
                small
                tone={ledger.hasActiveFilter || filters() ? 'selected' : 'default'}
                icon="sliders"
                testID="filter-toggle"
                label=""
                accessibilityLabel={t('Filters')}
                onPress={() => filters.set(!filters())}
              />
            </If>
            <Pressable
              testID="command-palette-trigger"
              accessibilityLabel={t('Command')}
              onPress={() => ledger.openCommandPalette()}
              tooltip={<Hint text={t('Command Palette ({0}K)', modifier)} />}
              class="h-[26px] px-[8px] flex-row gap-[4px] items-center border border-line bg-slip hover:bg-hover rounded-[3px]"
            >
              <Icon name="search" size={12} color={colors().secondary} />
              <If when={!compact()}>
                <Text class="text-[14px] text-secondary">{t('Command')}</Text>
              </If>
            </Pressable>
            <Pressable
              testID="new-transaction"
              accessibilityLabel={t('New Transaction')}
              disabled={ledger.isMutationsLocked || ledger.busy || ledger.loading}
              onPress={() =>
                ledger.openNewTransaction(
                  ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
                  ledger.filter.accountPrefix,
                )
              }
              tooltip={<Hint text={t('New Transaction ({0}N)', modifier)} />}
              class="h-[26px] px-[8px] flex-row gap-[4px] items-center border border-ink bg-ink hover:opacity-90 disabled:opacity-40 rounded-[3px]"
            >
              <Icon name="plus" size={13} color={colors().slip} />
              <Text class="text-[14px] text-slip font-bold">{t('New')}</Text>
            </Pressable>
          </View>
        </View>
        <If when={wrapped()}>
          <Tabs />
        </If>
      </View>
      <If when={mounted()}>
        <View classList={{ hidden: !visible() }}>
          <FilterBar visible={visible()} />
        </View>
      </If>
    </>
  );
}
