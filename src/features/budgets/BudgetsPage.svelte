<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onDestroy, onMount, tick } from 'svelte';
  import type {
    BudgetAllocationDto,
    BudgetEnvelopeEvaluationDto,
    EntityId,
    ProjectBudgetSummaryDto,
    UnbudgetedOutflowItemDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { todayIso } from '../../lib/date';
  import { isZeroWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import AllocationHistoryDrawer from './AllocationHistoryDrawer.svelte';
  import AllocationModal from './AllocationModal.svelte';
  import CloseProjectModal from './CloseProjectModal.svelte';
  import CurrencyPoolStrip from './CurrencyPoolStrip.svelte';
  import EnvelopeFormModal from './EnvelopeFormModal.svelte';
  import EnvelopeRegister from './EnvelopeRegister.svelte';
  import EnvelopeDetail from './EnvelopeDetail.svelte';
  import OnBudgetAccountsModal from './OnBudgetAccountsModal.svelte';
  import ProjectFormModal from './ProjectFormModal.svelte';
  import SettlementModal from './SettlementModal.svelte';

  let projectModal = $state<
    { open: false } | { open: true; initial: ProjectBudgetSummaryDto | null }
  >({ open: false });

  let settlement = $state<{
    envelopeId?: number;
    transactionId?: number;
    status?: import('../../api/types').ResolutionStatus;
  } | null>(null);
  const queues = $derived([
    ['needsSplit', t('Split or link')],
    ['needsValue', t('Price')],
    ['needsReview', t('Review')],
  ] as const);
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
    openId = ledger.budgetEnvelopeToOpen;
    ledger.budgetEnvelopeToOpen = null;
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

  function handleAllocateEnvelope(env: BudgetEnvelopeEvaluationDto, amount?: string) {
    const prefillAmount = !isZeroWire(env.underfunded) ? env.underfunded : '';
    allocationModal = {
      open: true,
      initial: null,
      currency: env.currency,
      fromEnvelope: null,
      toEnvelope: env.id,
      amount: amount ?? prefillAmount,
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

  let register: EnvelopeRegister | undefined = $state();
  let cashPane = $state(false);
  let openId = $state<EntityId | null>(null);
  ledger.viewSnapshots.track(
    'budgets',
    () => ({ cashPane, openId }),
    (state) => {
      ({ cashPane, openId } = state);
    },
  );
  const opened = $derived(envelopes.find((env) => env.id === openId));
  const orderedIds = $derived(opened && register ? register.visibleIds() : []);
  const position = $derived(orderedIds.indexOf(opened?.id ?? -1));
  let menu = $state<HTMLDetailsElement>();
  const pendingCount = $derived(
    Object.values(overview?.pendingCounts ?? {}).reduce((sum, count) => sum + count, 0),
  );

  function openEnvelope(env: BudgetEnvelopeEvaluationDto) {
    handleSelectScope(env.project);
    openId = env.id;
  }
  function step(direction: number) {
    if (position < 0) return;
    const id = orderedIds[position + direction];
    const next = envelopes.find((e) => e.id === id);
    if (next) openEnvelope(next);
  }
  async function back() {
    const id = openId;
    openId = null;
    await tick();
    if (id !== null) register?.focusCard(id);
  }
  function newEnvelope(project: string | null, catchAllCurrency?: string) {
    handleSelectScope(project);
    register?.reveal(project);
    envelopeModal = {
      open: true,
      initial: null,
      preset: catchAllCurrency
        ? {
            name: project ? t('All Project Outflows') : t('Unplanned Buffer'),
            currency: catchAllCurrency,
            matchAllOutflows: true,
            categories: [],
          }
        : null,
    };
  }

  function keydown(event: KeyboardEvent) {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      ledger.commandPaletteOpen ||
      ledger.shortcutsHelpOpen ||
      ledger.gitBackupModalOpen ||
      ledger.activeModal.kind !== 'none' ||
      anyLocalModalOpen ||
      historyOpen
    )
      return;
    if (event.key === 'Escape' && menu?.open) {
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary')?.focus();
      return;
    }
    if (!opened) return;
    if (event.key === 'Escape') {
      if (event.target instanceof Element && event.target.closest('[role="slider"],form')) return;
      event.preventDefault();
      void back();
    } else if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      !(
        event.target instanceof Element &&
        event.target.closest(
          'input, select, textarea, [role="group"], [role="slider"], [contenteditable]',
        )
      )
    ) {
      event.preventDefault();
      step(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }
  function dismissMenu(event: Event) {
    if (menu?.open && event.target instanceof Node && !menu.contains(event.target))
      menu.open = false;
  }
</script>

<svelte:window onkeydowncapture={keydown} onpointerdown={dismissMenu} onfocusin={dismissMenu} />

<div class="budget-workspace num" data-testid="budgets-page">
  {#if snapshotStale && !ledger.budgetLoading}
    <div
      data-testid="budget-stale-banner"
      class="flex flex-wrap items-center justify-between gap-3 rounded-[2px] border border-dashed border-negative/60 bg-negative-soft px-3.5 py-2.5 text-body text-negative"
      role="alert"
    >
      <span class="flex items-center gap-2">
        <Icon name="alert-octagon" size={14} />
        <span>
          {#if ledger.budgetError}
            {t(
              'Failed to evaluate budgets for {0}: {1}',
              ledger.budgetAsOfDate,
              ledger.budgetError,
            )}
            {#if loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate}
              {t('(showing snapshot from {0}; mutations paused)', loadedAsOfDate)}
            {/if}
          {:else}
            {t(
              'Budget balances are still showing {0} instead of requested {1}; mutations are paused until reloaded.',
              loadedAsOfDate,
              ledger.budgetAsOfDate,
            )}
          {/if}
        </span>
      </span>
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="budget-stale-retry-btn"
          onclick={() => void ledger.refreshBudgetOverview()}
          class="rounded-[1.5px] border border-negative/50 bg-slip px-2 py-0.5 text-note font-bold text-negative"
        >
          {t('Retry')}
        </button>
        {#if (loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate) || ledger.budgetAsOfDate !== todayIso()}
          <button
            type="button"
            data-testid="budget-stale-reset-date-btn"
            onclick={() => void ledger.setBudgetAsOfDate(loadedAsOfDate ?? todayIso())}
            class="rounded-[1.5px] border border-border-strong bg-paper px-2 py-0.5 text-note font-bold text-ink"
          >
            {t(
              'Reset Date ({0})',
              loadedAsOfDate && loadedAsOfDate !== ledger.budgetAsOfDate
                ? loadedAsOfDate
                : t('Today'),
            )}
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
          <h2 class="ink-display text-amount text-ink">
            {t('Define Your On-Budget Cash & Credit Card Boundary')}
          </h2>
          <p class="mt-1 text-compact text-ink-secondary">
            {t('Mark your checking accounts, cash wallets, and everyday credit cards as')}
            <strong>{t('On-Budget')}</strong>
            {t(
              "to populate each currency's Ready-to-Assign pool. Your accounting journals remain untouched.",
            )}
          </p>
        </div>
        <button
          type="button"
          disabled={dateMutationsDisabled}
          data-testid="onboarding-choose-accounts-btn"
          onclick={() => (onBudgetModalOpen = true)}
          class="inline-flex items-center gap-1.5 rounded-[2px] border border-ink bg-ink px-3 py-1.5 text-compact font-bold text-slip hover:opacity-90 disabled:opacity-40"
        >
          <Icon name="scale" size={12.5} />
          <span>{t('Choose On-Budget Accounts')}</span>
        </button>
      </div>
    </div>
  {/if}

  <div class="browse" class:cash={cashPane} hidden={!!opened}>
    <div class="panes">
      <button type="button" aria-pressed={!cashPane} onclick={() => (cashPane = false)}
        >{t('Envelopes')}</button
      >
      <button type="button" aria-pressed={cashPane} onclick={() => (cashPane = true)}
        >{t('Cash flow')}</button
      >
    </div>
    <aside aria-label={t('Currency cash flow')}>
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
    </aside>
    <article>
      <EnvelopeRegister
        bind:this={register}
        {envelopes}
        {projects}
        {pools}
        budgetStartDate={overview?.budgetStartDate ?? null}
        asOfDate={loadedAsOfDate ?? ledger.budgetAsOfDate}
        selectedProject={ledger.selectedBudgetProject}
        selectedCurrency={ledger.selectedBudgetCurrency}
        mutationsLocked={dateMutationsDisabled}
        onOpen={openEnvelope}
        onSelectScope={handleSelectScope}
        onNewEnvelope={newEnvelope}
        onNewProject={() => (projectModal = { open: true, initial: null })}
        onEditProject={(project) => {
          handleSelectScope(project.name);
          projectModal = { open: true, initial: project };
        }}
        onCloseProject={(project) => {
          handleSelectScope(project.name);
          closeProjectModalOpen = true;
        }}
        onReopenProject={(project) => void ledger.reopenProject(project)}
      >
        {#snippet payments()}
          {#if overview}
            <details class="payments" data-testid="budget-resolution-queue" bind:this={menu}>
              <summary class:pending={pendingCount > 0}
                >{t('Payments{0}', pendingCount ? ' · ' + pendingCount : '')}</summary
              >
              <div class="options">
                {#each queues as [status, label]}
                  <button
                    type="button"
                    disabled={!overview.pendingCounts[status]}
                    onclick={() => {
                      if (menu) menu.open = false;
                      settlement = { status };
                    }}>{label} · {overview.pendingCounts[status] ?? 0}</button
                  >
                {/each}
                <button
                  type="button"
                  onclick={() => {
                    if (menu) menu.open = false;
                    settlement = {};
                  }}>{t('All payments & history →')}</button
                >
              </div>
            </details>
          {/if}
        {/snippet}
      </EnvelopeRegister>
    </article>
  </div>
  {#if opened && overview}
    {@const env = opened}
    {#key env.id + ':' + overview.asOfDate + ':' + env.currency}
      <EnvelopeDetail
        {env}
        {overview}
        mutationsLocked={dateMutationsDisabled}
        canPrevious={position > 0}
        canNext={position >= 0 && position < orderedIds.length - 1}
        onPrevious={() => step(-1)}
        onNext={() => step(1)}
        onBack={() => void back()}
        onEdit={() => (envelopeModal = { open: true, initial: env })}
        onAllocate={(amount?: string) => handleAllocateEnvelope(env, amount)}
        onResolve={() => (settlement = { envelopeId: env.id })}
        onHistory={() => handleOpenEnvelopeHistory(env)}
        onArchive={async () => {
          if (await ledger.archiveBudgetEnvelope(env, !env.archived)) await back();
        }}
        onDelete={async () => {
          if (await ledger.deleteBudgetEnvelope(env.id, env.name)) await back();
        }}
        onDrillActivity={(selection) => void ledger.drillBudgetEnvelopeToTransactions(selection)}
      />
    {/key}
  {/if}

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
      handleSelectScope(savedName);
      register?.reveal(savedName);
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
    budgetStartDate={overview?.budgetStartDate ?? null}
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

<style>
  .budget-workspace {
    --bar-spent: #b4552b;
    --bar-assigned: #31659a;
    --bar-open: #d9d3c5;
    --bar-marker: #655c50;
    --spent-ink: #9c421d;
    --gutter: clamp(16px, 1.75vw, 31px);
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: var(--bg-paper);
  }
  :global([data-theme='dark']) .budget-workspace {
    --bar-spent: #d67745;
    --bar-assigned: #5c97d0;
    --bar-open: #49453f;
    --bar-marker: #ded5c2;
    --spent-ink: #ffa375;
  }
  .browse:not([hidden]) {
    flex: 1;
    display: grid;
    min-height: 0;
    grid-template-columns: clamp(340px, 31vw, 540px) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }
  aside,
  article {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  aside {
    background: var(--bg-slip);
    border-right: 3px double var(--border-strong);
  }
  .panes {
    display: none;
  }
  .payments {
    position: relative;
    margin-left: auto;
  }
  .payments summary {
    color: var(--accent-primary);
    font-weight: bold;
    cursor: pointer;
  }
  .payments summary.pending {
    color: var(--semantic-warning);
  }
  .options {
    position: absolute;
    top: calc(100% + 5px);
    right: 0;
    z-index: 5;
    display: grid;
    min-width: 200px;
    padding: 5px;
    background: var(--bg-slip);
    border: 1px solid var(--border-strong);
    box-shadow: 0 4px 12px #1c19161a;
  }
  .options button {
    text-align: left;
    cursor: pointer;
    padding: 6px 10px;
    font-size: 13px;
  }
  .options button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .options button:hover:not(:disabled) {
    background: var(--bg-surface-hover);
  }
  .options button:last-child {
    border-top: 1px solid var(--border-default);
    font-weight: bold;
    color: var(--accent-primary);
  }
  @media (max-width: 960px) {
    .browse:not([hidden]) {
      grid-template-columns: 305px minmax(0, 1fr);
    }
    .budget-workspace {
      --gutter: 12px;
    }
  }
  @media (max-width: 740px) {
    .browse:not([hidden]) {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
    }
    .panes {
      display: flex;
      border-bottom: 1px solid var(--border-default);
    }
    .panes button {
      flex: 1;
      font-size: 14px;
      min-height: 44px;
      font-weight: bold;
      border-bottom: 2px solid transparent;
    }
    .panes button[aria-pressed='true'] {
      color: var(--accent-primary);
      border-bottom-color: currentColor;
    }
    .browse:not(.cash) aside,
    .cash article {
      display: none;
    }
    aside {
      border-right: 0;
    }
    .payments {
      order: 5;
    }
    .options button {
      min-height: 44px;
    }
  }
</style>
