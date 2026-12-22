<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { t } from '../../lib/i18n/index.svelte';
  import { createVirtualizer, type VirtualItem } from '@tanstack/svelte-virtual';
  import { untrack } from 'svelte';
  import type {
    AccountTreeNodeDto,
    CurrencyAmount,
    IsoDate,
    RegisterRowDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import PaginationBar from '../../lib/components/PaginationBar.svelte';
  import { nudgeIsoDate } from '../../lib/date';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
    isNegativeWire,
    parseExactDecimal,
    ZERO_DECIMAL,
  } from '../../lib/decimal';
  import { parsePostingAccountDisplay } from '../../lib/ledger/account';
  import { formatCompactCurrencyList, formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger } from '../../state/ledger.svelte';
  import TxRowActions from '../shared/TxRowActions.svelte';
  import {
    analyzeTransactionForAccount,
    applyAccountSign,
    canComputeExactOpeningBalance,
    computeAccountPeriodMetrics,
    computeOpeningBalanceMap,
    computeRowDisplayRunningBalance,
    findAccountTreeNode,
    inferRootTypeFromName,
    isFlowAccount,
    type AnalyzedAccountTx,
  } from './accountAnalysis';
  import AccountChartBand from './AccountChartBand.svelte';
  import AccountHeader, { type RangePreset } from './AccountHeader.svelte';
  import AccountKpiStrip from './AccountKpiStrip.svelte';
  import BalancedJournalDrawer from './BalancedJournalDrawer.svelte';

  let showRawSign = $state(false);
  let showAutoTrading = $state(false);
  let showChart = $state(true);
  let flowCumMode = $state<'period' | 'all'>('period');
  let expandedTxIds = $state<Set<number>>(new Set());
  let scrollEl = $state<HTMLDivElement | null>(null);
  let virtualItems = $state.raw<VirtualItem[]>([]);
  let totalSize = $state<number>(0);

  function selectRowIndex(event: MouseEvent, idx: number) {
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    ledger.selectedRowIndex = idx;
  }

  const accountName = $derived(ledger.filter.accountPrefix ?? '');
  let lastAccountName = '';
  $effect(() => {
    if (accountName !== lastAccountName) {
      lastAccountName = accountName;
      expandedTxIds = new Set();
      scrollEl?.scrollTo({ top: 0 });
    }
  });
  ledger.viewSnapshots.track(
    'statement',
    () => ({
      showRawSign,
      showAutoTrading,
      showChart,
      flowCumMode,
      expandedTxIds: new Set(expandedTxIds),
      top: scrollEl?.scrollTop ?? 0,
      left: scrollEl?.scrollLeft ?? 0,
    }),
    (state) => {
      ({ showRawSign, showAutoTrading, showChart, flowCumMode, expandedTxIds } = state);
      void restoreScroll(scrollEl, state.top, state.left);
    },
  );

  const accountNode = $derived<AccountTreeNodeDto | null>(
    accountName ? findAccountTreeNode(ledger.accountTree, accountName) : null,
  );
  const rootType = $derived(accountNode?.rootType ?? inferRootTypeFromName(accountName));
  const isFlow = $derived(isFlowAccount(rootType));
  const leafSegment = $derived(accountName ? (accountName.split(':').pop() ?? accountName) : '');

  const ownerEmojis = $derived(ledger.ownerEmojis);
  const knownOwners = $derived(ledger.knownOwners);
  const selfAccountInfo = $derived.by(() =>
    accountName ? parsePostingAccountDisplay(accountName, knownOwners, ownerEmojis) : null,
  );

  // Determine active time-range preset relative to effectiveAsOfDate
  const date30d = $derived(nudgeIsoDate(ledger.effectiveAsOfDate, -30));
  const date90d = $derived(nudgeIsoDate(ledger.effectiveAsOfDate, -90));
  const dateYtd = $derived(`${ledger.effectiveAsOfDate.slice(0, 4)}-01-01`);

  const activeRangePreset = $derived.by((): RangePreset => {
    const df = ledger.filter.dateFrom;
    const dt = ledger.filter.dateTo;
    if (dt && dt !== ledger.effectiveAsOfDate) return 'custom';
    if (!df) return 'all';
    if (df === date30d) return '30d';
    if (df === date90d) return '90d';
    if (df === dateYtd) return 'ytd';
    return 'custom';
  });

  function selectRangePreset(preset: '30d' | '90d' | 'ytd' | 'all') {
    let dateFrom: IsoDate | null = null;
    if (preset === '30d') dateFrom = date30d;
    else if (preset === '90d') dateFrom = date90d;
    else if (preset === 'ytd') dateFrom = dateYtd;
    void ledger.setFilter({ dateFrom, dateTo: ledger.defaultDateTo });
  }

  // Rows loaded in current 1,000-entry page (for metrics / chart summary)
  const pageItemCount = $derived(Math.max(0, ledger.registerPageEnd - ledger.registerPageStart));
  const pageRows = $derived.by(() => {
    const start = ledger.registerPageStart;
    const end = ledger.registerPageEnd;
    const list: { rowIndex: number; row: RegisterRowDto }[] = [];
    for (let i = start; i < end; i++) {
      const r = ledger.registerRows.get(i);
      if (r) list.push({ rowIndex: i, row: r });
    }
    return list;
  });

  // Virtualize statement rows so switching dates (30D/90D/YTD/ALL) only mounts ~15-22 visible <tr>s
  const virtualizerStore = createVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: 0,
    getScrollElement: () => scrollEl,
    estimateSize: () => 44,
    getItemKey: (index) => ledger.registerPageStart + index,
    overscan: 5,
  });

  let virtualizerInstance: {
    setOptions: (opts: Record<string, unknown>) => void;
    scrollToIndex: (index: number, opts?: { align?: 'auto' | 'center' | 'start' | 'end' }) => void;
    measureElement: (node: HTMLTableRowElement | null) => void;
  } | null = null;

  $effect(() => {
    const unsub = virtualizerStore.subscribe((inst) => {
      virtualizerInstance = inst;
      virtualItems = inst.getVirtualItems();
      totalSize = inst.getTotalSize();
    });
    return unsub;
  });

  $effect(() => {
    const count = pageItemCount;
    const start = ledger.registerPageStart;
    const el = scrollEl;
    const expandedCount = expandedTxIds.size;
    const _v = ledger.registerLoadedVersion;
    void _v;
    void expandedCount;

    if (virtualizerInstance && el) {
      virtualizerInstance.setOptions({
        count,
        getScrollElement: () => el,
        getItemKey: (index: number) => start + index,
        estimateSize: (index: number) => {
          const row = ledger.registerRows.get(start + index);
          if (
            row?.kind === 'transaction' &&
            row.transaction &&
            expandedTxIds.has(row.transaction.id)
          ) {
            return 172;
          }
          return 44;
        },
      });
    }
  });

  // Fetch missing 200-row chunks strictly for the visible window
  $effect(() => {
    if (virtualItems.length === 0 || pageItemCount === 0) return;
    const firstIdx = ledger.registerPageStart + virtualItems[0]!.index;
    const lastIdx = ledger.registerPageStart + virtualItems[virtualItems.length - 1]!.index;
    void ledger.ensureRangeLoaded(firstIdx, lastIdx);
  });

  // Keep selected row scrolled into view on J/K navigation and filter resets
  let lastScrolledNavSeq = 0;
  $effect(() => {
    const navSeq = ledger.selectionNavSeq;
    if (navSeq === lastScrolledNavSeq) return;
    lastScrolledNavSeq = navSeq;
    const localIdx = untrack(() => ledger.selectedRowIndex - ledger.registerPageStart);
    const count = untrack(() => pageItemCount);
    if (virtualizerInstance && localIdx >= 0 && localIdx < count) {
      virtualizerInstance.scrollToIndex(localIdx, { align: 'auto' });
    }
  });

  const visibleRowEntries = $derived.by(() => {
    const start = ledger.registerPageStart;
    if (virtualItems.length > 0) {
      return virtualItems.map((vi) => {
        const rowIndex = start + vi.index;
        return { localIndex: vi.index, rowIndex, row: ledger.registerRows.get(rowIndex) ?? null };
      });
    }
    const fallbackCount = Math.min(25, pageItemCount);
    return Array.from({ length: fallbackCount }, (_, idx) => {
      const rowIndex = start + idx;
      return { localIndex: idx, rowIndex, row: ledger.registerRows.get(rowIndex) ?? null };
    });
  });

  const spacerTopPx = $derived(virtualItems.length > 0 ? virtualItems[0]!.start : 0);
  const spacerBottomPx = $derived(
    virtualItems.length > 0
      ? Math.max(0, totalSize - virtualItems[virtualItems.length - 1]!.end)
      : 0,
  );

  const exactOpeningAllowed = $derived(
    canComputeExactOpeningBalance(ledger.filter, ledger.effectiveAsOfDate, accountNode),
  );

  const openingMap = $derived.by(() =>
    computeOpeningBalanceMap(accountNode, ledger.registerFinalBalance, exactOpeningAllowed),
  );

  // Stock accounts include exact opening balance in Running Bal; Flow accounts default to Period Cumul (0-based)
  const includeOpeningInRunning = $derived(
    exactOpeningAllowed && (!isFlow || flowCumMode === 'all'),
  );

  const metrics = $derived.by(() =>
    computeAccountPeriodMetrics(
      pageRows.map((p) => p.row),
      accountName,
      rootType,
      showRawSign,
      openingMap,
      includeOpeningInRunning,
      accountNode,
    ),
  );

  const hasChartData = $derived(
    isFlow ? metrics.monthlyBars.length > 0 : metrics.stepPoints.length >= 2,
  );

  const currentBalances = $derived.by((): CurrencyAmount[] => {
    if (!accountNode) return [];
    return showRawSign ? accountNode.rollupBalances : accountNode.displayRollupBalances;
  });

  const periodFinalDisplay = $derived.by((): CurrencyAmount[] => {
    const src = ledger.registerFinalBalance;
    if (!src || src.length === 0) return metrics.netByCurrency;
    return src.map((entry) => {
      const parsed = parseExactDecimal(entry.amount) ?? ZERO_DECIMAL;
      const signed = applyAccountSign(parsed, rootType, showRawSign);
      return {
        currency: entry.currency,
        amount: formatExactDecimal(
          signed,
          Math.max(signed.scale, defaultDisplayDecimals(entry.currency)),
        ),
      };
    });
  });

  const openingDisplay = $derived.by((): CurrencyAmount[] => {
    if (!exactOpeningAllowed) return [];
    return [...openingMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, exact]) => {
        const signed = applyAccountSign(exact, rootType, showRawSign);
        return {
          currency,
          amount: formatExactDecimal(
            signed,
            Math.max(signed.scale, defaultDisplayDecimals(currency)),
          ),
        };
      });
  });

  function toggleExpanded(txId: number) {
    const next = new Set(expandedTxIds);
    if (next.has(txId)) next.delete(txId);
    else next.add(txId);
    expandedTxIds = next;
  }

  function getFlowCounterpartyAccounts(analyzed: AnalyzedAccountTx): string[] {
    const preferred =
      rootType === 'expenses'
        ? analyzed.otherPostings.filter((o) => o.exactAmount.mantissa < 0n)
        : analyzed.otherPostings.filter((o) => o.exactAmount.mantissa > 0n);
    const list = preferred.length > 0 ? preferred : analyzed.otherPostings;
    const seen = new Set<string>();
    const accounts: string[] = [];
    for (const item of list) {
      if (!seen.has(item.posting.account)) {
        seen.add(item.posting.account);
        accounts.push(item.posting.account);
      }
    }
    return accounts;
  }

  function formatSelfPostingPrimary(
    posting: { account: string; payee: string | null; memo: string | null },
    txMemo: string,
  ): string | null {
    if (posting.payee) return `@${posting.payee}`;
    if (posting.memo) return posting.memo;
    if (txMemo) return txMemo;
    if (posting.account !== accountName && posting.account.startsWith(`${accountName}:`)) {
      return posting.account.slice(accountName.length + 1);
    }
    return null;
  }

  function goToPage(nextPage: number) {
    void ledger.setRegisterPage(nextPage);
    scrollEl?.scrollTo({ top: 0 });
  }
</script>

<section class="flex min-h-0 min-w-0 flex-1 flex-col bg-paper" data-testid="single-account-view">
  <AccountHeader
    {accountName}
    {accountNode}
    {rootType}
    {isFlow}
    {selfAccountInfo}
    {activeRangePreset}
    bind:showRawSign
    onSelectRangePreset={selectRangePreset}
  />

  <AccountKpiStrip
    {accountName}
    {accountNode}
    {rootType}
    {isFlow}
    {showRawSign}
    {activeRangePreset}
    {currentBalances}
    {periodFinalDisplay}
    {metrics}
  />

  <!-- Sub-Accounts Drilldown Strip (when viewing a parent account) -->
  {#if accountNode && accountNode.children.length > 0}
    <div
      class="flex items-center gap-1.5 overflow-x-auto border-b border-dashed border-border bg-paper px-4 py-1.5"
    >
      <span class="num shrink-0 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
        {t('Children')}
      </span>
      {#each accountNode.children as child (child.name)}
        {@const childBals = showRawSign ? child.rollupBalances : child.displayRollupBalances}
        <button
          type="button"
          onclick={() => void ledger.openAccountView(child.name)}
          class="inline-flex shrink-0 items-center gap-1.5 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note hover:border-border-strong"
          title={child.name}
        >
          <span class="font-semibold text-ink">{child.segment}</span>
          <span class="num text-note text-ink-secondary">
            {childBals.length > 0 ? formatCompactCurrencyList(childBals) : '0'}
          </span>
        </button>
      {/each}
    </div>
  {/if}

  {#if showChart && hasChartData}
    <AccountChartBand {isFlow} {rootType} {metrics} onHide={() => (showChart = false)} />
  {/if}

  <!-- Statement Toolbar -->
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-4 py-1.5 text-note text-ink-muted"
  >
    <div class="flex items-center gap-3">
      <span class="num font-bold text-ink">
        {ledger.registerTotalCount}
        {ledger.registerTotalCount === 1 ? t('entry') : t('entries')}
      </span>
      <span class="hidden sm:inline">
        {exactOpeningAllowed
          ? isFlow
            ? flowCumMode === 'period'
              ? t('Period cumulative from 0 · Click M:N or split rows to inspect pool')
              : t('All-time cumulative · Exact native')
            : t('Exact running balance · Click split/M:N rows to inspect full journal')
          : t('Filtered activity cumulative (from 0)')}
      </span>
      {#if !showChart && hasChartData}
        <button
          type="button"
          onclick={() => (showChart = true)}
          class="rounded-[1.5px] border border-border bg-slip px-1.5 py-0.5 text-caption font-bold text-ink-secondary hover:text-ink"
        >
          {t('Show chart')}
        </button>
      {/if}
    </div>

    <div class="flex items-center gap-2.5">
      {#if isFlow && exactOpeningAllowed}
        <div
          class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
          role="group"
          aria-label={t('Cumulative column mode')}
        >
          <button
            type="button"
            onclick={() => (flowCumMode = 'period')}
            class="border-r border-border px-2 py-0.5 {flowCumMode === 'period'
              ? 'bg-ink font-bold text-slip'
              : 'text-ink-muted hover:text-ink'}"
          >
            {t('Period Cumul')}
          </button>
          <button
            type="button"
            onclick={() => (flowCumMode = 'all')}
            class="px-2 py-0.5 {flowCumMode === 'all'
              ? 'bg-ink font-bold text-slip'
              : 'text-ink-muted hover:text-ink'}"
          >
            {t('All-Time')}
          </button>
        </div>
      {/if}

      <button
        type="button"
        onclick={() => void ledger.toggleSortDirection()}
        class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
        title={t('Toggle chronological sort order')}
      >
        <Icon name={ledger.sortDirection === 'desc' ? 'sort-desc' : 'sort-asc'} size={11.5} />
        <span>{ledger.sortDirection === 'desc' ? t('Newest') : t('Oldest')}</span>
      </button>

      <label class="inline-flex cursor-pointer select-none items-center gap-1 text-note">
        <input
          type="checkbox"
          bind:checked={showAutoTrading}
          class="h-3 w-3 rounded-[1.5px] accent-exchange"
        />
        <span>{t('Auto trading')}</span>
      </label>

      <div
        class="inline-flex overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
        role="group"
        aria-label={t('Account view mode')}
      >
        <span
          aria-current="page"
          class="border-r border-border bg-ink px-2 py-0.5 font-bold text-slip"
        >
          {t('Statement')}
        </span>
        <button
          type="button"
          onclick={() => void ledger.drillToTransactions({ accountPrefix: accountName })}
          class="px-2 py-0.5 font-bold text-ink-secondary hover:bg-surface-hover hover:text-ink"
        >
          {t('Day Cards')}
        </button>
      </div>
    </div>
  </div>

  <!-- Statement Ledger Table -->
  <div bind:this={scrollEl} class="min-h-0 flex-1 overflow-auto">
    {#if ledger.loading}
      <div class="space-y-2 p-4">
        {#each [0, 1, 2, 3, 4] as i (i)}
          <div class="h-9 animate-pulse rounded-[3px] bg-surface-subtle"></div>
        {/each}
      </div>
    {:else if pageItemCount === 0}
      <div class="flex h-full flex-col items-center justify-center gap-2 py-12 text-center">
        <div class="rounded-[3px] border border-border bg-surface-subtle p-2.5 text-ink-muted">
          <Icon name="filter" size={18} />
        </div>
        <div class="text-lead font-medium text-ink">
          {t('No matching entries for {0}', leafSegment)}
        </div>
        <p class="max-w-xs text-compact text-ink-muted">
          {t('Widen the time window (ALL) or record a new transaction.')}
        </p>
      </div>
    {:else}
      <table
        class="w-full min-w-[760px] table-fixed border-collapse"
        role="grid"
        aria-label={t('Account Statement')}
      >
        <thead
          class="sticky top-0 z-10 border-b border-border bg-surface text-left font-mono text-caption font-semibold uppercase tracking-wider text-ink-muted"
        >
          <tr>
            <th class="w-[106px] whitespace-nowrap py-2 pl-4 pr-2">{t('Date')}</th>
            {#if isFlow}
              <th class="px-2.5 py-2">{t('Payee & Detail')}</th>
              <th class="w-[56px] whitespace-nowrap px-1.5 py-2 text-center">{t('Split')}</th>
              <th class="w-[172px] whitespace-nowrap px-2.5 py-2">
                {rootType === 'expenses' ? t('Paid From') : t('Deposited To')}
              </th>
            {:else}
              <th class="px-2.5 py-2">{t('Counterparty & Memo')}</th>
              <th class="w-[144px] px-2.5 py-2">{t('Meta')}</th>
            {/if}
            <th class="w-[120px] whitespace-nowrap px-2.5 py-2 text-right">
              {isFlow ? (rootType === 'expenses' ? t('Expense') : t('Income')) : t('Delta')}
            </th>
            <th
              class="w-[136px] whitespace-nowrap px-2.5 py-2 text-right"
              title={t('Running balance')}
            >
              {includeOpeningInRunning
                ? isFlow
                  ? t('All-Time Cumul')
                  : t('Running Bal')
                : isFlow
                  ? t('Period Cumul')
                  : t('Filtered Cumul')}
            </th>
            <th class="w-[64px] py-2 pl-1 pr-3" aria-label={t('Row actions')}></th>
          </tr>
        </thead>

        <tbody class="divide-y divide-border/70 text-body">
          {#if spacerTopPx > 0}
            <tr aria-hidden="true">
              <td colspan={isFlow ? 7 : 6} style="height: {spacerTopPx}px; padding: 0; border: 0;"
              ></td>
            </tr>
          {/if}
          {#each visibleRowEntries as item (item.rowIndex)}
            {@const isSelected = ledger.selectedRowIndex === item.rowIndex}
            {#if !item.row}
              <tr>
                <td colspan={isFlow ? 7 : 6} class="px-4 py-2.5">
                  <div class="h-4 w-full animate-pulse rounded-[2px] bg-surface-subtle"></div>
                </td>
              </tr>
            {:else if item.row.kind === 'balance' && item.row.balanceAssertion}
              {@const bal = item.row.balanceAssertion}
              {@const expectedSigned = applyAccountSign(
                parseExactDecimal(bal.expected) ?? ZERO_DECIMAL,
                rootType,
                showRawSign,
              )}
              {@const actualSigned = applyAccountSign(
                parseExactDecimal(bal.actual) ?? ZERO_DECIMAL,
                rootType,
                showRawSign,
              )}
              <tr
                data-statement-row="balance"
                onmousedown={(event) => selectRowIndex(event, item.rowIndex)}
                class="group {bal.passed
                  ? 'bg-positive-soft/60 hover:bg-positive-soft'
                  : 'bg-negative-soft/65 hover:bg-negative-soft'} {isSelected
                  ? 'outline outline-1 -outline-offset-1 outline-accent'
                  : ''}"
              >
                <td class="num whitespace-nowrap py-2 pl-4 pr-2.5 text-note text-ink-secondary"
                  >{bal.date}</td
                >
                <td class="px-2.5 py-2">
                  <div class="flex min-w-0 items-center gap-2">
                    <span
                      class="num shrink-0 rounded-[2px] px-1.5 py-0.5 text-caption font-bold uppercase tracking-wider {bal.passed
                        ? 'bg-positive-soft text-positive'
                        : 'bg-negative-soft text-negative'}"
                    >
                      {bal.passed ? t('EOD PASS') : t('MISMATCH')}
                    </span>
                    <span class="truncate text-compact font-medium text-ink">
                      {t(
                        'EOD Balance Assertion · {0}',
                        bal.account === accountName ? t('Verified') : bal.account,
                      )}
                    </span>
                  </div>
                </td>
                {#if isFlow}
                  <td class="px-2 py-2 text-center font-mono text-caption text-ink-muted">--</td>
                {/if}
                <td class="num truncate px-2.5 py-2 text-note text-ink-secondary">
                  {t(
                    'Exp {0}',
                    formatAmountDisplay(formatExactDecimal(expectedSigned), {
                      minDecimals: defaultDisplayDecimals(bal.currency),
                    }),
                  )}
                </td>
                <td
                  class="num whitespace-nowrap px-2.5 py-2 text-right text-compact font-bold {bal.passed
                    ? 'text-positive'
                    : 'text-negative'}"
                >
                  {bal.passed
                    ? 'Δ 0.00'
                    : `Δ ${formatAmountDisplay(bal.difference, { showPlus: true })}`}
                </td>
                <td
                  class="num whitespace-nowrap px-2.5 py-2 text-right text-body font-bold text-ink"
                >
                  {formatAmountDisplay(formatExactDecimal(actualSigned), {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}
                  <span class="ml-0.5 text-caption font-semibold text-ink-muted"
                    >{bal.currency}</span
                  >
                </td>
                <td class="py-2 pl-1 pr-3 text-right">
                  {#if !ledger.isMutationsLocked}
                    <button
                      type="button"
                      onclick={(e) => {
                        e.stopPropagation();
                        void ledger.removeBalanceAssertion(bal.id);
                      }}
                      class="rounded-[2px] p-0.5 text-ink-muted opacity-0 hover:text-negative group-hover:opacity-100"
                      aria-label={t('Delete balance assertion')}
                      title={t('Delete balance assertion')}
                    >
                      <Icon name="trash" size={11.5} />
                    </button>
                  {/if}
                </td>
              </tr>
            {:else if item.row.kind === 'transaction' && item.row.transaction}
              {@const tx = item.row.transaction}
              {@const analyzed = analyzeTransactionForAccount(tx, accountName, showAutoTrading)}
              {@const isExpandable =
                analyzed.topology === 'star-1-n' ||
                analyzed.topology === 'pool-m-n' ||
                analyzed.topology === 'fx-exchange' ||
                analyzed.selfPostings.length > 1}
              {@const isExpanded = expandedTxIds.has(tx.id)}
              {@const runningList = computeRowDisplayRunningBalance(
                item.row.runningBalance,
                openingMap,
                includeOpeningInRunning,
                rootType,
                showRawSign,
              )}

              <tr
                data-statement-row="transaction"
                data-topology={analyzed.topology}
                onmousedown={(event) => selectRowIndex(event, item.rowIndex)}
                onclick={() => {
                  if (isExpandable) toggleExpanded(tx.id);
                }}
                ondblclick={() => ledger.openEditTransaction(tx)}
                class="group cursor-pointer {isSelected || isExpanded
                  ? 'bg-surface-selected outline outline-1 -outline-offset-1 outline-accent'
                  : 'hover:bg-surface-hover/60'}"
              >
                <td
                  class="num whitespace-nowrap py-2 pl-4 pr-2.5 align-top text-note text-ink-secondary"
                >
                  <div class="flex items-center gap-1.5">
                    <span>{tx.date}</span>
                    {#if tx.status === 'pending'}
                      <span
                        class="h-[5px] w-[5px] shrink-0 rounded-[1px] bg-warning"
                        title={t('Pending')}
                      ></span>
                    {/if}
                  </div>
                </td>

                {#if isFlow}
                  {@const flowCounterparties = getFlowCounterpartyAccounts(analyzed)}
                  <td class="px-2.5 py-2 align-top">
                    {#if analyzed.selfPostings.length > 1}
                      <div class="space-y-0.5">
                        {#each analyzed.selfPostings as sp, sIdx (sIdx)}
                          {@const disp = applyAccountSign(sp.exactAmount, rootType, showRawSign)}
                          {@const primaryLabel = formatSelfPostingPrimary(sp.posting, tx.memo)}
                          <div class="flex items-baseline justify-between gap-2 text-compact">
                            {#if primaryLabel}
                              <span class="truncate font-medium text-ink">
                                {primaryLabel}
                                {#if sp.posting.memo && sp.posting.payee}
                                  <span class="ml-1 font-normal text-ink-muted"
                                    >· {sp.posting.memo}</span
                                  >
                                {/if}
                              </span>
                            {:else}
                              <span class="num text-ink-muted/45">--</span>
                            {/if}
                            <span class="num shrink-0 text-note text-ink-secondary">
                              {formatAmountDisplay(formatExactDecimal(disp), {
                                minDecimals: defaultDisplayDecimals(sp.posting.currency),
                              })}
                            </span>
                          </div>
                        {/each}
                      </div>
                      {#if tx.tags.length > 0 || tx.project}
                        <div
                          class="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-ink-muted"
                        >
                          {#each tx.tags as tag (tag)}
                            <span
                              class="num rounded-[2px] border border-border bg-surface px-1 text-stamp text-ink-secondary"
                              >#{tag}</span
                            >
                          {/each}
                          {#if tx.project}
                            <span
                              class="num inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-accent/45 bg-accent-soft/65 px-1 text-caption font-bold text-accent"
                              >{tx.project}</span
                            >
                          {/if}
                        </div>
                      {/if}
                    {:else}
                      {@const sp = analyzed.selfPostings[0]}
                      {@const primaryLabel = sp
                        ? formatSelfPostingPrimary(sp.posting, tx.memo)
                        : null}
                      {@const exprHero = sp
                        ? formatHeroAmount(sp.posting.amount, sp.posting.currency)
                        : null}
                      <div class="flex min-w-0 items-center gap-1.5">
                        {#if primaryLabel}
                          <span class="truncate font-medium text-ink">{primaryLabel}</span>
                          {#if tx.memo && sp?.posting.payee}
                            <span class="truncate text-note text-ink-secondary">· {tx.memo}</span>
                          {/if}
                        {:else}
                          <span class="num text-ink-muted/45">—</span>
                        {/if}
                        {#if isExpandable}
                          <span class="num shrink-0 text-caption text-accent"
                            >[{isExpanded ? '▴' : '▾'}]</span
                          >
                        {/if}
                      </div>
                      {@const txLinks = [...new Set(tx.postings.flatMap((p) => p.links ?? []))]}
                      {#if (sp?.posting.memo && sp.posting.payee) || exprHero?.exprText || tx.tags.length > 0 || tx.project || txLinks.length > 0}
                        <div
                          class="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-ink-muted"
                        >
                          {#if sp?.posting.memo && sp.posting.payee}
                            <span class="truncate">{sp.posting.memo}</span>
                          {/if}
                          {#if exprHero?.exprText}
                            <span class="num truncate">({exprHero.exprText})</span>
                          {/if}
                          {#each txLinks as link (link)}
                            <LinkBadge
                              {link}
                              size="sm"
                              onclick={(e) => {
                                e.stopPropagation();
                                void ledger.filterByLink(link);
                              }}
                            />
                          {/each}
                          {#each tx.tags as tag (tag)}
                            <span
                              class="num rounded-[2px] border border-border bg-surface px-1 text-stamp text-ink-secondary"
                              >#{tag}</span
                            >
                          {/each}
                          {#if tx.project}
                            <span
                              class="num inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-accent/45 bg-accent-soft/65 px-1 text-caption font-bold text-accent"
                              >{tx.project}</span
                            >
                          {/if}
                        </div>
                      {/if}
                    {/if}
                  </td>

                  <td class="whitespace-nowrap px-2 py-2 text-center align-top">
                    {#if analyzed.topology === 'pool-m-n'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-caption font-bold text-exchange"
                        data-testid="mn-pool-badge"
                        title={t(
                          'M:N balanced pool ({0} sources → {1} allocations) · click row to inspect',
                          analyzed.sources.length,
                          analyzed.allocations.length,
                        )}
                      >
                        {analyzed.sources.length}→{analyzed.allocations.length}
                      </span>
                    {:else if analyzed.topology === 'fx-exchange'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-caption font-bold text-exchange"
                        title={t('Multi-currency exchange · click row to inspect')}
                      >
                        {t('FX')}
                      </span>
                    {:else if analyzed.topology === 'star-1-n' || analyzed.topology === 'multi-self-1-other'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-border bg-surface-subtle px-1.5 py-0.2 text-caption font-semibold text-ink-secondary"
                        title={t(
                          'Split transaction ({0} → {1}) · click row to inspect',
                          analyzed.sources.length,
                          analyzed.allocations.length,
                        )}
                      >
                        {analyzed.sources.length}→{analyzed.allocations.length}
                      </span>
                    {:else}
                      <span class="num text-caption text-ink-muted/40">—</span>
                    {/if}
                  </td>

                  <td class="px-2.5 py-2 align-top">
                    <div class="flex flex-col gap-0.5">
                      {#each flowCounterparties as accPath (accPath)}
                        {@const accInfo = parsePostingAccountDisplay(
                          accPath,
                          knownOwners,
                          ownerEmojis,
                        )}
                        <button
                          type="button"
                          data-paid-from-account={accPath}
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.openAccountView(accPath);
                          }}
                          class="flex max-w-full items-center gap-1.5 text-left text-note text-ink-secondary hover:text-accent"
                          title={t('Open {0}', accPath)}
                        >
                          <OwnerBadge info={accInfo} size="sm" emptyPlaceholder="none" />
                          <span class="truncate">{accInfo.shortName}</span>
                        </button>
                      {/each}
                    </div>
                  </td>
                {:else}
                  <td class="px-2.5 py-2 align-top">
                    {#if analyzed.topology === 'pool-m-n'}
                      <div class="flex min-w-0 items-center gap-1.5">
                        <span
                          class="num shrink-0 rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-stamp font-bold uppercase text-exchange"
                          data-testid="mn-pool-badge"
                        >
                          {t('{0}→{1} POOL', analyzed.sources.length, analyzed.allocations.length)}
                        </span>
                        <span class="truncate font-medium text-ink">
                          {tx.memo ||
                            `${analyzed.otherPostings
                              .slice(0, 2)
                              .map(
                                (o) =>
                                  parsePostingAccountDisplay(
                                    o.posting.account,
                                    knownOwners,
                                    ownerEmojis,
                                  ).shortName,
                              )
                              .join(', ')}${analyzed.otherPostings.length > 2 ? '…' : ''}`}
                        </span>
                        <span class="num shrink-0 text-caption text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-caption text-ink-muted">
                        {t(
                          'Shared pool · {0} co-leg · {1} opposite legs',
                          analyzed.coSideCount,
                          analyzed.oppositeCount,
                        )}
                      </div>
                    {:else if analyzed.topology === 'fx-exchange'}
                      <div class="flex min-w-0 items-center gap-1.5">
                        <span
                          class="num shrink-0 rounded-[2px] border border-exchange/40 bg-exchange-soft px-1 py-0.2 text-stamp font-bold text-exchange"
                        >
                          {t('FX')}
                        </span>
                        <span class="truncate font-medium text-ink">
                          {tx.memo || t('Currency Exchange')}
                        </span>
                        <span class="num shrink-0 text-caption text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-caption text-ink-muted">
                        {analyzed.otherPostings
                          .map(
                            (o) =>
                              `${parsePostingAccountDisplay(o.posting.account, knownOwners, ownerEmojis).shortName} (${o.posting.amount} ${o.posting.currency})`,
                          )
                          .join(' · ')}
                      </div>
                    {:else if analyzed.topology === 'star-1-n'}
                      {@const firstOther = analyzed.otherPostings[0]}
                      {@const firstInfo = firstOther
                        ? parsePostingAccountDisplay(
                            firstOther.posting.account,
                            knownOwners,
                            ownerEmojis,
                          )
                        : null}
                      <div class="flex min-w-0 items-center gap-1.5">
                        {#if firstInfo?.ownerEmoji}
                          <span class="shrink-0 text-body leading-none">{firstInfo.ownerEmoji}</span
                          >
                        {/if}
                        <span class="truncate font-medium text-ink">
                          {tx.memo || firstInfo?.shortName || t('Split')}
                        </span>
                        <span
                          class="num shrink-0 rounded-[2px] border border-border bg-surface-subtle px-1 py-0.2 text-stamp text-ink-secondary"
                        >
                          {t('+{0} legs', analyzed.otherPostings.length)}
                        </span>
                        <span class="num shrink-0 text-caption text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-caption text-ink-muted">
                        {analyzed.otherPostings
                          .map((o) =>
                            o.posting.payee
                              ? `@${o.posting.payee}`
                              : parsePostingAccountDisplay(
                                  o.posting.account,
                                  knownOwners,
                                  ownerEmojis,
                                ).shortName,
                          )
                          .slice(0, 3)
                          .join(', ')}
                      </div>
                    {:else}
                      {@const other = analyzed.otherPostings[0]}
                      {@const otherInfo = other
                        ? parsePostingAccountDisplay(
                            other.posting.account,
                            knownOwners,
                            ownerEmojis,
                          )
                        : null}
                      {@const payee =
                        other?.posting.payee || analyzed.selfPostings[0]?.posting.payee}
                      <div class="flex min-w-0 items-center gap-1.5">
                        {#if otherInfo?.ownerEmoji}
                          <span class="shrink-0 text-body leading-none">{otherInfo.ownerEmoji}</span
                          >
                        {/if}
                        {#if other && otherInfo}
                          <button
                            type="button"
                            onclick={(e) => {
                              e.stopPropagation();
                              void ledger.openAccountView(other.posting.account);
                            }}
                            class="truncate text-left font-medium text-ink hover:text-accent"
                            title={t('Open {0}', other.posting.account)}
                          >
                            {otherInfo.shortName}
                          </button>
                        {/if}
                        {#if tx.memo}
                          <span class="truncate text-note text-ink-secondary">· {tx.memo}</span>
                        {/if}
                      </div>
                      {#if payee || other?.posting.memo}
                        <div class="mt-0.5 flex items-center gap-1.5 text-caption text-ink-muted">
                          {#if payee}
                            <button
                              type="button"
                              onclick={(e) => {
                                e.stopPropagation();
                                void ledger.setFilter({ payee });
                              }}
                              class="truncate font-medium text-ink-secondary hover:text-accent"
                            >
                              @{payee}
                            </button>
                          {/if}
                          {#if other?.posting.memo}
                            <span class="truncate">{other.posting.memo}</span>
                          {/if}
                        </div>
                      {/if}
                    {/if}
                  </td>

                  <td class="px-2.5 py-2 align-top">
                    <div class="flex flex-wrap items-center gap-1">
                      {#each [...new Set(tx.postings.flatMap((p) => p.links ?? []))] as link (link)}
                        <LinkBadge
                          {link}
                          size="sm"
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.filterByLink(link);
                          }}
                        />
                      {/each}
                      {#each tx.tags as tag (tag)}
                        <button
                          type="button"
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.setFilter({ tag, tagScope: 'effective' });
                          }}
                          class="num rounded-[2px] border border-border bg-surface px-1 py-0.2 text-caption text-ink-secondary hover:border-border-strong hover:text-ink"
                        >
                          #{tag}
                        </button>
                      {/each}
                      {#if tx.project}
                        <button
                          type="button"
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.setFilter({ project: tx.project });
                          }}
                          class="num max-w-full truncate rounded-[1.5px] border border-dashed border-accent/45 bg-accent-soft/65 px-1.5 py-[1px] text-caption font-bold text-accent hover:border-accent"
                        >
                          {tx.project}
                        </button>
                      {/if}
                    </div>
                  </td>
                {/if}

                <td class="num whitespace-nowrap px-2.5 py-2 text-right align-top">
                  {#each analyzed.selfNetByCurrency as itemAmt (itemAmt.currency)}
                    {@const parsed = parseExactDecimal(itemAmt.amount) ?? ZERO_DECIMAL}
                    {@const signed = applyAccountSign(parsed, rootType, showRawSign)}
                    {@const formatted = formatAmountDisplay(formatExactDecimal(signed), {
                      showPlus: !isFlow,
                      minDecimals: defaultDisplayDecimals(itemAmt.currency),
                    })}
                    {@const neg = isNegativeWire(formatExactDecimal(signed))}
                    <div
                      class="whitespace-nowrap text-body font-bold {isFlow
                        ? neg
                          ? 'text-positive'
                          : 'text-ink'
                        : neg
                          ? 'text-negative'
                          : 'text-positive'}"
                    >
                      {formatted}
                      <span class="ml-0.5 text-stamp font-semibold text-ink-muted"
                        >{itemAmt.currency}</span
                      >
                    </div>
                  {/each}
                </td>

                <td class="num whitespace-nowrap px-2.5 py-2 text-right align-top">
                  <div class="space-y-0.5">
                    {#each runningList as rb (rb.currency)}
                      <div class="whitespace-nowrap text-body font-bold text-ink">
                        {formatAmountDisplay(rb.amount, {
                          minDecimals: defaultDisplayDecimals(rb.currency),
                        })}
                        <span class="ml-0.5 text-stamp font-semibold text-ink-muted"
                          >{rb.currency}</span
                        >
                      </div>
                    {/each}
                  </div>
                </td>

                <td class="whitespace-nowrap py-2 pl-1 pr-3 text-right align-top">
                  <div
                    class="inline-flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 {isSelected
                      ? 'opacity-100'
                      : ''}"
                  >
                    <TxRowActions {tx} iconSize={11.5} />
                  </div>
                </td>
              </tr>

              {#if isExpandable && isExpanded}
                <BalancedJournalDrawer
                  {tx}
                  {analyzed}
                  colSpan={isFlow ? 7 : 6}
                  {knownOwners}
                  {ownerEmojis}
                />
              {/if}
            {/if}
          {/each}
          {#if spacerBottomPx > 0}
            <tr aria-hidden="true">
              <td
                colspan={isFlow ? 7 : 6}
                style="height: {spacerBottomPx}px; padding: 0; border: 0;"
              ></td>
            </tr>
          {/if}
        </tbody>
      </table>
    {/if}
  </div>

  <!-- Closing Reconciliation Equation + Pagination Footer -->
  <footer
    class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/50 px-4 py-1.5 text-note text-ink-secondary"
  >
    <div class="num flex flex-wrap items-center gap-2">
      {#if !isFlow && exactOpeningAllowed}
        <span class="font-sans text-ink-muted">{t('Opening')}</span>
        <strong class="text-ink">{formatCompactCurrencyList(openingDisplay)}</strong>
        <span class="text-ink-muted">+</span>
        <span class="font-sans text-ink-muted">{t('Period Δ')}</span>
        <strong class="text-ink"
          >{formatCompactCurrencyList(periodFinalDisplay, { showPlus: true })}</strong
        >
        <span class="text-ink-muted">=</span>
        <span class="font-sans text-ink-muted">{t('Closing')}</span>
        <strong class="text-ink">{formatCompactCurrencyList(currentBalances)}</strong>
      {:else}
        <span class="font-sans text-ink-muted">
          {isFlow ? t('Period Total:') : t('Filtered Net:')}
        </span>
        <strong class="text-ink">{formatCompactCurrencyList(periodFinalDisplay)}</strong>
      {/if}
    </div>

    {#if ledger.registerTotalPages > 1}
      <PaginationBar
        page={ledger.registerPage}
        totalPages={ledger.registerTotalPages}
        pageStart={ledger.registerPageStart}
        pageEnd={ledger.registerPageEnd}
        totalCount={ledger.registerTotalCount}
        variant="compact"
        ariaLabel={t('Account statement pages')}
        onPageChange={goToPage}
      />
    {:else}
      <span class="num text-caption text-ink-muted">{t('Exact BigInt · Zero Rounding')}</span>
    {/if}
  </footer>
</section>
