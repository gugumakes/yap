<script module lang="ts">
  let nextTagListboxId = 0;
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { portalFloating } from '../floating';
  import { rankFuzzyItems, type FuzzyItem } from '../fuzzy';
  import { isComposing } from '../shortcuts';

  let {
    value = $bindable(''),
    items,
    placeholder = '#tags (comma sep)',
    disabled = false,
    inputClass = '',
    openOnFocus = true,
    stopEscapePropagation = true,
    onKeyDown,
    inputEl = $bindable<HTMLInputElement | null | undefined>(undefined),
  }: {
    value?: string;
    items: readonly FuzzyItem[];
    placeholder?: string;
    disabled?: boolean;
    inputClass?: string;
    openOnFocus?: boolean;
    stopEscapePropagation?: boolean;
    onKeyDown?: (e: KeyboardEvent) => void;
    inputEl?: HTMLInputElement | null | undefined;
  } = $props();

  const listboxId = `tag-listbox-${++nextTagListboxId}`;

  let caretPos = $state<number>(0);
  let open = $state(false);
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

  function syncCaret() {
    caretPos = inputEl?.selectionStart ?? value.length;
  }

  /** Extract the active tag token surrounding the current caret position (P2). */
  const tokenInfo = $derived.by(() => {
    const pos = Math.max(0, Math.min(caretPos, value.length));
    let start = pos;
    while (start > 0 && value[start - 1] !== ',' && !/\s/.test(value[start - 1]!)) {
      start--;
    }
    let end = pos;
    while (end < value.length && value[end] !== ',' && !/\s/.test(value[end]!)) {
      end++;
    }
    const rawToken = value.slice(start, end);
    const token = rawToken.replace(/^#/, '');

    // Existing tags excluding the token currently being edited
    const otherText = `${value.slice(0, start)} ${value.slice(end)}`;
    const existing = new Set(
      otherText
        .split(/[,\s]+/)
        .map((t) => t.replace(/^#/, '').trim())
        .filter(Boolean),
    );
    return { start, end, token, existing };
  });

  const ranked = $derived.by(() => {
    if (!open) return [];
    const candidates = items.filter((item) => !tokenInfo.existing.has(item.value));
    return rankFuzzyItems(candidates, tokenInfo.token, 8);
  });

  $effect(() => {
    if (activeIdx >= ranked.length) {
      activeIdx = Math.max(0, ranked.length - 1);
    }
  });

  function applySuggestion(tagValue: string) {
    cancelBlurClose();
    const before = value.slice(0, tokenInfo.start);
    const after = value.slice(tokenInfo.end);
    const needsTrailingSep = after.length === 0;
    const inserted = needsTrailingSep ? `${tagValue}, ` : tagValue;
    value = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    caretPos = nextCaret;
    activeIdx = 0;
    open = false;
    queueMicrotask(() => {
      if (inputEl) {
        inputEl.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (isComposing(e)) return;

    if (e.key === 'Escape' && open) {
      const hadVisibleOptions = ranked.length > 0;
      cancelBlurClose();
      open = false;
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
          e.preventDefault();
          e.stopPropagation();
          applySuggestion(picked.item.value);
          return;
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
      cancelBlurClose();
      open = false;
      return;
    }

    if (
      !e.defaultPrevented &&
      !open &&
      e.key === 'Enter' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      syncCaret();
      const candidates = items.filter((item) => !tokenInfo.existing.has(item.value));
      if (rankFuzzyItems(candidates, tokenInfo.token, 1).length > 0) {
        e.preventDefault();
        cancelBlurClose();
        open = true;
        activeIdx = 0;
      }
    }
  }
</script>

<div class="relative w-full">
  <input
    bind:this={inputEl}
    type="text"
    role="combobox"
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
      syncCaret();
      if (openOnFocus) {
        open = true;
        activeIdx = 0;
      }
    }}
    oninput={() => {
      cancelBlurClose();
      syncCaret();
      open = true;
      activeIdx = 0;
    }}
    onclick={() => {
      cancelBlurClose();
      syncCaret();
      open = true;
      activeIdx = 0;
    }}
    onkeyup={syncCaret}
    onblur={(e) => {
      cancelBlurClose();
      if (e.relatedTarget instanceof HTMLInputElement) {
        open = false;
        return;
      }
      blurTimer = setTimeout(() => {
        blurTimer = null;
        open = false;
      }, 120);
    }}
    onkeydown={handleKeyDown}
    class="w-full rounded-md border border-border bg-surface px-2 py-1 text-[11.5px] text-ink placeholder:text-ink-muted/60 focus:border-accent focus:outline-none {inputClass}"
  />

  {#if open && ranked.length > 0}
    <div
      id={listboxId}
      use:portalFloating={{
        reference: inputEl,
        placement: 'bottom-start',
        offset: 3,
        matchWidth: 'min',
        maxWidth: 320,
        maxHeight: 192,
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
            applySuggestion(entry.item.value);
          }}
          onmouseenter={() => (activeIdx = idx)}
          class="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[11.5px] transition-colors {idx ===
          activeIdx
            ? 'bg-accent-soft text-accent font-medium'
            : 'text-ink hover:bg-surface-hover'}"
        >
          <span class="truncate">{entry.item.label ?? `#${entry.item.value}`}</span>
          {#if entry.item.sublabel}
            <span class="shrink-0 text-[10.5px] text-ink-muted">{entry.item.sublabel}</span>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>
