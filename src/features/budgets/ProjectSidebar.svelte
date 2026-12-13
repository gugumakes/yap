<script lang="ts">
  import type { BudgetEnvelopeEvaluationDto, ProjectBudgetSummaryDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { isNegativeWire, isZeroWire } from '../../lib/decimal';

  let {
    projects,
    envelopes,
    selectedProject,
    mutationsLocked,
    onSelectScope,
    onNewProject,
  }: {
    projects: readonly ProjectBudgetSummaryDto[];
    envelopes: readonly BudgetEnvelopeEvaluationDto[];
    selectedProject: string | null;
    mutationsLocked: boolean;
    onSelectScope: (project: string | null) => void;
    onNewProject: () => void;
  } = $props();

  let closedExpanded = $state(false);

  type ScopeHealth = 'overspent' | 'underfunded' | 'funded' | 'idle';

  function evaluateScopeHealth(scopeProject: string | null): {
    health: ScopeHealth;
    activeCount: number;
    overspentCount: number;
    underfundedCount: number;
  } {
    let activeCount = 0;
    let overspentCount = 0;
    let underfundedCount = 0;

    for (const env of envelopes) {
      if (env.project !== scopeProject || env.archived) continue;
      activeCount++;
      if (env.available !== null && isNegativeWire(env.available)) {
        overspentCount++;
      } else if (!isZeroWire(env.underfunded)) {
        underfundedCount++;
      }
    }

    const health: ScopeHealth =
      overspentCount > 0
        ? 'overspent'
        : underfundedCount > 0
          ? 'underfunded'
          : activeCount > 0
            ? 'funded'
            : 'idle';

    return { health, activeCount, overspentCount, underfundedCount };
  }

  function healthDotClass(health: ScopeHealth): string {
    switch (health) {
      case 'overspent':
        return 'bg-negative';
      case 'underfunded':
        return 'bg-warning';
      case 'funded':
        return 'bg-positive';
      case 'idle':
        return 'bg-border-strong';
    }
  }

  function formatProjectDates(proj: ProjectBudgetSummaryDto): string | null {
    if (proj.startDate && proj.endDate) {
      return `${proj.startDate} ~ ${proj.endDate}`;
    }
    if (proj.startDate) {
      return `From ${proj.startDate}`;
    }
    if (proj.endDate) {
      return `Until ${proj.endDate}`;
    }
    return null;
  }

  const generalStats = $derived(evaluateScopeHealth(null));
  const activeProjects = $derived(projects.filter((p) => p.status === 'active'));
  const closedProjects = $derived(projects.filter((p) => p.status !== 'active'));
  const isSelectedInClosed = $derived(
    selectedProject !== null && closedProjects.some((p) => p.name === selectedProject),
  );
  const showClosedList = $derived(closedExpanded || isSelectedInClosed);
</script>

<aside
  class="flex w-full shrink-0 flex-col border-b border-border bg-paper md:w-[244px] md:border-r-[3px] md:border-b-0 md:border-double"
  data-testid="budget-project-sidebar"
  aria-label="Budget scopes and projects"
>
  <div
    class="flex items-center justify-between gap-2 border-b border-dashed border-border px-3 py-2.5"
  >
    <span class="num text-caption font-bold uppercase tracking-[0.08em] text-ink-muted">
      Budget Scopes
    </span>
    <button
      type="button"
      disabled={mutationsLocked}
      onclick={onNewProject}
      data-testid="new-project-btn"
      class="inline-flex h-[24px] items-center gap-1 rounded-[2px] border border-border-strong bg-slip px-2 text-note font-bold text-ink hover:border-ink hover:bg-surface-hover disabled:opacity-40"
    >
      <Icon name="plus" size={11} />
      <span>New Project</span>
    </button>
  </div>

  <div class="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
    <!-- Fixed General Scope -->
    <div>
      <button
        type="button"
        data-testid="scope-general"
        aria-current={selectedProject === null ? 'true' : undefined}
        onclick={() => onSelectScope(null)}
        class="flex w-full flex-col gap-1 rounded-[2px] border px-2.5 py-2 text-left {selectedProject ===
        null
          ? 'border-ink border-t-2 bg-slip shadow-[0_1px_2px_rgba(28,25,22,0.06)]'
          : 'border-transparent hover:border-border hover:bg-surface-hover/65'}"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="flex items-center gap-2">
            <span
              class="h-[6px] w-[6px] shrink-0 rounded-[1px] {healthDotClass(generalStats.health)}"
            ></span>
            <span class="ink-display text-lead text-ink">General</span>
          </span>
          <span class="num text-caption font-bold text-ink-muted">
            {generalStats.activeCount}
            {generalStats.activeCount === 1 ? 'env' : 'envs'}
          </span>
        </div>
        <div
          class="flex flex-wrap items-center justify-between gap-1.5 pl-3.5 text-note text-ink-muted"
        >
          <span>Everyday &amp; savings</span>
          {#if generalStats.overspentCount > 0}
            <span
              class="num rounded-[1.5px] bg-negative-soft px-1 py-[0.5px] text-caption font-bold text-negative"
            >
              {generalStats.overspentCount} overspent
            </span>
          {:else if generalStats.underfundedCount > 0}
            <span
              class="num rounded-[1.5px] bg-warning-soft px-1 py-[0.5px] text-caption font-bold text-warning"
            >
              {generalStats.underfundedCount} underfunded
            </span>
          {/if}
        </div>
      </button>
    </div>

    <!-- Active Projects -->
    <div>
      <div
        class="mb-1 flex items-center justify-between px-1.5 text-caption font-bold uppercase tracking-[0.08em] text-ink-muted"
      >
        <span>Active Projects</span>
        <span class="num">{activeProjects.length}</span>
      </div>

      {#if activeProjects.length === 0}
        <div
          class="rounded-[2px] border border-dashed border-border px-2.5 py-2 text-note text-ink-muted"
        >
          No active projects.
        </div>
      {:else}
        <div class="space-y-1">
          {#each activeProjects as proj (proj.name)}
            {@const stats = evaluateScopeHealth(proj.name)}
            {@const selected = selectedProject === proj.name}
            {@const dateLabel = formatProjectDates(proj)}
            <button
              type="button"
              data-testid={`scope-project-${proj.name}`}
              aria-current={selected ? 'true' : undefined}
              onclick={() => onSelectScope(proj.name)}
              class="flex w-full flex-col gap-1 rounded-[2px] border px-2.5 py-2 text-left {selected
                ? 'border-ink border-t-2 bg-slip shadow-[0_1px_2px_rgba(28,25,22,0.06)]'
                : 'border-transparent hover:border-border hover:bg-surface-hover/65'}"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="flex min-w-0 items-center gap-2">
                  <span
                    class="h-[6px] w-[6px] shrink-0 rounded-[1px] {healthDotClass(stats.health)}"
                  ></span>
                  <span class="wrap-anywhere text-body font-bold text-ink">{proj.name}</span>
                </span>
                <span
                  class="num shrink-0 rounded-[1.5px] border border-positive/40 bg-positive-soft px-1 py-[0.5px] text-stamp font-bold uppercase tracking-[0.05em] text-positive"
                >
                  Active
                </span>
              </div>

              <div
                class="flex flex-wrap items-center justify-between gap-1.5 pl-3.5 text-caption text-ink-muted"
              >
                <span class="num">{dateLabel ?? 'Open dates'}</span>
                {#if stats.overspentCount > 0}
                  <span class="num shrink-0 font-bold text-negative">
                    {stats.overspentCount} over
                  </span>
                {:else if stats.underfundedCount > 0}
                  <span class="num shrink-0 font-bold text-warning">
                    {stats.underfundedCount} under
                  </span>
                {:else if proj.currencies.length > 0}
                  <span class="num shrink-0">
                    {proj.currencies.map((c) => c.currency).join(' · ')}
                  </span>
                {/if}
              </div>
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <!-- Collapsible Closed / Archived Projects -->
    {#if closedProjects.length > 0}
      <div class="border-t border-dashed border-border pt-2">
        <button
          type="button"
          data-testid="toggle-closed-projects"
          aria-expanded={showClosedList}
          onclick={() => (closedExpanded = !showClosedList)}
          class="flex w-full items-center justify-between rounded-[1.5px] px-1.5 py-1 text-caption font-bold uppercase tracking-[0.08em] text-ink-muted hover:bg-surface-hover hover:text-ink"
        >
          <span class="flex items-center gap-1">
            <Icon
              name={showClosedList ? 'chevron-down' : 'chevron-right'}
              size={11}
              class="text-ink-muted"
            />
            <span>Closed / Archived</span>
          </span>
          <span class="num">{closedProjects.length}</span>
        </button>

        {#if showClosedList}
          <div class="mt-1 space-y-1">
            {#each closedProjects as proj (proj.name)}
              {@const stats = evaluateScopeHealth(proj.name)}
              {@const selected = selectedProject === proj.name}
              {@const dateLabel = formatProjectDates(proj)}
              <button
                type="button"
                data-testid={`scope-project-${proj.name}`}
                aria-current={selected ? 'true' : undefined}
                onclick={() => onSelectScope(proj.name)}
                class="flex w-full flex-col gap-1 rounded-[2px] border px-2.5 py-1.5 text-left {selected
                  ? 'border-ink border-t-2 bg-slip shadow-[0_1px_2px_rgba(28,25,22,0.06)]'
                  : 'border-transparent opacity-80 hover:border-border hover:bg-surface-hover/65 hover:opacity-100'}"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="flex min-w-0 items-center gap-2">
                    <span
                      class="h-[6px] w-[6px] shrink-0 rounded-[1px] {healthDotClass(stats.health)}"
                    ></span>
                    <span class="wrap-anywhere text-compact font-bold text-ink-secondary">
                      {proj.name}
                    </span>
                  </span>
                  <span
                    class="num shrink-0 rounded-[1.5px] border border-border-strong bg-surface-subtle px-1 py-[0.5px] text-stamp font-bold uppercase tracking-[0.05em] text-ink-muted"
                  >
                    {proj.status}
                  </span>
                </div>
                {#if dateLabel}
                  <div class="num pl-3.5 text-caption text-ink-muted">
                    {dateLabel}
                  </div>
                {/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
</aside>
