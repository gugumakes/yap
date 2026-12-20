<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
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
    dateTitle = t('Transaction date'),
    projectTitle = t('Project'),
    projectPlaceholder = t('Project...'),
    projectAriaLabel = t('Project'),
    tagsTitle = t('Tags'),
    tagPlaceholder = t('+ tag...'),
    tagAriaLabel = t('Add tag'),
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

<div class="border-b border-dashed border-border bg-paper/75 text-compact">
  <!-- Date Row -->
  <div
    class="flex min-h-[32px] items-center gap-1.5 border-b border-dashed border-border/80 px-3 py-1 focus-within:bg-slip"
    title={dateTitle}
  >
    <Icon name="calendar" size={12} class="shrink-0 text-ink-muted" />
    <SplitDateInput
      bind:this={splitDateRef}
      bind:value={date}
      containerClass="flex w-full items-center gap-0.5 text-body text-ink"
      onNavigateUp={onDateNavigateUp}
      onNavigateDown={onDateNavigateDown}
    />
  </div>

  <!-- Single-line Dashed Project + Tx Tags Strip -->
  <div
    class="grid grid-cols-1 divide-y divide-dashed divide-border/80 sm:grid-cols-2 sm:divide-x sm:divide-y-0"
  >
    <div
      class="flex min-h-[30px] min-w-0 items-center gap-1.5 px-3 py-0.5 focus-within:bg-slip"
      title={projectTitle}
    >
      <Icon name="folder" size={11.5} class="shrink-0 text-ink-muted" />
      <FuzzyCombobox
        bind:value={project}
        bind:inputEl={projectInputEl}
        items={projectItems}
        placeholder={projectPlaceholder}
        ariaLabel={projectAriaLabel}
        inputClass="!border-0 !bg-transparent !p-0 !text-compact"
        openOnFocus={false}
        {stopEscapePropagation}
        onKeyDown={onProjectKeyDown}
      />
    </div>

    <div
      class="flex min-h-[30px] min-w-0 flex-wrap items-center gap-1 px-3 py-0.5 focus-within:bg-slip"
      title={tagsTitle}
    >
      <Icon name="tag" size={11.5} class="shrink-0 text-ink-muted" />
      {#each tags as tag (tag)}
        <span
          class="num inline-flex shrink-0 items-center gap-1 rounded-[1.5px] border border-border bg-slip px-1 py-[1px] text-caption text-ink"
        >
          #{tag}
          <button
            type="button"
            onclick={() => removeTag(tag)}
            class="text-ink-muted hover:text-negative"
            aria-label={t('Remove tag {0}', tag)}
          >
            <Icon name="x" size={9} />
          </button>
        </span>
      {/each}
      <div class="min-w-[82px] flex-1">
        <FuzzyCombobox
          bind:value={tagDraft}
          bind:inputEl={tagInputEl}
          items={tagItems}
          placeholder={tagPlaceholder}
          ariaLabel={tagAriaLabel}
          inputClass="!border-0 !bg-transparent !px-0.5 !py-0 !text-note"
          openOnFocus={false}
          {stopEscapePropagation}
          onSelect={(v) => addTag(v)}
          onKeyDown={handleTagInputKeyDown}
        />
      </div>
    </div>
  </div>
</div>
