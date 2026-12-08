<script lang="ts">
  import yapLogo from '../../../src-tauri/icons/32x32.png';
  import type { DemoHealthMode } from '../../api/mockBackend';
  import Icon from '../../lib/components/Icon.svelte';
  import { portalFloating } from '../../lib/floating';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger, type AppPage } from '../../state/ledger.svelte';
  import DiagnosticsBanner from '../overview/DiagnosticsBanner.svelte';

  interface NavItem {
    id: AppPage;
    label: string;
    shortcutHint: string;
  }

  const NAV_ITEMS: readonly NavItem[] = [
    { id: 'dashboard', label: 'Dashboard', shortcutHint: 'G D' },
    { id: 'transactions', label: 'Transactions', shortcutHint: 'G T' },
    { id: 'accounts', label: 'Accounts', shortcutHint: 'G A' },
  ];

  const mod = modKeyLabel();

  let workspaceMenuOpen = $state(false);
  let brandBtnEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);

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

  $effect(() => {
    if (!workspaceMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (brandBtnEl?.contains(target) || menuEl?.contains(target)) return;
      workspaceMenuOpen = false;
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        workspaceMenuOpen = false;
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  });
</script>

<header
  class="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-canvas px-4"
  data-testid="top-nav"
>
  <div class="flex min-w-0 items-center gap-3">
    <!-- Workspace Switcher / Utility Menu -->
    <div class="relative flex min-w-0 items-center">
      <button
        bind:this={brandBtnEl}
        type="button"
        onclick={() => (workspaceMenuOpen = !workspaceMenuOpen)}
        aria-expanded={workspaceMenuOpen}
        aria-haspopup="menu"
        data-testid="workspace-menu-trigger"
        class="flex min-w-0 items-center gap-2 rounded-[4px] px-1.5 py-1 text-left transition-colors hover:bg-surface-hover"
        title={ledger.summary?.workspacePath ?? 'Workspace menu'}
      >
        <img src={yapLogo} alt="" width="20" height="20" class="shrink-0" />
        <span class="truncate text-[13px] font-semibold tracking-tight text-ink">
          {ledger.switchingWorkspace ? 'Switching workspace…' : workspaceName}
        </span>
        {#if ledger.api.mode === 'demo'}
          <span class="num text-[10px] text-ink-muted">(Demo)</span>
        {/if}
        <Icon name="chevron-down" size={11.5} class="text-ink-muted" />
      </button>

      {#if workspaceMenuOpen}
        <div
          bind:this={menuEl}
          use:portalFloating={{
            reference: brandBtnEl,
            placement: 'bottom-start',
            offset: 6,
            maxHeight: 420,
          }}
          role="menu"
          data-testid="workspace-popover"
          class="z-50 w-72 overflow-hidden rounded-[6px] border border-border-strong bg-surface shadow-lg"
        >
          <div class="border-b border-border px-3 py-2.5">
            <div class="text-[12px] font-semibold text-ink">{workspaceName}</div>
            <div
              class="num mt-0.5 truncate text-[10.5px] text-ink-muted"
              title={ledger.summary?.workspacePath}
            >
              {ledger.summary?.workspacePath ?? 'Loading workspace...'}
            </div>
            <div class="num mt-1 flex items-center justify-between text-[10.5px] text-ink-muted">
              <span>{ledger.summary?.txCount ?? 0} transactions</span>
              <span>v{ledger.summary?.snapshotVersion ?? 0}</span>
            </div>
          </div>

          <div class="p-1.5 text-[12px]">
            {#if ledger.api.switchWorkspace}
              <button
                type="button"
                role="menuitem"
                disabled={!ledger.canSwitchWorkspace}
                onclick={() => {
                  workspaceMenuOpen = false;
                  void ledger.switchWorkspace();
                }}
                class="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-ink hover:bg-surface-hover disabled:opacity-40"
              >
                <Icon name="folder" size={13} class="text-ink-muted" />
                Switch workspace…
              </button>
            {/if}
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                workspaceMenuOpen = false;
                void ledger.reload();
              }}
              class="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon name="refresh" size={13} class="text-ink-muted" />
                <span>Reload workspace</span>
              </span>
              <span
                class="num text-[10.5px] {hasDiagnosticsIssue ? 'text-warning' : 'text-ink-muted'}"
              >
                {hasDiagnosticsIssue ? 'Check issues' : 'Clean'}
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
              class="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-ink hover:bg-surface-hover disabled:opacity-40"
            >
              <span class="flex items-center gap-2">
                <Icon name="scale" size={13} class="text-ink-muted" />
                <span>New balance assertion</span>
              </span>
              <span class="num text-[10.5px] text-ink-muted">{mod}B</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.toggleTheme();
              }}
              class="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon
                  name={ledger.theme === 'dark' ? 'sun' : 'moon'}
                  size={13}
                  class="text-ink-muted"
                />
                <span>Switch to {ledger.theme === 'dark' ? 'Light' : 'Dark'} theme</span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              aria-label="Keyboard shortcuts"
              onclick={() => {
                workspaceMenuOpen = false;
                ledger.openShortcutsHelp();
              }}
              class="flex w-full items-center justify-between rounded-[4px] px-2.5 py-1.5 text-ink hover:bg-surface-hover"
            >
              <span class="flex items-center gap-2">
                <Icon name="keyboard" size={13} class="text-ink-muted" />
                <span>Keyboard shortcuts</span>
              </span>
              <span class="num text-[10.5px] text-ink-muted">?</span>
            </button>
          </div>

          {#if ledger.api.mode === 'demo'}
            <div class="border-t border-border px-3 py-2">
              <label class="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span>Demo state</span>
                <select
                  aria-label="Demo workspace health state"
                  value={ledger.demoHealthMode}
                  onchange={(e) =>
                    ledger.switchDemoHealthMode(e.currentTarget.value as DemoHealthMode)}
                  class="rounded-[3px] border border-border bg-canvas px-1.5 py-0.5 text-[11px] text-ink focus:border-border-strong focus:outline-none"
                >
                  <option value="healthy">Healthy</option>
                  <option value="sync-conflict">Sync Conflict</option>
                  <option value="lkg-invalid">Invalid (LKG)</option>
                </select>
              </label>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <span class="select-none text-border-strong">/</span>

    <!-- Primary Horizontal Navigation -->
    <nav class="flex h-11 items-center gap-1" aria-label="Primary">
      {#each NAV_ITEMS as item (item.id)}
        {@const active = ledger.activePage === item.id}
        <button
          type="button"
          data-testid={`nav-${item.id}`}
          aria-current={active ? 'page' : undefined}
          onclick={() => void ledger.navigate(item.id)}
          title="{item.label} ({item.shortcutHint})"
          class="relative flex h-11 items-center px-2.5 text-[12.5px] transition-colors {active
            ? 'font-semibold text-ink'
            : 'font-medium text-ink-muted hover:text-ink'}"
        >
          <span>{item.label}</span>
          {#if active}
            <span class="absolute bottom-0 left-2.5 right-2.5 h-[2px] bg-ink"></span>
          {/if}
        </button>
      {/each}
    </nav>
  </div>

  <!-- Right Utility & Primary Action Cluster -->
  <div class="flex shrink-0 items-center gap-1.5">
    <!-- Exceptional-only Diagnostics / LKG / Conflict / Refresh Error Trigger -->
    <DiagnosticsBanner />

    <!-- Undo / Redo (quiet, unobtrusive) -->
    {#if ledger.summary?.canUndo || ledger.summary?.canRedo}
      <div
        class="flex h-7 items-center overflow-hidden rounded-[4px] border border-border bg-surface"
      >
        <button
          type="button"
          disabled={!ledger.summary?.canUndo || ledger.isMutationsLocked}
          onclick={() => void ledger.undo()}
          class="inline-flex h-full items-center px-2 text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-35"
          title={ledger.summary?.undoLabel
            ? `Undo: ${ledger.summary.undoLabel} (${mod}Z)`
            : `Undo (${mod}Z)`}
          aria-label="Undo"
        >
          <Icon name="undo" size={12.5} />
        </button>
        <button
          type="button"
          disabled={!ledger.summary?.canRedo || ledger.isMutationsLocked}
          onclick={() => void ledger.redo()}
          class="inline-flex h-full items-center border-l border-border px-2 text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-35"
          title={ledger.summary?.redoLabel
            ? `Redo: ${ledger.summary.redoLabel} (⇧${mod}Z)`
            : `Redo (⇧${mod}Z)`}
          aria-label="Redo"
        >
          <Icon name="redo" size={12.5} />
        </button>
      </div>
    {/if}

    <!-- Command Palette -->
    <button
      type="button"
      onclick={() => ledger.openCommandPalette()}
      data-testid="command-palette-trigger"
      class="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-border bg-surface px-2.5 text-[11.5px] text-ink-secondary transition-colors hover:border-border-strong hover:text-ink"
      title="Command Palette ({mod}K)"
    >
      <Icon name="search" size={12} />
      <span class="hidden sm:inline">Command</span>
    </button>

    <!-- Primary CTA: New Transaction -->
    <button
      type="button"
      disabled={ledger.isMutationsLocked}
      onclick={() =>
        ledger.openNewTransaction(
          ledger.activePage === 'transactions' ||
            (ledger.activePage === 'accounts' && ledger.filter.accountPrefix !== null)
            ? ledger.getSelectedRowDate()
            : null,
          ledger.filter.accountPrefix,
        )}
      data-testid="new-transaction-btn"
      class="inline-flex h-7 items-center gap-1.5 rounded-[4px] bg-ink px-2.5 text-[11.5px] font-semibold text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
      title="New Transaction ({mod}N)"
    >
      <Icon name="plus" size={12.5} />
      <span>New</span>
    </button>
  </div>
</header>
