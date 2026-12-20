<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { onMount, type Snippet } from 'svelte';
  import type { ValuationStatus } from '../../api/types';
  import { valuationStampInfo } from './format';

  let {
    title,
    subtitle = null,
    bordered = true,
    fallbackWidth = 720,
    width = $bindable(720),
    valuationStatus = null,
    missingCurrencies = [],
    staleCurrencies = [],
    empty = false,
    emptyMessage = t('No matching data in this scope.'),
    testId = undefined,
    controls,
    legend,
    children,
  }: {
    title: string;
    subtitle?: string | null;
    bordered?: boolean;
    fallbackWidth?: number;
    width?: number;
    valuationStatus?: ValuationStatus | null;
    missingCurrencies?: readonly string[];
    staleCurrencies?: readonly string[];
    empty?: boolean;
    emptyMessage?: string;
    testId?: string;
    controls?: Snippet;
    legend?: Snippet;
    children?: Snippet<[number]>;
  } = $props();

  let containerEl = $state<HTMLElement | null>(null);

  const stamp = $derived(valuationStampInfo(valuationStatus, missingCurrencies, staleCurrencies));

  onMount(() => {
    const el = containerEl;
    if (!el) return;
    const syncWidth = () => {
      const measured = el.clientWidth;
      width = measured > 0 ? measured : fallbackWidth;
    };
    syncWidth();
    const ro = new ResizeObserver(() => {
      syncWidth();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  });
</script>

<section
  bind:this={containerEl}
  data-testid={testId}
  class={bordered ? 'border-b border-dashed border-border py-4 last:border-b-0' : 'py-2'}
>
  <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2.5">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <h3 class="num text-caption font-bold uppercase tracking-[0.06em] text-ink">{title}</h3>
      {#if subtitle}
        <span class="num text-caption text-ink-muted">· {subtitle}</span>
      {/if}
      {#if stamp}
        <span
          class="num rounded-[1.5px] border border-dashed px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] {stamp.tone ===
          'negative'
            ? 'border-negative/65 bg-negative-soft text-negative'
            : 'border-warning/65 bg-warning-soft text-warning'}"
          title={stamp.detail ?? stamp.label}
        >
          {stamp.detail ?? stamp.label}
        </span>
      {/if}
    </div>

    {#if controls || legend}
      <div class="flex flex-wrap items-center gap-2.5">
        {#if legend}
          {@render legend()}
        {/if}
        {#if controls}
          {@render controls()}
        {/if}
      </div>
    {/if}
  </div>

  {#if empty}
    <div
      class="rounded-[3px] border border-dashed border-border bg-surface-subtle/55 px-4 py-7 text-center text-body text-ink-muted"
    >
      {emptyMessage}
    </div>
  {:else if children}
    {@render children(width > 0 ? width : fallbackWidth)}
  {/if}
</section>
