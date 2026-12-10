<script lang="ts">
  import {
    autoUpdate,
    computePosition,
    flip,
    offset,
    shift,
    type VirtualElement,
  } from '@floating-ui/dom';
  import type { ValuedTotalDto } from '../../api/types';
  import { formatNativeBreakdownLines, formatValuedFull, valuationStampInfo } from './format';

  export interface TooltipMetricRow {
    label: string;
    value: string;
    tone?: 'default' | 'positive' | 'negative' | 'accent' | 'warning';
    dotClass?: string;
  }

  let {
    open,
    x = 0,
    y = 0,
    anchorEl = null,
    title,
    subtitle = null,
    primaryLabel = null,
    total = null,
    primaryText = null,
    primaryTone = 'default',
    rows = [],
    footerNote = null,
  }: {
    open: boolean;
    x?: number;
    y?: number;
    anchorEl?: Element | null;
    title: string;
    subtitle?: string | null;
    primaryLabel?: string | null;
    total?: ValuedTotalDto | null;
    primaryText?: string | null;
    primaryTone?: 'default' | 'positive' | 'negative' | 'accent' | 'warning';
    rows?: TooltipMetricRow[];
    footerNote?: string | null;
  } = $props();

  let floatingEl = $state<HTMLDivElement | null>(null);
  let posLeft = $state(0);
  let posTop = $state(0);
  let posReady = $state(false);
  let posRunId = 0;

  function toneClass(
    tone: 'default' | 'positive' | 'negative' | 'accent' | 'warning' = 'default',
  ): string {
    switch (tone) {
      case 'positive':
        return 'text-positive';
      case 'negative':
        return 'text-negative';
      case 'accent':
        return 'text-accent';
      case 'warning':
        return 'text-warning';
      default:
        return 'text-ink';
    }
  }

  const resolvedPrimary = $derived.by(() => {
    if (primaryText !== null) return primaryText;
    if (total) return formatValuedFull(total);
    return null;
  });

  const nativeLines = $derived.by(() => {
    if (!total) return [];
    const lines = formatNativeBreakdownLines(total);
    if (
      lines.length === 1 &&
      lines[0]?.currency === total.displayCurrency &&
      total.status === 'complete'
    ) {
      return [];
    }
    return lines;
  });

  const stamp = $derived(
    total ? valuationStampInfo(total.status, total.missingCurrencies, total.staleCurrencies) : null,
  );

  function portalBody(node: HTMLElement) {
    if (typeof document !== 'undefined' && node.parentNode !== document.body) {
      document.body.appendChild(node);
    }
    return {
      destroy() {
        if (node.parentNode === document.body) {
          node.remove();
        }
      },
    };
  }

  $effect(() => {
    if (!open || !floatingEl) {
      posReady = false;
      return;
    }
    const px = x;
    const py = y;
    const target = anchorEl;
    const el = floatingEl;

    const reference: Element | VirtualElement = target ?? {
      getBoundingClientRect: () => ({
        x: px,
        y: py,
        top: py,
        bottom: py,
        left: px,
        right: px,
        width: 0,
        height: 0,
      }),
    };

    function reposition() {
      const seq = ++posRunId;
      void computePosition(reference, el, {
        strategy: 'fixed',
        placement: 'top-start',
        middleware: [offset(10), flip({ padding: 8 }), shift({ padding: 8 })],
      })
        .then((res) => {
          if (seq === posRunId) {
            posLeft = Math.round(res.x);
            posTop = Math.round(res.y);
            posReady = true;
          }
        })
        .catch(() => {
          if (seq === posRunId && !posReady) {
            posLeft = Math.round(px + 10);
            posTop = Math.round(py + 10);
            posReady = true;
          }
        });
    }
    const cleanup = target ? autoUpdate(target, el, reposition) : undefined;
    if (!target) reposition();
    return () => {
      cleanup?.();
      posRunId++;
    };
  });
</script>

{#if open}
  <div
    bind:this={floatingEl}
    use:portalBody
    role="tooltip"
    data-testid="chart-tooltip"
    style="left: {posLeft}px; top: {posTop}px; visibility: {posReady ? 'visible' : 'hidden'};"
    class="pointer-events-none fixed z-55 max-w-[272px] min-w-[184px] rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip px-2.5 py-2 text-ink shadow-md"
  >
    <div
      class="flex items-baseline justify-between gap-2 border-b border-dashed border-border pb-1"
    >
      <span class="truncate text-[11px] font-bold text-ink">{title}</span>
      {#if subtitle}
        <span class="num shrink-0 text-[9.5px] uppercase tracking-[0.06em] text-ink-muted">
          {subtitle}
        </span>
      {/if}
    </div>

    {#if resolvedPrimary !== null}
      <div class="mt-1.5 flex items-baseline justify-between gap-2">
        {#if primaryLabel}
          <span class="text-[10.5px] text-ink-muted">{primaryLabel}</span>
        {/if}
        <span
          class="ink-display num ml-auto text-[15px] leading-[1.1] {total?.status === 'unvalued'
            ? 'text-negative'
            : toneClass(primaryTone)}"
        >
          {resolvedPrimary}
        </span>
      </div>
    {/if}

    {#if rows.length > 0}
      <div class="mt-1.5 space-y-1 text-[10.5px]">
        {#each rows as row, i (`${row.label}-${i}`)}
          <div class="flex items-baseline gap-1.5">
            {#if row.dotClass}
              <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {row.dotClass}"></span>
            {/if}
            <span class="text-ink-secondary">{row.label}</span>
            <span class="slip-dots" aria-hidden="true"></span>
            <span class="num font-bold {toneClass(row.tone)}">{row.value}</span>
          </div>
        {/each}
      </div>
    {/if}

    {#if nativeLines.length > 0}
      <div class="mt-1.5 border-t border-dashed border-border pt-1 text-[10px]">
        {#each nativeLines as line (line.currency)}
          <div class="flex items-baseline gap-1.5 text-ink-muted">
            <span class="num font-bold">{line.currency}</span>
            <span class="slip-dots" aria-hidden="true"></span>
            <span class="num text-ink-secondary">{line.formatted}</span>
          </div>
        {/each}
      </div>
    {/if}

    {#if stamp}
      <div
        data-testid="chart-tooltip-stamp"
        class="num mt-1.5 rounded-[1.5px] border border-dashed px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.06em] {stamp.tone ===
        'negative'
          ? 'border-negative/65 bg-negative-soft text-negative'
          : 'border-warning/65 bg-warning-soft text-warning'}"
      >
        <span>{stamp.label}</span>
        {#if stamp.detail}
          <span> · {stamp.detail}</span>
        {/if}
      </div>
    {/if}

    {#if footerNote}
      <div class="mt-1 text-[9.5px] text-ink-muted">{footerNote}</div>
    {/if}
  </div>
{/if}
