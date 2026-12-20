<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { portalFloating } from '../floating';
  import type { FuzzyItem, ScoredFuzzyItem } from '../fuzzy';

  let {
    id,
    ariaLabel,
    reference,
    entries,
    activeIdx = $bindable(0),
    offset = 4,
    maxWidth = 448,
    maxHeight = 224,
    compact = false,
    formatLabel = (item: FuzzyItem) => item.label ?? item.value,
    onPick,
  }: {
    id: string;
    ariaLabel?: string;
    reference: HTMLElement | null | undefined;
    entries: readonly ScoredFuzzyItem<FuzzyItem>[];
    activeIdx?: number;
    offset?: number;
    maxWidth?: number;
    maxHeight?: number;
    compact?: boolean;
    formatLabel?: (item: FuzzyItem) => string;
    onPick: (value: string) => void;
  } = $props();
  $effect(() => {
    document.getElementById(`${id}-${activeIdx}`)?.scrollIntoView?.({ block: 'nearest' });
  });
</script>

<div
  {id}
  use:portalFloating={{
    reference,
    placement: 'bottom-start',
    offset,
    matchWidth: 'min',
    maxWidth,
    maxHeight,
  }}
  style:max-height={`${maxHeight}px`}
  onmousedown={(e) => e.preventDefault()}
  class="z-[55] overflow-y-auto rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip p-1 shadow-lg"
  role="listbox"
  aria-label={ariaLabel}
  tabindex="-1"
>
  {#each entries as entry, idx (entry.item.value)}
    <button
      type="button"
      id={`${id}-${idx}`}
      role="option"
      tabindex="-1"
      value={entry.item.value}
      title={formatLabel(entry.item)}
      aria-selected={idx === activeIdx}
      onclick={() => onPick(entry.item.value)}
      onmousemove={() => (activeIdx = idx)}
      class="flex w-full items-center justify-between gap-2 rounded-[1.5px] px-2 text-left {compact
        ? 'py-1 text-compact'
        : 'py-1.5 text-body'} {idx === activeIdx
        ? 'bg-accent-soft font-bold text-accent'
        : 'text-ink hover:bg-surface-hover'}"
    >
      <span class="truncate">{formatLabel(entry.item)}</span>
      {#if entry.item.sublabel}
        <span class="shrink-0 text-ink-muted text-note">
          {entry.item.sublabel}
        </span>
      {/if}
    </button>
  {:else}
    <div class="px-2 py-1 text-compact text-ink-muted" role="status">{t('No matches')}</div>
  {/each}
</div>
