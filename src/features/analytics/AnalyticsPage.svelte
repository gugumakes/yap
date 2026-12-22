<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { t } from '../../lib/i18n/index.svelte';
  import { ledger, type AnalyticsTab } from '../../state/ledger.svelte';
  const loadTab = {
    cashflow: () => import('./CashflowTab.svelte'),
    breakdown: () => import('./BreakdownTab.svelte'),
    networth: () => import('./NetWorthTab.svelte'),
    activity: () => import('./ActivityProjectsTab.svelte'),
  };
  const tabComponent = $derived(loadTab[ledger.analyticsTab]());

  const SUB_TABS: readonly { id: AnalyticsTab; label: string }[] = $derived([
    { id: 'cashflow', label: t('Cashflow') },
    { id: 'breakdown', label: t('Breakdown') },
    { id: 'networth', label: t('Net Worth') },
    { id: 'activity', label: t('Activity & Projects') },
  ]);

  const hasCurrentTabData = $derived.by(() => {
    switch (ledger.analyticsTab) {
      case 'cashflow':
        return ledger.cashflowAnalytics !== null;
      case 'breakdown':
        return ledger.hierarchyBreakdown !== null;
      case 'networth':
        return ledger.netWorthAnalytics !== null;
      case 'activity':
        return ledger.activityAnalytics !== null;
    }
  });

  function handleTabKeyDown(e: KeyboardEvent, idx: number) {
    if (e.metaKey || e.ctrlKey) return;
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (idx + step + SUB_TABS.length) % SUB_TABS.length;
    (e.currentTarget as HTMLButtonElement).parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
    void ledger.setAnalyticsTab(SUB_TABS[next]!.id);
  }
  let viewport: HTMLElement;
  ledger.viewSnapshots.track(
    'analytics',
    () => ({ scrollTop: viewport?.scrollTop ?? 0 }),
    (state) => {
      void restoreScroll(viewport, state.scrollTop);
    },
  );
</script>

<section
  class="min-h-0 flex-1 overflow-y-auto bg-desk"
  bind:this={viewport}
  data-testid="analytics-page"
>
  <div class="mx-auto w-full max-w-[1260px] p-4">
    <div
      class="ledger-spine rounded-[3px] border border-border bg-paper py-4 pr-5 shadow-[0_1px_3px_rgba(28,25,22,0.08)]"
    >
      <!-- Sheet Header & Folder Sub-Tabs -->
      <div class="mb-4 border-b border-border pb-0">
        <div class="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <div class="flex flex-wrap items-baseline gap-2.5">
            <h1 class="ink-display text-title leading-[1.15] tracking-[0.01em] text-ink">
              {t('Analytics & Plotter Reports')}
            </h1>
            <span class="num text-note uppercase tracking-[0.06em] text-ink-muted">
              {t(
                '{0} · as of {1}',
                ledger.summary?.displayCurrency ?? 'CNY',
                ledger.effectiveAsOfDate,
              )}
            </span>
          </div>

          <div class="flex items-center gap-2">
            {#if ledger.hasActiveFilter}
              <span
                class="num rounded-[1.5px] border border-dashed border-accent/60 bg-accent-soft px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-accent"
              >
                {t('FILTERED SCOPE')}
              </span>
            {/if}
            {#if ledger.analyticsLoading}
              <span
                data-testid="analytics-loading-stamp"
                class="num rounded-[1.5px] border border-dashed border-border-strong bg-surface-subtle px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
              >
                {t('COMPUTING…')}
              </span>
            {/if}
          </div>
        </div>

        <div
          class="flex flex-wrap items-end gap-1"
          role="tablist"
          aria-label={t('Analytics views')}
        >
          {#each SUB_TABS as tab, idx (tab.id)}
            {@const active = ledger.analyticsTab === tab.id}
            <button
              type="button"
              role="tab"
              aria-selected={active}
              tabindex={active ? 0 : -1}
              data-testid={`analytics-tab-${tab.id}`}
              onclick={() => void ledger.setAnalyticsTab(tab.id)}
              onkeydown={(e) => handleTabKeyDown(e, idx)}
              class="relative -mb-px rounded-t-[3px] px-3 py-1.5 text-body {active
                ? 'border border-border border-t-2 border-b-paper border-t-ink bg-paper font-bold text-ink'
                : 'border border-transparent text-ink-secondary hover:border-border/80 hover:bg-surface-hover/65 hover:text-ink'}"
            >
              {tab.label}
            </button>
          {/each}
        </div>
      </div>

      {#if ledger.analyticsError}
        <div
          data-testid="analytics-error-banner"
          class="mb-4 flex items-center justify-between gap-3 rounded-[3px] border border-dashed border-negative/65 bg-negative-soft px-3 py-2 text-compact text-negative"
        >
          <span>{t('Failed to compute analytics report: {0}', ledger.analyticsError)}</span>
          <button
            type="button"
            onclick={() => void ledger.refreshActiveAnalytics()}
            class="num shrink-0 rounded-[1.5px] border border-negative/55 bg-slip px-2 py-0.5 text-caption font-bold uppercase text-negative hover:bg-paper"
          >
            {t('Retry')}
          </button>
        </div>
      {/if}

      {#if !hasCurrentTabData && ledger.analyticsLoading}
        <div class="space-y-4 py-4">
          <div class="h-16 motion-safe:animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
          <div class="h-64 motion-safe:animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
        </div>
      {:else if !ledger.analyticsError}
        {#await tabComponent then { default: Tab }}
          <Tab />
        {:catch error}
          <p role="alert" class="text-negative">
            {t('Could not open this report. {0}', String(error))}
          </p>
        {/await}
      {/if}
    </div>
  </div>
</section>
