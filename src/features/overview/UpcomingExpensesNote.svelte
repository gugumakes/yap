<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { IsoDate, UpcomingExpenseItemDto, ValuedTotalDto } from '../../api/types';
  import { valuationStampInfo } from '../../lib/charts/format';
  import { daysBetweenIso, nudgeIsoDate, isValidIsoDate, formatCalendarDate } from '../../lib/date';
  import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';

  const DEFAULT_VISIBLE_ITEMS = 5;

  let {
    items,
    total,
    totalCount,
    asOfDate,
    mutationsLocked = false,
    onSelectDate,
    onOpenRunway,
    onScheduleNew,
  }: {
    items: UpcomingExpenseItemDto[];
    total: ValuedTotalDto;
    totalCount: number;
    asOfDate: IsoDate;
    mutationsLocked?: boolean;
    onSelectDate: (date: IsoDate) => void;
    onOpenRunway: () => void;
    onScheduleNew: (initialDate: IsoDate) => void;
  } = $props();

  let expanded = $state(false);

  const visibleItems = $derived(expanded ? items : items.slice(0, DEFAULT_VISIBLE_ITEMS));
  const hiddenLoadedCount = $derived(Math.max(0, items.length - DEFAULT_VISIBLE_ITEMS));
  const remainingBeyondLoaded = $derived(Math.max(0, totalCount - items.length));
  const totalStamp = $derived(
    totalCount > 0
      ? valuationStampInfo(total.status, total.missingCurrencies, total.staleCurrencies)
      : null,
  );

  function formatValued(v: ValuedTotalDto): string {
    if (v.amount === null || v.status === 'unvalued') {
      return t('Unvalued');
    }
    const sym = currencySymbol(v.displayCurrency);
    const dec = defaultDisplayDecimals(v.displayCurrency);
    return `${sym}${formatAmountDisplay(v.amount, { minDecimals: dec })}`;
  }

  function formatItemAmount(v: ValuedTotalDto): string {
    if (v.nativeBreakdown.length === 1) {
      const leg = v.nativeBreakdown[0]!;
      const sym = currencySymbol(leg.currency);
      const dec = defaultDisplayDecimals(leg.currency);
      const formatted = formatAmountDisplay(leg.amount, { minDecimals: dec });
      return `${sym}${formatted}`;
    }
    return formatValued(v);
  }

  function formatShortDate(iso: IsoDate): string {
    if (!isValidIsoDate(iso)) return iso;
    return formatCalendarDate(new Date(iso + 'T00:00:00Z'), 'shortDate');
  }

  function formatCountdown(days: number): string {
    if (days <= 0) return t('Today');
    if (days === 1) return t('Tomorrow');
    return t('in {0}d', days);
  }

  function shortAccountLabel(account: string): string {
    const parts = account.split(':');
    return parts.length > 1 ? parts.slice(1).join(':') : account;
  }

  function kindDotClass(kind: UpcomingExpenseItemDto['kind']): string {
    switch (kind) {
      case 'installment':
        return 'bg-accent';
      case 'recurring':
        return 'bg-warning';
      case 'scheduled':
        return 'bg-ink-muted';
    }
  }

  function kindBadgeLabel(kind: UpcomingExpenseItemDto['kind']): string | null {
    switch (kind) {
      case 'installment':
        return t('inst');
      case 'recurring':
        return t('rep');
      case 'scheduled':
        return null;
    }
  }

  function formatNativeTooltip(v: ValuedTotalDto): string {
    return v.nativeBreakdown
      .map(
        (c) =>
          `${formatAmountDisplay(c.amount, { minDecimals: defaultDisplayDecimals(c.currency) })} ${c.currency}`,
      )
      .join(' · ');
  }
</script>

<div data-testid="upcoming-expenses-board">
  <div class="memo-slip-card px-3.5 pt-3.5 pb-3" data-testid="upcoming-expenses-note">
    <!-- Brushed-metal paperclip gripping top-right edge -->
    <svg
      class="memo-paperclip"
      data-testid="upcoming-paperclip"
      width="16"
      height="26"
      viewBox="0 0 18 30"
      fill="none"
      aria-hidden="true"
    >
      <!-- Upper loop extending above top paper edge -->
      <path
        d="M4.5 10.5V5.8A4.5 4.5 0 0 1 13.5 5.8V10.5"
        stroke="var(--paperclip-wire)"
        stroke-width="1.65"
        stroke-linecap="round"
        opacity="0.82"
      />
      <!-- Front wire loop hugging paper face -->
      <path
        d="M13.5 10.2V22.2A3.4 3.4 0 0 1 6.7 22.2V8.8A2.15 2.15 0 0 1 11 8.8V18.8"
        stroke="var(--paperclip-wire)"
        stroke-width="1.65"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <!-- Subtle metallic rim highlight -->
      <path
        d="M13.1 10.6V22A3.1 3.1 0 0 1 7.1 22V9A1.85 1.85 0 0 1 10.6 9V18.4"
        stroke="var(--paperclip-hi)"
        stroke-width="0.55"
        stroke-linecap="round"
        opacity="0.65"
      />
    </svg>

    <div class="flex items-center justify-between gap-2 pr-6">
      <span class="num text-caption font-bold uppercase tracking-[0.08em] text-ink">
        {t('UPCOMING EXPENSES')}
      </span>
      <button
        type="button"
        data-testid="upcoming-runway-link"
        onclick={onOpenRunway}
        class="num text-caption font-bold uppercase tracking-[0.05em] text-ink-muted hover:text-ink hover:underline"
      >
        {t('Runway →')}
      </button>
    </div>

    <div class="mt-1.5 mb-2 border-b border-dashed border-border pb-2">
      <div class="flex items-baseline justify-between gap-2">
        <span class="num text-caption text-ink-muted">
          {t('6M · {0}', totalCount === 0 ? t('No payments due') : t('{0} due', totalCount))}
        </span>
        <div class="flex items-baseline gap-1.5">
          {#if totalStamp}
            <span
              data-testid="upcoming-valuation-stamp"
              title={totalStamp.detail ?? undefined}
              class="num rounded-[1.5px] border border-dashed px-1 py-[1px] text-stamp font-bold uppercase leading-none {totalStamp.tone ===
              'negative'
                ? 'border-negative/60 bg-negative-soft text-negative'
                : 'border-warning/60 bg-warning-soft text-warning'}"
            >
              {totalStamp.label}
            </span>
          {/if}
          <span
            class="ink-display num text-amount leading-none {total.status === 'unvalued'
              ? 'text-ink-muted'
              : 'text-ink'}"
            data-testid="upcoming-expenses-total"
            title={formatNativeTooltip(total)}
          >
            {totalCount > 0 ? formatValued(total) : '--'}
          </span>
        </div>
      </div>

      {#if totalCount > 0 && total.missingCurrencies.length > 0}
        <div
          data-testid="upcoming-missing-fx"
          class="num mt-1 text-caption font-bold text-negative"
        >
          {t('Excluding unpriced: {0}', total.missingCurrencies.join(', '))}
        </div>
      {/if}
    </div>

    {#if visibleItems.length === 0}
      <div class="py-2 text-note leading-[1.5]" data-testid="upcoming-expenses-empty">
        <p class="m-0 text-ink-secondary">
          {t('No scheduled expenses after {0}.', asOfDate)}
        </p>
        <button
          type="button"
          data-testid="upcoming-schedule-btn"
          disabled={mutationsLocked}
          onclick={() => onScheduleNew(nudgeIsoDate(asOfDate, 1))}
          class="mt-2 inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-border bg-paper px-2 py-1 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink disabled:opacity-45"
        >
          <span>{t('+ Schedule expense')}</span>
        </button>
      </div>
    {:else}
      <div class="divide-y divide-dashed divide-border/75" data-testid="upcoming-expenses-list">
        {#each visibleItems as item (item.id)}
          {@const badge = kindBadgeLabel(item.kind)}
          {@const daysUntil = Math.max(0, daysBetweenIso(asOfDate, item.date))}
          <button
            type="button"
            data-testid={`upcoming-expense-row-${item.id}`}
            onclick={() => onSelectDate(item.date)}
            title="{item.date} · {item.account} · {formatNativeTooltip(item.total)}"
            class="group block w-full rounded-[1.5px] px-1 py-1.5 text-left text-ink hover:bg-surface-hover/55"
          >
            <div class="flex items-baseline justify-between gap-2">
              <span class="flex min-w-0 flex-1 items-center gap-1.5">
                <span
                  class="h-[5px] w-[5px] shrink-0 rounded-[1px] {kindDotClass(item.kind)}"
                  aria-hidden="true"
                ></span>
                <span class="truncate text-compact font-bold text-ink group-hover:underline">
                  {item.label}
                </span>
              </span>
              <span class="num shrink-0 text-compact font-bold text-ink">
                {formatItemAmount(item.total)}
              </span>
            </div>
            <div class="mt-0.5 flex items-center justify-between gap-2 pl-[11px] text-caption">
              <span class="flex min-w-0 items-center gap-1.5 text-ink-muted">
                <span class="num shrink-0">{formatShortDate(item.date)}</span>
                {#if badge}
                  <span
                    class="num shrink-0 rounded-[1.5px] border border-dashed border-border px-1 leading-[1.3] uppercase text-ink-secondary"
                  >
                    {badge}
                  </span>
                {:else}
                  <span class="truncate">{shortAccountLabel(item.account)}</span>
                {/if}
              </span>
              <span
                class="num shrink-0 {daysUntil <= 7 ? 'font-bold text-warning' : 'text-ink-muted'}"
              >
                {formatCountdown(daysUntil)}
              </span>
            </div>
          </button>
        {/each}
      </div>

      {#if hiddenLoadedCount > 0 || remainingBeyondLoaded > 0}
        <div
          class="mt-1.5 flex items-center justify-between gap-2 border-t border-dashed border-border pt-1.5 text-caption"
        >
          {#if hiddenLoadedCount > 0}
            <button
              type="button"
              data-testid="upcoming-toggle-more"
              onclick={() => (expanded = !expanded)}
              class="num font-bold text-ink-secondary hover:text-ink hover:underline"
            >
              {expanded ? t('Show fewer') : t('+{0} more', hiddenLoadedCount)}
            </button>
          {:else}
            <span class="num text-ink-muted" data-testid="upcoming-loaded-summary">
              {t('{0} of {1}', items.length, totalCount)}
            </span>
          {/if}
          {#if remainingBeyondLoaded > 0}
            <div class="flex items-center gap-1.5">
              {#if expanded}
                <span class="num text-ink-muted" data-testid="upcoming-loaded-summary">
                  {t('{0} of {1}', items.length, totalCount)}
                </span>
                <span class="text-ink-muted" aria-hidden="true">·</span>
              {/if}
              <button
                type="button"
                data-testid="upcoming-monthly-runway-link"
                onclick={onOpenRunway}
                class="num font-bold text-ink-secondary hover:text-ink hover:underline"
              >
                {t('Monthly runway →')}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    {/if}
  </div>
</div>
