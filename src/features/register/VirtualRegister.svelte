<script lang="ts">
  import { createVirtualizer, type VirtualItem } from '@tanstack/svelte-virtual';
  import { untrack } from 'svelte';
  import type { AccountRootType } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { formatIsoWeekday } from '../../lib/date';
  import { defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';
  import { ledger, REGISTER_VIEW_PAGE_SIZE } from '../../state/ledger.svelte';
  import { classifyPostingLink, formatPostingLinkLabel } from '../entry-form/postingActions';
  import {
    buildRegisterDayBlocks,
    computeEffectiveColumns,
    estimateDayBlockHeight,
    findBlockIndexForRow,
    formatHeroAmount,
    parsePostingAccountDisplay,
  } from './registerLayout';
  import { rootBarClass } from '../../lib/utils';

  type MaxColsOption = 2 | 3 | 4 | 5;
  const MAX_COLS_STORAGE_KEY = 'ledger-register-max-cols';
  const MAX_COLLAPSED_LEGS = 3;

  function loadInitialMaxCols(): MaxColsOption {
    if (typeof window === 'undefined') return 4;
    const saved = Number(window.localStorage?.getItem(MAX_COLS_STORAGE_KEY));
    if (saved === 2 || saved === 3 || saved === 4 || saved === 5) return saved;
    return 4;
  }

  let scrollEl = $state<HTMLDivElement | null>(null);
  let containerWidth = $state<number>(0);
  let maxCols = $state<MaxColsOption>(loadInitialMaxCols());
  let virtualItems = $state.raw<VirtualItem[]>([]);
  let totalSize = $state<number>(0);
  let showAutoTrading = $state<boolean>(false);
  let expandedTxIds = $state<Set<number>>(new Set());

  const effectiveColumns = $derived(computeEffectiveColumns(containerWidth, maxCols));
  const isDenseCols = $derived(effectiveColumns >= 4);
  const isWideCols = $derived(effectiveColumns <= 2);

  const ownerEmojis = $derived(ledger.ownerEmojis);
  const ownerEmojiEntries = $derived(Object.entries(ownerEmojis));
  const knownOwners = $derived(ledger.knownOwners);
  const hasOwnerColumn = $derived(knownOwners.size > 0);

  const visualBlocks = $derived.by(() =>
    buildRegisterDayBlocks(
      ledger.registerTotalCount,
      ledger.registerRows,
      effectiveColumns,
      ledger.registerPageStart,
      ledger.registerPageEnd,
    ),
  );

  type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

  const pageTokens = $derived.by((): PageToken[] => {
    const total = ledger.registerTotalPages;
    const current = ledger.registerPage;
    if (total <= 1) return [];
    if (total <= 7) {
      return Array.from({ length: total }, (_, i) => i);
    }
    const tokens: PageToken[] = [0];
    const start = Math.max(1, current - 1);
    const end = Math.min(total - 2, current + 1);
    if (start > 1) tokens.push('ellipsis-left');
    for (let p = start; p <= end; p++) tokens.push(p);
    if (end < total - 2) tokens.push('ellipsis-right');
    tokens.push(total - 1);
    return tokens;
  });

  function goToPage(nextPage: number) {
    void ledger.setRegisterPage(nextPage);
    scrollEl?.scrollTo({ top: 0 });
  }

  function setMaxCols(next: MaxColsOption) {
    maxCols = next;
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(MAX_COLS_STORAGE_KEY, String(next));
    }
  }

  function toggleExpandedLegs(txId: number) {
    const next = new Set(expandedTxIds);
    if (next.has(txId)) {
      next.delete(txId);
    } else {
      next.add(txId);
    }
    expandedTxIds = next;
  }

  function rootLabel(rootType: AccountRootType): string {
    switch (rootType) {
      case 'expenses':
        return 'Expenses';
      case 'assets':
        return 'Assets';
      case 'liabilities':
        return 'Liabilities';
      case 'income':
        return 'Income';
      case 'equity':
        return 'Equity';
    }
  }

  const virtualizerStore = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: 0,
    getScrollElement: () => scrollEl,
    estimateSize: (index) => {
      const block = visualBlocks[index];
      if (!block) return 108;
      return estimateDayBlockHeight(block, effectiveColumns, showAutoTrading, expandedTxIds);
    },
    getItemKey: (index) => visualBlocks[index]?.key ?? index,
    overscan: 3,
  });

  let virtualizerInstance: {
    setOptions: (opts: Record<string, unknown>) => void;
    scrollToIndex: (index: number, opts?: { align?: 'auto' | 'center' | 'start' | 'end' }) => void;
    measureElement: (node: HTMLDivElement | null) => void;
    measure: () => void;
  } | null = null;

  $effect(() => {
    const unsub = virtualizerStore.subscribe((inst) => {
      virtualizerInstance = inst;
      virtualItems = inst.getVirtualItems();
      totalSize = inst.getTotalSize();
    });
    return unsub;
  });

  // Track viewport width for responsive column count up to maxCols
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const syncWidth = () => {
      const next = el.clientWidth;
      if (next !== containerWidth) {
        containerWidth = next;
      }
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    return () => observer.disconnect();
  });

  $effect(() => {
    const blocks = visualBlocks;
    const el = scrollEl;
    const cols = effectiveColumns;
    const auto = showAutoTrading;
    const expanded = expandedTxIds;
    const _v = ledger.registerLoadedVersion;
    void _v;

    if (virtualizerInstance && el) {
      virtualizerInstance.setOptions({
        count: blocks.length,
        getScrollElement: () => el,
        getItemKey: (index: number) => blocks[index]?.key ?? index,
        estimateSize: (index: number) => {
          const block = blocks[index];
          if (!block) return 108;
          return estimateDayBlockHeight(block, cols, auto, expanded);
        },
      });
    }
  });

  // Trigger windowed page fetching when visible range of day blocks changes
  $effect(() => {
    if (virtualItems.length === 0 || visualBlocks.length === 0) return;
    const firstBlock = visualBlocks[virtualItems[0]!.index];
    const lastBlock = visualBlocks[virtualItems[virtualItems.length - 1]!.index];
    if (!firstBlock || !lastBlock) return;
    void ledger.ensureRangeLoaded(firstBlock.startIndex, lastBlock.endIndex);
  });

  // Keep selected card/assertion scrolled into view on explicit navigation and filter/sort resets
  let lastScrolledNavSeq = 0;
  $effect(() => {
    const navSeq = ledger.selectionNavSeq;
    if (navSeq === lastScrolledNavSeq) return;
    lastScrolledNavSeq = navSeq;
    const idx = untrack(() => ledger.selectedRowIndex);
    const blocks = untrack(() => visualBlocks);
    if (virtualizerInstance && blocks.length > 0 && idx >= 0) {
      const blockIdx = findBlockIndexForRow(blocks, idx);
      if (blockIdx >= 0) {
        virtualizerInstance.scrollToIndex(blockIdx, { align: 'auto' });
      }
    }
  });

  function measureAction(node: HTMLDivElement, measureKey: string) {
    let lastKey = measureKey;
    virtualizerInstance?.measureElement(node);
    return {
      update(nextKey: string) {
        if (nextKey !== lastKey) {
          lastKey = nextKey;
          virtualizerInstance?.measureElement(node);
        }
      },
    };
  }
</script>

<div
  class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
  data-testid="transactions-page"
>
  <!-- Register Meta Bar -->
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-1.5 text-[11px] font-medium text-ink-muted"
  >
    <div class="flex min-w-0 items-center gap-3">
      <span class="num font-semibold text-ink">
        {ledger.registerTotalCount}
        {ledger.registerTotalCount === 1 ? 'entry' : 'entries'}
      </span>
      {#if ledger.filter.accountPrefix}
        <button
          type="button"
          onclick={() => void ledger.openAccountView(ledger.filter.accountPrefix!)}
          class="inline-flex items-center gap-1 rounded-[4px] border border-border bg-surface px-2 py-0.5 text-[10.5px] font-medium text-ink hover:border-border-strong"
          title="Open Single Account statement with running balance"
        >
          <span>Statement view</span>
        </button>
      {/if}
      {#if ledger.registerTotalPages > 1}
        <div
          class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-1 py-0.5 text-[10.5px] text-ink-secondary"
          data-testid="register-top-pager"
        >
          <button
            type="button"
            disabled={ledger.registerPage <= 0}
            onclick={() => goToPage(ledger.registerPage - 1)}
            class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-35"
            aria-label="Previous page"
            title="Previous page ({REGISTER_VIEW_PAGE_SIZE} entries/page)"
          >
            <Icon name="chevron-left" size={12} />
          </button>
          <span class="num px-1 font-medium text-ink">
            Page {ledger.registerPage + 1} / {ledger.registerTotalPages}
          </span>
          <button
            type="button"
            disabled={ledger.registerPage >= ledger.registerTotalPages - 1}
            onclick={() => goToPage(ledger.registerPage + 1)}
            class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-35"
            aria-label="Next page"
            title="Next page ({REGISTER_VIEW_PAGE_SIZE} entries/page)"
          >
            <Icon name="chevron-right" size={12} />
          </button>
        </div>
      {/if}
      {#if ownerEmojiEntries.length > 0}
        <div
          class="hidden items-center gap-2.5 text-[10.5px] text-ink-secondary xl:inline-flex"
          title="Configured in workspace.toml [owner_emojis]"
        >
          {#each ownerEmojiEntries as [owner, emoji] (owner)}
            <span class="inline-flex items-center gap-1">
              <span>{emoji}</span>
              <span>{owner}</span>
            </span>
          {/each}
        </div>
      {/if}
    </div>

    <div class="flex items-center gap-3">
      <!-- Sort direction -->
      <button
        type="button"
        onclick={() => void ledger.toggleSortDirection()}
        class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-0.5 text-[10.5px] text-ink-secondary hover:border-border-strong hover:text-ink"
        title="Toggle chronological sort order"
      >
        <Icon name={ledger.sortDirection === 'desc' ? 'sort-desc' : 'sort-asc'} size={12} />
        <span>{ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest'}</span>
      </button>

      <!-- Max cards per row selector -->
      <div
        class="inline-flex items-center overflow-hidden rounded-[3px] border border-border bg-surface text-[10.5px]"
        role="group"
        aria-label="Max cards per row"
      >
        <span class="select-none border-r border-border px-1.5 py-0.5 text-[10px] text-ink-muted"
          >Cols</span
        >
        {#each [2, 3, 4, 5] as colOpt (colOpt)}
          <button
            type="button"
            onclick={() => setMaxCols(colOpt as MaxColsOption)}
            aria-pressed={maxCols === colOpt}
            class="num border-r border-border px-1.5 py-0.5 text-[10.5px] last:border-r-0 transition-colors {maxCols ===
            colOpt
              ? 'bg-ink font-semibold text-surface'
              : 'text-ink-muted hover:bg-surface-hover hover:text-ink'}"
          >
            {colOpt}
          </button>
        {/each}
      </div>

      <label class="inline-flex cursor-pointer select-none items-center gap-1.5 text-[11px]">
        <input
          type="checkbox"
          bind:checked={showAutoTrading}
          class="h-3 w-3 rounded-[2px] border-border accent-exchange"
        />
        <span>Show auto <span class="num">Equity:Trading:*</span> legs</span>
      </label>
    </div>
  </div>

  <!-- Continuous Ledger Sheet with Left Date Rail + Right Card Grid -->
  <div bind:this={scrollEl} class="relative min-h-0 flex-1 overflow-y-auto bg-surface">
    {#if ledger.loading}
      <div class="divide-y divide-border/80">
        {#each [0, 1, 2, 3] as idx (idx)}
          <div class="grid grid-cols-[104px_minmax(0,1fr)] items-start gap-3 px-4 py-3">
            <div class="space-y-1.5 pt-1">
              <div class="h-3.5 w-20 animate-pulse rounded bg-surface-subtle"></div>
              <div class="h-3 w-14 animate-pulse rounded bg-surface-subtle/70"></div>
            </div>
            <div
              class="grid gap-2"
              style="grid-template-columns: repeat({effectiveColumns}, minmax(0, 1fr));"
            >
              {#each Array.from({ length: effectiveColumns }) as _, cIdx (cIdx)}
                <div
                  class="h-[86px] animate-pulse rounded-lg border border-border/70 bg-canvas/70"
                ></div>
              {/each}
            </div>
          </div>
        {/each}
      </div>
    {:else if ledger.registerTotalCount === 0}
      <div class="flex h-full flex-col items-center justify-center gap-2 text-center">
        <div class="rounded-full bg-surface-subtle p-3 text-ink-muted">
          <Icon name="filter" size={20} />
        </div>
        <div class="text-[13.5px] font-medium text-ink">No matching register entries</div>
        <p class="max-w-xs text-[12px] text-ink-muted">
          Adjust your active filters or create a new transaction.
        </p>
        {#if ledger.hasActiveFilter}
          <button
            type="button"
            onclick={() => void ledger.resetFilter()}
            class="mt-1 rounded-md border border-border bg-canvas px-3 py-1 text-[12px] font-medium text-accent hover:bg-surface-hover"
          >
            Clear all filters
          </button>
        {/if}
      </div>
    {:else}
      <div
        class="relative w-full"
        style="height: {totalSize}px;"
        role="listbox"
        aria-label="Transaction Register"
      >
        {#each virtualItems as vItem (vItem.key)}
          {@const block = visualBlocks[vItem.index]}
          <div
            data-index={vItem.index}
            use:measureAction={`${effectiveColumns}:${showAutoTrading ? 1 : 0}:${expandedTxIds.size}:${block?.key ?? ''}`}
            style="position: absolute; top: 0; left: 0; width: 100%; transform: translateY({vItem.start}px);"
          >
            {#if !block || block.kind === 'skeleton'}
              <div
                class="grid grid-cols-[104px_minmax(0,1fr)] items-start gap-3 border-b border-border/75 px-4 py-3"
              >
                <div class="space-y-1.5 pt-1">
                  <div class="h-3.5 w-20 animate-pulse rounded bg-surface-subtle"></div>
                  <div class="h-3 w-12 animate-pulse rounded bg-surface-subtle/70"></div>
                </div>
                <div
                  class="grid gap-2"
                  style="grid-template-columns: repeat({effectiveColumns}, minmax(0, 1fr));"
                >
                  {#each Array.from( { length: Math.min(effectiveColumns, block?.count ?? effectiveColumns) } ) as _, sIdx (sIdx)}
                    <div
                      class="h-[86px] animate-pulse rounded-lg border border-border/70 bg-canvas/70"
                    ></div>
                  {/each}
                </div>
              </div>
            {:else}
              {@const weekday = formatIsoWeekday(block.date)}
              <section
                data-day-group={block.date}
                class="grid grid-cols-[112px_minmax(0,1fr)] items-stretch border-b border-border/80"
              >
                <!-- Fixed Left Date Rail (distinct architectural timeline column) -->
                <header
                  class="flex flex-col gap-0.5 border-r border-border/65 bg-canvas/45 py-3 pl-4 pr-3 select-none"
                >
                  <span class="num text-[12px] font-bold tracking-tight text-ink">
                    {block.date}
                  </span>
                  <div class="flex flex-wrap items-center gap-1 text-[10.5px] text-ink-muted">
                    {#if weekday}
                      <span>{weekday}</span>
                      <span class="opacity-45">·</span>
                    {/if}
                    <span class="num">
                      {#if block.txCount > 0}
                        {block.txCount} {block.txCount === 1 ? 'tx' : 'txs'}
                      {/if}
                      {#if block.txCount > 0 && block.balanceCount > 0}
                        ·
                      {/if}
                      {#if block.balanceCount > 0}
                        {block.balanceCount} {block.balanceCount === 1 ? 'bal' : 'bals'}
                      {/if}
                    </span>
                  </div>
                </header>

                <!-- Right Column: Horizontal Card Grid & EOD Balance Strips -->
                <div class="flex min-w-0 flex-col gap-2 bg-surface px-4 py-3">
                  {#each block.sections as section, sIdx (`${block.key}:${section.kind}:${sIdx}`)}
                    {#if section.kind === 'balances'}
                      <div class="flex flex-col gap-1.5">
                        {#each section.items as entry (entry.rowIndex)}
                          {@const bal = entry.row.balanceAssertion!}
                          {@const isSelected = ledger.selectedRowIndex === entry.rowIndex}
                          {@const accInfo = parsePostingAccountDisplay(
                            bal.account,
                            knownOwners,
                            ownerEmojis,
                          )}
                          <div
                            role="option"
                            aria-selected={isSelected}
                            tabindex="-1"
                            onmousedown={() => (ledger.selectedRowIndex = entry.rowIndex)}
                            class="group flex items-center justify-between gap-3 rounded-[3px] border border-l-[3px] px-2.5 py-1.5 text-[11.5px] transition-[border-color,background-color] {bal.passed
                              ? 'border-border border-l-positive bg-surface hover:bg-surface-subtle/50'
                              : 'border-negative/35 border-l-negative bg-negative-soft/45 hover:bg-negative-soft/65'} {isSelected
                              ? 'register-selected'
                              : ''}"
                          >
                            <div class="flex min-w-0 items-center gap-2">
                              <span
                                class="num inline-flex shrink-0 items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider {bal.passed
                                  ? 'bg-positive-soft text-positive'
                                  : 'bg-negative-soft text-negative'}"
                              >
                                <Icon
                                  name={bal.passed ? 'check-circle' : 'alert-octagon'}
                                  size={11}
                                />
                                {bal.passed ? 'EOD PASS' : 'EOD MISMATCH'}
                              </span>
                              {#if accInfo.ownerEmoji}
                                <span
                                  class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[13px] leading-none"
                                  title="{accInfo.owner} · {bal.account}"
                                >
                                  {accInfo.ownerEmoji}
                                </span>
                              {:else if accInfo.ownerFallback}
                                <span
                                  class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[2px] bg-surface-subtle font-mono text-[9.5px] font-bold text-ink-secondary"
                                  title="{accInfo.owner} · {bal.account}"
                                >
                                  {accInfo.ownerFallback}
                                </span>
                              {/if}
                              <button
                                type="button"
                                onclick={(e) => {
                                  e.stopPropagation();
                                  void ledger.openAccountView(bal.account);
                                }}
                                title="Open Single Account view: {bal.account}"
                                class="truncate font-medium text-ink transition-colors hover:text-accent"
                              >
                                {accInfo.owner ? accInfo.shortName : bal.account}
                              </button>
                            </div>

                            <div class="flex shrink-0 items-center gap-2.5">
                              <div class="num text-right text-[12.5px]">
                                <span class="font-bold text-ink">
                                  {formatAmountDisplay(bal.expected, {
                                    minDecimals: defaultDisplayDecimals(bal.currency),
                                  })}
                                  <span
                                    class="ml-0.5 text-[9.5px] font-semibold uppercase text-ink-muted"
                                  >
                                    {bal.currency}
                                  </span>
                                </span>
                                {#if !bal.passed}
                                  <span class="ml-2 text-[11px] font-semibold text-negative">
                                    actual {formatAmountDisplay(bal.actual)} (Δ {formatAmountDisplay(
                                      bal.difference,
                                      {
                                        showPlus: true,
                                      },
                                    )})
                                  </span>
                                {/if}
                              </div>
                              {#if !ledger.isMutationsLocked}
                                <button
                                  type="button"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    void ledger.removeBalanceAssertion(bal.id);
                                  }}
                                  class="rounded p-1 text-ink-muted opacity-0 transition-opacity hover:bg-surface hover:text-negative group-hover:opacity-100 {isSelected
                                    ? 'opacity-100'
                                    : ''}"
                                  title="Delete balance assertion"
                                >
                                  <Icon name="trash" size={13} />
                                </button>
                              {/if}
                            </div>
                          </div>
                        {/each}
                      </div>
                    {:else}
                      <!-- Fixed-column card grid: items-start keeps short cards crisp with zero hollow interior voids -->
                      <div
                        class="grid items-start gap-2"
                        style="grid-template-columns: repeat({effectiveColumns}, minmax(0, 1fr));"
                      >
                        {#each section.items as entry (entry.rowIndex)}
                          {@const tx = entry.row.transaction!}
                          {@const isSelected = ledger.selectedRowIndex === entry.rowIndex}
                          {@const visiblePostings = showAutoTrading
                            ? tx.postings
                            : tx.postings.filter((p) => !p.autoTrading)}
                          {@const hiddenAutoCount = tx.postings.length - visiblePostings.length}
                          {@const hasHeader =
                            Boolean(tx.memo) ||
                            tx.status === 'pending' ||
                            tx.kind === 'exchange' ||
                            hiddenAutoCount > 0}
                          {@const isLegsExpanded = expandedTxIds.has(tx.id)}
                          {@const renderedPostings =
                            isLegsExpanded || visiblePostings.length <= MAX_COLLAPSED_LEGS
                              ? visiblePostings
                              : visiblePostings.slice(0, MAX_COLLAPSED_LEGS)}
                          {@const collapsedLegsCount =
                            visiblePostings.length - renderedPostings.length}
                          {@const hasFooter = tx.tags.length > 0 || Boolean(tx.project)}

                          <div
                            role="option"
                            aria-selected={isSelected}
                            tabindex="-1"
                            data-tx-card={tx.id}
                            onmousedown={() => (ledger.selectedRowIndex = entry.rowIndex)}
                            ondblclick={() => ledger.openEditTransaction(tx)}
                            class="group relative flex min-w-0 flex-col rounded border transition-[border-color,background-color] {isDenseCols
                              ? 'px-2 py-1'
                              : 'px-2.5 py-1.5'} {isSelected
                              ? 'register-selected bg-surface'
                              : 'border-border bg-canvas/45 hover:border-border-strong hover:bg-surface'}"
                          >
                            <!-- Headerless cards: hover-only corner-docked action tab strictly inside card bounds -->
                            {#if !hasHeader}
                              <div
                                class="pointer-events-none absolute right-0 top-0 z-10 flex items-center gap-0.5 rounded-bl-[3px] rounded-tr border-b border-l border-border bg-surface px-1 py-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100"
                              >
                                <button
                                  type="button"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    ledger.openEditTransaction(tx);
                                  }}
                                  disabled={ledger.isMutationsLocked}
                                  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                                  title="Edit transaction (Enter / E)"
                                >
                                  <Icon name="edit" size={11} />
                                </button>
                                <button
                                  type="button"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    ledger.openDuplicateTransaction(tx);
                                  }}
                                  disabled={ledger.isMutationsLocked}
                                  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                                  title="Duplicate transaction (D)"
                                >
                                  <Icon name="copy" size={11} />
                                </button>
                                <button
                                  type="button"
                                  data-testid="tx-posting-actions-btn-{tx.id}"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    ledger.openPostingActions(tx);
                                  }}
                                  disabled={ledger.isMutationsLocked}
                                  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-accent disabled:opacity-40"
                                  title="Refund / Installment / Repeat (R)"
                                >
                                  <Icon name="split" size={11} />
                                </button>
                                <button
                                  type="button"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    void ledger.removeTransaction(tx.id);
                                  }}
                                  disabled={ledger.isMutationsLocked}
                                  class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-40"
                                  title="Delete transaction"
                                >
                                  <Icon name="trash" size={11} />
                                </button>
                              </div>
                            {/if}

                            <!-- Optional Memo / Status / FX Header (with inline right-aligned actions) -->
                            {#if hasHeader}
                              <div
                                class="mb-0.5 flex min-w-0 items-center justify-between gap-1.5 border-b border-border/65 pb-1 pt-0.5"
                              >
                                <div class="flex min-w-0 items-center gap-1.5">
                                  {#if tx.status === 'pending'}
                                    <span
                                      class="num inline-flex shrink-0 items-center rounded-[2px] border border-warning/35 bg-warning-soft px-1 py-0.2 text-[9px] font-bold uppercase tracking-wider text-warning"
                                      title="Pending"
                                    >
                                      Pending
                                    </span>
                                  {/if}

                                  {#if tx.kind === 'exchange'}
                                    <span
                                      class="num inline-flex shrink-0 items-center gap-0.5 rounded-[2px] border border-exchange/35 bg-exchange-soft px-1 py-0.2 text-[9px] font-bold uppercase tracking-wider text-exchange"
                                    >
                                      <Icon name="arrows-exchange" size={9.5} />
                                      FX
                                    </span>
                                  {/if}

                                  {#if tx.memo}
                                    <span
                                      class="min-w-0 truncate text-[11px] font-semibold text-ink"
                                      title={tx.memo}
                                    >
                                      {tx.memo}
                                    </span>
                                  {/if}

                                  {#if hiddenAutoCount > 0}
                                    <span
                                      class="num shrink-0 rounded-[2px] border border-exchange/25 bg-exchange-soft/60 px-1 py-0.2 text-[9px] text-exchange"
                                      title="Symmetric auto-generated Equity:Trading legs ensuring per-currency zero sum"
                                    >
                                      +{hiddenAutoCount} trading
                                    </span>
                                  {/if}
                                </div>

                                <div
                                  class="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 {isSelected
                                    ? 'opacity-100'
                                    : ''}"
                                >
                                  <button
                                    type="button"
                                    onclick={(e) => {
                                      e.stopPropagation();
                                      ledger.openEditTransaction(tx);
                                    }}
                                    disabled={ledger.isMutationsLocked}
                                    class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                                    title="Edit transaction (Enter / E)"
                                  >
                                    <Icon name="edit" size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    onclick={(e) => {
                                      e.stopPropagation();
                                      ledger.openDuplicateTransaction(tx);
                                    }}
                                    disabled={ledger.isMutationsLocked}
                                    class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                                    title="Duplicate transaction (D)"
                                  >
                                    <Icon name="copy" size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    data-testid="tx-posting-actions-btn-{tx.id}"
                                    onclick={(e) => {
                                      e.stopPropagation();
                                      ledger.openPostingActions(tx);
                                    }}
                                    disabled={ledger.isMutationsLocked}
                                    class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-accent disabled:opacity-40"
                                    title="Refund / Installment / Repeat (R)"
                                  >
                                    <Icon name="split" size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    onclick={(e) => {
                                      e.stopPropagation();
                                      void ledger.removeTransaction(tx.id);
                                    }}
                                    disabled={ledger.isMutationsLocked}
                                    class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-40"
                                    title="Delete transaction"
                                  >
                                    <Icon name="trash" size={11} />
                                  </button>
                                </div>
                              </div>
                            {/if}

                            <!-- Uniform Posting Rows: Left = Root Bar + Owner Emoji + Account/Payee/Memo, Right = Hero Amount -->
                            <div class="flex min-w-0 flex-col divide-y divide-border/50">
                              {#each renderedPostings as p, pIdx (pIdx)}
                                {@const accInfo = parsePostingAccountDisplay(
                                  p.account,
                                  knownOwners,
                                  ownerEmojis,
                                )}
                                {@const hero = formatHeroAmount(p.amount, p.currency)}
                                {@const hasSubLine =
                                  Boolean(p.payee) ||
                                  p.tags.length > 0 ||
                                  Boolean(p.memo) ||
                                  Boolean(hero.exprText)}
                                <div
                                  data-posting-row
                                  class="grid min-w-0 items-center {isDenseCols
                                    ? 'h-[36px] gap-1'
                                    : isWideCols
                                      ? 'h-[40px] gap-2'
                                      : 'h-[38px] gap-1.5'} {p.autoTrading ? 'opacity-60' : ''}"
                                  style="grid-template-columns: {hasOwnerColumn
                                    ? isDenseCols
                                      ? '2.5px 16px minmax(0, 1fr) auto'
                                      : isWideCols
                                        ? '3px 20px minmax(0, 1fr) auto'
                                        : '2.5px 18px minmax(0, 1fr) auto'
                                    : '2.5px minmax(0, 1fr) auto'};"
                                >
                                  <!-- Root Type Accent Bar -->
                                  <span
                                    class="h-[18px] rounded-full {isDenseCols
                                      ? 'w-[2.5px]'
                                      : 'w-[2.5px]'} {rootBarClass(accInfo.rootType)}"
                                    title={rootLabel(accInfo.rootType)}
                                  ></span>

                                  <!-- Per-Posting Owner Emoji Slot -->
                                  {#if hasOwnerColumn}
                                    {#if accInfo.ownerEmoji}
                                      <span
                                        data-owner-emoji={accInfo.owner}
                                        class="inline-flex shrink-0 select-none items-center justify-center leading-none {isDenseCols
                                          ? 'h-4 w-4 text-[12px]'
                                          : isWideCols
                                            ? 'h-5 w-5 text-[15px]'
                                            : 'h-[18px] w-[18px] text-[13.5px]'}"
                                        title="{accInfo.owner} · {accInfo.fullName}"
                                      >
                                        {accInfo.ownerEmoji}
                                      </span>
                                    {:else if accInfo.ownerFallback}
                                      <span
                                        data-owner-fallback={accInfo.owner}
                                        class="inline-flex shrink-0 select-none items-center justify-center rounded bg-surface-subtle font-mono font-bold text-ink-secondary {isDenseCols
                                          ? 'h-4 w-4 text-[8.5px]'
                                          : 'h-[18px] w-[18px] text-[9.5px]'}"
                                        title="{accInfo.owner} · {accInfo.fullName}"
                                      >
                                        {accInfo.ownerFallback}
                                      </span>
                                    {:else if accInfo.isTrading || p.autoTrading}
                                      <span
                                        class="inline-flex shrink-0 items-center justify-center text-[10px] text-exchange"
                                        title={accInfo.fullName}
                                      >
                                        ⇄
                                      </span>
                                    {:else}
                                      <span class="inline-block shrink-0"></span>
                                    {/if}
                                  {/if}

                                  <!-- Left Info: Account Name + Payee / Posting Tags / Posting Memo -->
                                  <div class="flex h-full min-w-0 flex-col justify-center gap-0.5">
                                    <div class="flex min-w-0 items-center gap-1">
                                      <button
                                        type="button"
                                        onclick={(e) => {
                                          e.stopPropagation();
                                          void ledger.openAccountView(p.account);
                                        }}
                                        title="Open Single Account view: {p.account}"
                                        class="min-w-0 truncate text-left font-medium leading-tight transition-colors hover:text-accent {isDenseCols
                                          ? 'text-[10.5px]'
                                          : 'text-[11.5px]'} {p.autoTrading
                                          ? 'text-exchange'
                                          : 'text-ink'}"
                                      >
                                        {accInfo.shortName}
                                      </button>
                                      {#if p.autoTrading}
                                        <span
                                          class="shrink-0 rounded bg-exchange-soft px-1 text-[8.5px] font-semibold uppercase text-exchange"
                                        >
                                          auto
                                        </span>
                                      {/if}
                                      {#each p.links ?? [] as link (link)}
                                        {@const linkKind = classifyPostingLink(link)}
                                        {@const isActiveLink = ledger.filter.link === link}
                                        <button
                                          type="button"
                                          data-posting-link={link}
                                          onclick={(e) => {
                                            e.stopPropagation();
                                            void ledger.filterByLink(link);
                                          }}
                                          title="Filter linked group: ^{link}"
                                          class="num inline-flex shrink-0 items-center gap-0.5 rounded-[2px] border px-1 py-0 text-[8.5px] font-semibold leading-[1.35] transition-colors {linkKind ===
                                          'rf'
                                            ? isActiveLink
                                              ? 'border-exchange bg-exchange text-surface'
                                              : 'border-exchange/35 bg-exchange-soft text-exchange hover:border-exchange'
                                            : linkKind === 'rep'
                                              ? isActiveLink
                                                ? 'border-positive bg-positive text-surface'
                                                : 'border-positive/35 bg-positive-soft text-positive hover:border-positive'
                                              : isActiveLink
                                                ? 'border-accent bg-accent text-surface'
                                                : 'border-accent/35 bg-accent-soft text-accent hover:border-accent'}"
                                        >
                                          <Icon
                                            name={linkKind === 'rf'
                                              ? 'refund'
                                              : linkKind === 'rep'
                                                ? 'repeat'
                                                : 'link'}
                                            size={8.5}
                                          />
                                          <span>{formatPostingLinkLabel(link)}</span>
                                        </button>
                                      {/each}
                                    </div>

                                    {#if hasSubLine}
                                      <div
                                        class="flex min-w-0 items-center gap-1 overflow-hidden text-[10px] leading-tight text-ink-muted"
                                      >
                                        {#if p.payee}
                                          <button
                                            type="button"
                                            onclick={(e) => {
                                              e.stopPropagation();
                                              void ledger.setFilter({ payee: p.payee });
                                            }}
                                            title="Filter by payee: {p.payee}"
                                            class="max-w-full shrink-0 truncate font-medium text-ink-secondary transition-colors hover:text-accent"
                                          >
                                            @{p.payee}
                                          </button>
                                        {/if}

                                        {#each p.tags as pTag (pTag)}
                                          <button
                                            type="button"
                                            onclick={(e) => {
                                              e.stopPropagation();
                                              void ledger.setFilter({
                                                tag: pTag,
                                                tagScope: 'posting',
                                              });
                                            }}
                                            title="Posting-level Tag"
                                            class="shrink-0 rounded bg-surface-subtle px-1 text-[9px] text-ink-muted hover:text-ink"
                                          >
                                            #{pTag}
                                          </button>
                                        {/each}

                                        {#if p.memo}
                                          <span class="min-w-0 truncate opacity-85" title={p.memo}>
                                            {p.memo}
                                          </span>
                                        {/if}

                                        {#if hero.exprText}
                                          <span
                                            class="num min-w-0 truncate text-[9.5px] opacity-75"
                                            title="Raw posting expression: {hero.exprText}"
                                          >
                                            ({hero.exprText})
                                          </span>
                                        {/if}
                                      </div>
                                    {/if}
                                  </div>

                                  <!-- Right: Pure-Typography Hero Amount + Fixed Currency Column -->
                                  <div
                                    class="num inline-flex shrink-0 items-baseline justify-end whitespace-nowrap leading-none {hero.tone ===
                                    'positive'
                                      ? 'text-positive'
                                      : hero.tone === 'negative'
                                        ? 'text-negative'
                                        : 'text-ink-muted'}"
                                    title={hero.exprText
                                      ? `${hero.plainText} ${p.currency} (${hero.exprText})`
                                      : `${hero.plainText} ${p.currency}`}
                                  >
                                    <span class="inline-flex items-baseline justify-end">
                                      {#if hero.sign}
                                        <span
                                          class="mr-[0.5px] self-center font-bold opacity-85 {isDenseCols
                                            ? 'text-[12px]'
                                            : isWideCols
                                              ? 'text-[16.5px]'
                                              : 'text-[14.5px]'}"
                                        >
                                          {hero.sign}
                                        </span>
                                      {/if}
                                      <span
                                        class="font-extrabold tracking-[-0.045em] {isDenseCols
                                          ? 'text-[16.5px]'
                                          : isWideCols
                                            ? 'text-[22px]'
                                            : 'text-[20px]'}"
                                      >
                                        {hero.intPart}
                                      </span>
                                      {#if hero.fracPart}
                                        <span
                                          class="tracking-[-0.02em] {isDenseCols
                                            ? 'text-[10px]'
                                            : isWideCols
                                              ? 'text-[12.5px]'
                                              : 'text-[11.5px]'} {hero.fracIsZero
                                            ? 'font-semibold opacity-45'
                                            : 'font-bold opacity-80'}"
                                        >
                                          {hero.fracPart}
                                        </span>
                                      {/if}
                                    </span>
                                    <span
                                      class="inline-block text-right font-bold uppercase tracking-[0.03em] text-ink-muted/85 {isDenseCols
                                        ? 'ml-0.5 min-w-[20px] text-[8px]'
                                        : isWideCols
                                          ? 'ml-1 min-w-[26px] text-[9.5px]'
                                          : 'ml-1 min-w-[23px] text-[9px]'}"
                                    >
                                      {p.currency}
                                    </span>
                                  </div>
                                </div>
                              {/each}
                            </div>

                            <!-- Multi-posting Expand / Collapse Toggle (>3 legs) -->
                            {#if visiblePostings.length > MAX_COLLAPSED_LEGS}
                              <div class="border-t border-dashed border-border/75 pt-1">
                                <button
                                  type="button"
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    toggleExpandedLegs(tx.id);
                                  }}
                                  class="num text-[10px] font-medium text-ink-muted transition-colors hover:text-ink"
                                >
                                  {isLegsExpanded
                                    ? 'Show fewer legs ▴'
                                    : `+${collapsedLegsCount} more ${collapsedLegsCount === 1 ? 'leg' : 'legs'} ▾`}
                                </button>
                              </div>
                            {/if}

                            <!-- Bottom Footer: Square Hairline #tags at bottom-left, Monospace Project at bottom-right -->
                            {#if hasFooter}
                              <div
                                class="mt-auto flex min-h-[20px] min-w-0 items-center justify-between gap-1.5 border-t border-border/55 pt-1"
                              >
                                <div
                                  class="flex min-w-0 flex-wrap items-center gap-1"
                                  data-card-tags
                                >
                                  {#each tx.tags as tag (tag)}
                                    <button
                                      type="button"
                                      onclick={(e) => {
                                        e.stopPropagation();
                                        void ledger.setFilter({ tag, tagScope: 'effective' });
                                      }}
                                      class="num inline-flex shrink-0 items-center rounded-[2px] border border-border bg-surface px-1 py-0.2 text-[9.5px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
                                      title="Transaction-level Tag"
                                    >
                                      #{tag}
                                    </button>
                                  {/each}
                                </div>

                                {#if tx.project}
                                  <div
                                    class="flex max-w-[58%] shrink-0 items-center justify-end"
                                    data-card-project
                                  >
                                    <button
                                      type="button"
                                      onclick={(e) => {
                                        e.stopPropagation();
                                        void ledger.setFilter({ project: tx.project });
                                      }}
                                      class="num inline-flex max-w-full items-center gap-1 truncate border-l-2 border-accent pl-1.5 text-[9.5px] font-semibold text-ink hover:text-accent"
                                      title="Transaction-level Project: {tx.project}"
                                    >
                                      <span class="truncate">{tx.project}</span>
                                    </button>
                                  </div>
                                {/if}
                              </div>
                            {/if}
                          </div>
                        {/each}
                      </div>
                    {/if}
                  {/each}
                </div>
              </section>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <!-- Entry-based Pagination Footer (1,000 entries per page, rendered when total pages > 1) -->
  {#if ledger.registerTotalPages > 1}
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/75 px-4 py-1.5 text-[11px] text-ink-secondary"
      data-testid="register-pagination-bar"
    >
      <div class="flex items-center gap-2">
        <span class="num font-medium text-ink">
          {ledger.registerPageStart + 1}–{ledger.registerPageEnd}
        </span>
        <span class="num text-ink-muted">
          of {ledger.registerTotalCount} entries ({REGISTER_VIEW_PAGE_SIZE}/page)
        </span>
      </div>

      <nav class="flex items-center gap-1" aria-label="Register pages">
        <button
          type="button"
          disabled={ledger.registerPage <= 0}
          onclick={() => goToPage(ledger.registerPage - 1)}
          class="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-40"
        >
          <Icon name="chevron-left" size={12} />
          <span>Prev</span>
        </button>

        {#each pageTokens as token (token)}
          {#if token === 'ellipsis-left' || token === 'ellipsis-right'}
            <span class="px-1 text-ink-muted">…</span>
          {:else}
            <button
              type="button"
              onclick={() => goToPage(token)}
              aria-current={ledger.registerPage === token ? 'page' : undefined}
              class="num min-w-[24px] rounded-[3px] border px-1.5 py-0.5 text-center text-[11px] font-medium transition-colors {ledger.registerPage ===
              token
                ? 'border-ink bg-ink font-semibold text-surface'
                : 'border-border bg-surface text-ink-secondary hover:border-border-strong hover:text-ink'}"
            >
              {token + 1}
            </button>
          {/if}
        {/each}

        <button
          type="button"
          disabled={ledger.registerPage >= ledger.registerTotalPages - 1}
          onclick={() => goToPage(ledger.registerPage + 1)}
          class="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink disabled:opacity-40"
        >
          <span>Next</span>
          <Icon name="chevron-right" size={12} />
        </button>
      </nav>
    </div>
  {/if}
</div>
