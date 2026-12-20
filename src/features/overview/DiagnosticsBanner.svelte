<script lang="ts">
  import { t, systemLabel } from '../../lib/i18n/index.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { portalFloating } from '../../lib/floating';
  import { ledger } from '../../state/ledger.svelte';

  let { alwaysShow = false }: { alwaysShow?: boolean } = $props();

  let open = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);

  const health = $derived(ledger.health);
  const hasSyncConflict = $derived((health?.syncConflictFiles.length ?? 0) > 0);
  const diagnosticsCount = $derived(health?.diagnostics.length ?? 0);
  const isInvalid = $derived(health !== null && !health.isValid);
  const hasRefreshError = $derived(Boolean(ledger.refreshError));
  const hasAlert = $derived(
    isInvalid || hasSyncConflict || diagnosticsCount > 0 || hasRefreshError,
  );

  const tone = $derived<'error' | 'warning' | 'healthy'>(
    isInvalid || diagnosticsCount > 0
      ? 'error'
      : hasSyncConflict || hasRefreshError
        ? 'warning'
        : 'healthy',
  );

  const compactLabel = $derived.by(() => {
    if (isInvalid) return t('LKG Locked');
    if (hasRefreshError) return t('Refresh Error');
    if (hasSyncConflict) return t('{0} Conflict', health!.syncConflictFiles.length);
    if (diagnosticsCount > 0) return t('{0} Diag', diagnosticsCount);
    return t('Healthy');
  });
</script>

{#if hasAlert || alwaysShow}
  <div class="relative inline-flex items-center">
    <button
      bind:this={triggerEl}
      type="button"
      onclick={() => (open = !open)}
      aria-expanded={open}
      data-testid="toolbar-diagnostics-trigger"
      class="inline-flex h-7 items-center gap-1.5 rounded-[1.5px] border border-dashed px-2 text-caption font-bold uppercase tracking-[0.06em] {tone ===
      'error'
        ? 'border-negative/60 bg-negative-soft text-negative hover:border-negative'
        : tone === 'warning'
          ? 'border-warning/60 bg-warning-soft text-warning hover:border-warning'
          : 'border-border-strong bg-slip text-ink-secondary hover:text-ink'}"
      title={isInvalid
        ? t('Workspace invalid (viewing LKG read-only snapshot). Click for details.')
        : hasSyncConflict
          ? t(
              'Sync conflict files excluded ({0}). Click for details.',
              health?.syncConflictFiles.length ?? 0,
            )
          : diagnosticsCount > 0
            ? t(
                diagnosticsCount === 1
                  ? '{0} ledger diagnostic. Click for details.'
                  : '{0} ledger diagnostics. Click for details.',
                diagnosticsCount,
              )
            : hasRefreshError
              ? t('Refresh error: {0}', ledger.refreshError)
              : t('Workspace healthy. Click to inspect or reload.')}
    >
      {#if isInvalid}
        <Icon name="lock" size={11} />
      {:else if tone === 'error'}
        <Icon name="alert-octagon" size={11} />
      {:else if tone === 'warning'}
        <Icon name="alert-triangle" size={11} />
      {:else}
        <span class="h-[5px] w-[5px] rounded-[1px] bg-positive"></span>
      {/if}
      <span class="num whitespace-nowrap">{compactLabel}</span>
      {#if hasAlert}
        <Icon name="chevron-down" size={10} class="opacity-70" />
      {/if}
    </button>

    {#if open}
      <div
        use:portalFloating={{
          reference: triggerEl,
          placement: 'bottom-end',
          offset: 6,
          maxHeight: 420,
          onDismiss: () => (open = false),
        }}
        data-testid="diagnostics-popover"
        role={hasAlert ? 'alert' : 'dialog'}
        class="z-50 w-[420px] max-w-[92vw] overflow-hidden rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-lg"
      >
        <div
          class="flex items-center justify-between border-b border-dashed border-border bg-paper px-3 py-2"
        >
          <div class="flex items-center gap-2">
            <span
              class="h-[5px] w-[5px] rounded-[1px] {tone === 'error'
                ? 'bg-negative'
                : tone === 'warning'
                  ? 'bg-warning'
                  : 'bg-positive'}"
            ></span>
            <span class="text-body font-bold text-ink">{t('Workspace Diagnostics')}</span>
            <span class="num text-caption text-ink-muted"
              >v{ledger.summary?.snapshotVersion ?? 0}</span
            >
          </div>

          <div class="flex items-center gap-1">
            <button
              type="button"
              onclick={() => void ledger.reload()}
              class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
            >
              <Icon name="refresh" size={11} />
              {t('Reload')}
            </button>
            <button
              type="button"
              onclick={() => (open = false)}
              class="rounded-[1.5px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink"
              aria-label={t('Close diagnostics')}
            >
              <Icon name="x" size={12.5} />
            </button>
          </div>
        </div>

        <div class="max-h-[340px] divide-y divide-border overflow-y-auto text-compact">
          {#if ledger.refreshError}
            <div
              class="flex items-start justify-between gap-2 bg-warning-soft px-3 py-2 text-warning"
            >
              <div class="flex min-w-0 items-start gap-2">
                <Icon name="alert-triangle" size={13} class="mt-0.5 shrink-0" />
                <span class="break-words font-bold">{ledger.refreshError}</span>
              </div>
              <div class="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onclick={() => void ledger.refreshAll()}
                  class="rounded-[1.5px] border border-current/40 bg-slip px-1.5 py-0.5 text-note font-bold hover:bg-paper"
                >
                  {t('Retry')}
                </button>
                <button
                  type="button"
                  onclick={() => ledger.dismissRefreshError()}
                  class="rounded-[1.5px] p-0.5 hover:bg-current/10"
                  aria-label={t('Dismiss refresh error')}
                >
                  <Icon name="x" size={11} />
                </button>
              </div>
            </div>
          {/if}

          {#if isInvalid}
            <div class="bg-negative-soft px-3 py-2 text-negative">
              <div class="flex items-center gap-1.5 font-bold">
                <Icon name="lock" size={13} />
                <span>{t('Workspace Invalid · Viewing Last Known Good (LKG)')}</span>
              </div>
              <p class="mt-0.5 text-note opacity-90">
                {t(
                  'Writes & auto-balance are locked until external file errors are fixed and reloaded.',
                )}
              </p>
            </div>
          {/if}

          {#if hasSyncConflict && health}
            <div class="bg-warning-soft px-3 py-2 text-warning">
              <div class="font-bold">
                {t('Sync Conflict Files Excluded ({0})', health.syncConflictFiles.length)}
              </div>
              <ul class="num mt-1 space-y-0.5 text-note opacity-90">
                {#each health.syncConflictFiles as file (file)}
                  <li class="truncate" title={file}>{file}</li>
                {/each}
              </ul>
            </div>
          {/if}

          {#if health && health.diagnostics.length > 0}
            <div class="px-3 py-2">
              <div
                class="mb-1.5 flex items-center justify-between font-mono text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <span>{t('Diagnostics ({0})', health.diagnostics.length)}</span>
                <span>{t('Read-only check')}</span>
              </div>
              <ul class="space-y-1.5">
                {#each health.diagnostics as diag, i (i)}
                  <li class="rounded-[1.5px] border border-border bg-paper px-2 py-1.5">
                    <div class="flex items-center gap-1.5">
                      <span
                        class="num rounded-[1.5px] border border-dashed px-1 py-[1px] text-caption font-bold uppercase {diag.severity ===
                        'error'
                          ? 'border-negative/50 bg-negative-soft text-negative'
                          : 'border-warning/50 bg-warning-soft text-warning'}"
                      >
                        {diag.code}
                      </span>
                      {#if diag.file}
                        <span class="num truncate text-caption text-ink-muted">{diag.file}</span>
                      {/if}
                    </div>
                    <div class="mt-0.5 font-sans text-note leading-snug text-ink-secondary">
                      {systemLabel(diag.message)}
                    </div>
                  </li>
                {/each}
              </ul>
            </div>
          {:else if !isInvalid && !hasSyncConflict && !ledger.refreshError}
            <div class="flex items-center gap-2 px-3 py-3 text-ink-secondary">
              <Icon name="check-circle" size={14} class="text-positive" />
              <span>{t('All journals, accounts, and balance assertions are clean.')}</span>
            </div>
          {/if}
        </div>
      </div>
    {/if}
  </div>
{/if}
