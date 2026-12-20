<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import ChartFrame from '../../lib/charts/ChartFrame.svelte';
  import TreemapChart from '../../lib/charts/TreemapChart.svelte';
  import { formatPct, formatValuedFull, valuationStampInfo } from '../../lib/charts/format';
  import { defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';
  import { rootDotClass } from '../../lib/ledger/account';
  import { ledger } from '../../state/ledger.svelte';

  const ROOT_TABS: readonly {
    id: 'expenses' | 'assets' | 'liabilities' | 'income';
    label: string;
  }[] = $derived([
    { id: 'expenses', label: t('Expenses') },
    { id: 'assets', label: t('Assets') },
    { id: 'liabilities', label: t('Liabilities') },
    { id: 'income', label: t('Income') },
  ]);

  const EXPOSURE_BAR_CLASSES = [
    'bg-accent',
    'bg-positive',
    'bg-warning',
    'bg-ink',
    'bg-ink-muted',
  ] as const;

  const bd = $derived(ledger.hierarchyBreakdown);

  const scopeLabel = $derived.by(() => {
    if (!bd) return '';
    const isFlow = bd.rootType === 'expenses' || bd.rootType === 'income';
    if (!isFlow && !bd.periodFrom && !bd.isFiltered) {
      return t('Stock as of {0}', bd.asOfDate);
    }
    return `${bd.periodFrom ?? t('Inception')} → ${bd.periodTo}`;
  });

  function handleDrillAccount(account: string, _isLeaf: boolean) {
    if (bd?.rootType === 'assets' || bd?.rootType === 'liabilities') {
      void ledger.openAccountView(account);
    } else {
      void ledger.drillToTransactions({ accountPrefix: account });
    }
  }
</script>

{#if bd}
  <div data-testid="analytics-breakdown-tab">
    <!-- Top Category Selector + Total Readout -->
    <div class="accounting-double-rule mb-3 flex flex-wrap items-center justify-between gap-3 pb-3">
      <div
        class="inline-flex flex-wrap overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
        role="group"
        aria-label={t('Breakdown root category')}
      >
        {#each ROOT_TABS as item, idx (item.id)}
          {@const active = ledger.analyticsBreakdownRoot === item.id}
          <button
            type="button"
            data-testid={`breakdown-root-${item.id}`}
            aria-pressed={active}
            onclick={() => void ledger.setAnalyticsBreakdownRoot(item.id)}
            class="inline-flex items-center gap-1.5 px-2.5 py-1 {idx > 0
              ? 'border-l border-border'
              : ''} {active
              ? 'bg-ink font-bold text-slip'
              : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
          >
            <span class="h-[5px] w-[5px] rounded-[1px] {rootDotClass(item.id)}"></span>
            <span>{item.label}</span>
          </button>
        {/each}
      </div>

      <div class="flex items-baseline gap-2.5">
        <span class="num text-caption uppercase tracking-[0.06em] text-ink-muted">{scopeLabel}</span
        >
        <span class="ink-display num text-title text-ink">
          {formatValuedFull(bd.root.total)}
        </span>
      </div>
    </div>

    <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.65fr)_292px]">
      <!-- Left: Zoomable Hierarchical Treemap -->
      <ChartFrame
        title={t('{0} Hierarchy Treemap', t(bd.rootType))}
        subtitle={t(
          '{0} top {1}',
          bd.root.children.length,
          bd.root.children.length === 1 ? t('branch') : t('branches'),
        )}
        bordered={false}
        valuationStatus={bd.root.total.status}
        missingCurrencies={bd.root.total.missingCurrencies}
        staleCurrencies={bd.root.total.staleCurrencies}
        empty={bd.root.children.length === 0}
        emptyMessage={t('No positive {0} balances in this scope.', t(bd.rootType))}
        testId="breakdown-treemap-frame"
      >
        {#snippet children(frameWidth)}
          <TreemapChart
            root={bd.root}
            rootType={bd.rootType}
            width={frameWidth}
            height={344}
            onDrillAccount={handleDrillAccount}
          />
        {/snippet}
      </ChartFrame>

      <!-- Right: Multi-Currency Exposure Slip -->
      <aside
        class="rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip p-3 shadow-[0_1px_2px_rgba(28,25,22,0.06)]"
        data-testid="currency-exposure-panel"
      >
        <div
          class="mb-2 flex items-center justify-between border-b border-dashed border-border pb-1.5"
        >
          <span class="num text-caption font-bold uppercase tracking-[0.08em] text-ink">
            {t('CURRENCY EXPOSURE')}
          </span>
          <span class="num text-caption text-ink-muted">{t('{0} base', bd.displayCurrency)}</span>
        </div>

        {#if bd.currencyExposure.length === 0}
          <div class="py-5 text-center text-note text-ink-muted">
            {t('No currency exposure in scope.')}
          </div>
        {:else}
          {#if bd.currencyExposure.some((exp) => exp.sharePct !== null && exp.sharePct > 0)}
            <!-- 100% Stacked Rectangular Exposure Tape -->
            <div
              class="mb-3 flex h-[12px] w-full overflow-hidden border border-ink bg-paper"
              aria-label={t('Currency concentration bar')}
            >
              {#each bd.currencyExposure as exp, idx (exp.currency)}
                {#if exp.sharePct !== null && exp.sharePct > 0}
                  <div
                    style="width: {exp.sharePct}%;"
                    class="h-full border-r border-paper last:border-r-0 {EXPOSURE_BAR_CLASSES[
                      idx % EXPOSURE_BAR_CLASSES.length
                    ]}"
                    title="{exp.currency}: {formatPct(exp.sharePct)}"
                  ></div>
                {/if}
              {/each}
            </div>
          {/if}

          <div class="divide-y divide-dashed divide-border/75 text-note">
            {#each bd.currencyExposure as exp, idx (exp.currency)}
              {@const stamp = valuationStampInfo(
                exp.valuedTotal.status,
                exp.valuedTotal.missingCurrencies,
                exp.valuedTotal.staleCurrencies,
              )}
              <div class="py-1.5 first:pt-0 last:pb-0">
                <div class="flex items-baseline justify-between gap-2">
                  <span class="inline-flex items-center gap-1.5 font-bold text-ink">
                    <span
                      class="h-[5px] w-[5px] rounded-[1px] {EXPOSURE_BAR_CLASSES[
                        idx % EXPOSURE_BAR_CLASSES.length
                      ]}"
                    ></span>
                    <span class="num">{exp.currency}</span>
                    {#if stamp}
                      <span
                        class="num rounded-[1.5px] border border-dashed px-1 text-caption font-bold uppercase {stamp.tone ===
                        'negative'
                          ? 'border-negative/60 bg-negative-soft text-negative'
                          : 'border-warning/60 bg-warning-soft text-warning'}"
                      >
                        {stamp.label}
                      </span>
                    {/if}
                  </span>
                  <span class="num font-bold text-ink">{formatPct(exp.sharePct)}</span>
                </div>

                <div class="mt-0.5 flex items-baseline gap-1.5 text-note text-ink-muted">
                  <span class="num">
                    {formatAmountDisplay(exp.nativeAmount, {
                      minDecimals: defaultDisplayDecimals(exp.currency),
                    })}
                    {exp.currency}
                  </span>
                  <span class="slip-dots" aria-hidden="true"></span>
                  <span class="num text-ink-secondary">
                    {formatValuedFull(exp.valuedTotal)}
                  </span>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </aside>
    </div>
  </div>
{/if}
