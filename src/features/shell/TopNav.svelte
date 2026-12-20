<script lang="ts">
  import { historyLabel } from '../../lib/i18n/history';
  import { languagePreference, languages, setLanguage, t } from '../../lib/i18n/index.svelte';
  import type { DemoHealthMode } from '../../api/mockBackend';
  import Icon from '../../lib/components/Icon.svelte';
  import YapLogo from '../../lib/components/YapLogo.svelte';
  import { portalFloating } from '../../lib/floating';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger, type AppPage } from '../../state/ledger.svelte';
  import GitBackupBadge from '../git-backup/GitBackupBadge.svelte';
  import DiagnosticsBanner from '../overview/DiagnosticsBanner.svelte';

  interface NavItem {
    id: AppPage;
    label: string;
    shortcutHint: string;
  }

  const NAV_ITEMS: readonly NavItem[] = $derived([
    { id: 'dashboard', label: t('Dashboard'), shortcutHint: 'G D' },
    { id: 'transactions', label: t('Transactions'), shortcutHint: 'G T' },
    { id: 'budgets', label: t('Budgets'), shortcutHint: 'G B' },
    { id: 'accounts', label: t('Accounts'), shortcutHint: 'G A' },
    { id: 'analytics', label: t('Analytics'), shortcutHint: 'G R' },
  ]);

  const mod = modKeyLabel();

  let workspaceMenuOpen = $state(false);
  let brandBtnEl = $state<HTMLButtonElement | null>(null);

  const workspaceName = $derived.by(() => {
    const raw = ledger.summary?.workspacePath;
    if (!raw) return 'YAP';
    const cleaned = raw.replace(/\s*\(Demo\)\s*$/, '').replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? cleaned;
  });

  const health = $derived(ledger.health);
  const hasDiagnosticsIssue = $derived(
    Boolean(
      (health &&
        (!health.isValid ||
          health.syncConflictFiles.length > 0 ||
          health.diagnostics.length > 0)) ||
      ledger.refreshError,
    ),
  );

  const gitMenuStatusLabel = $derived.by(() => {
    const gb = ledger.gitBackup;
    if (!gb || gb.phase === 'disabled') return t('Off');
    if (gb.phase === 'diverged-conflict') return t('Conflict');
    if (gb.phase === 'diverged-mergeable') return t('Mergeable');
    if (gb.phase === 'local-only') return t('Local');
    if (gb.phase === 'idle') {
      const counts = [gb.ahead > 0 ? `↑${gb.ahead}` : '', gb.behind > 0 ? `↓${gb.behind}` : '']
        .filter(Boolean)
        .join(' ');
      if (gb.hasUncommittedChanges) return counts ? t('Pending {0}', counts) : t('Pending');
      if (counts) return counts;
      return t('Synced');
    }
    if (gb.phase === 'syncing') return t('Syncing');
    return t('Check');
  });
</script>

<header
  class="flex h-[42px] shrink-0 items-center justify-between gap-2.5 border-b border-border bg-desk px-3.5"
  data-testid="top-nav"
>
  <div class="flex h-full min-w-0 items-center gap-2.5">
    <!-- YAP Logo + Workspace Switcher -->
    <div class="relative flex min-w-0 items-center">
      <button
        bind:this={brandBtnEl}
        type="button"
        onclick={() => (workspaceMenuOpen = !workspaceMenuOpen)}
        aria-expanded={workspaceMenuOpen}
        aria-haspopup="menu"
        data-testid="workspace-menu-trigger"
        class="flex min-w-0 items-center gap-2 rounded-[3px] px-1.5 py-1 text-left hover:bg-surface-hover"
        title={ledger.summary?.workspacePath ?? t('Workspace menu')}
      >
        <YapLogo size={24} class="text-ink" />
        <span class="truncate text-body font-bold text-ink">
          {ledger.switchingWorkspace ? t('Switching workspace…') : workspaceName}
        </span>
        {#if ledger.api.mode === 'demo'}
          <span
            class="num rounded-[1.5px] border border-dashed border-border-strong bg-surface-subtle px-1 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            {t('Demo')}
          </span>
        {/if}
        <Icon name="chevron-down" size={11.5} class="text-ink-muted" />
      </button>

      {#if workspaceMenuOpen}
        <div
          use:portalFloating={{
            reference: brandBtnEl,
            placement: 'bottom-start',
            offset: 6,
            maxHeight: 480,
            onDismiss: () => (workspaceMenuOpen = false),
          }}
          role="menu"
          data-testid="workspace-popover"
          class="z-50 w-72 overflow-y-auto rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-lg"
        >
          <div class="border-b border-dashed border-border bg-paper px-3 py-2.5">
            <div class="text-body font-bold text-ink">{workspaceName}</div>
            <div
              class="num mt-0.5 truncate text-note text-ink-muted"
              title={ledger.summary?.workspacePath}
            >
              {ledger.summary?.workspacePath ?? t('Loading workspace...')}
            </div>
            <div class="num mt-1 flex items-center justify-between text-caption text-ink-muted">
              <span>{t('{0} transactions', ledger.summary?.txCount ?? 0)}</span>
              <span>{t('REV {0}', ledger.summary?.snapshotVersion ?? 0)}</span>
            </div>
          </div>

          <div class="p-1.5 text-body">
            {#if ledger.api.switchWorkspace}
              <button
                type="button"
                role="menuitem"
                disabled={!ledger.canSwitchWorkspace}
                onclick={() => {
                  workspaceMenuOpen = false;
                  void ledger.switchWorkspace();
                }}
                class="flex w-full items-center gap-2 rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover disabled:opacity-40"
              >
                <Icon name="folder" size={13} class="text-ink-muted" />
                {t('Switch workspace…')}
              </button>
            {/if}
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                workspaceMenuOpen = false;
                void ledger.reload();
              }}
              class="flex w-full items-center justify-between rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon name="refresh" size={13} class="text-ink-muted" />
                <span>{t('Reload workspace')}</span>
              </span>
              <span
                class="num text-caption font-bold uppercase tracking-[0.06em] {hasDiagnosticsIssue
                  ? 'text-warning'
                  : 'text-ink-muted'}"
              >
                {hasDiagnosticsIssue ? t('Check issues') : t('Clean')}
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="workspace-menu-git-backup"
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.openGitBackupModal();
              }}
              class="flex w-full items-center justify-between rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon name="git-branch" size={13} class="text-ink-muted" />
                <span>{t('Git backup & sync…')}</span>
              </span>
              <span
                class="num text-caption font-bold uppercase tracking-[0.06em] {ledger.gitBackup
                  ?.phase === 'diverged-conflict'
                  ? 'text-negative'
                  : ledger.gitBackup?.phase === 'diverged-mergeable'
                    ? 'text-warning'
                    : 'text-ink-muted'}"
              >
                {gitMenuStatusLabel}
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={ledger.isMutationsLocked}
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.openNewBalanceAssertion();
              }}
              class="flex w-full items-center justify-between rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover disabled:opacity-40"
            >
              <span class="flex items-center gap-2">
                <Icon name="scale" size={13} class="text-ink-muted" />
                <span>{t('New balance assertion')}</span>
              </span>
              <span class="num text-caption text-ink-muted">{mod}B</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.toggleTheme();
              }}
              class="flex w-full items-center justify-between rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon
                  name={ledger.theme === 'dark' ? 'sun' : 'moon'}
                  size={13}
                  class="text-ink-muted"
                />
                <span
                  >{t(
                    'Switch to {0} theme',
                    ledger.theme === 'dark' ? t('Light') : t('Dark'),
                  )}</span
                >
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              aria-label={t('Keyboard shortcuts')}
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.openShortcutsHelp();
              }}
              class="flex w-full items-center justify-between rounded-[1.5px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon name="keyboard" size={13} class="text-ink-muted" />
                <span>{t('Keyboard shortcuts')}</span>
              </span>
              <span class="num text-caption text-ink-muted">?</span>
            </button>
          </div>

          <label
            class="flex items-center justify-between gap-2 border-t border-dashed border-border px-3 py-2 text-body text-ink"
          >
            <span>{t('Language')}</span>
            <select
              data-testid="language-select"
              aria-label={t('Language')}
              value={languagePreference()}
              onchange={(event) => setLanguage(event.currentTarget.value)}
              class="rounded-[1.5px] border border-border bg-slip px-1.5 py-0.5 text-compact text-ink focus:border-accent"
            >
              <option value="system">{t('Follow system')}</option>
              {#each Object.entries(languages) as [code, name]}
                <option value={code} lang={code}>{name}</option>
              {/each}
            </select>
          </label>

          {#if ledger.api.mode === 'demo'}
            <div class="border-t border-dashed border-border bg-paper px-3 py-2">
              <label class="flex items-center justify-between gap-2 text-note text-ink-muted">
                <span>{t('Demo state')}</span>
                <select
                  aria-label={t('Demo workspace health state')}
                  value={ledger.demoHealthMode}
                  onchange={(e) =>
                    ledger.switchDemoHealthMode(e.currentTarget.value as DemoHealthMode)}
                  class="rounded-[1.5px] border border-border bg-slip px-1.5 py-0.5 text-note text-ink focus:border-accent focus:outline-none"
                >
                  <option value="healthy">{t('Healthy')}</option>
                  <option value="sync-conflict">{t('Sync Conflict')}</option>
                  <option value="lkg-invalid">{t('Invalid (LKG)')}</option>
                </select>
              </label>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!-- Folder Index Ear-Tabs -->
    <nav class="flex h-full items-end gap-1 pt-1.5" aria-label={t('Primary')}>
      {#each NAV_ITEMS as item (item.id)}
        {@const active = ledger.activePage === item.id}
        <button
          type="button"
          data-testid={`nav-${item.id}`}
          aria-current={active ? 'page' : undefined}
          onclick={() => void ledger.navigate(item.id)}
          title="{item.label} ({item.shortcutHint})"
          class="relative flex items-center rounded-t-[3px] px-3 text-body {active
            ? '-mb-px h-[34px] border border-border border-t-2 border-b-paper border-t-ink bg-paper font-bold text-ink'
            : 'h-[31px] border border-transparent text-ink-secondary hover:border-border/80 hover:bg-surface-hover/65 hover:text-ink'}"
        >
          <span>{item.label}</span>
        </button>
      {/each}
    </nav>
  </div>

  <!-- Right Utility & Primary Action Cluster -->
  <div class="flex shrink-0 items-center gap-1.5">
    <GitBackupBadge />
    <DiagnosticsBanner />

    {#if ledger.summary?.canUndo || ledger.summary?.canRedo}
      <div class="flex h-7 items-center overflow-hidden rounded-[3px] border border-border bg-slip">
        <button
          type="button"
          disabled={!ledger.summary?.canUndo || ledger.isMutationsLocked}
          onclick={() => void ledger.undo()}
          class="inline-flex h-full items-center px-2 text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-35"
          title={ledger.summary?.undoLabel
            ? t('Undo: {0} ({1}Z)', historyLabel(ledger.summary.undoLabel), mod)
            : t('Undo ({0}Z)', mod)}
          aria-label={t('Undo')}
        >
          <Icon name="undo" size={12.5} />
        </button>
        <button
          type="button"
          disabled={!ledger.summary?.canRedo || ledger.isMutationsLocked}
          onclick={() => void ledger.redo()}
          class="inline-flex h-full items-center border-l border-border px-2 text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-35"
          title={ledger.summary?.redoLabel
            ? t('Redo: {0} (⇧{1}Z)', historyLabel(ledger.summary.redoLabel), mod)
            : t('Redo (⇧{0}Z)', mod)}
          aria-label={t('Redo')}
        >
          <Icon name="redo" size={12.5} />
        </button>
      </div>
    {/if}

    <button
      type="button"
      onclick={() => ledger.openCommandPalette()}
      data-testid="command-palette-trigger"
      class="inline-flex h-7 items-center gap-1.5 rounded-[3px] border border-border bg-slip px-2.5 text-compact text-ink-secondary hover:border-border-strong hover:bg-surface-hover hover:text-ink"
      title={t('Command Palette ({0}K)', mod)}
    >
      <Icon name="search" size={12} />
      <span class="hidden sm:inline">{t('Command')}</span>
    </button>

    <button
      type="button"
      disabled={ledger.isMutationsLocked}
      onclick={() =>
        ledger.openNewTransaction(
          ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
          ledger.filter.accountPrefix,
        )}
      data-testid="new-transaction-btn"
      class="inline-flex h-7 items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-2.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-40"
      title={t('New Transaction ({0}N)', mod)}
    >
      <Icon name="plus" size={12.5} />
      <span>{t('New')}</span>
    </button>
  </div>
</header>

<style>
  /* Keep the workspace picker and actions separate from the page tabs on small windows. */
  @media (max-width: 920px) {
    header {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-rows: 38px 34px;
      height: auto;
      padding-inline: 8px;
      row-gap: 0;
    }
    header > div:first-child {
      display: contents;
    }
    nav {
      grid-column: 1 / -1;
      grid-row: 2;
      gap: 0;
      padding: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }
    nav button {
      padding-inline: clamp(3px, 1vw, 10px);
      font-size: clamp(11px, 3vw, 15px);
      flex: 1 0 auto;
      justify-content: center;
    }
  }
</style>
