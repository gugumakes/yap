<script lang="ts">
  import type { BudgetEnvelopeEvaluationDto, CurrencyBudgetPoolDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    isNegativeWire,
    isZeroWire,
    subWireDecimals,
  } from '../../lib/decimal';
  import { formatCadenceLabel } from '../../lib/ledger/budget';

  let {
    envelopes,
    pools,
    selectedProject,
    selectedCurrency,
    mutationsLocked,
    onNewEnvelope,
    onEditEnvelope,
    onAllocateEnvelope,
    onOpenEnvelopeHistory,
    onToggleArchiveEnvelope,
    onDeleteEnvelope,
    onResolve,
    onDrillActivity,
  }: {
    envelopes: readonly BudgetEnvelopeEvaluationDto[];
    pools: readonly CurrencyBudgetPoolDto[];
    selectedProject: string | null;
    selectedCurrency: string | null;
    mutationsLocked: boolean;
    onNewEnvelope: (preset?: {
      name?: string;
      currency?: string;
      matchAllOutflows?: boolean;
      categories?: string[];
    }) => void;
    onEditEnvelope: (env: BudgetEnvelopeEvaluationDto) => void;
    onAllocateEnvelope: (env: BudgetEnvelopeEvaluationDto, coverDeficit: boolean) => void;
    onOpenEnvelopeHistory: (env: BudgetEnvelopeEvaluationDto) => void;
    onToggleArchiveEnvelope: (env: BudgetEnvelopeEvaluationDto) => void;
    onDeleteEnvelope: (env: BudgetEnvelopeEvaluationDto) => void;
    onResolve: (env: BudgetEnvelopeEvaluationDto) => void;
    onDrillActivity: (env: BudgetEnvelopeEvaluationDto) => void;
  } = $props();

  let showArchived = $state(false);

  const scopeEnvelopes = $derived(
    envelopes.filter(
      (e) =>
        e.project === selectedProject &&
        (selectedCurrency === null || e.currency === selectedCurrency),
    ),
  );

  const archivedCount = $derived(scopeEnvelopes.filter((e) => e.archived).length);
  const visibleEnvelopes = $derived(
    showArchived ? scopeEnvelopes : scopeEnvelopes.filter((e) => !e.archived),
  );

  const groupedByCurrency = $derived.by(() => {
    const map = new Map<string, BudgetEnvelopeEvaluationDto[]>();
    for (const env of visibleEnvelopes) {
      const list = map.get(env.currency) ?? [];
      list.push(env);
      map.set(env.currency, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  });

  const catchAllCandidateCurrency = $derived.by(() => {
    for (const pool of pools) {
      if (selectedCurrency && pool.currency !== selectedCurrency) continue;
      const hasScopeUnbudgeted = pool.unbudgetedItems.some((it) => it.project === selectedProject);
      if (!hasScopeUnbudgeted) continue;
      const alreadyHasCatchAll = envelopes.some(
        (e) =>
          !e.archived &&
          e.project === selectedProject &&
          e.currency === pool.currency &&
          e.matchAllOutflows,
      );
      if (!alreadyHasCatchAll) return pool.currency;
    }
    return null;
  });

  function fmt(amount: string | null, currency: string): string {
    if (amount === null) return 'Pending';
    return formatAmountDisplay(amount, {
      minDecimals: defaultDisplayDecimals(currency),
    });
  }
</script>

<section
  data-testid="envelope-table-section"
  class="rounded-[2px] border border-border bg-paper shadow-[0_1px_2px_rgba(28,25,22,0.06)]"
>
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-slip px-3.5 py-2.5"
  >
    <div class="flex items-center gap-2.5">
      <h2 class="ink-display text-section text-ink">
        {selectedProject ? `${selectedProject} Envelopes` : 'General Envelopes'}
      </h2>
      <span class="num text-note text-ink-muted">
        {visibleEnvelopes.length} shown
      </span>
      {#if archivedCount > 0}
        <label class="inline-flex cursor-pointer items-center gap-1.5 text-note text-ink-secondary">
          <input
            type="checkbox"
            bind:checked={showArchived}
            data-testid="toggle-archived-envelopes"
            class="accent-accent"
          />
          <span>Show archived ({archivedCount})</span>
        </label>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-1.5">
      {#if catchAllCandidateCurrency}
        <button
          type="button"
          disabled={mutationsLocked}
          data-testid="create-catchall-envelope-btn"
          onclick={() =>
            onNewEnvelope({
              name: selectedProject ? 'All Project Outflows' : 'Unplanned Buffer',
              currency: catchAllCandidateCurrency,
              matchAllOutflows: true,
              categories: [],
            })}
          class="inline-flex h-[26px] items-center gap-1 rounded-[2px] border border-dashed border-warning/70 bg-warning-soft px-2.5 text-note font-bold text-warning hover:border-warning disabled:opacity-40"
        >
          <Icon name="plus" size={11} />
          <span>Create Catch-All ({catchAllCandidateCurrency})</span>
        </button>
      {/if}

      <button
        type="button"
        disabled={mutationsLocked}
        data-testid="new-envelope-btn"
        onclick={() => onNewEnvelope(selectedCurrency ? { currency: selectedCurrency } : undefined)}
        class="inline-flex h-[26px] items-center gap-1 rounded-[2px] border border-ink bg-ink px-2.5 text-note font-bold text-slip hover:opacity-90 disabled:opacity-40"
      >
        <Icon name="plus" size={11.5} />
        <span>New Envelope</span>
      </button>
    </div>
  </div>

  {#if groupedByCurrency.length === 0}
    <div class="px-6 py-10 text-center">
      <p class="ink-display text-section text-ink">No envelopes in this scope yet</p>
      <p class="mt-1 text-compact text-ink-muted">
        Create category envelopes, a pure savings reserve, or a catch-all envelope to assign funds.
      </p>
      <button
        type="button"
        disabled={mutationsLocked}
        onclick={() => onNewEnvelope(selectedCurrency ? { currency: selectedCurrency } : undefined)}
        class="mt-3 inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-40"
      >
        <Icon name="plus" size={12} />
        <span>Create First Envelope</span>
      </button>
    </div>
  {:else}
    {#each groupedByCurrency as [currency, rows] (currency)}
      <div
        class="border-b border-border last:border-b-0"
        data-testid={`envelope-group-${currency}`}
      >
        <div
          class="accounting-double-rule flex items-center justify-between bg-surface-subtle/70 px-3.5 py-1.5"
        >
          <span class="num text-note font-bold uppercase tracking-[0.08em] text-ink">
            {currency} Envelopes ({rows.length})
          </span>
          <span class="num text-caption text-ink-muted">Amounts in {currency}</span>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full min-w-[780px] border-collapse text-left text-compact">
            <thead>
              <tr
                class="border-b border-dashed border-border bg-paper text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                <th class="px-3.5 py-2">Envelope</th>
                <th class="min-w-[12ch] px-2.5 py-2">Cadence &amp; Window</th>
                <th class="px-2.5 py-2 text-right">Target</th>
                <th class="px-2.5 py-2 text-right">Assigned</th>
                <th class="px-2.5 py-2 text-right">Spent</th>
                <th class="px-2.5 py-2 text-right">Scheduled</th>
                <th class="px-2.5 py-2 text-right">Reserved</th>
                <th class="px-2.5 py-2 text-right">Available</th>
                <th class="px-3.5 py-2 text-right">Actions</th>
              </tr>
            </thead>

            <tbody class="divide-y divide-dashed divide-border">
              {#each rows as env (env.id)}
                {@const cadenceInfo = formatCadenceLabel(
                  env.cadence,
                  env.periodStart,
                  env.periodEnd,
                )}
                {@const isOverspent = env.available !== null && isNegativeWire(env.available)}
                {@const isZeroAvail = env.available !== null && isZeroWire(env.available)}
                {@const displayAssigned = env.periodAssigned}
                {@const displayActivity = env.periodActivity}
                {@const canDrillActivity = env.periodActivityTxIds.length > 0}
                {@const showLifetimeAssigned =
                  env.cadence.kind === 'total' &&
                  !isZeroWire(subWireDecimals(env.cumulativeAssigned, env.periodAssigned))}
                {@const showLifetimeActivity =
                  env.cadence.kind === 'total' &&
                  env.cumulativeActivity !== null &&
                  env.periodActivity !== null &&
                  !isZeroWire(subWireDecimals(env.cumulativeActivity, env.periodActivity))}
                <tr
                  data-testid={`envelope-row-${env.id}`}
                  data-envelope-name={env.name}
                  class="bg-slip/60 hover:bg-surface-hover/55 {env.archived ? 'opacity-65' : ''}"
                >
                  <!-- Envelope Name & Mode Badges -->
                  <td class="px-3.5 py-2.5 align-top">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="font-bold text-ink">{env.name}</span>
                      {#if env.archived}
                        <span
                          class="num rounded-[1.5px] border border-border-strong bg-surface-subtle px-1 py-[0.5px] text-stamp font-bold uppercase text-ink-muted"
                        >
                          Archived
                        </span>
                      {/if}
                      {#if env.cadence.kind !== 'total'}
                        <span
                          class="num rounded-[1.5px] border px-1 py-[0.5px] text-stamp font-bold uppercase {env.rollover
                            ? 'border-border bg-paper text-ink-muted'
                            : 'border-exchange/40 bg-exchange-soft text-exchange'}"
                        >
                          {env.rollover ? 'Rollover' : 'Resets'}
                        </span>
                      {/if}
                    </div>

                    <div class="mt-1 flex flex-wrap items-center gap-1">
                      {#if env.matchAllOutflows}
                        <span
                          class="rounded-[1.5px] border border-dashed border-accent/55 bg-accent-soft px-1.5 py-[0.5px] text-caption font-bold text-accent"
                        >
                          All Scope Outflows
                        </span>
                      {:else if env.categories.length === 0}
                        <span
                          class="rounded-[1.5px] border border-positive/40 bg-positive-soft px-1.5 py-[0.5px] text-caption font-bold text-positive"
                        >
                          Pure Savings
                        </span>
                      {:else}
                        {#each env.categories as cat (cat)}
                          <span
                            class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-[0.5px] text-caption text-ink-secondary"
                          >
                            {cat}
                          </span>
                        {/each}
                      {/if}
                    </div>
                  </td>

                  <!-- Cadence & Window -->
                  <td class="px-2.5 py-2.5 align-top">
                    <div class="num text-note font-bold text-ink">{cadenceInfo.badge}</div>
                    <div class="num text-caption text-ink-muted">{cadenceInfo.windowLabel}</div>
                  </td>

                  <!-- Target & Underfunded -->
                  <td class="px-2.5 py-2.5 text-right align-top">
                    <div class="num text-ink">{fmt(env.target, env.currency)}</div>
                    {#if !env.archived && !isZeroWire(env.underfunded)}
                      <div class="num text-caption text-warning">
                        Need {fmt(env.underfunded, env.currency)}
                      </div>
                    {/if}
                  </td>

                  <!-- Assigned -->
                  <td class="px-2.5 py-2.5 text-right align-top">
                    <div class="num text-ink">{fmt(displayAssigned, env.currency)}</div>
                    {#if !isZeroWire(env.carryoverIn)}
                      <div class="num text-caption text-ink-muted">
                        Carry {formatAmountDisplay(env.carryoverIn, {
                          showPlus: true,
                          minDecimals: defaultDisplayDecimals(env.currency),
                        })}
                      </div>
                    {:else if !isZeroWire(env.sweptBack)}
                      <div class="num text-caption text-exchange">
                        Swept {fmt(env.sweptBack, env.currency)}
                      </div>
                    {/if}
                    {#if showLifetimeAssigned}
                      <div class="num text-caption text-ink-muted">
                        lifetime {fmt(env.cumulativeAssigned, env.currency)}
                      </div>
                    {/if}
                  </td>

                  <!-- Activity (clickable drill-down) -->
                  <td class="px-2.5 py-2.5 text-right align-top">
                    <button
                      type="button"
                      disabled={!canDrillActivity}
                      data-testid={`envelope-activity-${env.id}`}
                      onclick={() => {
                        if (canDrillActivity) onDrillActivity(env);
                      }}
                      class="num inline-flex items-center gap-0.5 {canDrillActivity
                        ? 'text-ink-secondary underline decoration-dotted underline-offset-2 hover:text-accent'
                        : 'cursor-default text-ink-muted'}"
                      title={canDrillActivity
                        ? 'Inspect matching transactions'
                        : 'No period activity transactions to inspect'}
                    >
                      <span>{fmt(displayActivity, env.currency)}</span>
                    </button>
                    {#if displayActivity === null}<div class="text-caption text-warning">
                        {fmt(env.confirmedSpent, env.currency)} confirmed
                      </div>{/if}
                    {#if showLifetimeActivity}
                      <div
                        data-testid={`envelope-lifetime-activity-${env.id}`}
                        class="num mt-0.5 text-caption text-ink-muted"
                      >
                        lifetime {fmt(env.cumulativeActivity, env.currency)}
                      </div>
                    {/if}
                  </td>

                  <!-- Scheduled -->
                  <td class="px-2.5 py-2.5 text-right align-top">
                    {#if isZeroWire(env.scheduledInPeriod)}
                      <span class="num text-ink-muted">0.00</span>
                    {:else}
                      <span class="num font-bold text-warning">
                        {fmt(env.scheduledInPeriod, env.currency)}
                      </span>
                    {/if}
                  </td>

                  <td class="px-2.5 py-2.5 text-right align-top">
                    <div class="num">{fmt(env.reserved, env.currency)}</div>
                    <button
                      type="button"
                      data-testid={`envelope-payments-${env.id}`}
                      class="text-note font-bold text-accent hover:underline"
                      onclick={() => onResolve(env)}
                    >
                      {Object.values(env.pendingCounts).reduce((a, b) => a + b, 0) || ''}
                      {Object.keys(env.pendingCounts).length ? 'pending' : 'Details'}
                    </button>
                  </td>
                  <!-- Available Pill -->
                  <td class="px-2.5 py-2.5 text-right align-top">
                    <span
                      data-testid={`envelope-available-${env.id}`}
                      class="num inline-flex items-center rounded-[2px] border px-2 py-0.5 text-compact font-bold {isOverspent
                        ? 'border-negative/60 bg-negative-soft text-negative'
                        : isZeroAvail || env.available === null
                          ? 'border-border bg-surface-subtle text-ink-muted'
                          : 'border-positive/45 bg-positive-soft text-positive'}"
                    >
                      {fmt(env.available, env.currency)}
                    </span>
                  </td>

                  <!-- Quick Actions -->
                  <td class="px-3.5 py-2.5 text-right align-top">
                    <div
                      class="inline-flex flex-wrap items-center justify-end gap-1 max-2xl:w-[140px]"
                    >
                      <button
                        type="button"
                        disabled={mutationsLocked}
                        data-testid={`envelope-allocate-${env.id}`}
                        onclick={() => onAllocateEnvelope(env, isOverspent)}
                        class="rounded-[1.5px] border px-2 py-0.5 text-caption font-bold disabled:opacity-40 {isOverspent
                          ? 'border-negative bg-negative-soft text-negative hover:bg-negative hover:text-slip'
                          : 'border-border-strong bg-paper text-ink hover:border-ink'}"
                      >
                        {isOverspent ? 'Cover' : 'Allocate'}
                      </button>

                      <button
                        type="button"
                        data-testid={`envelope-history-${env.id}`}
                        onclick={() => onOpenEnvelopeHistory(env)}
                        class="rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-caption font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
                        title="Allocation history"
                      >
                        History
                      </button>

                      <button
                        type="button"
                        disabled={mutationsLocked}
                        data-testid={`envelope-edit-${env.id}`}
                        onclick={() => onEditEnvelope(env)}
                        class="rounded-[1.5px] border border-border bg-paper p-1 text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
                        aria-label={`Edit ${env.name}`}
                        title="Edit envelope"
                      >
                        <Icon name="edit" size={11} />
                      </button>

                      <button
                        type="button"
                        disabled={mutationsLocked}
                        data-testid={`envelope-archive-${env.id}`}
                        onclick={() => onToggleArchiveEnvelope(env)}
                        class="rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-caption font-bold text-ink-muted hover:border-border-strong hover:text-ink disabled:opacity-40"
                        title={env.archived ? 'Unarchive envelope' : 'Archive envelope'}
                      >
                        {env.archived ? 'Restore' : 'Archive'}
                      </button>

                      {#if isZeroWire(env.cumulativeAssigned)}
                        <button
                          type="button"
                          disabled={mutationsLocked}
                          data-testid={`envelope-delete-${env.id}`}
                          onclick={() => onDeleteEnvelope(env)}
                          class="rounded-[1.5px] border border-border bg-paper p-1 text-ink-muted hover:border-negative hover:text-negative disabled:opacity-40"
                          aria-label={`Delete ${env.name}`}
                          title="Delete unreferenced envelope"
                        >
                          <Icon name="trash" size={11} />
                        </button>
                      {/if}
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/each}
  {/if}
</section>
