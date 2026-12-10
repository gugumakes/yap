<script lang="ts">
  import type { IsoDate } from '../../api/types';
  import FuzzyCombobox from '../../lib/components/FuzzyCombobox.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import SplitDateInput from '../../lib/components/SplitDateInput.svelte';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { isComposing } from '../../lib/shortcuts';

  let {
    date = $bindable<IsoDate>(),
    project = $bindable<string>(''),
    tags = $bindable<string[]>([]),
    tagDraft = $bindable<string>(''),
    projectItems,
    tagItems,
    dateTitle = 'Transaction date',
    projectTitle = 'Project',
    projectPlaceholder = 'Project...',
    projectAriaLabel = 'Project',
    tagsTitle = 'Tags',
    tagPlaceholder = '+ tag...',
    tagAriaLabel = 'Add tag',
    stopEscapePropagation = true,
    splitDateRef = $bindable<SplitDateInput | null>(null),
    projectInputEl = $bindable<HTMLInputElement | null | undefined>(undefined),
    tagInputEl = $bindable<HTMLInputElement | null | undefined>(undefined),
    onDateNavigateUp,
    onDateNavigateDown,
    onProjectKeyDown,
    onTagKeyDown,
  }: {
    date: IsoDate;
    project: string;
    tags: string[];
    tagDraft?: string;
    projectItems: readonly FuzzyItem[];
    tagItems: readonly FuzzyItem[];
    dateTitle?: string;
    projectTitle?: string;
    projectPlaceholder?: string;
    projectAriaLabel?: string;
    tagsTitle?: string;
    tagPlaceholder?: string;
    tagAriaLabel?: string;
    stopEscapePropagation?: boolean;
    splitDateRef?: SplitDateInput | null;
    projectInputEl?: HTMLInputElement | null | undefined;
    tagInputEl?: HTMLInputElement | null | undefined;
    onDateNavigateUp?: () => void;
    onDateNavigateDown?: () => void;
    onProjectKeyDown?: (e: KeyboardEvent) => void;
    onTagKeyDown?: (e: KeyboardEvent) => void;
  } = $props();

  export function addTag(raw?: string) {
    const candidate = (raw ?? tagDraft).replace(/^#/, '').trim();
    if (!candidate) return;
    if (!tags.includes(candidate)) {
      tags = [...tags, candidate];
    }
    tagDraft = '';
  }

  function removeTag(tag: string) {
    tags = tags.filter((t) => t !== tag);
  }

  function handleTagInputKeyDown(e: KeyboardEvent) {
    if (isComposing(e) || e.defaultPrevented) return;
    if ((e.key === 'Enter' || e.key === ',') && tagDraft.trim()) {
      e.preventDefault();
      addTag();
      return;
    }
    onTagKeyDown?.(e);
  }
</script>

<div
  class="grid grid-cols-1 divide-y divide-border border-b border-border bg-surface-subtle/35 md:grid-cols-[184px_176px_minmax(0,1fr)] md:divide-x md:divide-y-0"
>
  <div
    class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 transition-colors focus-within:bg-surface"
    title={dateTitle}
  >
    <Icon name="calendar" size={12.5} class="text-ink-muted/75" />
    <SplitDateInput
      bind:this={splitDateRef}
      bind:value={date}
      containerClass="flex w-full items-center gap-0.5 text-[12px] text-ink"
      onNavigateUp={onDateNavigateUp}
      onNavigateDown={onDateNavigateDown}
    />
  </div>

  <div
    class="flex min-h-[34px] items-center gap-1.5 px-3 py-1 transition-colors focus-within:bg-surface"
    title={projectTitle}
  >
    <Icon name="folder" size={12.5} class="text-ink-muted/75" />
    <FuzzyCombobox
      bind:value={project}
      bind:inputEl={projectInputEl}
      items={projectItems}
      placeholder={projectPlaceholder}
      ariaLabel={projectAriaLabel}
      inputClass="!border-0 !bg-transparent !p-0 !text-[12px] !ring-0 focus:!ring-0"
      openOnFocus={false}
      {stopEscapePropagation}
      onKeyDown={onProjectKeyDown}
    />
  </div>

  <div
    class="flex min-h-[34px] min-w-0 flex-wrap items-center gap-1 px-3 py-1 transition-colors focus-within:bg-surface"
    title={tagsTitle}
  >
    <Icon name="tag" size={12} class="text-ink-muted/75" />
    {#each tags as tag (tag)}
      <span
        class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-border bg-surface px-1.5 py-0.2 text-[10px] font-medium text-ink"
      >
        #{tag}
        <button
          type="button"
          onclick={() => removeTag(tag)}
          class="text-ink-muted hover:text-negative"
          aria-label="Remove tag {tag}"
        >
          <Icon name="x" size={9.5} />
        </button>
      </span>
    {/each}
    <div class="min-w-[96px] flex-1">
      <FuzzyCombobox
        bind:value={tagDraft}
        bind:inputEl={tagInputEl}
        items={tagItems}
        placeholder={tagPlaceholder}
        ariaLabel={tagAriaLabel}
        inputClass="!border-0 !bg-transparent !px-1 !py-0 !text-[11.5px] !ring-0 focus:!ring-0"
        openOnFocus={false}
        {stopEscapePropagation}
        onSelect={(v) => addTag(v)}
        onKeyDown={handleTagInputKeyDown}
      />
    </div>
  </div>
</div>
