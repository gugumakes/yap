<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import { onDestroy } from 'svelte';
  import type { TagFilterScope, TxKind, TxStatus } from '../../api/types';
  import DateInput from '../../lib/components/DateInput.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import type { FuzzyItem } from '../../lib/fuzzy';
  import { ledger } from '../../state/ledger.svelte';
  import FilterCombobox from './FilterCombobox.svelte';

  function filterItems(
    items: readonly { name: string; usageCount: number; lastUsedDate?: string | null }[],
    prefix = '',
  ): FuzzyItem[] {
    return items.map(({ name, usageCount, lastUsedDate }) => ({
      value: name,
      label: prefix + name,
      usageCount,
      lastUsedDate,
    }));
  }

  const accounts = $derived.by(() => {
    const items = filterItems(ledger.filterCatalog.accounts);
    // Breadcrumbs may select an ancestor with no direct postings.
    const prefix = ledger.filter.accountPrefix;
    if (prefix && !items.some((item) => item.value === prefix)) {
      items.unshift({ value: prefix });
    }
    return items;
  });
  const projects = $derived(filterItems(ledger.filterCatalog.projects));
  const tags = $derived(filterItems(ledger.filterCatalog.tags, '#'));
  const payees = $derived(filterItems(ledger.filterCatalog.payees, '@'));

  let searchDraft = $state(ledger.filter.search ?? '');
  let lastExternalSearch = ledger.filter.search ?? '';
  let lastResetSeq = ledger.filterResetSeq;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  onDestroy(() => {
    cancelDebounce();
  });

  // Cancel any pending debounce if filter.search changes externally OR resetFilter() is invoked
  // even when committed filter.search was already null (P2)
  $effect(() => {
    const external = ledger.filter.search ?? '';
    const resetSeq = ledger.filterResetSeq;
    if (resetSeq !== lastResetSeq || external !== lastExternalSearch) {
      lastResetSeq = resetSeq;
      lastExternalSearch = external;
      cancelDebounce();
      searchDraft = external;
    }
  });

  function onSearchInput(val: string) {
    searchDraft = val;
    cancelDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const trimmed = val.trim();
      lastExternalSearch = trimmed;
      void ledger.setFilter({ search: trimmed || null });
    }, 140);
  }

  function clearSearchImmediate() {
    cancelDebounce();
    searchDraft = '';
    lastExternalSearch = '';
    void ledger.setFilter({ search: null });
  }

  function clearAllFiltersImmediate() {
    cancelDebounce();
    searchDraft = '';
    lastExternalSearch = '';
    void ledger.resetFilter();
  }
</script>

<section
  class="shrink-0 border-b border-border bg-paper px-3.5 py-1.5"
  data-testid="register-filter-bar"
  aria-label={t('Global filter bar')}
>
  <div class="flex flex-wrap items-center gap-1 xl:gap-1.5">
    <!-- Search -->
    <div class="relative min-w-[116px] flex-1 max-[1150px]:basis-[70%]">
      <Icon
        name="search"
        size={12}
        class="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-muted"
      />
      <input
        type="text"
        data-global-filter-search
        value={searchDraft}
        oninput={(e) => onSearchInput(e.currentTarget.value)}
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        writingsuggestions="false"
        placeholder={t('Search memo, account, payee, tag, amount...')}
        class="h-[26px] w-full rounded-[1.5px] border border-border bg-slip py-0.5 pl-6.5 pr-5 text-compact text-ink placeholder:text-ink-muted/75 focus:border-accent focus:outline-none xl:text-body"
      />
      {#if searchDraft}
        <button
          type="button"
          onclick={clearSearchImmediate}
          aria-label={t('Clear search')}
          class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-[1.5px] p-0.5 text-ink-muted hover:text-ink"
        >
          <Icon name="x" size={11.5} />
        </button>
      {/if}
    </div>

    <!-- Date Range -->
    <div
      class="flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-border bg-slip px-1.5 text-note focus-within:border-accent"
    >
      <DateInput
        ariaLabel={t('Date from')}
        value={ledger.filter.dateFrom}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder="YYYY-MM-DD"
        clearable={true}
        sizeClass="text-note"
        onChange={(val) => void ledger.setFilter({ dateFrom: val })}
      />
      <span class="select-none text-ink-muted">→</span>
      <DateInput
        ariaLabel={t('Date to')}
        value={ledger.filter.dateTo}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder={ledger.registerCutoff ?? 'YYYY-MM-DD'}
        clearable={true}
        sizeClass="text-note"
        onChange={(val) => void ledger.setFilter({ dateTo: val })}
      />
    </div>

    <FilterCombobox
      ariaLabel={t('Filter by Account')}
      allLabel={t('All Accounts')}
      value={ledger.filter.accountPrefix}
      items={accounts}
      resetSeq={ledger.filterResetSeq}
      width="w-[128px] xl:w-[144px]"
      onChange={(name) => void ledger.setFilter({ accountPrefix: name || null })}
    />
    <FilterCombobox
      ariaLabel={t('Filter by Project')}
      allLabel={t('All Projects')}
      value={ledger.filter.project}
      items={projects}
      resetSeq={ledger.filterResetSeq}
      width="w-[120px] xl:w-[144px]"
      onChange={(name) => void ledger.setFilter({ project: name || null })}
    />

    <div class="flex items-center">
      <FilterCombobox
        ariaLabel={t('Filter by Tag')}
        allLabel={t('All Tags')}
        value={ledger.filter.tag}
        items={tags}
        resetSeq={ledger.filterResetSeq}
        width="w-[92px] xl:w-[112px]"
        onChange={(name) =>
          void ledger.setFilter({
            tag: name || null,
            tagScope: name ? ledger.filter.tagScope : 'effective',
          })}
      />
      {#if ledger.filter.tag}
        <FilterCombobox
          ariaLabel={t('Tag filter scope')}
          value={ledger.filter.tagScope}
          items={[
            { value: 'effective', label: t('Tx ∪ Post') },
            { value: 'transaction', label: t('Tx only') },
            { value: 'posting', label: t('Post only') },
          ]}
          resetSeq={ledger.filterResetSeq}
          width="w-[100px]"
          title={t(
            'Tag match granularity: Effective (Tx ∪ Posting), Transaction-only, or Posting-only',
          )}
          onChange={(scope) => void ledger.setFilter({ tagScope: scope as TagFilterScope })}
        />
      {/if}
    </div>

    <FilterCombobox
      ariaLabel={t('Filter by Payee')}
      allLabel={t('All Payees')}
      value={ledger.filter.payee}
      items={payees}
      resetSeq={ledger.filterResetSeq}
      width="w-[108px] xl:w-[124px]"
      onChange={(name) => void ledger.setFilter({ payee: name || null })}
    />
    <FilterCombobox
      ariaLabel={t('Filter by Status')}
      allLabel={t('All Status')}
      value={ledger.filter.status}
      items={[
        { value: 'cleared', label: t('Cleared') },
        { value: 'pending', label: t('Pending') },
      ]}
      resetSeq={ledger.filterResetSeq}
      width="w-[106px] xl:w-[112px]"
      onChange={(status) => void ledger.setFilter({ status: (status || null) as TxStatus | null })}
    />
    <FilterCombobox
      ariaLabel={t('Filter by Kind')}
      allLabel={t('All Kinds')}
      value={ledger.filter.kind}
      items={[
        { value: 'standard', label: t('Standard') },
        { value: 'exchange', label: t('Exchange') },
      ]}
      resetSeq={ledger.filterResetSeq}
      width="w-[106px] xl:w-[108px]"
      onChange={(kind) => void ledger.setFilter({ kind: (kind || null) as TxKind | null })}
    />

    {#if ledger.filter.link}
      <div class="shrink-0">
        <LinkBadge
          link={ledger.filter.link}
          size="md"
          removable={true}
          testId="active-link-filter-chip"
          title={t('Clear link filter: ^{0}', ledger.filter.link)}
          onclick={() => void ledger.setFilter({ link: null })}
        />
      </div>
    {/if}

    {#if ledger.filter.txIds !== null && ledger.filter.txIds !== undefined}
      <button
        type="button"
        data-testid="active-txids-filter-chip"
        onclick={() => void ledger.setFilter({ txIds: null })}
        title={t('Clear budget activity transaction slice')}
        class="num inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-accent/60 bg-accent-soft px-2 text-note font-bold text-accent hover:border-accent"
      >
        <span>
          {t(
            'Budget slice ({0} {1})',
            ledger.filter.txIds.length,
            ledger.filter.txIds.length === 1 ? t('tx') : t('txs'),
          )}
        </span>
        <Icon name="x" size={11} />
      </button>
    {/if}

    {#if ledger.hasActiveFilter}
      <button
        type="button"
        onclick={clearAllFiltersImmediate}
        class="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-dashed border-ink/55 bg-surface-subtle px-1.5 text-caption font-bold uppercase tracking-[0.06em] text-ink hover:bg-surface-hover"
      >
        <Icon name="x" size={11} />
        <span>{t('Clear')}</span>
      </button>
    {/if}
  </div>
</section>
