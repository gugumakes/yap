<script lang="ts">
  import type { AccountRootType, AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import AccountTreeNode from './AccountTreeNode.svelte';
  import SingleAccountView from './SingleAccountView.svelte';
  import {
    buildOwnerTabs,
    filterAccountRootsByQuery,
    LEFT_COLUMN_ROOTS,
    OWNER_TAB_ALL,
    RIGHT_COLUMN_ROOTS,
    sliceAccountTreeForOwner,
  } from './ownerTabs';

  let treeSearch = $state('');
  let lastTreeResetSeq = ledger.accountTreeFilterResetSeq;
  let showRawSign = $state(false);
  let expandedMap = $state<Record<string, boolean>>({});

  $effect(() => {
    const seq = ledger.accountTreeFilterResetSeq;
    if (seq !== lastTreeResetSeq) {
      lastTreeResetSeq = seq;
      treeSearch = '';
    }
  });

  const ownerTabInfo = $derived(
    ledger.ownerMode
      ? buildOwnerTabs(ledger.accountTree, ledger.catalog.accounts, ledger.ownerEmojis)
      : null,
  );

  // Fall back to All if the previously selected owner tab no longer exists in the workspace
  const activeOwnerTab = $derived.by(() => {
    const valid = ownerTabInfo?.tabs.some((t) => t.id === ledger.accountsOwnerTab);
    return valid ? ledger.accountsOwnerTab : OWNER_TAB_ALL;
  });

  const ownerSlicedRoots = $derived(
    ownerTabInfo && activeOwnerTab !== OWNER_TAB_ALL
      ? sliceAccountTreeForOwner(ledger.accountTree, activeOwnerTab, ownerTabInfo.knownOwners)
      : ledger.accountTree,
  );

  const visibleRoots = $derived.by(() => filterAccountRootsByQuery(ownerSlicedRoots, treeSearch));

  const rootByType = $derived.by(() => {
    const map = new Map<AccountRootType, AccountTreeNodeDto>();
    for (const root of visibleRoots) {
      map.set(root.rootType, root);
    }
    return map;
  });

  const leftRoots = $derived(
    LEFT_COLUMN_ROOTS.map((rt) => rootByType.get(rt)).filter(
      (n): n is AccountTreeNodeDto => n !== undefined,
    ),
  );
  const rightRoots = $derived(
    RIGHT_COLUMN_ROOTS.map((rt) => rootByType.get(rt)).filter(
      (n): n is AccountTreeNodeDto => n !== undefined,
    ),
  );

  function toggleExpand(name: string) {
    const current = expandedMap[name] ?? true;
    expandedMap = { ...expandedMap, [name]: !current };
  }

  function expandAll(expand: boolean) {
    const next: Record<string, boolean> = {};
    const visit = (nodes: AccountTreeNodeDto[]) => {
      for (const n of nodes) {
        if (n.children.length > 0) {
          next[n.name] = expand;
          visit(n.children);
        }
      }
    };
    visit(ownerSlicedRoots);
    expandedMap = next;
  }

  function handleSelectAccount(name: string) {
    void ledger.openAccountView(name);
  }

  function rootAccentClass(rootType: AccountRootType): string {
    switch (rootType) {
      case 'assets':
        return 'text-positive';
      case 'liabilities':
        return 'text-negative';
      case 'equity':
        return 'text-exchange';
      case 'income':
        return 'text-positive';
      case 'expenses':
        return 'text-ink';
    }
  }
</script>

{#if ledger.filter.accountPrefix}
  <SingleAccountView />
{:else}
  <section
    class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
    data-testid="accounts-page"
  >
    <!-- Owner Subtabs & Local Accounts Controls -->
    <div
      class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-4"
    >
      {#if ownerTabInfo}
        <div
          class="flex items-center gap-1"
          role="tablist"
          aria-label="Account owners"
          data-testid="owner-subtabs"
        >
          {#each ownerTabInfo.tabs as tab (tab.id)}
            {@const isActive = activeOwnerTab === tab.id}
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`owner-tab-${tab.id}`}
              onclick={() => (ledger.accountsOwnerTab = tab.id)}
              class="relative inline-flex h-10 items-center gap-1.5 px-2.5 text-[12px] transition-colors {isActive
                ? 'font-semibold text-ink'
                : 'font-medium text-ink-muted hover:text-ink'}"
            >
              {#if tab.emoji}
                <span class="text-[13px] leading-none">{tab.emoji}</span>
              {/if}
              <span>{tab.label}</span>
              {#if isActive}
                <span class="absolute bottom-0 left-2.5 right-2.5 h-[2px] bg-ink"></span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}

      <div class="ml-auto flex flex-wrap items-center gap-1.5 py-1.5">
        <div class="relative w-44">
          <Icon
            name="search"
            size={12.5}
            class="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-muted"
          />
          <input
            type="text"
            bind:value={treeSearch}
            placeholder="Filter accounts..."
            aria-label="Filter accounts"
            class="w-full rounded-[4px] border border-border bg-canvas/55 py-1 pl-7 pr-6 text-[11.5px] text-ink placeholder:text-ink-muted/75 focus:border-border-strong focus:bg-surface focus:outline-none"
          />
          {#if treeSearch}
            <button
              type="button"
              onclick={() => (treeSearch = '')}
              aria-label="Clear account filter"
              class="absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
            >
              <Icon name="x" size={11.5} />
            </button>
          {/if}
        </div>

        <button
          type="button"
          onclick={() => (showRawSign = !showRawSign)}
          class="rounded-[4px] border border-border bg-surface px-2 py-1 text-[11px] font-medium transition-colors {showRawSign
            ? 'border-exchange/40 bg-exchange-soft text-exchange'
            : 'text-ink-secondary hover:border-border-strong hover:text-ink'}"
          title="Toggle Display Sign vs Raw Double-Entry Sign"
        >
          {showRawSign ? 'Raw ±' : 'Display ±'}
        </button>

        <div
          class="inline-flex overflow-hidden rounded-[4px] border border-border bg-surface text-[11px]"
        >
          <button
            type="button"
            onclick={() => expandAll(true)}
            class="px-2 py-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
            title="Expand all"
          >
            Expand
          </button>
          <button
            type="button"
            onclick={() => expandAll(false)}
            class="border-l border-border px-2 py-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
            title="Collapse all"
          >
            Collapse
          </button>
        </div>

        <button
          type="button"
          disabled={ledger.isMutationsLocked}
          onclick={() => ledger.openNewBalanceAssertion()}
          class="inline-flex items-center gap-1 rounded-[4px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:border-border-strong disabled:opacity-40"
          title="New End-of-Day Balance Assertion"
        >
          <Icon name="scale" size={12} />
          <span>Assert EOD</span>
        </button>
      </div>
    </div>

    <!-- Two-Column Account Grid: Left = Assets / Liabilities / Equity | Right = Income / Expenses -->
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div
        class="mx-auto grid w-full max-w-[1320px] grid-cols-1 lg:grid-cols-2 lg:divide-x lg:divide-border"
      >
        <!-- Left Column: Balance Sheet (Assets, Liabilities, Equity) -->
        <div class="divide-y divide-border px-5 py-5" data-testid="accounts-left-column">
          {#each leftRoots as root (root.name)}
            {@const balances = showRawSign ? root.rollupBalances : root.displayRollupBalances}
            <div class="py-4 first:pt-0 last:pb-0" data-account-root={root.rootType}>
              <div
                class="mb-2 flex items-baseline justify-between gap-3 border-b border-border pb-2"
              >
                <button
                  type="button"
                  onclick={() => handleSelectAccount(root.name)}
                  class="text-[13px] font-semibold tracking-tight hover:underline {rootAccentClass(
                    root.rootType,
                  )}"
                >
                  {root.segment}
                </button>
                <div class="flex flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5">
                  {#if balances.length === 0}
                    <span class="num text-[12px] text-ink-muted">—</span>
                  {:else}
                    {#each balances as bal (bal.currency)}
                      <span
                        class="num text-[12.5px] font-semibold {isNegativeWire(bal.amount)
                          ? 'text-negative'
                          : 'text-ink'}"
                      >
                        {formatAmountDisplay(bal.amount, {
                          minDecimals: defaultDisplayDecimals(bal.currency),
                        })}
                        <span class="ml-0.5 text-[10.5px] font-medium text-ink-muted">
                          {bal.currency}
                        </span>
                      </span>
                    {/each}
                  {/if}
                </div>
              </div>

              {#if root.children.length === 0}
                <div class="py-2 text-[11.5px] text-ink-muted">No accounts</div>
              {:else}
                <div class="space-y-0.5">
                  {#each root.children as child (child.name)}
                    <AccountTreeNode
                      node={child}
                      depth={0}
                      selectedPrefix={ledger.filter.accountPrefix}
                      {expandedMap}
                      {showRawSign}
                      defaultExpanded={true}
                      onToggleExpand={toggleExpand}
                      onSelectAccount={handleSelectAccount}
                      onAssertAccount={(acc) => ledger.openNewBalanceAssertion(acc)}
                    />
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>

        <!-- Right Column: Income & Expenses -->
        <div
          class="divide-y divide-border border-t border-border px-5 py-5 lg:border-t-0"
          data-testid="accounts-right-column"
        >
          {#each rightRoots as root (root.name)}
            {@const balances = showRawSign ? root.rollupBalances : root.displayRollupBalances}
            <div class="py-4 first:pt-0 last:pb-0" data-account-root={root.rootType}>
              <div
                class="mb-2 flex items-baseline justify-between gap-3 border-b border-border pb-2"
              >
                <button
                  type="button"
                  onclick={() => handleSelectAccount(root.name)}
                  class="text-[13px] font-semibold tracking-tight hover:underline {rootAccentClass(
                    root.rootType,
                  )}"
                >
                  {root.segment}
                </button>
                <div class="flex flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5">
                  {#if balances.length === 0}
                    <span class="num text-[12px] text-ink-muted">—</span>
                  {:else}
                    {#each balances as bal (bal.currency)}
                      <span
                        class="num text-[12.5px] font-semibold {isNegativeWire(bal.amount)
                          ? 'text-negative'
                          : 'text-ink'}"
                      >
                        {formatAmountDisplay(bal.amount, {
                          minDecimals: defaultDisplayDecimals(bal.currency),
                        })}
                        <span class="ml-0.5 text-[10.5px] font-medium text-ink-muted">
                          {bal.currency}
                        </span>
                      </span>
                    {/each}
                  {/if}
                </div>
              </div>

              {#if root.children.length === 0}
                <div class="py-2 text-[11.5px] text-ink-muted">No accounts</div>
              {:else}
                <div class="space-y-0.5">
                  {#each root.children as child (child.name)}
                    <AccountTreeNode
                      node={child}
                      depth={0}
                      selectedPrefix={ledger.filter.accountPrefix}
                      {expandedMap}
                      {showRawSign}
                      defaultExpanded={true}
                      onToggleExpand={toggleExpand}
                      onSelectAccount={handleSelectAccount}
                      onAssertAccount={(acc) => ledger.openNewBalanceAssertion(acc)}
                    />
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
  </section>
{/if}
