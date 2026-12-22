<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { t } from '../../lib/i18n/index.svelte';
  import type { AccountRootType, AccountTreeNodeDto } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../../lib/decimal';
  import { rootAccentClass, rootDotClass, rootLabel } from '../../lib/ledger/account';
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

  let treeViewport = $state<HTMLDivElement>();
  ledger.viewSnapshots.track(
    'account-tree',
    () => ({
      treeSearch,
      showRawSign,
      expanded: { ...expandedMap },
      top: treeViewport?.scrollTop ?? 0,
    }),
    (state) => {
      ({ treeSearch, showRawSign } = state);
      for (const key of Object.keys(expandedMap)) delete expandedMap[key];
      Object.assign(expandedMap, state.expanded);
      void restoreScroll(treeViewport ?? null, state.top);
    },
  );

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
</script>

{#if ledger.filter.accountPrefix}
  <SingleAccountView />
{:else}
  <section
    class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-desk"
    data-testid="accounts-page"
  >
    <!-- Owner Entity Index Ear-Tabs & Local Accounts Controls -->
    <div
      class="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b border-border bg-paper px-3.5 pt-1.5"
    >
      {#if ownerTabInfo}
        <div
          class="flex items-end gap-1"
          role="tablist"
          aria-label={t('Account owners')}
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
              class="relative inline-flex items-center gap-1.5 rounded-t-[3px] px-2.5 text-body {isActive
                ? '-mb-px h-8 border border-border border-t-2 border-b-paper border-t-ink bg-paper font-bold text-ink'
                : 'h-7 border border-transparent text-ink-muted hover:border-border/75 hover:bg-surface-hover/60 hover:text-ink'}"
            >
              {#if tab.emoji}
                <span class="text-lead leading-none">{tab.emoji}</span>
              {/if}
              <span>{tab.label}</span>
            </button>
          {/each}
        </div>
      {/if}

      <div class="ml-auto flex flex-wrap items-center gap-1.5 pb-1.5">
        <div class="relative w-44">
          <Icon
            name="search"
            size={12}
            class="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-muted"
          />
          <input
            type="text"
            bind:value={treeSearch}
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            writingsuggestions="false"
            placeholder={t('Filter accounts...')}
            aria-label={t('Filter accounts')}
            class="h-[26px] w-full rounded-[1.5px] border border-border bg-slip py-0.5 pl-7 pr-6 text-compact text-ink placeholder:text-ink-muted/75 focus:border-accent focus:outline-none"
          />
          {#if treeSearch}
            <button
              type="button"
              onclick={() => (treeSearch = '')}
              aria-label={t('Clear account filter')}
              class="absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
            >
              <Icon name="x" size={11.5} />
            </button>
          {/if}
        </div>

        <button
          type="button"
          onclick={() => (showRawSign = !showRawSign)}
          class="h-[26px] rounded-[1.5px] border px-2 text-note font-bold {showRawSign
            ? 'border-dashed border-exchange/55 bg-exchange-soft text-exchange'
            : 'border-border bg-slip text-ink-secondary hover:border-border-strong hover:text-ink'}"
          title={t('Toggle Display Sign vs Raw Double-Entry Sign')}
        >
          {showRawSign ? t('Raw ±') : t('Display ±')}
        </button>

        <div
          class="inline-flex h-[26px] overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
        >
          <button
            type="button"
            onclick={() => expandAll(true)}
            class="px-2 font-bold text-ink-secondary hover:bg-surface-hover hover:text-ink"
            title={t('Expand all')}
          >
            {t('Expand')}
          </button>
          <button
            type="button"
            onclick={() => expandAll(false)}
            class="border-l border-border px-2 font-bold text-ink-secondary hover:bg-surface-hover hover:text-ink"
            title={t('Collapse all')}
          >
            {t('Collapse')}
          </button>
        </div>

        <button
          type="button"
          disabled={ledger.isMutationsLocked}
          onclick={() => ledger.openNewBalanceAssertion()}
          class="inline-flex h-[26px] items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 text-note font-bold text-ink hover:border-border-strong disabled:opacity-40"
          title={t('New End-of-Day Balance Assertion')}
        >
          <Icon name="scale" size={11.5} />
          <span>{t('Assert EOD')}</span>
        </button>
      </div>
    </div>

    <!-- Two-Column Cotton Ledger Book: Left = Assets / Liabilities / Equity | 3px Double Spine | Right = Income / Expenses -->
    {#snippet rootSection(root: AccountTreeNodeDto)}
      {@const balances = showRawSign ? root.rollupBalances : root.displayRollupBalances}
      <div class="py-4 first:pt-0 last:pb-0" data-account-root={root.rootType}>
        <div class="accounting-double-rule mb-2.5 flex items-baseline justify-between gap-3 pb-1.5">
          <button
            type="button"
            onclick={() => handleSelectAccount(root.name)}
            class="inline-flex items-center gap-2 hover:underline"
          >
            <span class="h-[5px] w-[5px] shrink-0 rounded-[1px] {rootDotClass(root.rootType)}"
            ></span>
            <span class="ink-display text-amount leading-tight {rootAccentClass(root.rootType)}">
              {rootLabel(root.rootType)}
            </span>
          </button>
          <div class="flex flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5">
            {#if balances.length === 0}
              <span class="num text-compact text-ink-muted">0.00</span>
            {:else}
              {#each balances as bal (bal.currency)}
                <span
                  class="ink-display num text-section {isNegativeWire(bal.amount)
                    ? 'text-negative'
                    : 'text-ink'}"
                >
                  {formatAmountDisplay(bal.amount, {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}
                  <span class="num ml-0.5 text-caption font-bold uppercase text-ink-muted">
                    {bal.currency}
                  </span>
                </span>
              {/each}
            {/if}
          </div>
        </div>

        {#if root.children.length === 0}
          <div class="py-2 text-compact text-ink-muted">{t('No accounts')}</div>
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
    {/snippet}

    <div bind:this={treeViewport} class="min-h-0 flex-1 overflow-y-auto p-3.5">
      <div
        class="mx-auto grid w-full max-w-[1320px] grid-cols-1 overflow-hidden rounded-[3px] border border-border bg-paper shadow-[0_1px_3px_rgba(28,25,22,0.08)] lg:grid-cols-2"
      >
        <!-- Left Folio: Balance Sheet (Assets, Liabilities, Equity) -->
        <div
          class="ledger-spine divide-y divide-dashed divide-border py-5 pr-5 lg:border-r-[3px] lg:border-double lg:border-border"
          data-testid="accounts-left-column"
        >
          {#each leftRoots as root (root.name)}
            {@render rootSection(root)}
          {/each}
        </div>

        <!-- Right Folio: Income & Expenses -->
        <div
          class="divide-y divide-dashed divide-border border-t border-border px-5 py-5 lg:border-t-0"
          data-testid="accounts-right-column"
        >
          {#each rightRoots as root (root.name)}
            {@render rootSection(root)}
          {/each}
        </div>
      </div>
    </div>
  </section>
{/if}
