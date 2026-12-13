<script lang="ts">
  import type { ProjectBudgetSummaryDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import {
    compareExact,
    defaultDisplayDecimals,
    divRoundHalfToEven,
    formatAmountDisplay,
    isNegativeWire,
    isPositiveExact,
    isZeroWire,
    parseExactDecimal,
    pow10,
  } from '../../lib/decimal';

  let {
    project,
    selectedCurrency,
    mutationsLocked,
    onEditProject,
    onCloseProject,
    onReopenProject,
  }: {
    project: ProjectBudgetSummaryDto;
    selectedCurrency: string | null;
    mutationsLocked: boolean;
    onEditProject: () => void;
    onCloseProject: () => void;
    onReopenProject: () => void;
  } = $props();

  const visibleCurrencies = $derived(
    selectedCurrency
      ? project.currencies.filter((c) => c.currency === selectedCurrency)
      : project.currencies,
  );

  function fmt(amount: string | null, currency: string): string {
    if (amount === null) return 'Pending';
    return formatAmountDisplay(amount, {
      minDecimals: defaultDisplayDecimals(currency),
    });
  }

  /**
   * Pure BigInt percentage (0..100 clamped for bar width, plus exact integer pct) without JS floats.
   */
  function computeProgressPct(
    numeratorWire: string | null,
    denominatorWire: string | null,
  ): {
    barWidthPct: number;
    exactPct: number | null;
    exceeded: boolean;
  } {
    if (!numeratorWire || !denominatorWire)
      return { barWidthPct: 0, exactPct: null, exceeded: false };
    const num = parseExactDecimal(numeratorWire);
    const den = parseExactDecimal(denominatorWire);
    if (!num || !den || !isPositiveExact(den)) {
      return { barWidthPct: 0, exactPct: null, exceeded: false };
    }
    if (num.mantissa <= 0n) {
      return { barWidthPct: 0, exactPct: 0, exceeded: false };
    }
    const exceeded = compareExact(num, den) > 0;
    const scaledNum = num.mantissa * 100n * pow10(den.scale);
    const scaledDen = den.mantissa * pow10(num.scale);
    const pct = Number(divRoundHalfToEven(scaledNum, scaledDen));
    return {
      barWidthPct: Math.max(0, Math.min(100, pct)),
      exactPct: pct,
      exceeded,
    };
  }
</script>

<section
  data-testid="project-budget-header"
  class="rounded-[2px] border border-border border-t-2 border-t-ink bg-slip p-3.5"
>
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-2">
        <Icon name="folder" size={14} class="text-ink-secondary" />
        <h2 class="ink-display text-[16px] leading-tight text-ink">{project.name}</h2>
        <span
          class="num rounded-[1.5px] border px-1.5 py-[1px] text-[9.5px] font-bold uppercase tracking-[0.06em] {project.status ===
          'active'
            ? 'border-positive/45 bg-positive-soft text-positive'
            : 'border-border-strong bg-surface-subtle text-ink-muted'}"
        >
          {project.status}
        </span>
        {#if project.startDate || project.endDate}
          <span class="num text-[11px] text-ink-muted">
            {project.startDate ?? 'Start'} to {project.endDate ?? 'Ongoing'}
          </span>
        {/if}
      </div>
      {#if project.description}
        <p class="mt-1 text-[11.5px] text-ink-secondary">{project.description}</p>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        disabled={mutationsLocked}
        data-testid="edit-project-btn"
        onclick={onEditProject}
        class="inline-flex h-[26px] items-center gap-1 rounded-[2px] border border-border bg-paper px-2.5 text-[11px] font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-40"
      >
        <Icon name="edit" size={11.5} />
        <span>Edit &amp; Caps</span>
      </button>

      {#if project.status === 'active'}
        <button
          type="button"
          disabled={mutationsLocked}
          data-testid="close-project-btn"
          onclick={onCloseProject}
          class="inline-flex h-[26px] items-center gap-1 rounded-[2px] border border-border-strong bg-paper px-2.5 text-[11px] font-bold text-ink hover:border-ink hover:bg-surface-hover disabled:opacity-40"
        >
          <Icon name="check-circle" size={11.5} />
          <span>Close Project</span>
        </button>
      {:else}
        <button
          type="button"
          disabled={mutationsLocked}
          data-testid="reopen-project-btn"
          onclick={onReopenProject}
          class="inline-flex h-[26px] items-center gap-1 rounded-[2px] border border-ink bg-ink px-2.5 text-[11px] font-bold text-slip hover:opacity-90 disabled:opacity-40"
        >
          <Icon name="refresh" size={11.5} />
          <span>Reopen Project</span>
        </button>
      {/if}
    </div>
  </div>

  {#if visibleCurrencies.length > 0}
    <div
      class="mt-3 grid grid-cols-1 gap-2.5 border-t border-dashed border-border pt-3 lg:grid-cols-2"
    >
      {#each visibleCurrencies as summary (summary.currency)}
        {@const capProg = computeProgressPct(summary.assignedTotal, summary.capTarget)}
        {@const spentProg = computeProgressPct(summary.activityTotal, summary.assignedTotal)}
        <div
          data-testid={`project-cap-card-${summary.currency}`}
          class="rounded-[2px] border border-border bg-paper p-2.5"
        >
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <span class="num font-bold uppercase tracking-[0.06em] text-ink">
              {summary.currency} Project Rollup
            </span>
            <span
              class="num font-bold {summary.availableTotal !== null &&
              isNegativeWire(summary.availableTotal)
                ? 'text-negative'
                : 'text-positive'}"
            >
              Reserved {fmt(summary.reservedTotal, summary.currency)} · Available {fmt(
                summary.availableTotal,
                summary.currency,
              )}
              {summary.currency}
            </span>
          </div>

          {#if summary.capTarget !== null}
            <div class="mt-2">
              <div class="flex items-center justify-between text-[10.5px]">
                <span class="text-ink-secondary">Assigned vs Cap Target</span>
                <span class="num {capProg.exceeded ? 'font-bold text-warning' : 'text-ink'}">
                  {fmt(summary.assignedTotal, summary.currency)} / {fmt(
                    summary.capTarget,
                    summary.currency,
                  )}
                  {#if capProg.exactPct !== null}
                    ({capProg.exactPct}%)
                  {/if}
                </span>
              </div>
              <div class="mt-1 h-[5px] w-full overflow-hidden rounded-[1px] bg-surface-subtle">
                <div
                  class="h-full {capProg.exceeded ? 'bg-warning' : 'bg-accent'}"
                  style={`width: ${capProg.barWidthPct}%;`}
                ></div>
              </div>
            </div>
          {/if}

          <div class="mt-2">
            <div class="flex items-center justify-between text-[10.5px]">
              <span class="text-ink-secondary">Spent vs Assigned</span>
              <span class="num {spentProg.exceeded ? 'font-bold text-negative' : 'text-ink'}">
                {fmt(summary.activityTotal, summary.currency)} / {fmt(
                  summary.assignedTotal,
                  summary.currency,
                )}
                {#if spentProg.exactPct !== null}
                  ({spentProg.exactPct}%)
                {/if}
              </span>
            </div>
            <div class="mt-1 h-[5px] w-full overflow-hidden rounded-[1px] bg-surface-subtle">
              <div
                class="h-full {spentProg.exceeded ? 'bg-negative' : 'bg-positive'}"
                style={`width: ${spentProg.barWidthPct}%;`}
              ></div>
            </div>
          </div>

          {#if !isZeroWire(summary.scheduledTotal) || !isZeroWire(summary.unbudgetedOutflowTotal)}
            <div class="mt-1.5 flex flex-wrap items-center gap-3 text-[10px] text-ink-muted">
              {#if !isZeroWire(summary.scheduledTotal)}
                <span class="num">
                  Scheduled: {fmt(summary.scheduledTotal, summary.currency)}
                  {summary.currency}
                </span>
              {/if}
              {#if !isZeroWire(summary.unbudgetedOutflowTotal)}
                <span class="num font-bold text-warning">
                  Unbudgeted: {fmt(summary.unbudgetedOutflowTotal, summary.currency)}
                  {summary.currency}
                </span>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>
