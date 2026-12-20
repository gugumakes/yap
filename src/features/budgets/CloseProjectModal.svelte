<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { untrack } from 'svelte';
  import {
    EMPTY_REGISTER_FILTER,
    type BudgetEnvelopeEvaluationDto,
    type IsoDate,
    type ProjectBudgetSummaryDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import ModalShell from '../../lib/components/ModalShell.svelte';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    isPositiveExact,
    parseExactDecimal,
    sumWireDecimals,
  } from '../../lib/decimal';
  import {
    addDaysIso,
    isValidPersistedIsoDate,
    resolveTotalCadenceBounds,
  } from '../../lib/ledger/budget';
  import { modKeyLabel } from '../../lib/shortcuts';
  import { ledger } from '../../state/ledger.svelte';

  let {
    project,
    projectEnvelopes,
    defaultCloseDate,
    onClose,
  }: {
    project: ProjectBudgetSummaryDto;
    projectEnvelopes: readonly BudgetEnvelopeEvaluationDto[];
    defaultCloseDate: IsoDate;
    onClose: () => void;
  } = $props();

  const mod = modKeyLabel();

  let status = $state<'completed' | 'archived'>('completed');
  let closeDate = $state<string>(untrack(() => defaultCloseDate));
  let endDate = $state<string>(untrack(() => project.endDate ?? defaultCloseDate));
  let sweepRemainingBalances = $state<boolean>(
    untrack(() =>
      projectEnvelopes.some((env) => {
        const parsed = parseExactDecimal(env.sweepable);
        return parsed !== null && isPositiveExact(parsed);
      }),
    ),
  );
  let previewEnvelopes = $state.raw<readonly BudgetEnvelopeEvaluationDto[]>(
    untrack(() => projectEnvelopes),
  );
  let previewLoading = $state(false);
  let previewError = $state<string | null>(null);
  let futureAllocCount = $state(0);
  let futureScheduledTxCount = $state(0);
  let previewReqSeq = 0;

  let error = $state<string | null>(null);
  let saving = $state(false);

  $effect(() => {
    const trimmed = closeDate.trim();
    const trimmedEnd = endDate.trim() || null;
    const projName = project.name;
    if (!isValidPersistedIsoDate(trimmed)) {
      previewReqSeq++;
      previewLoading = false;
      previewError = t('Close date must be a valid YYYY-MM-DD date.');
      futureAllocCount = 0;
      futureScheduledTxCount = 0;
      return;
    }
    if (trimmedEnd && !isValidPersistedIsoDate(trimmedEnd)) {
      previewReqSeq++;
      previewLoading = false;
      previewError = t('End date must be a valid YYYY-MM-DD date.');
      futureAllocCount = 0;
      futureScheduledTxCount = 0;
      return;
    }

    const seq = ++previewReqSeq;
    previewLoading = true;
    previewError = null;

    const nextDay = addDaysIso(trimmed, 1);
    const envelopesPromise =
      typeof ledger.api.previewCloseProject === 'function'
        ? ledger.api.previewCloseProject({
            name: projName,
            closeDate: trimmed,
            endDate: trimmedEnd,
          })
        : ledger.api
            .getBudgetOverview({ asOfDate: trimmed })
            .then((ov) => ov.envelopes.filter((e) => e.project === projName));
    const allocsPromise =
      nextDay && typeof ledger.api.getBudgetAllocations === 'function'
        ? ledger.api.getBudgetAllocations({ project: projName, dateFrom: nextDay })
        : Promise.resolve([]);
    const registerPromise =
      nextDay && typeof ledger.api.queryRegister === 'function'
        ? ledger.api.queryRegister({
            filter: {
              ...EMPTY_REGISTER_FILTER,
              project: projName,
              dateFrom: nextDay,
              dateTo: null,
            },
            offset: 0,
            limit: 1,
            sortDirection: 'asc',
          })
        : Promise.resolve({ snapshotVersion: 0, totalCount: 0, offset: 0, rows: [] });

    void Promise.all([envelopesPromise, allocsPromise, registerPromise])
      .then(([envelopes, postAllocs, postReg]) => {
        if (seq !== previewReqSeq) return;
        previewEnvelopes = envelopes;
        futureAllocCount = postAllocs.length;
        futureScheduledTxCount = postReg.totalCount;
        previewLoading = false;
      })
      .catch((err) => {
        if (seq !== previewReqSeq) return;
        previewError = err instanceof Error ? err.message : String(err);
        previewLoading = false;
      });
  });

  const positiveEnvelopes = $derived(
    previewEnvelopes.filter((env) => {
      const parsed = parseExactDecimal(env.sweepable);
      return parsed !== null && isPositiveExact(parsed);
    }),
  );

  const sweepTotalsByCurrency = $derived.by(() => {
    const byCcy = new Map<string, string[]>();
    for (const env of positiveEnvelopes) {
      const list = byCcy.get(env.currency) ?? [];
      list.push(env.sweepable);
      byCcy.set(env.currency, list);
    }
    return [...byCcy.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amounts]) => ({
        currency,
        total: sumWireDecimals(amounts),
      }));
  });

  const hasFuturePostCloseActivity = $derived(futureAllocCount > 0 || futureScheduledTxCount > 0);

  function fmt(amount: string | null, currency: string): string {
    if (amount === null) return t('Pending');
    return formatAmountDisplay(amount, {
      minDecimals: defaultDisplayDecimals(currency),
    });
  }

  async function submit() {
    if (saving || previewLoading || Boolean(previewError) || ledger.isMutationsLocked) return;
    error = null;

    const trimmedClose = closeDate.trim();
    if (!isValidPersistedIsoDate(trimmedClose)) {
      error = t('Close date must be a valid YYYY-MM-DD date.');
      return;
    }
    const trimmedEnd = endDate.trim() || null;
    if (trimmedEnd && !isValidPersistedIsoDate(trimmedEnd)) {
      error = t('End date must be a valid YYYY-MM-DD date.');
      return;
    }
    if (project.startDate && trimmedEnd && trimmedEnd < project.startDate) {
      error = t(
        'End date ({0}) cannot precede project start date ({1}).',
        trimmedEnd,
        project.startDate,
      );
      return;
    }
    const candidateProjBounds = {
      startDate: project.startDate,
      endDate: trimmedEnd ?? project.endDate,
    };
    for (const env of projectEnvelopes) {
      if (env.cadence.kind === 'total') {
        const { start: effStart, end: effEnd } = resolveTotalCadenceBounds(
          env.cadence.start,
          env.cadence.end,
          candidateProjBounds,
        );
        if (effStart && effEnd && effStart > effEnd) {
          error = t(
            'End date conflicts with envelope "{0}": effective Total window start ({1}) would be after end ({2}).',
            env.name,
            effStart,
            effEnd,
          );
          return;
        }
      }
    }

    saving = true;
    try {
      const ok = await ledger.closeProject({
        name: project.name,
        status,
        endDate: trimmedEnd,
        closeDate: trimmedClose,
        sweepRemainingBalances,
      });
      if (ok) {
        onClose();
      }
    } finally {
      saving = false;
    }
  }
</script>

<ModalShell
  ariaLabel={t('Close Project {0}', project.name)}
  testId="close-project-modal"
  maxWidthClass="max-w-lg"
  suspendShortcuts={ledger.commandPaletteOpen || ledger.shortcutsHelpOpen}
  {onClose}
  onSubmit={() => void submit()}
>
  <div
    class="flex items-center justify-between border-b border-dashed border-border bg-paper px-4 py-2.5"
  >
    <div class="flex items-center gap-2">
      <Icon name="check-circle" size={14} class="text-positive" />
      <h2 class="ink-display text-amount text-ink">{t('Close Project: {0}', project.name)}</h2>
    </div>
    <button
      type="button"
      onclick={onClose}
      aria-label={t('Close modal')}
      class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
    >
      <Icon name="x" size={14} />
    </button>
  </div>

  <div class="space-y-3 overflow-y-auto bg-slip px-4 py-3.5">
    <div class="grid grid-cols-3 gap-2.5">
      <div>
        <label
          for="close-proj-status"
          class="mb-1 block text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          {t('Target Status')}
        </label>
        <select
          id="close-proj-status"
          bind:value={status}
          data-testid="close-project-status-select"
          class="w-full rounded-[1.5px] border border-border bg-slip px-2 py-1.5 text-body text-ink focus:border-accent focus:outline-none"
        >
          <option value="completed">{t('Completed')}</option>
          <option value="archived">{t('Archived')}</option>
        </select>
      </div>

      <div>
        <label
          for="close-proj-end-date"
          class="mb-1 block text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          {t('Project End Date')}
        </label>
        <input
          id="close-proj-end-date"
          type="text"
          bind:value={endDate}
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-body text-ink focus:border-accent focus:outline-none"
        />
      </div>

      <div>
        <label
          for="close-proj-sweep-date"
          class="mb-1 block text-note font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          {t('Close / Sweep Date')}
        </label>
        <input
          id="close-proj-sweep-date"
          type="text"
          bind:value={closeDate}
          data-testid="close-project-date-input"
          placeholder="YYYY-MM-DD"
          class="num w-full rounded-[1.5px] border border-border bg-slip px-2.5 py-1.5 text-body text-ink focus:border-accent focus:outline-none"
        />
      </div>
    </div>

    <div class="rounded-[2px] border border-dashed border-border-strong bg-paper p-3">
      <label class="flex cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          bind:checked={sweepRemainingBalances}
          data-testid="sweep-balances-checkbox"
          class="mt-0.5 accent-accent"
        />
        <span class="text-body text-ink">
          <strong>
            {t(
              'Sweep remaining positive balances back to Ready to Assign & archive project envelopes',
            )}
          </strong>
          <span class="mt-0.5 block text-note text-ink-muted">
            {t(
              'Commits project status, envelope archiving, and sweep-back allocations in a single Undo step.',
            )}
          </span>
        </span>
      </label>

      {#each previewEnvelopes.filter((e) => Object.keys(e.pendingCounts).length > 0) as env (env.id)}
        <p class="text-note text-warning">
          {t('{0} · reserve retained until payments are resolved', env.name)}
        </p>
      {/each}
      {#if previewLoading}
        <p data-testid="close-project-preview-loading" class="mt-2 text-note text-ink-muted">
          {t('Recalculating sweep preview for {0}...', closeDate.trim())}
        </p>
      {:else if previewError}
        <div
          data-testid="close-project-preview-error"
          class="mt-2 flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2.5 py-1.5 text-note text-negative"
          role="alert"
        >
          <Icon name="alert-octagon" size={13} />
          <span>{previewError}</span>
        </div>
      {:else if positiveEnvelopes.length > 0}
        <div
          data-testid="close-project-sweep-preview"
          class="mt-2.5 border-t border-dashed border-border pt-2"
        >
          <div class="text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
            {t('Remaining Positive Balances to Return (as of {0})', closeDate.trim())}
          </div>
          <div class="mt-1.5 space-y-1">
            {#each positiveEnvelopes as env (env.id)}
              <div class="flex items-center justify-between text-compact">
                <span class="text-ink">{env.name}</span>
                <span class="num font-bold text-positive">
                  +{fmt(env.sweepable, env.currency)}
                  {env.currency}
                </span>
              </div>
            {/each}
          </div>
          <div
            class="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-1.5 text-note font-bold text-ink"
          >
            <span>{t('Total Returned to Pool')}</span>
            <span class="num">
              {sweepTotalsByCurrency
                .map((s) => `+${fmt(s.total, s.currency)} ${s.currency}`)
                .join(' · ')}
            </span>
          </div>
        </div>
      {:else}
        <p class="mt-2 text-note text-ink-muted">
          {t('No positive envelope balances remain in this project as of {0}.', closeDate.trim())}
        </p>
      {/if}
    </div>

    {#if hasFuturePostCloseActivity && !previewLoading && !previewError}
      <div
        data-testid="close-project-future-warning"
        class="flex items-start gap-2 rounded-[1.5px] border border-dashed border-warning/70 bg-warning-soft px-3 py-2 text-note text-warning"
        role="status"
      >
        <Icon name="alert-triangle" size={13.5} class="mt-0.5 shrink-0" />
        <span>
          {#if futureAllocCount > 0 && futureScheduledTxCount > 0}
            {t(
              '{0} allocation(s) and {1} scheduled transaction(s)',
              futureAllocCount,
              futureScheduledTxCount,
            )}
          {:else if futureAllocCount > 0}
            {t('{0} allocation(s)', futureAllocCount)}
          {:else}
            {t('{0} scheduled transaction(s)', futureScheduledTxCount)}
          {/if}
          {t(
            'exist after {0} on this project and will not be swept by closing on {1}.',
            closeDate.trim(),
            closeDate.trim(),
          )}
        </span>
      </div>
    {/if}

    {#if error}
      <div
        class="flex items-center gap-2 rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-3 py-2 text-compact text-negative"
        role="alert"
      >
        <Icon name="alert-octagon" size={14} />
        <span>{error}</span>
      </div>
    {/if}
  </div>

  <div
    class="accounting-double-rule-top flex items-center justify-end gap-1.5 bg-paper px-4 py-2.5"
  >
    <button
      type="button"
      onclick={onClose}
      class="rounded-[1.5px] border border-border bg-slip px-3 py-1.5 text-compact font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
    >
      {t('Cancel')}
    </button>
    <button
      type="button"
      disabled={saving || previewLoading || Boolean(previewError)}
      data-testid="confirm-close-project-btn"
      onclick={() => void submit()}
      class="inline-flex items-center gap-1.5 rounded-[3px] border border-ink bg-ink px-3.5 py-1.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-50"
    >
      {saving ? t('Closing...') : t('Confirm Close Project')}
      <span class="num rounded-[1.5px] border border-slip/30 px-1 text-caption opacity-85">
        {mod}↵
      </span>
    </button>
  </div>
</ModalShell>
