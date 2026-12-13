<script lang="ts">
  import type {
    BudgetAllocationDto,
    BudgetAllocationFilterDto,
    BudgetEnvelopeEvaluationDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { defaultDisplayDecimals, formatAmountDisplay, isZeroWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';

  let {
    open,
    selectedProject,
    selectedCurrency,
    filterEnvelope,
    mutationsLocked,
    refreshVersion,
    onPayment,
    onClearEnvelopeFilter,
    onEditAllocation,
    onClose,
  }: {
    open: boolean;
    selectedProject: string | null;
    selectedCurrency: string | null;
    filterEnvelope: BudgetEnvelopeEvaluationDto | null;
    mutationsLocked: boolean;
    refreshVersion: number;
    onPayment: (id: number) => void;
    onClearEnvelopeFilter: () => void;
    onEditAllocation: (alloc: BudgetAllocationDto) => void;
    onClose: () => void;
  } = $props();

  let allocations = $state.raw<BudgetAllocationDto[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let allScopes = $state(false);
  let loadGen = 0;
  let payments = $state.raw<import('../../api/types').ResolutionItem[]>([]);
  const related = $derived(
    ledger.budgetOverview?.envelopes.filter((e) =>
      filterEnvelope
        ? e.id === filterEnvelope.id
        : (allScopes || e.project === selectedProject) &&
          (!selectedCurrency || e.currency === selectedCurrency),
    ) ?? [],
  );
  const confirmed = $derived(
    payments
      .flatMap((item) =>
        item.history.flatMap((r) =>
          r.parts
            .filter((p) => related.some((e) => e.id === p.envelopeId))
            .map((part) => ({ part, date: r.date, transactionId: item.transactionId })),
        ),
      )
      .sort((a, b) => b.date.localeCompare(a.date)),
  );
  let moreHistory = $state(false);
  let fetchingHistory = $state(false);
  let historyGen = 0;
  async function loadPayments(start: number) {
    const gen = ++historyGen;
    const snapshot = ledger.budgetOverview;
    if (!start) {
      payments = [];
      moreHistory = false;
    }
    if (!open || !snapshot || !ledger.summary?.hasBudgetResolutions) return;
    fetchingHistory = true;
    try {
      const page = await ledger.api.getBudgetResolutionItems({
        asOfDate: snapshot.asOfDate,
        historyEnvelopeIds: related.map((e) => e.id),
        offset: start,
        limit: 50,
      });
      if (gen !== historyGen || page.snapshotVersion !== snapshot.snapshotVersion) return;
      payments = [...payments, ...page.items];
      moreHistory = payments.length < page.total;
    } catch (e) {
      if (gen === historyGen) error = String(e);
    } finally {
      if (gen === historyGen) fetchingHistory = false;
    }
  }
  $effect(() => {
    void loadPayments(0);
    return () => {
      historyGen++;
    };
  });

  async function loadHistory(filter: BudgetAllocationFilterDto | null) {
    const gen = ++loadGen;
    loading = true;
    error = null;
    try {
      const res = await ledger.getBudgetAllocations(filter);
      if (gen === loadGen) {
        allocations = res;
      }
    } catch (err) {
      if (gen === loadGen) {
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (gen === loadGen) {
        loading = false;
      }
    }
  }

  $effect(() => {
    if (!open) return;
    const _v = refreshVersion;
    void _v;
    const filter: BudgetAllocationFilterDto = {};
    if (filterEnvelope) {
      filter.envelopeId = filterEnvelope.id;
    } else {
      if (!allScopes) {
        if (selectedProject !== null) {
          filter.project = selectedProject;
        } else {
          filter.generalOnly = true;
        }
      }
      if (selectedCurrency !== null) {
        filter.currency = selectedCurrency;
      }
    }
    void loadHistory(filter);
  });

  function fmt(amount: string, currency: string): string {
    return formatAmountDisplay(amount, { minDecimals: defaultDisplayDecimals(currency) });
  }

  async function handleDelete(id: number) {
    if (mutationsLocked) return;
    await ledger.deleteBudgetAllocation(id);
  }
</script>

{#if open}
  <aside
    data-testid="allocation-history-drawer"
    aria-label="Allocation history"
    class="flex w-full shrink-0 flex-col border-t border-border bg-slip lg:w-[356px] lg:border-t-0 lg:border-l"
  >
    <div
      class="flex items-center justify-between gap-2 border-b border-dashed border-border bg-paper px-3.5 py-2.5"
    >
      <div class="min-w-0">
        <div class="ink-display truncate text-[14px] text-ink">Allocation Ledger</div>
        <div class="num truncate text-[10px] text-ink-muted">
          {#if filterEnvelope}
            Envelope: {filterEnvelope.name}
          {:else if allScopes}
            All Scopes
          {:else}
            Scope: {selectedProject ?? 'General'}
          {/if}
          {#if selectedCurrency && !filterEnvelope}
            · {selectedCurrency}
          {/if}
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-1">
        {#if filterEnvelope}
          <button
            type="button"
            onclick={onClearEnvelopeFilter}
            class="rounded-[1.5px] border border-border bg-slip px-1.5 py-0.5 text-[10px] font-bold text-ink-secondary hover:text-ink"
          >
            Scope All
          </button>
        {:else}
          <button
            type="button"
            onclick={() => (allScopes = !allScopes)}
            class="rounded-[1.5px] border px-1.5 py-0.5 text-[10px] font-bold {allScopes
              ? 'border-accent bg-accent-soft text-accent'
              : 'border-border bg-slip text-ink-secondary hover:text-ink'}"
          >
            {allScopes ? 'All Scopes' : 'This Scope'}
          </button>
        {/if}

        <button
          type="button"
          onclick={onClose}
          aria-label="Close allocation history"
          class="rounded-[1.5px] p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
        >
          <Icon name="x" size={13.5} />
        </button>
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-3">
      {#each related.filter((e) => e.sweptBack && !isZeroWire(e.sweptBack)) as env (env.id)}
        <p class="mb-2 text-[11px] text-ink-secondary">
          Period returns · {env.name} · {env.sweptBack}
          {env.currency}
        </p>
      {/each}
      {#each confirmed as row}
        <button
          type="button"
          class="mb-2 block w-full border-l-2 border-accent bg-paper p-2 text-left text-[11px]"
          onclick={() => onPayment(row.transactionId)}
        >
          <strong
            >{row.date} · {row.part.kind === 'refund'
              ? 'Refund'
              : row.part.settled
                ? 'Settlement'
                : 'Attribution'}</strong
          >
          <div class="num">
            {row.part.paidAmount}
            {row.part.paidCurrency} → {row.part.targetAmount ?? 'Pending'}
            {row.part.targetCurrency}
          </div>
        </button>
      {/each}
      {#if moreHistory}
        <button
          type="button"
          disabled={fetchingHistory}
          class="mb-2 text-xs underline"
          onclick={() => void loadPayments(payments.length)}>Load more confirmations</button
        >
      {/if}
      {#if loading && allocations.length === 0}
        <div class="py-8 text-center text-[11.5px] text-ink-muted">Loading allocations...</div>
      {:else if error}
        <div
          class="rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft p-2.5 text-[11px] text-negative"
        >
          {error}
        </div>
      {:else if allocations.length === 0}
        <div class="py-8 text-center text-[11.5px] text-ink-muted">
          No dated allocations match this view.
        </div>
      {:else}
        <div class="space-y-2">
          {#each allocations as alloc (alloc.id)}
            <div
              data-testid={`allocation-item-${alloc.id}`}
              class="rounded-[2px] border border-border bg-paper p-2.5"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="num text-[10.5px] font-bold text-ink-muted">{alloc.date}</span>
                <span class="ink-display num text-[13px] text-ink">
                  {fmt(alloc.amount, alloc.currency)}
                  <span class="num text-[10px] font-bold uppercase text-ink-muted">
                    {alloc.currency}
                  </span>
                </span>
              </div>

              <div class="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-ink">
                <span
                  class={alloc.fromEnvelope === null ? 'text-ink-secondary' : 'font-bold text-ink'}
                >
                  {alloc.fromEnvelopeName ?? 'Ready to Assign'}
                </span>
                <span class="text-ink-muted">→</span>
                <span
                  class={alloc.toEnvelope === null ? 'text-ink-secondary' : 'font-bold text-ink'}
                >
                  {alloc.toEnvelopeName ?? 'Ready to Assign'}
                </span>
              </div>

              {#if alloc.memo}
                <div class="mt-1 text-[10.5px] text-ink-muted">{alloc.memo}</div>
              {/if}

              <div
                class="mt-1.5 flex items-center justify-end gap-1.5 border-t border-dashed border-border pt-1.5"
              >
                <button
                  type="button"
                  disabled={mutationsLocked}
                  data-testid={`edit-allocation-${alloc.id}`}
                  onclick={() => onEditAllocation(alloc)}
                  class="rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-[10px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={mutationsLocked}
                  data-testid={`delete-allocation-${alloc.id}`}
                  onclick={() => void handleDelete(alloc.id)}
                  class="rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-[10px] font-bold text-ink-muted hover:border-negative hover:text-negative disabled:opacity-40"
                >
                  Delete
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </aside>
{/if}
