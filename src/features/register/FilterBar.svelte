<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { TagFilterScope, TxKind, TxStatus } from '../../api/types';
  import DateInput from '../../lib/components/DateInput.svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import { ledger } from '../../state/ledger.svelte';
  import { classifyPostingLink, formatPostingLinkLabel } from '../entry-form/postingActions';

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
  class="shrink-0 border-b border-border bg-surface px-4 py-1.5"
  data-testid="register-filter-bar"
  aria-label="Global filter bar"
>
  <div class="flex flex-wrap items-center gap-1.5">
    <!-- Search -->
    <div class="relative min-w-52 flex-1">
      <Icon
        name="search"
        size={13}
        class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-muted"
      />
      <input
        type="text"
        data-global-filter-search
        value={searchDraft}
        oninput={(e) => onSearchInput(e.currentTarget.value)}
        placeholder="Search memo, account, payee, tag, amount..."
        class="w-full rounded-[4px] border border-border bg-canvas/55 py-1 pl-8 pr-7 text-[12px] text-ink placeholder:text-ink-muted/75 focus:border-border-strong focus:bg-surface focus:outline-none"
      />
      {#if searchDraft}
        <button
          type="button"
          onclick={clearSearchImmediate}
          aria-label="Clear search"
          class="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
        >
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>

    <!-- Date Range (All time by default) -->
    <div
      class="flex items-center gap-1 rounded-[4px] border border-border bg-canvas/55 px-2 py-0.5 text-[11.5px] focus-within:border-border-strong focus-within:bg-surface"
    >
      <DateInput
        ariaLabel="Date from"
        value={ledger.filter.dateFrom}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder="YYYY-MM-DD"
        clearable={true}
        onChange={(val) => void ledger.setFilter({ dateFrom: val })}
      />
      <span class="text-ink-muted">→</span>
      <DateInput
        ariaLabel="Date to"
        value={ledger.filter.dateTo}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder={ledger.registerCutoff ?? 'YYYY-MM-DD'}
        clearable={true}
        onChange={(val) => void ledger.setFilter({ dateTo: val })}
      />
    </div>

    <!-- Account (Subtree-level) -->
    <select
      aria-label="Filter by Account"
      value={ledger.filter.accountPrefix ?? ''}
      onchange={(e) => void ledger.setFilter({ accountPrefix: e.currentTarget.value || null })}
      class="max-w-44 rounded-[4px] border border-border bg-canvas/55 px-2 py-1 text-[11.5px] text-ink focus:border-border-strong focus:bg-surface focus:outline-none"
    >
      <option value="">All Accounts</option>
      {#if ledger.filter.accountPrefix && !ledger.filterCatalog.accounts.some((item) => item.name === ledger.filter.accountPrefix)}
        <option value={ledger.filter.accountPrefix}>{ledger.filter.accountPrefix}</option>
      {/if}
      {#each ledger.filterCatalog.accounts as acc (acc.name)}
        <option value={acc.name}>{acc.name}</option>
      {/each}
    </select>

    <!-- Project (Tx-level) -->
    <select
      aria-label="Filter by Project"
      value={ledger.filter.project ?? ''}
      onchange={(e) => void ledger.setFilter({ project: e.currentTarget.value || null })}
      class="rounded-[4px] border border-border bg-canvas/55 px-2 py-1 text-[11.5px] text-ink focus:border-border-strong focus:bg-surface focus:outline-none"
    >
      <option value="">All Projects</option>
      {#if ledger.filter.project && !ledger.filterCatalog.projects.some((item) => item.name === ledger.filter.project)}
        <option value={ledger.filter.project} disabled>{ledger.filter.project} (no matches)</option>
      {/if}
      {#each ledger.filterCatalog.projects as p (p.name)}
        <option value={p.name}>{p.name}</option>
      {/each}
    </select>

    <!-- Tag + Scope (Effective / Tx / Posting) -->
    <div
      class="flex items-center overflow-hidden rounded-[4px] border border-border bg-canvas/55 focus-within:border-border-strong focus-within:bg-surface"
    >
      <select
        aria-label="Filter by Tag"
        value={ledger.filter.tag ?? ''}
        onchange={(e) =>
          void ledger.setFilter({
            tag: e.currentTarget.value || null,
            tagScope: e.currentTarget.value ? ledger.filter.tagScope : 'effective',
          })}
        class="bg-transparent px-2 py-1 text-[11.5px] text-ink focus:outline-none"
      >
        <option value="">All Tags</option>
        {#if ledger.filter.tag && !ledger.filterCatalog.tags.some((item) => item.name === ledger.filter.tag)}
          <option value={ledger.filter.tag} disabled>{ledger.filter.tag} (no matches)</option>
        {/if}
        {#each ledger.filterCatalog.tags as t (t.name)}
          <option value={t.name}>#{t.name}</option>
        {/each}
      </select>
      {#if ledger.filter.tag}
        <select
          aria-label="Tag filter scope"
          value={ledger.filter.tagScope}
          onchange={(e) =>
            void ledger.setFilter({ tagScope: e.currentTarget.value as TagFilterScope })}
          class="border-l border-border bg-surface-subtle px-1.5 py-1 text-[10.5px] font-medium text-ink-secondary focus:outline-none"
          title="Tag match granularity: Effective (Tx ∪ Posting), Transaction-only, or Posting-only"
        >
          <option value="effective">Tx ∪ Post</option>
          <option value="transaction">Tx only</option>
          <option value="posting">Post only</option>
        </select>
      {/if}
    </div>

    <!-- Payee (Posting-level) -->
    <select
      aria-label="Filter by Payee"
      value={ledger.filter.payee ?? ''}
      onchange={(e) => void ledger.setFilter({ payee: e.currentTarget.value || null })}
      class="rounded-[4px] border border-border bg-canvas/55 px-2 py-1 text-[11.5px] text-ink focus:border-border-strong focus:bg-surface focus:outline-none"
    >
      <option value="">All Payees</option>
      {#if ledger.filter.payee && !ledger.filterCatalog.payees.some((item) => item.name === ledger.filter.payee)}
        <option value={ledger.filter.payee} disabled>{ledger.filter.payee} (no matches)</option>
      {/if}
      {#each ledger.filterCatalog.payees as payee (payee.name)}
        <option value={payee.name}>@{payee.name}</option>
      {/each}
    </select>

    <!-- Status -->
    <select
      aria-label="Filter by Status"
      value={ledger.filter.status ?? ''}
      onchange={(e) =>
        void ledger.setFilter({ status: (e.currentTarget.value || null) as TxStatus | null })}
      class="rounded-[4px] border border-border bg-canvas/55 px-2 py-1 text-[11.5px] text-ink focus:border-border-strong focus:bg-surface focus:outline-none"
    >
      <option value="">All Status</option>
      <option value="cleared">Cleared</option>
      <option value="pending">Pending</option>
    </select>

    <!-- Kind -->
    <select
      aria-label="Filter by Kind"
      value={ledger.filter.kind ?? ''}
      onchange={(e) =>
        void ledger.setFilter({ kind: (e.currentTarget.value || null) as TxKind | null })}
      class="rounded-[4px] border border-border bg-canvas/55 px-2 py-1 text-[11.5px] text-ink focus:border-border-strong focus:bg-surface focus:outline-none"
    >
      <option value="">All Kinds</option>
      <option value="standard">Standard</option>
      <option value="exchange">Exchange</option>
    </select>

    {#if ledger.filter.link}
      {@const linkKind = classifyPostingLink(ledger.filter.link)}
      <button
        type="button"
        data-testid="active-link-filter-chip"
        onclick={() => void ledger.setFilter({ link: null })}
        title="Clear link filter: ^{ledger.filter.link}"
        class="num inline-flex items-center gap-1 rounded-[4px] border px-2 py-1 text-[11px] font-semibold transition-colors {linkKind ===
        'rf'
          ? 'border-exchange/45 bg-exchange-soft text-exchange hover:border-exchange'
          : linkKind === 'rep'
            ? 'border-positive/45 bg-positive-soft text-positive hover:border-positive'
            : 'border-accent/45 bg-accent-soft text-accent hover:border-accent'}"
      >
        <Icon
          name={linkKind === 'rf' ? 'refund' : linkKind === 'rep' ? 'repeat' : 'link'}
          size={11}
        />
        <span>{formatPostingLinkLabel(ledger.filter.link)}</span>
        <Icon name="x" size={11} />
      </button>
    {/if}

    {#if ledger.hasActiveFilter}
      <button
        type="button"
        onclick={clearAllFiltersImmediate}
        class="inline-flex items-center gap-1 rounded-[4px] border border-border-strong bg-surface px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-surface-hover"
      >
        <Icon name="x" size={12} />
        <span>Clear</span>
      </button>
    {/if}
  </div>
</section>
