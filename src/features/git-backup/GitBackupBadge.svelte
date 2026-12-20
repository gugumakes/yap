<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { ledger } from '../../state/ledger.svelte';

  const status = $derived(ledger.gitBackup);
  const visible = $derived(Boolean(status && status.phase !== 'disabled'));

  const tone = $derived.by<'error' | 'warning' | 'syncing' | 'healthy'>(() => {
    const phase = status?.phase;
    if (phase === 'diverged-conflict') return 'error';
    if (
      phase === 'diverged-mergeable' ||
      phase === 'auth-required' ||
      phase === 'sync-error' ||
      phase === 'needs-identity' ||
      phase === 'git-missing' ||
      phase === 'not-initialized'
    ) {
      return 'warning';
    }
    if (phase === 'syncing' || ledger.gitBackupBusy) return 'syncing';
    return 'healthy';
  });

  const label = $derived.by(() => {
    if (!status) return 'Git';
    switch (status.phase) {
      case 'diverged-conflict':
        return t('Git Conflict · Locked');
      case 'diverged-mergeable':
        return t('Git Diverged · Mergeable');
      case 'syncing':
        return t('Git Syncing…');
      case 'auth-required':
      case 'sync-error':
      case 'needs-identity':
      case 'git-missing':
      case 'not-initialized':
        return t('Git Attention');
      case 'local-only':
        return status.hasUncommittedChanges ? t('Git Local · Pending') : t('Git Local');
      case 'needs-upstream':
        return t('Git Local · No Upstream');
      case 'idle': {
        const counts = [
          status.ahead > 0 ? `↑${status.ahead}` : '',
          status.behind > 0 ? `↓${status.behind}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        if (status.hasUncommittedChanges) {
          return counts ? t('Git Pending · {0}', counts) : t('Git Pending');
        }
        if (counts) return t('Git {0}', counts);
        return t('Git Synced');
      }
      default:
        return 'Git';
    }
  });
</script>

{#if visible && status}
  <button
    type="button"
    onclick={() => ledger.openGitBackupModal()}
    data-testid="git-backup-badge"
    class="inline-flex h-7 items-center gap-1.5 rounded-[1.5px] border border-dashed px-2 text-caption font-bold uppercase tracking-[0.06em] {tone ===
    'error'
      ? 'border-negative/60 bg-negative-soft text-negative hover:border-negative'
      : tone === 'warning'
        ? 'border-warning/60 bg-warning-soft text-warning hover:border-warning'
        : tone === 'syncing'
          ? 'border-border-strong bg-surface-subtle text-ink-secondary'
          : 'border-border-strong bg-slip text-ink-secondary hover:text-ink'}"
    title={status.mutationsLocked
      ? t('Ledger edits are locked until Git divergence is resolved. Click to resolve.')
      : (status.lastError ?? t('Git Backup & Sync status. Click to configure or sync.'))}
  >
    {#if status.phase === 'diverged-conflict'}
      <Icon name="lock" size={11} />
    {:else if status.phase === 'diverged-mergeable'}
      <Icon name="git-merge" size={11} />
    {:else if tone === 'warning'}
      <Icon name="alert-triangle" size={11} />
    {:else if tone === 'syncing'}
      <Icon name="refresh" size={11} class="animate-spin" />
    {:else}
      <span
        class="h-[5px] w-[5px] rounded-[1px] {status.hasUncommittedChanges ||
        status.ahead > 0 ||
        status.behind > 0
          ? 'bg-warning'
          : 'bg-positive'}"
      ></span>
      <Icon name="git-branch" size={11} />
    {/if}
    <span class="num whitespace-nowrap">{label}</span>
  </button>
{/if}
