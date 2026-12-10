<script lang="ts">
  import { portalFloating } from '../floating';
  import type { FuzzyItem, ScoredFuzzyItem } from '../fuzzy';

  let {
    id,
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
  onmousedown={(e) => e.preventDefault()}
  class="z-[55] overflow-y-auto rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip p-1 shadow-lg"
  role="listbox"
  tabindex="-1"
>
  {#each entries as entry, idx (entry.item.value)}
    <button
      type="button"
      role="option"
      aria-selected={idx === activeIdx}
      onmousedown={(e) => {
        e.preventDefault();
        onPick(entry.item.value);
      }}
      onmouseenter={() => (activeIdx = idx)}
      class="flex w-full items-center justify-between gap-2 rounded-[1.5px] px-2 text-left {compact
        ? 'py-1 text-[11.5px]'
        : 'py-1.5 text-[12px]'} {idx === activeIdx
        ? 'bg-accent-soft font-bold text-accent'
        : 'text-ink hover:bg-surface-hover'}"
    >
      <span class="truncate">{formatLabel(entry.item)}</span>
      {#if entry.item.sublabel}
        <span class="shrink-0 text-ink-muted {compact ? 'text-[10.5px]' : 'text-[11px]'}">
          {entry.item.sublabel}
        </span>
      {/if}
    </button>
  {/each}
</div>
