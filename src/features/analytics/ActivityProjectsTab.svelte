<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { ActivityDimension } from '../../api/types';
  import CalendarHeatmapChart from '../../lib/charts/CalendarHeatmapChart.svelte';
  import ChartFrame from '../../lib/charts/ChartFrame.svelte';
  import DimensionBarChart from '../../lib/charts/DimensionBarChart.svelte';
  import UpcomingRunwayChart from '../../lib/charts/UpcomingRunwayChart.svelte';
  import { getInkPatterns, nextChartUid } from '../../lib/charts/patterns';
  import { ledger } from '../../state/ledger.svelte';

  const legendPatterns = getInkPatterns(nextChartUid('act-legend'));

  const DIMENSION_TABS: readonly { id: ActivityDimension; label: string }[] = $derived([
    { id: 'project', label: t('Projects') },
    { id: 'tag', label: t('Tags') },
    { id: 'payee', label: t('Payees') },
  ]);

  const UPCOMING_OPTIONS: readonly (6 | 12)[] = [6, 12];

  const act = $derived(ledger.activityAnalytics);

  function handleDrillDimension(dim: ActivityDimension, key: string) {
    if (dim === 'project') {
      void ledger.drillToTransactions({ project: key });
    } else if (dim === 'tag') {
      void ledger.drillToTransactions({ tag: key });
    } else {
      void ledger.drillToTransactions({ payee: key });
    }
  }
</script>

{#if act}
  <div data-testid="analytics-activity-tab">
    <!-- Section 1: Annual Daily Spending Calendar Heatmap -->
    <ChartFrame
      title={t('Annual Daily Spending Heatmap')}
      subtitle={t(
        '{0} · {1} active {2}',
        act.year,
        act.dailyCalendar.length,
        act.dailyCalendar.length === 1 ? t('day') : t('days'),
      )}
      testId="activity-calendar-frame"
    >
      {#snippet controls()}
        {#if act.availableYears.length > 0}
          <select
            aria-label={t('Calendar heatmap year')}
            value={act.year}
            onchange={(e) => void ledger.setAnalyticsActivityYear(Number(e.currentTarget.value))}
            class="num rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note"
          >
            {#each act.availableYears.includes(act.year) ? act.availableYears : [act.year, ...act.availableYears] as year (year)}
              <option value={year}>{year}</option>
            {/each}
          </select>
        {/if}
      {/snippet}

      {#snippet children(frameWidth)}
        <CalendarHeatmapChart
          year={act.year}
          cells={act.dailyCalendar}
          asOfDate={act.asOfDate}
          displayCurrency={act.displayCurrency}
          width={frameWidth}
          onSelectDate={(date) => void ledger.drillToSingleDate(date)}
        />
      {/snippet}
    </ChartFrame>

    <!-- Section 2: Projects / Tags / Payees Breakdown -->
    <ChartFrame
      title={t('Dimension Breakdown ({0})', t(act.dimension))}
      subtitle={t('as of {0} · {1}', act.asOfDate, act.displayCurrency)}
      empty={act.dimensionItems.length === 0}
      emptyMessage={t('No {0} activity recorded in this scope.', t(act.dimension))}
      testId="activity-dimension-frame"
    >
      {#snippet controls()}
        <div
          class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
          role="group"
          aria-label={t('Activity breakdown dimension')}
        >
          {#each DIMENSION_TABS as tab, idx (tab.id)}
            <button
              type="button"
              data-testid={`activity-dim-${tab.id}`}
              aria-pressed={act.dimension === tab.id}
              onclick={() => void ledger.setAnalyticsActivityDimension(tab.id)}
              class="px-2.5 py-0.5 {idx > 0 ? 'border-l border-border' : ''} {act.dimension ===
              tab.id
                ? 'bg-ink font-bold text-slip'
                : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
            >
              {tab.label}
            </button>
          {/each}
        </div>
      {/snippet}

      {#snippet children(frameWidth)}
        <DimensionBarChart
          dimension={act.dimension}
          items={act.dimensionItems}
          selectedProject={ledger.analyticsSelectedProject}
          projectDetail={act.projectDetail}
          width={frameWidth}
          onSelectProject={(proj) => void ledger.setAnalyticsSelectedProject(proj)}
          onDrillDimension={handleDrillDimension}
        />
      {/snippet}
    </ChartFrame>

    <!-- Section 3: Upcoming Commitments Runway -->
    <ChartFrame
      title={t('Upcoming Commitments Runway')}
      subtitle={t(
        'Scheduled after {0} · {1}M horizon',
        act.asOfDate,
        ledger.analyticsUpcomingMonths,
      )}
      bordered={false}
      empty={act.upcomingCommitments.length === 0}
      emptyMessage={t(
        'No future installments (^inst-), recurring (^rep-), or scheduled expense entries beyond {0}.',
        act.asOfDate,
      )}
      testId="activity-upcoming-frame"
    >
      {#snippet legend()}
        <div
          class="num flex flex-wrap items-center gap-3 text-caption text-ink-muted"
          data-testid="upcoming-legend"
        >
          <span class="inline-flex items-center gap-1">
            <span class="h-2.5 w-2.5 bg-accent"></span>
            <span>^inst-</span>
          </span>
          <span class="inline-flex items-center gap-1">
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <defs>
                <pattern
                  id={legendPatterns.hatch45.id}
                  width={legendPatterns.hatch45.width}
                  height={legendPatterns.hatch45.height}
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(45)"
                >
                  <rect
                    width={legendPatterns.hatch45.width}
                    height={legendPatterns.hatch45.height}
                    fill="var(--bg-paper)"
                  />
                  <line
                    x1="0"
                    y1="0"
                    x2="0"
                    y2={legendPatterns.hatch45.height}
                    stroke="var(--text-primary)"
                    stroke-width={legendPatterns.hatch45.strokeWidth}
                  />
                </pattern>
              </defs>
              <rect
                x="0.5"
                y="0.5"
                width="9"
                height="9"
                fill="url(#{legendPatterns.hatch45.id})"
                stroke="var(--text-primary)"
                stroke-width="1"
              />
            </svg>
            <span>^rep-</span>
          </span>
          <span class="inline-flex items-center gap-1">
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <defs>
                <pattern
                  id={legendPatterns.dotsMuted.id}
                  width={legendPatterns.dotsMuted.width}
                  height={legendPatterns.dotsMuted.height}
                  patternUnits="userSpaceOnUse"
                >
                  <rect
                    width={legendPatterns.dotsMuted.width}
                    height={legendPatterns.dotsMuted.height}
                    fill="var(--bg-surface-subtle)"
                  />
                  <rect x="1.5" y="1.5" width="1.6" height="1.6" fill="var(--text-muted)" />
                </pattern>
              </defs>
              <rect
                x="0.5"
                y="0.5"
                width="9"
                height="9"
                fill="url(#{legendPatterns.dotsMuted.id})"
                stroke="var(--border-strong)"
                stroke-width="1"
              />
            </svg>
            <span>{t('Other')}</span>
          </span>
        </div>
      {/snippet}

      {#snippet controls()}
        <div
          class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-caption"
          role="group"
          aria-label={t('Upcoming runway horizon')}
        >
          {#each UPCOMING_OPTIONS as m, idx (m)}
            <button
              type="button"
              data-testid={`upcoming-months-${m}`}
              aria-pressed={ledger.analyticsUpcomingMonths === m}
              onclick={() => void ledger.setAnalyticsUpcomingMonths(m)}
              class="num px-2 py-0.5 {idx > 0
                ? 'border-l border-border'
                : ''} {ledger.analyticsUpcomingMonths === m
                ? 'bg-ink font-bold text-slip'
                : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
            >
              {t('{0}M', m)}
            </button>
          {/each}
        </div>
      {/snippet}

      {#snippet children(frameWidth)}
        <UpcomingRunwayChart
          months={act.upcomingCommitments}
          width={frameWidth}
          height={188}
          onSelectFutureMonth={(ym) => void ledger.drillToFutureMonth(ym)}
        />
      {/snippet}
    </ChartFrame>
  </div>
{/if}
