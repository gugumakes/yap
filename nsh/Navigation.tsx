import { Image, Scroll, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import logo from '../assets/yap_black.svg';
import type { AppPage } from '../src/state/ledger.svelte';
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

function Tabs() {
  const wrapped = () => contentWidth() <= 920;
  return (
    <Scroll
      horizontal
      scrollbar={false}
      class={wrapped() ? 'h-[34px]' : 'flex-1 h-[42px]'}
      contentClass="flex-row items-end gap-[3px]"
    >
      <View role="navigation" class="flex-row items-end gap-[3px] grow">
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
                class="grow items-center justify-center rounded-t-[3px] border focus-visible:ring-2 focus-visible:ring-accent"
                classList={{
                  'border-line border-t-2 border-t-ink border-b-paper bg-paper h-[34px]': active(),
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
      <If when={ledger.api.mode === 'demo' && contentWidth() >= 450}>
        <View class="border border-dashed border-strong bg-subtle px-[3px] rounded-[2px]">
          <Text class="text-muted text-[12px] font-bold">{t('Demo').toUpperCase()}</Text>
        </View>
      </If>
      <Icon name="chevron-down" size={12} color={colors().muted} />
    </Pressable>
  );
}

export function Header() {
  const wrapped = () => contentWidth() <= 920;
  const showFilters = () => ledger.activePage !== 'budgets';
  return (
    <>
      <View
        class="bg-canvas border-b border-line"
        testID="top-nav"
        style={{ paddingHorizontal: wrapped() ? 8 : 11 }}
      >
        <View class="flex-row items-center gap-[8px]" style={{ height: wrapped() ? 38 : 41 }}>
          <WorkspaceButton />
          <If when={!wrapped()} else={<View class="grow" />}>
            <Tabs />
          </If>
          <View class="flex-row items-center gap-[5px]">
            <If when={ledger.gitBackup && ledger.gitBackup.phase !== 'disabled' && !compact()}>
              <Button
                small
                label={ledger.gitBackup?.phase ?? ''}
                accessibilityLabel={t('Git backup')}
                icon="git-branch"
                onPress={() => ledger.openGitBackupModal()}
              />
            </If>
            <If
              when={(ledger.summary?.canUndo || ledger.summary?.canRedo) && contentWidth() >= 480}
            >
              <Button
                small
                icon="undo"
                label=""
                accessibilityLabel={t('Undo')}
                disabled={!ledger.summary?.canUndo || ledger.busy || ledger.isMutationsLocked}
                onPress={() => ledger.undo()}
              />
              <Button
                small
                icon="redo"
                label=""
                accessibilityLabel={t('Redo')}
                disabled={!ledger.summary?.canRedo || ledger.busy || ledger.isMutationsLocked}
                onPress={() => ledger.redo()}
              />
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
              class="h-[22px] px-[8px] flex-row gap-[4px] items-center border border-line bg-slip hover:bg-hover rounded-[3px]"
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
              class="h-[22px] px-[8px] flex-row gap-[4px] items-center border border-ink bg-ink hover:opacity-90 disabled:opacity-40 rounded-[3px]"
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
      <If when={showFilters() && (!compact() || filters())}>
        <FilterBar />
      </If>
    </>
  );
}
