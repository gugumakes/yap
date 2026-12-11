<script lang="ts">
  import { onDestroy } from "svelte";
  import type { TagFilterScope, TxKind, TxStatus } from "../../api/types";
  import DateInput from "../../lib/components/DateInput.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import LinkBadge from "../../lib/components/LinkBadge.svelte";
  import { ledger } from "../../state/ledger.svelte";

  let searchDraft = $state(ledger.filter.search ?? "");
  let lastExternalSearch = ledger.filter.search ?? "";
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
    const external = ledger.filter.search ?? "";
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
    searchDraft = "";
    lastExternalSearch = "";
    void ledger.setFilter({ search: null });
  }

  function clearAllFiltersImmediate() {
    cancelDebounce();
    searchDraft = "";
    lastExternalSearch = "";
    void ledger.resetFilter();
  }
</script>

<section
  class="shrink-0 border-b border-border bg-paper px-3.5 py-1.5"
  data-testid="register-filter-bar"
  aria-label="Global filter bar"
>
  <div
    class="day-col-scroll flex flex-nowrap items-center gap-1 overflow-x-auto xl:gap-1.5"
  >
    <!-- Search -->
    <div class="relative min-w-[116px] flex-1">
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
        placeholder="Search memo, account, payee, tag, amount..."
        class="h-[26px] w-full rounded-[1.5px] border border-border bg-slip py-0.5 pl-6.5 pr-5 text-[11.5px] text-ink placeholder:text-ink-muted/75 focus:border-accent focus:outline-none xl:text-[12px]"
      />
      {#if searchDraft}
        <button
          type="button"
          onclick={clearSearchImmediate}
          aria-label="Clear search"
          class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-[1.5px] p-0.5 text-ink-muted hover:text-ink"
        >
          <Icon name="x" size={11.5} />
        </button>
      {/if}
    </div>

    <!-- Date Range -->
    <div
      class="flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-border bg-slip px-1.5 text-[11px] focus-within:border-accent"
    >
      <DateInput
        ariaLabel="Date from"
        value={ledger.filter.dateFrom}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder="YYYY-MM-DD"
        clearable={true}
        inputClass="w-[100px] text-[11px]"
        onChange={(val) => void ledger.setFilter({ dateFrom: val })}
      />
      <span class="select-none text-ink-muted">→</span>
      <DateInput
        ariaLabel="Date to"
        value={ledger.filter.dateTo}
        max={ledger.registerCutoff ?? undefined}
        resetSeq={ledger.filterResetSeq}
        placeholder={ledger.registerCutoff ?? "YYYY-MM-DD"}
        clearable={true}
        inputClass="w-[100px] text-[11px]"
        onChange={(val) => void ledger.setFilter({ dateTo: val })}
      />
    </div>

    <!-- Account (Subtree-level) -->
    <select
      aria-label="Filter by Account"
      value={ledger.filter.accountPrefix ?? ""}
      onchange={(e) =>
        void ledger.setFilter({ accountPrefix: e.currentTarget.value || null })}
      class="h-[26px] min-w-0 max-w-[106px] shrink rounded-[1.5px] border border-border bg-slip px-1 text-[11px] text-ink focus:border-accent focus:outline-none xl:max-w-40 xl:px-1.5 xl:text-[11.5px]"
    >
      <option value="">All Accounts</option>
      {#if ledger.filter.accountPrefix && !ledger.filterCatalog.accounts.some((item) => item.name === ledger.filter.accountPrefix)}
        <option value={ledger.filter.accountPrefix}>
          {ledger.filter.accountPrefix}
        </option>
      {/if}
      {#each ledger.filterCatalog.accounts as acc (acc.name)}
        <option value={acc.name}>{acc.name}</option>
      {/each}
    </select>

    <!-- Project (Tx-level) -->
    <select
      aria-label="Filter by Project"
      value={ledger.filter.project ?? ""}
      onchange={(e) =>
        void ledger.setFilter({ project: e.currentTarget.value || null })}
      class="h-[26px] min-w-0 max-w-[96px] shrink rounded-[1.5px] border border-border bg-slip px-1 text-[11px] text-ink focus:border-accent focus:outline-none xl:max-w-36 xl:px-1.5 xl:text-[11.5px]"
    >
      <option value="">All Projects</option>
      {#if ledger.filter.project && !ledger.filterCatalog.projects.some((item) => item.name === ledger.filter.project)}
        <option value={ledger.filter.project} disabled>
          {ledger.filter.project} (no matches)
        </option>
      {/if}
      {#each ledger.filterCatalog.projects as p (p.name)}
        <option value={p.name}>{p.name}</option>
      {/each}
    </select>

    <!-- Tag + Scope (Effective / Tx / Posting) -->
    <div
      class="flex h-[26px] shrink items-center overflow-hidden rounded-[1.5px] border border-border bg-slip focus-within:border-accent"
    >
      <select
        aria-label="Filter by Tag"
        value={ledger.filter.tag ?? ""}
        onchange={(e) =>
          void ledger.setFilter({
            tag: e.currentTarget.value || null,
            tagScope: e.currentTarget.value
              ? ledger.filter.tagScope
              : "effective",
          })}
        class="h-full min-w-0 max-w-[82px] bg-transparent px-1 text-[11px] text-ink focus:outline-none xl:max-w-32 xl:px-1.5 xl:text-[11.5px]"
      >
        <option value="">All Tags</option>
        {#if ledger.filter.tag && !ledger.filterCatalog.tags.some((item) => item.name === ledger.filter.tag)}
          <option value={ledger.filter.tag} disabled>
            {ledger.filter.tag} (no matches)
          </option>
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
            void ledger.setFilter({
              tagScope: e.currentTarget.value as TagFilterScope,
            })}
          class="h-full border-l border-border bg-surface-subtle px-1 text-[10.5px] font-bold text-ink-secondary focus:outline-none"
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
      value={ledger.filter.payee ?? ""}
      onchange={(e) =>
        void ledger.setFilter({ payee: e.currentTarget.value || null })}
      class="h-[26px] min-w-0 max-w-[88px] shrink rounded-[1.5px] border border-border bg-slip px-1 text-[11px] text-ink focus:border-accent focus:outline-none xl:max-w-32 xl:px-1.5 xl:text-[11.5px]"
    >
      <option value="">All Payees</option>
      {#if ledger.filter.payee && !ledger.filterCatalog.payees.some((item) => item.name === ledger.filter.payee)}
        <option value={ledger.filter.payee} disabled>
          {ledger.filter.payee} (no matches)
        </option>
      {/if}
      {#each ledger.filterCatalog.payees as payee (payee.name)}
        <option value={payee.name}>@{payee.name}</option>
      {/each}
    </select>

    <!-- Status -->
    <select
      aria-label="Filter by Status"
      value={ledger.filter.status ?? ""}
      onchange={(e) =>
        void ledger.setFilter({
          status: (e.currentTarget.value || null) as TxStatus | null,
        })}
      class="h-[26px] min-w-0 max-w-[84px] shrink rounded-[1.5px] border border-border bg-slip px-1 text-[11px] text-ink focus:border-accent focus:outline-none xl:max-w-none xl:px-1.5 xl:text-[11.5px]"
    >
      <option value="">All Status</option>
      <option value="cleared">Cleared</option>
      <option value="pending">Pending</option>
    </select>

    <!-- Kind -->
    <select
      aria-label="Filter by Kind"
      value={ledger.filter.kind ?? ""}
      onchange={(e) =>
        void ledger.setFilter({
          kind: (e.currentTarget.value || null) as TxKind | null,
        })}
      class="h-[26px] min-w-0 max-w-[80px] shrink rounded-[1.5px] border border-border bg-slip px-1 text-[11px] text-ink focus:border-accent focus:outline-none xl:max-w-none xl:px-1.5 xl:text-[11.5px]"
    >
      <option value="">All Kinds</option>
      <option value="standard">Standard</option>
      <option value="exchange">Exchange</option>
    </select>

    {#if ledger.filter.link}
      <div class="shrink-0">
        <LinkBadge
          link={ledger.filter.link}
          size="md"
          removable={true}
          testId="active-link-filter-chip"
          title="Clear link filter: ^{ledger.filter.link}"
          onclick={() => void ledger.setFilter({ link: null })}
        />
      </div>
    {/if}

    {#if ledger.filter.txIds !== null && ledger.filter.txIds !== undefined}
      <button
        type="button"
        data-testid="active-txids-filter-chip"
        onclick={() => void ledger.setFilter({ txIds: null })}
        title="Clear budget activity transaction slice"
        class="num inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-accent/60 bg-accent-soft px-2 text-[10.5px] font-bold text-accent hover:border-accent"
      >
        <span>
          Budget slice ({ledger.filter.txIds.length}
          {ledger.filter.txIds.length === 1 ? "tx" : "txs"})
        </span>
        <Icon name="x" size={11} />
      </button>
    {/if}

    {#if ledger.hasActiveFilter}
      <button
        type="button"
        onclick={clearAllFiltersImmediate}
        class="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[1.5px] border border-dashed border-ink/55 bg-surface-subtle px-1.5 text-[10px] font-bold uppercase tracking-[0.06em] text-ink hover:bg-surface-hover"
      >
        <Icon name="x" size={11} />
        <span>Clear</span>
      </button>
    {/if}
  </div>
</section>
