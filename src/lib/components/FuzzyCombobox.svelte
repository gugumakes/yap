<script module lang="ts">
  let nextListboxId = 0;
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { portalFloating } from '../floating';
  import { rankFuzzyItems, type FuzzyItem } from '../fuzzy';
  import { isComposing } from '../shortcuts';

  let {
    value = $bindable(''),
    items,
    placeholder = '',
    ariaLabel = undefined,
    allowFreeText = true,
    disabled = false,
    inputClass = '',
    openOnFocus = true,
    showAllOnOpen = false,
    limit = 10,
    stopEscapePropagation = true,
    onSelect,
    onInput,
    onKeyDown,
    inputEl = $bindable<HTMLInputElement | null | undefined>(undefined),
  }: {
    value?: string;
    items: readonly FuzzyItem[];
    placeholder?: string;
    ariaLabel?: string;
    allowFreeText?: boolean;
    disabled?: boolean;
    inputClass?: string;
    openOnFocus?: boolean;
    showAllOnOpen?: boolean;
    limit?: number;
    stopEscapePropagation?: boolean;
    onSelect?: (val: string) => void;
    onInput?: (val: string) => void;
    onKeyDown?: (e: KeyboardEvent) => void;
    inputEl?: HTMLInputElement | null | undefined;
  } = $props();

  const listboxId = `fuzzy-listbox-${++nextListboxId}`;

  let open = $state(false);
  let filteringByInput = $state(false);
  let activeIdx = $state(0);
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelBlurClose() {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  }

  onDestroy(() => {
    cancelBlurClose();
  });

  const effectiveLimit = $derived(limit > 0 ? limit : Math.max(1, items.length));
  const effectiveQuery = $derived(showAllOnOpen && !filteringByInput ? '' : value);
  const ranked = $derived(open ? rankFuzzyItems(items, effectiveQuery, effectiveLimit) : []);

  $effect(() => {
    if (activeIdx >= ranked.length) {
      activeIdx = Math.max(0, ranked.length - 1);
    }
  });

  function openList(filterByCurrentValue: boolean) {
    cancelBlurClose();
    filteringByInput = filterByCurrentValue;
    open = true;
    if (showAllOnOpen && !filterByCurrentValue) {
      const target = value.trim().toLowerCase();
      const all = rankFuzzyItems(items, '', effectiveLimit);
      const matchedIdx = target
        ? all.findIndex((entry) => entry.item.value.toLowerCase() === target)
        : -1;
      activeIdx = matchedIdx >= 0 ? matchedIdx : 0;
    } else {
      activeIdx = 0;
    }
  }

  function closeList() {
    cancelBlurClose();
    open = false;
    filteringByInput = false;
  }

  function choose(val: string) {
    closeList();
    value = val;
    onSelect?.(val);
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (isComposing(e)) return;

    if (e.key === 'Escape' && open) {
      const hadVisibleOptions = ranked.length > 0;
      closeList();
      if (stopEscapePropagation && hadVisibleOptions) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (open && ranked.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        activeIdx = (activeIdx + 1) % ranked.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        activeIdx = (activeIdx - 1 + ranked.length) % ranked.length;
        return;
      }
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const picked = ranked[activeIdx];
        if (picked) {
          if (!allowFreeText || value.trim() !== picked.item.value) {
            e.preventDefault();
            e.stopPropagation();
            choose(picked.item.value);
            return;
          }
          if (showAllOnOpen) {
            e.preventDefault();
            e.stopPropagation();
            closeList();
            return;
          }
        }
      }
      if (e.key === 'Tab' && !e.shiftKey && !allowFreeText && value.trim()) {
        const picked = ranked[activeIdx];
        if (picked && picked.item.value !== value) {
          choose(picked.item.value);
        }
      }
    }

    onKeyDown?.(e);

    if (
      e.defaultPrevented &&
      (e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown')
    ) {
      closeList();
      return;
    }

    if (
      !e.defaultPrevented &&
      !open &&
      e.key === 'Enter' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      rankFuzzyItems(items, showAllOnOpen ? '' : value, 1).length > 0
    ) {
      e.preventDefault();
      openList(false);
    }
  }
</script>

<div class="relative w-full">
  <input
    bind:this={inputEl}
    type="text"
    role="combobox"
    aria-label={ariaLabel}
    aria-autocomplete="list"
    aria-expanded={open && ranked.length > 0}
    aria-controls={open && ranked.length > 0 ? listboxId : undefined}
    bind:value
    {placeholder}
    {disabled}
    autocomplete="off"
    spellcheck="false"
    onfocus={() => {
      cancelBlurClose();
      if (openOnFocus) {
        openList(false);
      }
    }}
    onclick={() => {
      openList(false);
    }}
    oninput={() => {
      openList(true);
      onInput?.(value);
    }}
    onblur={(e) => {
      // Allow click on suggestion to fire first, but close immediately when moving to another input
      cancelBlurClose();
      if (e.relatedTarget instanceof HTMLInputElement) {
        closeList();
        return;
      }
      blurTimer = setTimeout(() => {
        blurTimer = null;
        open = false;
        filteringByInput = false;
      }, 120);
    }}
    onkeydown={handleKeyDown}
    class="w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:opacity-50 {inputClass}"
  />

  {#if open && ranked.length > 0}
    <div
      id={listboxId}
      use:portalFloating={{
        reference: inputEl,
        placement: 'bottom-start',
        offset: 4,
        matchWidth: 'min',
        maxWidth: 448,
        maxHeight: 224,
      }}
      onmousedown={(e) => e.preventDefault()}
      class="z-[55] overflow-y-auto rounded-lg border border-border-strong bg-surface p-1 shadow-lg"
      role="listbox"
      tabindex="-1"
    >
      {#each ranked as entry, idx (entry.item.value)}
        <button
          type="button"
          role="option"
          aria-selected={idx === activeIdx}
          onmousedown={(e) => {
            e.preventDefault();
            choose(entry.item.value);
          }}
          onmouseenter={() => (activeIdx = idx)}
          class="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors {idx ===
          activeIdx
            ? 'bg-accent-soft text-accent font-medium'
            : 'text-ink hover:bg-surface-hover'}"
        >
          <span class="truncate">{entry.item.label ?? entry.item.value}</span>
          {#if entry.item.sublabel}
            <span class="shrink-0 text-[11px] text-ink-muted">{entry.item.sublabel}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>
