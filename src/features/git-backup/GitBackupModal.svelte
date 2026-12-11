<script lang="ts">
  import type { GitConflictKind } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import { ledger } from '../../state/ledger.svelte';

  const DEBOUNCE_PRESETS: readonly { label: string; value: number }[] = [
    { label: 'Off', value: 0 },
    { label: '15s', value: 15 },
    { label: '30s', value: 30 },
    { label: '60s', value: 60 },
  ];

  const INTERVAL_PRESETS: readonly { label: string; value: number }[] = [
    { label: 'Off', value: 0 },
    { label: '5m', value: 5 },
    { label: '10m', value: 10 },
    { label: '30m', value: 30 },
  ];

  const status = $derived(ledger.gitBackup);
  const busy = $derived(ledger.gitBackupBusy);

  let enabledDraft = $state<boolean>(ledger.gitBackup?.settings.enabled ?? false);
  let debounceDraft = $state<number>(ledger.gitBackup?.settings.autoCommitDebounceSeconds ?? 30);
  let intervalDraft = $state<number>(ledger.gitBackup?.settings.autoSyncIntervalMinutes ?? 10);
  let settingsDirty = $state<boolean>(false);
  let allowNestedConfirm = $state<boolean>(false);
  let copiedHint = $state<string | null>(null);

  $effect(() => {
    const s = ledger.gitBackup?.settings;
    if (s && !settingsDirty) {
      enabledDraft = s.enabled;
      debounceDraft = s.autoCommitDebounceSeconds;
      intervalDraft = s.autoSyncIntervalMinutes;
    }
  });

  const debounceError = $derived.by(() => {
    if (!Number.isInteger(debounceDraft) || debounceDraft < 0) {
      return 'Enter 0 (Off) or an integer between 5 and 3600 seconds.';
    }
    if (debounceDraft !== 0 && (debounceDraft < 5 || debounceDraft > 3600)) {
      return 'Auto-commit debounce must be 0 (Off) or 5–3600 seconds.';
    }
    return null;
  });

  const intervalError = $derived.by(() => {
    if (!Number.isInteger(intervalDraft) || intervalDraft < 0) {
      return 'Enter 0 (Off) or an integer between 1 and 1440 minutes.';
    }
    if (intervalDraft !== 0 && (intervalDraft < 1 || intervalDraft > 1440)) {
      return 'Auto-sync interval must be 0 (Off) or 1–1440 minutes.';
    }
    return null;
  });

  const canSaveSettings = $derived(!busy && debounceError === null && intervalError === null);

  function conflictKindTitle(kind: GitConflictKind | null): string {
    switch (kind) {
      case 'ledger-validation':
        return 'YAP Ledger Validation Conflict (e.g., Duplicate EntityId)';
      case 'in-progress-merge':
        return 'External Git Merge / Rebase In Progress';
      case 'unsupported-git':
        return 'Git 2.38+ Required for Automatic Merge Verification';
      case 'git-conflict':
      default:
        return 'Conflicting Edits Require Manual Resolution or Choosing One Side';
    }
  }

  function formatTimestamp(iso: string | null): string {
    if (!iso) return 'Never';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString();
  }

  const SAFE_UNQUOTED_GIT_TOKEN = /^[A-Za-z0-9._/@-]+$/;

  function isWindowsPlatform(): boolean {
    if (typeof navigator === 'undefined') return false;
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
    return /\b(?:windows|win32|win64)\b/i.test(ua);
  }

  function formatShellArg(value: string): string | null {
    if (!value || value.startsWith('-')) return null;
    if (SAFE_UNQUOTED_GIT_TOKEN.test(value)) {
      return value;
    }
    if (isWindowsPlatform()) {
      return null;
    }
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  function isDetachedHeadLabel(branch: string | null): boolean {
    if (!branch) return false;
    return branch === 'HEAD' || /^HEAD\s*\(/.test(branch);
  }

  function buildUpstreamHint(
    remoteName: string,
    branch: string | null,
  ): { detachedNotice: string | null; command: string | null } {
    const formattedRemote = formatShellArg(remoteName);
    if (!formattedRemote) {
      return {
        detachedNotice:
          'Remote name contains special characters or starts with "-"; configure upstream directly in your terminal.',
        command: null,
      };
    }
    if (isDetachedHeadLabel(branch)) {
      return {
        detachedNotice: 'Detached HEAD — switch to or create a branch before setting upstream:',
        command: `git switch -c main && git push -u ${formattedRemote} main`,
      };
    }
    const targetBranch = branch && branch.trim().length > 0 ? branch : 'main';
    const formattedBranch = formatShellArg(targetBranch);
    if (!formattedBranch) {
      return {
        detachedNotice:
          'Branch name contains special characters or starts with "-"; configure upstream directly in your terminal.',
        command: null,
      };
    }
    return {
      detachedNotice: null,
      command: `git push -u ${formattedRemote} ${formattedBranch}`,
    };
  }

  async function copyCommandHint(key: string, cmd: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(cmd);
      copiedHint = key;
      setTimeout(() => {
        if (copiedHint === key) copiedHint = null;
      }, 1800);
    } catch {
      // Clipboard unavailable in headless/restricted environment
    }
  }

  async function handleSaveSettings(): Promise<void> {
    if (!canSaveSettings) return;
    const updated = await ledger.updateGitBackupSettings({
      enabled: enabledDraft,
      autoCommitDebounceSeconds: debounceDraft,
      autoSyncIntervalMinutes: intervalDraft,
    });
    if (updated) {
      settingsDirty = false;
    }
  }

  async function handleInitGit(): Promise<void> {
    const res = await ledger.initGitBackup(allowNestedConfirm);
    if (res) {
      settingsDirty = false;
      allowNestedConfirm = false;
    }
  }

  async function handleRecheck(): Promise<void> {
    await ledger.reload();
  }
</script>

<ModalShell
  ariaLabel="Git Backup & Sync"
  testId="git-backup-modal"
  maxWidthClass="max-w-2xl"
  zIndexClass="z-[62]"
  backdropClass="items-center justify-center p-4"
  dialogClass="flex max-h-[88vh] flex-col rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-2xl outline-none"
  closeOnEscape={true}
  focusDialogOnMount={true}
  onClose={() => ledger.closeGitBackupModal(true)}
>
  <!-- Header -->
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-5 py-3"
  >
    <div class="flex items-center gap-2">
      <Icon name="git-branch" size={15} class="text-accent" />
      <h2 class="ink-display text-[15px] text-ink">Git Backup &amp; Sync</h2>
      {#if status}
        <span
          data-testid="git-phase-pill"
          class="num rounded-[1.5px] border border-dashed px-1.5 py-[1px] text-[9.5px] font-bold uppercase tracking-[0.06em] {status.phase ===
          'diverged-conflict'
            ? 'border-negative/60 bg-negative-soft text-negative'
            : status.phase === 'diverged-mergeable' ||
                status.phase === 'auth-required' ||
                status.phase === 'sync-error' ||
                status.phase === 'needs-identity' ||
                status.phase === 'git-missing'
              ? 'border-warning/60 bg-warning-soft text-warning'
              : status.phase === 'disabled'
                ? 'border-border bg-surface-subtle text-ink-muted'
                : 'border-positive/50 bg-positive-soft text-positive'}"
        >
          {status.phase}
        </span>
      {/if}
    </div>

    <div class="flex items-center gap-1.5">
      <button
        type="button"
        disabled={busy}
        onclick={() => void ledger.refreshGitBackupStatus()}
        data-testid="git-refresh-btn"
        class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-1 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
      >
        <Icon name="refresh" size={11.5} class={busy ? 'animate-spin' : ''} />
        <span>Refresh</span>
      </button>
      <button
        type="button"
        onclick={() => ledger.closeGitBackupModal(true)}
        class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
        aria-label="Close Git Backup & Sync"
      >
        <Icon name="x" size={15} />
      </button>
    </div>
  </div>

  <!-- Body -->
  <div class="flex-1 space-y-4 overflow-y-auto bg-slip px-5 py-4 text-[12px]">
    {#if ledger.gitBackupError}
      <div
        data-testid="git-error-alert"
        class="flex items-start gap-2 rounded-[2px] border border-negative/55 bg-negative-soft px-3 py-2 text-negative"
      >
        <Icon name="alert-octagon" size={14} class="mt-0.5 shrink-0" />
        <span class="break-words font-bold">{ledger.gitBackupError}</span>
      </div>
    {/if}

    {#if status?.lastError && !status.mutationsLocked}
      <div
        data-testid="git-last-error-banner"
        class="flex items-start gap-2 rounded-[2px] border border-warning/55 bg-warning-soft px-3 py-2 text-warning"
      >
        <Icon name="alert-triangle" size={14} class="mt-0.5 shrink-0" />
        <div class="min-w-0 flex-1">
          <div class="font-bold">
            {status.phase === 'auth-required'
              ? 'Git Authentication Required (Local Editing Remains Unlocked)'
              : 'Sync Notice (Local Editing Remains Unlocked)'}
          </div>
          <div class="num mt-0.5 break-words text-[11px] opacity-90">{status.lastError}</div>
        </div>
      </div>
    {/if}

    <!-- 1. Divergence / Conflict Lock Banner -->
    {#if status && status.mutationsLocked}
      {@const div = status.divergence}
      {#if status.phase === 'diverged-mergeable'}
        <section
          data-testid="git-lock-banner"
          class="space-y-3 rounded-[2px] border border-warning/65 border-t-2 border-t-warning bg-warning-soft/45 p-3.5"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="flex items-start gap-2 text-warning">
              <Icon name="git-merge" size={16} class="mt-0.5 shrink-0" />
              <div>
                <div class="text-[12.5px] font-bold text-ink">
                  Diverged History · Editing Is Locked Until Resolved
                </div>
                <p class="mt-0.5 text-[11.5px] text-ink-secondary">
                  Clean merge verified by Git &amp; YAP ledger checks — no file conflicts or
                  duplicate EntityIds were found.
                </p>
              </div>
            </div>
            <span
              class="num shrink-0 rounded-[1.5px] border border-positive/55 bg-positive-soft px-2 py-0.5 text-[10px] font-bold uppercase text-positive"
            >
              Mergeable
            </span>
          </div>

          {#if div && (div.localCommits.length > 0 || div.remoteCommits.length > 0)}
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div class="rounded-[1.5px] border border-border bg-paper p-2">
                <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-ink-muted">
                  Local Ahead ({div.localAhead})
                </div>
                <ul class="num mt-1 space-y-0.5 text-[10.5px] text-ink-secondary">
                  {#each div.localCommits as c (c)}
                    <li class="truncate" title={c}>{c}</li>
                  {/each}
                </ul>
              </div>
              <div class="rounded-[1.5px] border border-border bg-paper p-2">
                <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-ink-muted">
                  Remote Incoming ({div.remoteBehind})
                </div>
                <ul class="num mt-1 space-y-0.5 text-[10.5px] text-ink-secondary">
                  {#each div.remoteCommits as c (c)}
                    <li class="truncate" title={c}>{c}</li>
                  {/each}
                </ul>
              </div>
            </div>
          {/if}

          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onclick={() => void ledger.resolveGitConflict('merge')}
              data-testid="git-resolve-merge-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
            >
              <Icon name="git-merge" size={12.5} />
              <span>One-Click Merge &amp; Push</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onclick={() => void ledger.resolveGitConflict('keep-local')}
              data-testid="git-resolve-keep-local-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border-strong bg-slip px-2.5 py-1.5 text-[11.5px] font-bold text-ink hover:bg-surface-hover disabled:opacity-40"
            >
              <span>Keep Local</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onclick={() => void ledger.resolveGitConflict('use-remote')}
              data-testid="git-resolve-use-remote-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border-strong bg-slip px-2.5 py-1.5 text-[11.5px] font-bold text-ink hover:bg-surface-hover disabled:opacity-40"
            >
              <span>Use Remote</span>
            </button>

            <button
              type="button"
              onclick={() => void ledger.openWorkspaceInTerminal()}
              data-testid="git-open-terminal-btn"
              class="inline-flex items-center gap-1 rounded-[2px] border border-border bg-paper px-2.5 py-1.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
            >
              <Icon name="terminal" size={12} />
              <span>Open Terminal</span>
            </button>

            <button
              type="button"
              onclick={() => void ledger.openWorkspaceInFolder()}
              data-testid="git-open-folder-btn"
              class="inline-flex items-center gap-1 rounded-[2px] border border-border bg-paper px-2.5 py-1.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
            >
              <Icon name="folder" size={12} />
              <span>Open Folder</span>
            </button>
          </div>

          <p class="num text-[10.5px] text-ink-muted">
            Lossless guarantee: YAP creates a local <code>yap-backup/*</code> branch before merging
            or switching sides, and never uses <code>git push --force</code>.
          </p>
        </section>
      {:else}
        <section
          data-testid="git-lock-banner"
          class="space-y-3 rounded-[2px] border border-negative/65 border-t-2 border-t-negative bg-negative-soft/45 p-3.5"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="flex items-start gap-2 text-negative">
              <Icon name="lock" size={16} class="mt-0.5 shrink-0" />
              <div>
                <div class="text-[12.5px] font-bold text-ink">
                  Git Conflict · Editing Is Locked Until Resolved
                </div>
                <p class="mt-0.5 text-[11.5px] text-ink-secondary">
                  {conflictKindTitle(div?.conflictKind ?? null)}
                </p>
              </div>
            </div>
            <span
              class="num shrink-0 rounded-[1.5px] border border-negative/55 bg-negative-soft px-2 py-0.5 text-[10px] font-bold uppercase text-negative"
            >
              Manual / Choose Side
            </span>
          </div>

          {#if div && div.conflictedFiles.length > 0}
            <div
              data-testid="git-conflicted-files"
              class="rounded-[1.5px] border border-negative/40 bg-paper p-2.5"
            >
              <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-negative">
                Conflicted Files ({div.conflictedFiles.length})
              </div>
              <ul class="num mt-1 space-y-0.5 text-[11px] text-ink">
                {#each div.conflictedFiles as file (file)}
                  <li class="truncate" title={file}>{file}</li>
                {/each}
              </ul>
            </div>
          {/if}

          {#if div && div.validationErrors.length > 0}
            <div
              data-testid="git-validation-errors"
              class="rounded-[1.5px] border border-negative/40 bg-paper p-2.5"
            >
              <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-negative">
                YAP Ledger Validation Failures ({div.validationErrors.length})
              </div>
              <ul class="num mt-1 space-y-0.5 text-[11px] text-ink">
                {#each div.validationErrors as err (err)}
                  <li class="break-words">{err}</li>
                {/each}
              </ul>
            </div>
          {/if}

          {#if div && (div.localCommits.length > 0 || div.remoteCommits.length > 0)}
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div class="rounded-[1.5px] border border-border bg-paper p-2">
                <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-ink-muted">
                  Local Ahead ({div.localAhead})
                </div>
                <ul class="num mt-1 space-y-0.5 text-[10.5px] text-ink-secondary">
                  {#each div.localCommits as c (c)}
                    <li class="truncate" title={c}>{c}</li>
                  {/each}
                </ul>
              </div>
              <div class="rounded-[1.5px] border border-border bg-paper p-2">
                <div class="num text-[10px] font-bold uppercase tracking-[0.05em] text-ink-muted">
                  Remote Incoming ({div.remoteBehind})
                </div>
                <ul class="num mt-1 space-y-0.5 text-[10.5px] text-ink-secondary">
                  {#each div.remoteCommits as c (c)}
                    <li class="truncate" title={c}>{c}</li>
                  {/each}
                </ul>
              </div>
            </div>
          {/if}

          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onclick={() => void ledger.openWorkspaceInTerminal()}
              data-testid="git-open-terminal-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90"
            >
              <Icon name="terminal" size={12.5} />
              <span>Open Terminal</span>
            </button>

            <button
              type="button"
              onclick={() => void ledger.openWorkspaceInFolder()}
              data-testid="git-open-folder-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border-strong bg-slip px-2.5 py-1.5 text-[11.5px] font-bold text-ink hover:bg-surface-hover"
            >
              <Icon name="folder" size={12.5} />
              <span>Open Folder</span>
            </button>

            <button
              type="button"
              disabled={busy || ledger.busy}
              onclick={() => void handleRecheck()}
              data-testid="git-recheck-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border-strong bg-slip px-2.5 py-1.5 text-[11.5px] font-bold text-ink hover:bg-surface-hover disabled:opacity-40"
            >
              <Icon name="refresh" size={12} />
              <span>Re-check Status</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onclick={() => void ledger.resolveGitConflict('keep-local')}
              data-testid="git-resolve-keep-local-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border bg-paper px-2.5 py-1.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
            >
              <span>Keep Local</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onclick={() => void ledger.resolveGitConflict('use-remote')}
              data-testid="git-resolve-use-remote-btn"
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-border bg-paper px-2.5 py-1.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
            >
              <span>Use Remote</span>
            </button>
          </div>

          <p class="num text-[10.5px] text-ink-muted">
            Automatic merge is unavailable for conflicts. Resolve in your preferred Git client or
            terminal and click <strong>Re-check Status</strong>, or choose one side (a
            <code>yap-backup/*</code> branch is archived first).
          </p>
        </section>
      {/if}
    {/if}

    <!-- 2. Read-Only Setup & Environment Checklist -->
    <section class="rounded-[2px] border border-dashed border-border-strong bg-paper p-3.5">
      <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-[10.5px] font-bold uppercase tracking-[0.08em] text-ink-muted">
          Environment &amp; Repository Checklist (Read-Only)
        </h3>
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            onclick={() => void ledger.openWorkspaceInTerminal()}
            data-testid="git-checklist-terminal-btn"
            class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-1 text-[10.5px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
          >
            <Icon name="terminal" size={11} />
            <span>Open in Terminal</span>
          </button>
          <button
            type="button"
            onclick={() => void ledger.openWorkspaceInFolder()}
            data-testid="git-checklist-folder-btn"
            class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-1 text-[10.5px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
          >
            <Icon name="folder" size={11} />
            <span>Open Folder</span>
          </button>
        </div>
      </div>

      <div class="divide-y divide-dashed divide-border text-[11.5px]">
        <!-- Row 1: Git CLI -->
        <div class="flex items-center justify-between gap-3 py-2">
          <div class="flex items-center gap-2">
            <Icon
              name={status?.gitAvailable ? 'check-circle' : 'alert-triangle'}
              size={13.5}
              class={status?.gitAvailable ? 'text-positive' : 'text-warning'}
            />
            <span class="font-bold text-ink">System Git CLI</span>
          </div>
          <span class="num text-ink-secondary">
            {status?.gitAvailable
              ? (status.gitVersion ?? 'Available')
              : 'Not found on PATH — install Git externally'}
          </span>
        </div>

        <!-- Row 2: Repository Initialization -->
        <div class="py-2">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <Icon
                name={status?.repoInitialized ? 'check-circle' : 'alert-triangle'}
                size={13.5}
                class={status?.repoInitialized ? 'text-positive' : 'text-ink-muted'}
              />
              <span class="font-bold text-ink">Workspace Repository</span>
            </div>

            {#if status?.repoInitialized}
              <span class="num text-ink-secondary">
                Initialized{status.branch ? ` · ${status.branch}` : ''}
                {status.hasUncommittedChanges ? ' · Uncommitted edits' : ' · Clean'}
              </span>
            {:else if status?.gitAvailable}
              <button
                type="button"
                disabled={busy || (status.nestedInParentRepo && !allowNestedConfirm)}
                onclick={() => void handleInitGit()}
                data-testid="git-init-btn"
                class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-2.5 py-1 text-[11px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
              >
                <Icon name="git-branch" size={11.5} />
                <span>Initialize Git Backup</span>
              </button>
            {:else}
              <span class="num text-ink-muted">Requires Git CLI</span>
            {/if}
          </div>

          {#if status && !status.repoInitialized && status.nestedInParentRepo}
            <div
              data-testid="git-nested-repo-warning"
              class="mt-2 rounded-[1.5px] border border-warning/55 bg-warning-soft px-2.5 py-2 text-[11px] text-warning"
            >
              <div class="font-bold">
                Nested inside parent Git repository:
                <span class="num">{status.parentRepoRoot ?? 'parent folder'}</span>
              </div>
              <label class="mt-1.5 flex cursor-pointer items-center gap-2 text-ink">
                <input
                  type="checkbox"
                  bind:checked={allowNestedConfirm}
                  data-testid="git-allow-nested-checkbox"
                />
                <span>
                  Create a standalone nested <code>.git</code> repository inside this workspace
                </span>
              </label>
            </div>
          {/if}
        </div>

        <!-- Row 3: Identity -->
        <div class="py-2">
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <Icon
                name={status?.identityConfigured ? 'check-circle' : 'alert-triangle'}
                size={13.5}
                class={status?.identityConfigured ? 'text-positive' : 'text-warning'}
              />
              <span class="font-bold text-ink">Commit Identity</span>
            </div>
            <span class="num truncate text-ink-secondary">
              {#if status?.identityConfigured}
                {status.userName} &lt;{status.userEmail}&gt;
              {:else}
                Not configured (set via Git CLI)
              {/if}
            </span>
          </div>

          {#if status?.repoInitialized && !status.identityConfigured}
            {@const idCmd =
              'git config user.name "Your Name" && git config user.email "you@example.com"'}
            <div
              class="mt-1.5 flex items-center justify-between gap-2 rounded-[1.5px] border border-border bg-slip px-2 py-1"
            >
              <code class="num truncate text-[10.5px] text-ink-secondary">{idCmd}</code>
              <button
                type="button"
                onclick={() => void copyCommandHint('identity', idCmd)}
                class="inline-flex shrink-0 items-center gap-1 rounded-[1.5px] border border-border px-1.5 py-0.5 text-[10px] font-bold text-ink-secondary hover:text-ink"
              >
                <Icon name="copy" size={10.5} />
                <span>{copiedHint === 'identity' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          {/if}
        </div>

        <!-- Row 4: Remote & Upstream -->
        <div class="py-2">
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <Icon
                name={status?.remoteName && status.upstreamRef ? 'check-circle' : 'git-branch'}
                size={13.5}
                class={status?.remoteName && status.upstreamRef
                  ? 'text-positive'
                  : 'text-ink-muted'}
              />
              <span class="font-bold text-ink">Remote &amp; Upstream</span>
            </div>
            <span class="num truncate text-ink-secondary" title={status?.remoteUrl ?? undefined}>
              {#if !status?.remoteName}
                Local-only commit mode (no remote)
              {:else if !status.upstreamRef}
                {status.remoteName} · Upstream tracking not set
              {:else}
                {status.upstreamRef}
                {#if status.ahead > 0 || status.behind > 0}
                  (↑{status.ahead} ↓{status.behind})
                {/if}
              {/if}
            </span>
          </div>

          {#if status?.repoInitialized && status.remoteName && !status.upstreamRef}
            {@const hint = buildUpstreamHint(status.remoteName, status.branch)}
            {#if hint.detachedNotice}
              <div
                data-testid="git-detached-head-hint"
                class="mt-1.5 text-[10.5px] font-bold text-warning"
              >
                {hint.detachedNotice}
              </div>
            {/if}
            {#if hint.command}
              {@const upCmd = hint.command}
              <div
                class="mt-1.5 flex items-center justify-between gap-2 rounded-[1.5px] border border-border bg-slip px-2 py-1"
              >
                <code
                  data-testid="git-upstream-hint-cmd"
                  class="num truncate text-[10.5px] text-ink-secondary"
                >
                  {upCmd}
                </code>
                <button
                  type="button"
                  onclick={() => void copyCommandHint('upstream', upCmd)}
                  class="inline-flex shrink-0 items-center gap-1 rounded-[1.5px] border border-border px-1.5 py-0.5 text-[10px] font-bold text-ink-secondary hover:text-ink"
                >
                  <Icon name="copy" size={10.5} />
                  <span>{copiedHint === 'upstream' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            {/if}
          {/if}
        </div>
      </div>
    </section>

    <!-- 3. Adjustable Backup & Sync Settings -->
    <section class="rounded-[2px] border border-dashed border-border-strong bg-paper p-3.5">
      <div class="mb-3 flex items-center justify-between">
        <h3 class="text-[10.5px] font-bold uppercase tracking-[0.08em] text-ink-muted">
          Backup &amp; Sync Timers
        </h3>
        <span class="num text-[10px] text-ink-muted">.ledger-state/git-backup.json</span>
      </div>

      <div class="space-y-3.5">
        <label class="flex cursor-pointer items-center justify-between gap-3">
          <div>
            <div class="font-bold text-ink">Enable Git Backup &amp; Sync</div>
            <div class="text-[11px] text-ink-muted">
              Run non-interactive background commits and periodic remote sync for this workspace.
            </div>
          </div>
          <input
            type="checkbox"
            bind:checked={enabledDraft}
            onchange={() => (settingsDirty = true)}
            data-testid="git-enabled-toggle"
            class="h-4 w-4 accent-ink"
          />
        </label>

        <div
          class="grid grid-cols-1 gap-3 border-t border-dashed border-border pt-3 sm:grid-cols-2"
        >
          <!-- Auto-commit debounce -->
          <div>
            <label for="git-debounce-seconds" class="block text-[11.5px] font-bold text-ink">
              Auto-commit debounce (seconds)
            </label>
            <div class="mt-0.5 text-[10.5px] text-ink-muted">
              Wait after ledger edits before committing (0 = Off, or 5–3600s).
            </div>
            <div class="mt-1.5 flex items-center gap-1.5">
              {#each DEBOUNCE_PRESETS as preset (preset.value)}
                <button
                  type="button"
                  onclick={() => {
                    debounceDraft = preset.value;
                    settingsDirty = true;
                  }}
                  data-testid={`git-debounce-preset-${preset.value}`}
                  class="num rounded-[1.5px] border px-2 py-0.5 text-[10.5px] font-bold {debounceDraft ===
                  preset.value
                    ? 'border-ink bg-ink text-slip'
                    : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
                >
                  {preset.label}
                </button>
              {/each}
              <input
                id="git-debounce-seconds"
                type="number"
                min="0"
                max="3600"
                value={debounceDraft}
                oninput={(e) => {
                  debounceDraft = Number(e.currentTarget.value);
                  settingsDirty = true;
                }}
                data-testid="git-debounce-input"
                class="num w-20 rounded-[1.5px] border border-border-strong bg-slip px-2 py-0.5 text-right text-[11.5px] text-ink focus:border-accent focus:outline-none"
              />
            </div>
            {#if debounceError}
              <div class="mt-1 text-[10.5px] font-bold text-negative">{debounceError}</div>
            {/if}
          </div>

          <!-- Auto-sync interval -->
          <div>
            <label for="git-sync-minutes" class="block text-[11.5px] font-bold text-ink">
              Auto-sync interval (minutes)
            </label>
            <div class="mt-0.5 text-[10.5px] text-ink-muted">
              Periodic fetch/push check when remote is configured (0 = Off, or 1–1440m).
            </div>
            <div class="mt-1.5 flex items-center gap-1.5">
              {#each INTERVAL_PRESETS as preset (preset.value)}
                <button
                  type="button"
                  onclick={() => {
                    intervalDraft = preset.value;
                    settingsDirty = true;
                  }}
                  data-testid={`git-interval-preset-${preset.value}`}
                  class="num rounded-[1.5px] border px-2 py-0.5 text-[10.5px] font-bold {intervalDraft ===
                  preset.value
                    ? 'border-ink bg-ink text-slip'
                    : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
                >
                  {preset.label}
                </button>
              {/each}
              <input
                id="git-sync-minutes"
                type="number"
                min="0"
                max="1440"
                value={intervalDraft}
                oninput={(e) => {
                  intervalDraft = Number(e.currentTarget.value);
                  settingsDirty = true;
                }}
                data-testid="git-interval-input"
                class="num w-20 rounded-[1.5px] border border-border-strong bg-slip px-2 py-0.5 text-right text-[11.5px] text-ink focus:border-accent focus:outline-none"
              />
            </div>
            {#if intervalError}
              <div class="mt-1 text-[10.5px] font-bold text-negative">{intervalError}</div>
            {/if}
          </div>
        </div>
      </div>
    </section>
  </div>

  <!-- Footer -->
  <div
    class="flex flex-wrap items-center justify-between gap-3 border-t border-dashed border-border bg-paper px-5 py-3 text-[11px]"
  >
    <div class="num space-y-0.5 text-[10.5px] text-ink-muted">
      <div>
        Last commit: <span class="text-ink-secondary"
          >{formatTimestamp(status?.lastCommitAt ?? null)}</span
        >
        · Last sync:
        <span class="text-ink-secondary">{formatTimestamp(status?.lastSyncAt ?? null)}</span>
      </div>
      {#if status?.lastBackupBranch}
        <div>
          Archived branch: <code class="text-ink-secondary">{status.lastBackupBranch}</code>
        </div>
      {/if}
    </div>

    <div class="flex items-center gap-2">
      <button
        type="button"
        disabled={!canSaveSettings}
        onclick={() => void handleSaveSettings()}
        data-testid="git-save-settings-btn"
        class="inline-flex items-center gap-1.5 rounded-[2px] border border-border-strong bg-slip px-3 py-1.5 text-[11.5px] font-bold text-ink hover:bg-surface-hover disabled:opacity-40"
      >
        <span>Save Settings</span>
      </button>

      <button
        type="button"
        disabled={busy ||
          !status?.settings.enabled ||
          !status?.repoInitialized ||
          status?.mutationsLocked}
        onclick={() => void ledger.syncGitBackupNow()}
        data-testid="git-sync-now-btn"
        class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
      >
        <Icon name="refresh" size={12} class={busy ? 'animate-spin' : ''} />
        <span>Sync Now</span>
      </button>
    </div>
  </div>
</ModalShell>
