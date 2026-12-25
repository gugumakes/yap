<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { tick } from 'svelte';
  import FloatingListbox from '../../lib/components/FloatingListbox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { rankFuzzyItems, type FuzzyItem } from '../../lib/fuzzy';
  import { isComposing } from '../../lib/shortcuts';

  let {
    ariaLabel,
    allLabel,
    value,
    items,
    resetSeq,
    width,
    title,
    onChange,
  }: {
    ariaLabel: string;
    allLabel?: string;
    value: string | null;
    items: readonly FuzzyItem[];
    resetSeq: number;
    width: string;
    title?: string;
    onChange: (value: string) => void;
  } = $props();

  const listboxId = $props.id();
  let input = $state<HTMLInputElement>();
  // Only a picked option changes the filter. A null query means the popup is closed.
  let query = $state<string | null>(null);
  const applied = $derived(Boolean(allLabel && value));
  const selected = $derived(value ? items.find((item) => item.value === value) : undefined);
  const label = $derived(
    selected?.label ?? selected?.value ?? (value ? t('{0} (no matches)', value) : ''),
  );
  const entries = $derived.by(() => {
    if (query === null) return [];
    if (query.trim()) return rankFuzzyItems(items, query, items.length);

    // Preserve the catalog order and put the clear choice first when browsing.
    const choices = allLabel ? [{ value: '', label: allLabel }, ...items] : items;
    return choices.map((item) => ({ item, score: 0 }));
  });
  let activeIdx = $derived(
    entries.length > 0 && query === ''
      ? Math.max(
          0,
          entries.findIndex(({ item }) => item.value === value),
        )
      : 0,
  );

  let previousValue: string | null | undefined;
  let previousReset: number | undefined;
  $effect(() => {
    // Unrelated filter updates (including debounced search) replace the whole filter.
    if (value !== previousValue || resetSeq !== previousReset) query = null;
    previousValue = value;
    previousReset = resetSeq;
  });

  function open() {
    query ??= '';
  }

  function close() {
    query = null;
    // Keep keyboard focus and allow the next keystroke to start a fresh search.
    void tick().then(() => {
      if (input && document.activeElement === input && query === null) input.select();
    });
  }

  function choose(next: string) {
    close();
    if (next !== (value ?? '')) onChange(next);
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (isComposing(event)) return;
    const { key } = event;
    if (key === 'Escape' && query !== null) {
      close();
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (query === null) open();
      else if (entries.length) {
        const step = key === 'ArrowDown' ? 1 : -1;
        activeIdx = (activeIdx + step + entries.length) % entries.length;
      }
    } else if (key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const picked = entries[activeIdx];
      if (query === null) open();
      else if (picked) choose(picked.item.value);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<div class="relative h-[26px] min-w-0 {width}">
  <input
    bind:this={input}
    type="text"
    role="combobox"
    aria-label={ariaLabel}
    aria-autocomplete="list"
    aria-expanded={query !== null}
    aria-controls={query !== null ? listboxId : undefined}
    aria-activedescendant={entries[activeIdx] ? `${listboxId}-${activeIdx}` : undefined}
    title={title ?? (label || allLabel)}
    value={query ?? label}
    placeholder={label || allLabel}
    autocomplete="off"
    autocorrect="off"
    autocapitalize="none"
    spellcheck="false"
    onfocus={open}
    onclick={open}
    oninput={(event) => (query = event.currentTarget.value)}
    onblur={() => (query = null)}
    onkeydown={handleKeyDown}
    class="h-full w-full truncate rounded-[1.5px] border pl-1.5 pr-7 text-note focus:border-accent focus:outline-none {applied
      ? 'placeholder:text-accent'
      : 'placeholder:text-ink-muted hover:border-border-strong'} {allLabel
      ? 'xl:text-compact'
      : 'rounded-l-none font-bold'} {!allLabel
      ? 'border-border bg-surface-subtle text-ink-secondary'
      : applied
        ? 'border-accent bg-accent-soft font-bold text-accent'
        : 'border-border bg-slip text-ink'}"
  />
  <span
    class="pointer-events-none absolute inset-y-px right-px flex items-center px-[3px] {applied
      ? 'bg-accent text-paper'
      : 'text-ink-muted'}"
    aria-hidden="true"
  >
    <Icon name="chevron-down" size={12} />
  </span>

  {#if query !== null}
    <FloatingListbox
      id={listboxId}
      {ariaLabel}
      reference={input}
      {entries}
      bind:activeIdx
      compact={true}
      onPick={choose}
    />
  {/if}
</div>
