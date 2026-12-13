<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type {
    BudgetAllocationDto,
    BudgetEnvelopeEvaluationDto,
    EntityId,
    ProjectBudgetSummaryDto,
    UnbudgetedOutflowItemDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { todayIso } from '../../lib/date';
  import { isZeroWire, negWireDecimal } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import AllocationHistoryDrawer from './AllocationHistoryDrawer.svelte';
  import AllocationModal from './AllocationModal.svelte';
  import CloseProjectModal from './CloseProjectModal.svelte';
  import CurrencyPoolStrip from './CurrencyPoolStrip.svelte';
  import EnvelopeFormModal from './EnvelopeFormModal.svelte';
  import EnvelopeTable from './EnvelopeTable.svelte';
  import OnBudgetAccountsModal from './OnBudgetAccountsModal.svelte';
  import ProjectBudgetHeader from './ProjectBudgetHeader.svelte';
  import ProjectFormModal from './ProjectFormModal.svelte';
  import SettlementModal from './SettlementModal.svelte';
  import ProjectSidebar from './ProjectSidebar.svelte';

  let projectModal = $state<
    { open: false } | { open: true; initial: ProjectBudgetSummaryDto | null }
  >({ open: false });

  let settlement = $state<{
    envelopeId?: number;
    transactionId?: number;
    status?: import('../../api/types').ResolutionStatus;
  } | null>(null);
  const queues = [
    ['needsSplit', 'Split or link'],
    ['needsValue', 'Price'],
    ['unsettled', 'Settle'],
    ['needsReview', 'Review'],
  ] as const;
  let closeProjectModalOpen = $state(false);

  let envelopeModal = $state<
    | { open: false }
    | {
        open: true;
        initial: BudgetEnvelopeEvaluationDto | null;
        preset?: {
          name?: string;
          currency?: string;
          matchAllOutflows?: boolean;
          categories?: string[];
        } | null;
      }
  >({ open: false });

  let allocationModal = $state<
    | { open: false }
    | {
        open: true;
        initial?: BudgetAllocationDto | null;
        currency?: string;
        fromEnvelope?: EntityId | null;
        toEnvelope?: EntityId | null;
        amount?: string;
      }
  >({ open: false });

  let onBudgetModalOpen = $state(false);
  let historyOpen = $state(false);
  let historyEnvelopeFilter = $state<BudgetEnvelopeEvaluationDto | null>(null);
  let historyRefreshBump = $state(0);

  let lastProjectSignal = ledger.budgetProjectModalSignal;

  $effect(() => {
    const sig = ledger.budgetProjectModalSignal;
    if (sig !== lastProjectSignal) {
      lastProjectSignal = sig;
      projectModal = { open: true, initial: null };
    }
  });

  const anyLocalModalOpen = $derived(
    settlement !== null ||
      projectModal.open ||
      closeProjectModalOpen ||
      envelopeModal.open ||
      allocationModal.open ||
      onBudgetModalOpen,
  );

  $effect(() => {
    ledger.budgetModalOpen = anyLocalModalOpen;
  });

  onMount(() => {
    if (ledger.budgetOverview === null && !ledger.budgetLoading) {
      void ledger.refreshBudgetOverview();
    }
  });

  onDestroy(() => {
    ledger.budgetModalOpen = false;
  });

  const overview = $derived(ledger.budgetOverview);
  const loadedAsOfDate = $derived(overview?.asOfDate ?? null);
  const snapshotStale = $derived(ledger.budgetSnapshotStale);
  const dateMutationsDisabled = $derived(
    ledger.isMutationsLocked || snapshotStale || ledger.budgetLoading,
  );
  const displayCurrency = $derived(
    overview?.displayCurrency ?? ledger.summary?.displayCurrency ?? 'CNY',
  );
  const pools = $derived(overview?.pools ?? []);
  const projects = $derived(overview?.projects ?? []);
  const projectCaps = $derived(overview?.projectCaps ?? []);
  const envelopes = $derived(overview?.envelopes ?? []);
  const onBudgetAccounts = $derived(overview?.onBudgetAccounts ?? []);

  const selectedProjectSummary = $derived(
    ledger.selectedBudgetProject !== null
      ? (projects.find((p) => p.name === ledger.selectedBudgetProject) ?? null)
      : null,
  );

  const selectedProjectEnvelopes = $derived(
    ledger.selectedBudgetProject !== null
      ? envelopes.filter((e) => e.project === ledger.selectedBudgetProject)
      : [],
  );

  const defaultModalCurrency = $derived(
    ledger.selectedBudgetCurrency ?? pools[0]?.currency ?? displayCurrency,
  );

  function handleSelectScope(project: string | null) {
    ledger.selectedBudgetProject = project;
    if (historyEnvelopeFilter && historyEnvelopeFilter.project !== project) {
      historyEnvelopeFilter = null;
    }
  }

  function handleAllocateEnvelope(env: BudgetEnvelopeEvaluationDto, coverDeficit: boolean) {
    const prefillAmount =
      coverDeficit && env.available !== null
        ? negWireDecimal(env.available)
        : !isZeroWire(env.underfunded)
          ? env.underfunded
          : '';
    allocationModal = {
      open: true,
      initial: null,
      currency: env.currency,
      fromEnvelope: null,
      toEnvelope: env.id,
      amount: prefillAmount,
    };
  }

  function handleCreateEnvelopeForUnbudgeted(currency: string, item: UnbudgetedOutflowItemDto) {
    if (item.project !== ledger.selectedBudgetProject) {
      ledger.selectedBudgetProject = item.project;
    }
    const segs = item.account.split(':');
    const suggestedName = segs[segs.length - 1] ?? item.account;
    envelopeModal = {
      open: true,
      initial: null,
      preset: {
        name: suggestedName,
        currency,
        matchAllOutflows: false,
        categories: [item.account],
      },
    };
  }

  function handleOpenEnvelopeHistory(env: BudgetEnvelopeEvaluationDto) {
    historyEnvelopeFilter = env;
    historyOpen = true;
  }
</script>

<div
  class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-desk md:flex-row"
  data-testid="budgets-page"
>
  <!-- Left Scope & Project Lifecycle Sidebar -->
  <ProjectSidebar
    {projects}
    {envelopes}
    selectedProject={ledger.selectedBudgetProject}
    mutationsLocked={dateMutationsDisabled}
    onSelectScope={handleSelectScope}
    onNewProject={() => (projectModal = { open: true, initial: null })}
  />

  <!-- Center Zero-Based Workspace -->
  <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <CurrencyPoolStrip
      {pools}
      onBudgetCount={onBudgetAccounts.length}
      selectedProject={ledger.selectedBudgetProject}
      selectedCurrency={ledger.selectedBudgetCurrency}
      asOfDate={ledger.budgetAsOfDate}
      {loadedAsOfDate}
      budgetStartDate={overview?.budgetStartDate ?? null}
      loading={ledger.budgetLoading}
      mutationsLocked={dateMutationsDisabled}
      {historyOpen}
      onSelectCurrency={(ccy) => (ledger.selectedBudgetCurrency = ccy)}
      onChangeAsOfDate={(next) => void ledger.setBudgetAsOfDate(next)}
      onChangeBudgetStartDate={(next) => void ledger.setBudgetStartDate(next)}
      onOpenOnBudgetAccounts={() => (onBudgetModalOpen = true)}
      onOpenAllocate={(ccy) =>
        (allocationModal = {
          open: true,
          initial: null,
          currency: ccy ?? defaultModalCurrency,
        })}
      onToggleHistory={() => {
        if (historyOpen) {
          historyOpen = false;
        } else {
          historyEnvelopeFilter = null;
          historyOpen = true;
        }
      }}
      onDrillUnbudgeted={(item) =>
        void ledger.drillUnbudgetedToTransactions(item, loadedAsOfDate ?? ledger.budgetAsOfDate)}
      onCreateEnvelopeForUnbudgeted={handleCreateEnvelopeForUnbudgeted}
    />

    <div class="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
      {#if snapshotStale && !ledger.budgetLoading}
        <div
          data-testid="budget-stale-banner"
          class="flex flex-wrap items-center justify-between gap-3 rounded-[2px] border border-dashed border-negative/60 bg-negative-soft px-3.5 py-2.5 text-[12px] text-negative"
          role="alert"
        >
          <span class="flex items-center gap-2">
            <Icon name="alert-octagon" size={14} />
            <span>
              {#if ledger.budgetError}
                Failed to evaluate budgets for {ledger.budgetAsOfDate}: {ledger.budgetError}
                {#if loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate}
                  (showing snapshot from {loadedAsOfDate}; mutations paused)
                {/if}
              {:else}
                Budget balances are still showing {loadedAsOfDate} instead of requested
                {ledger.budgetAsOfDate}; mutations are paused until reloaded.
              {/if}
            </span>
          </span>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="budget-stale-retry-btn"
              onclick={() => void ledger.refreshBudgetOverview()}
              class="rounded-[1.5px] border border-negative/50 bg-slip px-2 py-0.5 text-[10.5px] font-bold text-negative"
            >
              Retry
            </button>
            {#if (loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate) || ledger.budgetAsOfDate !== todayIso()}
              <button
                type="button"
                data-testid="budget-stale-reset-date-btn"
                onclick={() => void ledger.setBudgetAsOfDate(loadedAsOfDate ?? todayIso())}
                class="rounded-[1.5px] border border-border-strong bg-paper px-2 py-0.5 text-[10.5px] font-bold text-ink"
              >
                Reset Date ({loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate
                  ? loadedAsOfDate
                  : 'Today'})
              </button>
            {/if}
          </div>
        </div>
      {/if}

      {#if overview && onBudgetAccounts.length === 0}
        <div
          data-testid="budgets-onboarding-banner"
          class="ledger-spine rounded-[2px] border border-border-strong bg-paper py-4 pr-4 shadow-[0_1px_2px_rgba(28,25,22,0.08)]"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="max-w-2xl">
              <h2 class="ink-display text-[15.5px] text-ink">
                Define Your On-Budget Cash &amp; Credit Card Boundary
              </h2>
              <p class="mt-1 text-[11.5px] text-ink-secondary">
                Mark your checking accounts, cash wallets, and everyday credit cards as
                <strong>On-Budget</strong> to populate each currency's Ready-to-Assign pool. Your accounting
                journals remain untouched.
              </p>
            </div>
            <button
              type="button"
              disabled={dateMutationsDisabled}
              data-testid="onboarding-choose-accounts-btn"
              onclick={() => (onBudgetModalOpen = true)}
              class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-[11.5px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
            >
              <Icon name="scale" size={12.5} />
              <span>Choose On-Budget Accounts</span>
            </button>
          </div>
        </div>
      {/if}

      {#if selectedProjectSummary}
        <ProjectBudgetHeader
          project={selectedProjectSummary}
          selectedCurrency={ledger.selectedBudgetCurrency}
          mutationsLocked={dateMutationsDisabled}
          onEditProject={() => (projectModal = { open: true, initial: selectedProjectSummary })}
          onCloseProject={() => (closeProjectModalOpen = true)}
          onReopenProject={() => void ledger.reopenProject(selectedProjectSummary)}
        />
      {/if}

      {#if overview}
        <div
          data-testid="budget-resolution-queue"
          class="flex flex-wrap items-center gap-2 border-y border-border py-2 text-[11px]"
        >
          <span class="mr-1 font-bold uppercase tracking-wider text-ink-muted">Payments</span>
          {#each queues as [status, label]}
            <button
              type="button"
              disabled={!overview.pendingCounts[status]}
              class="rounded-[2px] border border-border-strong bg-paper px-2 py-1 font-bold text-accent disabled:opacity-50"
              onclick={() => (settlement = { status })}
            >
              {label} · {overview.pendingCounts[status] ?? 0}
            </button>
          {/each}
          <button
            type="button"
            class="ml-auto font-bold text-ink hover:underline"
            onclick={() => (settlement = {})}>All payments &amp; history →</button
          >
        </div>
      {/if}
      <EnvelopeTable
        onResolve={(env) => (settlement = { envelopeId: env.id })}
        {envelopes}
        {pools}
        selectedProject={ledger.selectedBudgetProject}
        selectedCurrency={ledger.selectedBudgetCurrency}
        mutationsLocked={dateMutationsDisabled}
        onNewEnvelope={(preset) =>
          (envelopeModal = { open: true, initial: null, preset: preset ?? null })}
        onEditEnvelope={(env) => (envelopeModal = { open: true, initial: env, preset: null })}
        onAllocateEnvelope={handleAllocateEnvelope}
        onOpenEnvelopeHistory={handleOpenEnvelopeHistory}
        onToggleArchiveEnvelope={(env) => void ledger.archiveBudgetEnvelope(env, !env.archived)}
        onDeleteEnvelope={(env) => void ledger.deleteBudgetEnvelope(env.id, env.name)}
        onDrillActivity={(env) => void ledger.drillBudgetEnvelopeToTransactions(env)}
      />
    </div>
  </div>

  <!-- Right Slide-Over Allocation History Drawer -->
  <AllocationHistoryDrawer
    open={historyOpen}
    onPayment={(transactionId) => (settlement = { transactionId })}
    selectedProject={ledger.selectedBudgetProject}
    selectedCurrency={ledger.selectedBudgetCurrency}
    filterEnvelope={historyEnvelopeFilter}
    mutationsLocked={dateMutationsDisabled}
    refreshVersion={(overview?.snapshotVersion ?? 0) + historyRefreshBump}
    onClearEnvelopeFilter={() => (historyEnvelopeFilter = null)}
    onEditAllocation={(alloc) =>
      (allocationModal = {
        open: true,
        initial: alloc,
        currency: alloc.currency,
      })}
    onClose={() => (historyOpen = false)}
  />
</div>

{#if projectModal.open}
  <ProjectFormModal
    initial={projectModal.initial}
    existingCaps={projectCaps}
    currencies={ledger.catalog.currencies}
    {displayCurrency}
    onClose={() => (projectModal = { open: false })}
    onSaved={(savedName) => {
      ledger.selectedBudgetProject = savedName;
    }}
  />
{/if}

{#if closeProjectModalOpen && selectedProjectSummary}
  <CloseProjectModal
    project={selectedProjectSummary}
    projectEnvelopes={selectedProjectEnvelopes}
    defaultCloseDate={loadedAsOfDate ?? ledger.budgetAsOfDate}
    onClose={() => (closeProjectModalOpen = false)}
  />
{/if}

{#if envelopeModal.open}
  <EnvelopeFormModal
    initial={envelopeModal.initial}
    defaultProject={ledger.selectedBudgetProject}
    defaultCurrency={defaultModalCurrency}
    preset={envelopeModal.preset ?? null}
    {projects}
    accounts={ledger.catalog.accounts}
    currencies={ledger.catalog.currencies}
    asOfDate={loadedAsOfDate ?? ledger.budgetAsOfDate}
    onClose={() => (envelopeModal = { open: false })}
  />
{/if}

{#if allocationModal.open}
  <AllocationModal
    initial={allocationModal.initial ?? null}
    defaultDate={loadedAsOfDate ?? ledger.budgetAsOfDate}
    defaultCurrency={allocationModal.currency ?? defaultModalCurrency}
    defaultFromEnvelope={allocationModal.fromEnvelope ?? null}
    defaultToEnvelope={allocationModal.toEnvelope ?? null}
    defaultAmount={allocationModal.amount ?? ''}
    {pools}
    {envelopes}
    currencies={ledger.catalog.currencies}
    onClose={() => (allocationModal = { open: false })}
    onSaved={() => {
      historyRefreshBump++;
    }}
  />
{/if}

{#if onBudgetModalOpen}
  <OnBudgetAccountsModal
    accounts={ledger.catalog.accounts}
    asOfDate={overview?.asOfDate ?? ledger.budgetAsOfDate}
    budgetStartDate={overview?.budgetStartDate ?? null}
    hasExistingOnBudgetAccounts={onBudgetAccounts.length > 0}
    onClose={() => (onBudgetModalOpen = false)}
  />
{/if}

{#if settlement && overview}
  {#key overview.snapshotVersion + ':' + overview.asOfDate}
    <SettlementModal {overview} filter={settlement} onClose={() => (settlement = null)} />
  {/key}
{/if}
