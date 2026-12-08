<script lang="ts">
  import { createVirtualizer, type VirtualItem } from '@tanstack/svelte-virtual';
  import { untrack } from 'svelte';
  import type {
    AccountTreeNodeDto,
    CurrencyAmount,
    IsoDate,
    RegisterRowDto,
  } from '../../api/types';
  import Icon from '../../lib/components/Icon.svelte';
  import { nudgeIsoDate } from '../../lib/date';
  import {
    defaultDisplayDecimals,
    formatAmountDisplay,
    formatExactDecimal,
    isNegativeWire,
    parseExactDecimal,
    ZERO_DECIMAL,
  } from '../../lib/decimal';
  import { ledger } from '../../state/ledger.svelte';
  import { classifyPostingLink, formatPostingLinkLabel } from '../entry-form/postingActions';
  import { formatHeroAmount, parsePostingAccountDisplay } from '../register/registerLayout';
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

  type RangePreset = '30d' | '90d' | 'ytd' | 'all' | 'custom';

  let showRawSign = $state(false);
  let showAutoTrading = $state(false);
  let showChart = $state(true);
  let flowCumMode = $state<'period' | 'all'>('period');
  let expandedTxIds = $state<Set<number>>(new Set());
  let scrollEl = $state<HTMLDivElement | null>(null);
  let virtualItems = $state.raw<VirtualItem[]>([]);
  let totalSize = $state<number>(0);

  const accountName = $derived(ledger.filter.accountPrefix ?? '');
  let lastAccountName = '';
  $effect(() => {
    if (accountName !== lastAccountName) {
      lastAccountName = accountName;
      expandedTxIds = new Set();
      scrollEl?.scrollTo({ top: 0 });
    }
  });
  const accountNode = $derived<AccountTreeNodeDto | null>(
    accountName ? findAccountTreeNode(ledger.accountTree, accountName) : null,
  );
  const rootType = $derived(accountNode?.rootType ?? inferRootTypeFromName(accountName));
  const isFlow = $derived(isFlowAccount(rootType));

  const ownerEmojis = $derived(ledger.ownerEmojis);
  const knownOwners = $derived(ledger.knownOwners);
  const selfAccountInfo = $derived.by(() =>
    accountName ? parsePostingAccountDisplay(accountName, knownOwners, ownerEmojis) : null,
  );

  const segments = $derived(accountName ? accountName.split(':') : []);
  const breadcrumbSegments = $derived(segments.slice(0, -1));
  const leafSegment = $derived(segments[segments.length - 1] ?? accountName);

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
    // Layout-free DOM fallback (e.g. unit tests where clientHeight === 0)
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

  function formatCompactList(list: CurrencyAmount[], showPlus = false): string {
    if (list.length === 0) return '0.00';
    return list
      .map(
        (c) =>
          `${formatAmountDisplay(c.amount, {
            showPlus,
            minDecimals: defaultDisplayDecimals(c.currency),
          })} ${c.currency}`,
      )
      .join(' · ');
  }

  function splitHeroNumber(amount: string, currency: string) {
    return formatHeroAmount(amount, currency);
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

  // Step-balance SVG geometry (Stock accounts)
  const stepChartGeom = $derived.by(() => {
    const pts = metrics.stepPoints;
    if (pts.length < 2) return null;
    const W = 680;
    const H = 96;
    const padL = 48;
    const padR = 16;
    const padT = 12;
    const padB = 20;
    const vals = pts.map((p) => p.value);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(maxV - minV, 1);
    const yMin = minV - span * 0.14;
    const yMax = maxV + span * 0.14;

    const xAt = (i: number) => padL + (i / (pts.length - 1)) * (W - padL - padR);
    const yAt = (v: number) => padT + (1 - (v - yMin) / (yMax - yMin)) * (H - padT - padB);

    let stepPath = '';
    const coords = pts.map((p, i) => {
      const x = xAt(i);
      const y = yAt(p.value);
      if (i === 0) {
        stepPath += `M ${x.toFixed(1)} ${y.toFixed(1)}`;
      } else {
        const prevY = yAt(pts[i - 1]!.value);
        stepPath += ` L ${x.toFixed(1)} ${prevY.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      return {
        ...p,
        x,
        y,
        showLabel:
          i === 0 || i === pts.length - 1 || i % Math.max(1, Math.floor(pts.length / 5)) === 0,
      };
    });

    const areaPath = `${stepPath} L ${xAt(pts.length - 1).toFixed(1)} ${(H - padB).toFixed(1)} L ${xAt(0).toFixed(1)} ${(H - padB).toFixed(1)} Z`;

    const fmtAxis = (v: number) => {
      const abs = Math.abs(v);
      if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
      if (abs >= 10_000) return `${(v / 1_000).toFixed(0)}k`;
      if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
      return `${Math.round(v)}`;
    };

    const gridLines = [yMin, (yMin + yMax) / 2, yMax].map((gv) => ({
      y: yAt(gv),
      label: fmtAxis(gv),
    }));

    return { W, H, padL, padR, padB, stepPath, areaPath, coords, gridLines };
  });

  // Monthly Flow Bar SVG geometry (Flow accounts)
  const flowChartGeom = $derived.by(() => {
    const bars = metrics.monthlyBars;
    if (bars.length === 0) return null;
    const W = 680;
    const H = 96;
    const padL = 48;
    const padR = 16;
    const padT = 16;
    const padB = 20;
    const maxV = Math.max(...bars.map((b) => b.value), metrics.monthlyAvg, 1) * 1.15;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / bars.length;
    const barW = Math.min(54, Math.max(16, slotW * 0.56));
    const yAt = (v: number) => padT + (1 - v / maxV) * plotH;

    const fmtAxis = (v: number) => {
      if (v >= 10_000) return `${(v / 1_000).toFixed(0)}k`;
      if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
      return `${Math.round(v)}`;
    };

    const rects = bars.map((b, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const y = yAt(b.value);
      const h = Math.max(2, H - padB - y);
      return {
        ...b,
        x: cx - barW / 2,
        cx,
        y,
        w: barW,
        h,
        isRecent: idx >= bars.length - 3,
        isLatest: idx === bars.length - 1,
      };
    });

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      rects,
      avgY: yAt(metrics.monthlyAvg),
      avgLabel: fmtAxis(metrics.monthlyAvg),
      topLabel: fmtAxis(maxV),
    };
  });

  type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

  const pageTokens = $derived.by((): PageToken[] => {
    const total = ledger.registerTotalPages;
    const current = ledger.registerPage;
    if (total <= 1) return [];
    if (total <= 7) return Array.from({ length: total }, (_, i) => i);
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
</script>

<section class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface" data-testid="single-account-view">
  <!-- Account Identity & Lifecycle Header (Elevated Account Page Header Band) -->
  <header
    class="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-canvas/70 px-4 py-2.5"
  >
    <div class="flex min-w-0 flex-col gap-0.5">
      <div class="flex flex-wrap items-center gap-1 font-mono text-[10.5px] text-ink-muted">
        <button
          type="button"
          onclick={() => void ledger.setFilter({ accountPrefix: null })}
          class="inline-flex items-center gap-0.5 rounded-[2px] px-1 py-0.5 font-sans text-[11px] font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink"
          title="Clear account filter and show all accounts"
        >
          <Icon name="chevron-left" size={11} />
          <span>Accounts</span>
        </button>
        {#each breadcrumbSegments as seg, idx (idx)}
          {@const ancestorPath = segments.slice(0, idx + 1).join(':')}
          <span class="opacity-45">/</span>
          <button
            type="button"
            onclick={() => void ledger.openAccountView(ancestorPath)}
            class="rounded-[2px] px-0.5 hover:bg-surface-hover hover:text-ink"
          >
            {seg}
          </button>
        {/each}
      </div>

      <div class="flex flex-wrap items-center gap-2">
        {#if selfAccountInfo?.ownerEmoji}
          <span
            class="text-[16px] leading-none select-none"
            title="{selfAccountInfo.owner} · {accountName}"
          >
            {selfAccountInfo.ownerEmoji}
          </span>
        {/if}
        <h1 class="truncate text-[16px] font-bold tracking-tight text-ink" title={accountName}>
          {leafSegment}
        </h1>
        <span
          class="num rounded-[2px] border px-1.5 py-0.2 text-[9.5px] font-bold uppercase tracking-wider {isFlow
            ? 'border-warning/35 bg-warning-soft text-warning'
            : 'border-accent/35 bg-accent-soft text-accent'}"
        >
          {rootType} · {isFlow ? 'FLOW' : 'STOCK'}
        </span>
        {#if accountNode?.openDate}
          <span
            class="num rounded-[2px] border border-border bg-surface-subtle/60 px-1.5 py-0.2 text-[9.5px] text-ink-secondary"
          >
            open {accountNode.openDate}
          </span>
        {/if}
        {#if accountNode?.isClosed}
          <span
            class="num rounded-[2px] border border-negative/35 bg-negative-soft px-1.5 py-0.2 text-[9.5px] font-semibold uppercase text-negative"
          >
            closed {accountNode.closeDate ?? ''}
          </span>
        {/if}
        {#if accountNode && accountNode.allowedCurrencies.length > 0}
          <span
            class="num rounded-[2px] border border-border bg-surface-subtle/60 px-1.5 py-0.2 text-[9.5px] text-ink-secondary"
          >
            {accountNode.allowedCurrencies.join(' · ')}
          </span>
        {/if}
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-1.5">
      <!-- Time Window Preset -->
      <div
        class="inline-flex overflow-hidden rounded-[3px] border border-border bg-surface text-[10.5px]"
        role="group"
        aria-label="Account time range"
      >
        {#each [{ key: '30d', label: '30D' }, { key: '90d', label: '90D' }, { key: 'ytd', label: 'YTD' }, { key: 'all', label: 'ALL' }] as opt (opt.key)}
          <button
            type="button"
            onclick={() => selectRangePreset(opt.key as '30d' | '90d' | 'ytd' | 'all')}
            aria-pressed={activeRangePreset === opt.key}
            class="num border-r border-border px-2 py-1 last:border-r-0 transition-colors {activeRangePreset ===
            opt.key
              ? 'bg-ink font-semibold text-surface'
              : 'text-ink-muted hover:bg-surface-hover hover:text-ink'}"
          >
            {opt.label}
          </button>
        {/each}
      </div>

      <button
        type="button"
        onclick={() => (showRawSign = !showRawSign)}
        class="rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary hover:border-border-strong hover:text-ink"
        title="Toggle Display Sign vs Raw Double-Entry Sign"
      >
        {showRawSign ? 'Raw ±' : 'Display ±'}
      </button>

      {#if !isFlow && !accountNode?.isVirtual}
        <button
          type="button"
          disabled={ledger.isMutationsLocked}
          onclick={() => ledger.openNewBalanceAssertion(accountName)}
          class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:border-border-strong disabled:opacity-40"
          title="Add End-of-Day Balance Assertion for {accountName}"
        >
          <Icon name="scale" size={12} />
          <span>Assert EOD</span>
        </button>
      {/if}

      <button
        type="button"
        disabled={ledger.isMutationsLocked}
        onclick={() => ledger.openNewTransaction(ledger.getSelectedRowDate(), accountName)}
        class="inline-flex items-center gap-1 rounded-[3px] bg-ink px-2.5 py-1 text-[11px] font-semibold text-surface hover:opacity-90 disabled:opacity-40"
        title="Record new entry for {accountName}"
      >
        <Icon name="plus" size={12} />
        <span>{isFlow ? 'Record Flow' : 'Record Entry'}</span>
      </button>
    </div>
  </header>

  <!-- 3-Column Hairline Telemetry Strip (Stock vs Flow adaptive) -->
  <div
    class="grid grid-cols-1 divide-y divide-border border-b border-border bg-canvas/40 md:grid-cols-3 md:divide-x md:divide-y-0"
  >
    {#if isFlow}
      <!-- FLOW KPI 1: Period Spend / Income -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>
            {rootType === 'expenses' ? 'Period Spend' : 'Period Income'}
            ({activeRangePreset.toUpperCase()})
          </span>
          <span class="num uppercase">Exact Native</span>
        </div>
        {#if periodFinalDisplay.length === 0}
          <div class="num mt-1 text-[20px] font-bold text-ink-muted">0.00</div>
        {:else if periodFinalDisplay.length === 1}
          {@const hero = splitHeroNumber(
            periodFinalDisplay[0]!.amount,
            periodFinalDisplay[0]!.currency,
          )}
          <div class="num mt-1 flex items-baseline">
            {#if hero.sign}<span class="mr-0.5 text-[16px] font-bold">{hero.sign}</span>{/if}
            <span class="text-[22px] font-bold tracking-tight text-ink">{hero.intPart}</span>
            {#if hero.fracPart}
              <span class="text-[13px] font-semibold text-ink-secondary">{hero.fracPart}</span>
            {/if}
            <span class="ml-1.5 text-[10.5px] font-bold uppercase text-ink-muted">
              {periodFinalDisplay[0]!.currency}
            </span>
          </div>
        {:else}
          <div class="mt-1 space-y-0.5">
            {#each periodFinalDisplay.slice(0, 3) as bal (bal.currency)}
              <div class="num flex items-baseline justify-between text-[13px] font-bold text-ink">
                <span
                  >{formatAmountDisplay(bal.amount, {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}</span
                >
                <span class="text-[10px] text-ink-muted">{bal.currency}</span>
              </div>
            {/each}
          </div>
        {/if}
        {#if currentBalances.length > 0}
          <div class="num mt-1 truncate text-[10px] text-ink-muted">
            Lifetime: {formatCompactList(currentBalances)}
          </div>
        {/if}
      </div>

      <!-- FLOW KPI 2: Cadence & Offsets -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>Cadence &amp; Offsets</span>
          <span class="num">{metrics.postingCount} postings</span>
        </div>
        <div class="num mt-1.5 space-y-0.5 text-[11px]">
          <div class="flex items-baseline justify-between">
            <span class="font-sans text-ink-muted">Monthly avg</span>
            <span class="font-semibold text-ink">
              {metrics.monthlyAvgFormatted}
              {#if metrics.primaryCurrency}
                <span class="text-[9.5px] text-ink-muted">{metrics.primaryCurrency}</span>
              {/if}
            </span>
          </div>
          <div class="flex items-baseline justify-between">
            <span class="font-sans text-ink-muted">Entries loaded</span>
            <span class="font-semibold text-ink"
              >{metrics.txCount} / {ledger.registerTotalCount}</span
            >
          </div>
          {#if metrics.refundByCurrency.length > 0}
            <div class="flex items-baseline justify-between">
              <span class="font-sans text-ink-muted">Offsets / refunds</span>
              <span class="font-semibold text-positive"
                >{formatCompactList(metrics.refundByCurrency)}</span
              >
            </div>
          {/if}
        </div>
      </div>

      <!-- FLOW KPI 3: Top Payees -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>Top Payees</span>
          <span class="num">Share</span>
        </div>
        {#if metrics.topPayees.length === 0}
          <div class="mt-2 text-[11px] text-ink-muted">No payee breakdown in current window</div>
        {:else}
          <div class="mt-1.5 space-y-1">
            {#each metrics.topPayees as item (item.payee)}
              <div
                class="grid grid-cols-[96px_minmax(0,1fr)_32px] items-center gap-2 text-[10.5px]"
              >
                <button
                  type="button"
                  onclick={() => {
                    if (item.payee !== '(Unattributed)') {
                      void ledger.setFilter({ payee: item.payee });
                    }
                  }}
                  class="truncate text-left text-ink-secondary hover:text-accent"
                  title="{item.payee}: {item.amount} {item.currency} ({item.count}×)"
                >
                  {item.payee === '(Unattributed)' ? item.payee : `@${item.payee}`}
                </button>
                <div class="h-[5px] overflow-hidden rounded-[1px] bg-ink/10">
                  <div class="h-full rounded-[1px] bg-ink" style="width: {item.sharePct}%;"></div>
                </div>
                <span class="num text-right text-ink-muted">{item.sharePct}%</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {:else}
      <!-- STOCK KPI 1: Current Exact Native Balance -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>Current Balance (Exact Native)</span>
          <span class="num">as of {ledger.effectiveAsOfDate}</span>
        </div>
        {#if currentBalances.length === 0}
          <div class="num mt-1 text-[20px] font-bold text-ink-muted">0.00</div>
        {:else if currentBalances.length === 1}
          {@const hero = splitHeroNumber(currentBalances[0]!.amount, currentBalances[0]!.currency)}
          <div class="num mt-1 flex items-baseline">
            {#if hero.sign}<span class="mr-0.5 text-[16px] font-bold">{hero.sign}</span>{/if}
            <span class="text-[22px] font-bold tracking-tight text-ink">{hero.intPart}</span>
            {#if hero.fracPart}
              <span class="text-[13px] font-semibold text-ink-secondary">{hero.fracPart}</span>
            {/if}
            <span class="ml-1.5 text-[10.5px] font-bold uppercase text-ink-muted">
              {currentBalances[0]!.currency}
            </span>
          </div>
        {:else}
          <div class="mt-1 space-y-0.5">
            {#each currentBalances.slice(0, 3) as bal (bal.currency)}
              <div class="num flex items-baseline justify-between text-[13px] font-bold text-ink">
                <span
                  >{formatAmountDisplay(bal.amount, {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}</span
                >
                <span class="text-[10px] text-ink-muted">{bal.currency}</span>
              </div>
            {/each}
          </div>
        {/if}
        <div class="num mt-1 truncate text-[10px] text-ink-muted">
          {#if accountNode && accountNode.children.length > 0}
            Rollup across {accountNode.children.length} sub-accounts
          {:else}
            {showRawSign ? 'Raw ledger sign' : 'Display sign'} · Zero rounding
          {/if}
        </div>
      </div>

      <!-- STOCK KPI 2: Period Activity -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>Period Activity ({activeRangePreset.toUpperCase()})</span>
          <span class="num">{ledger.registerTotalCount} rows</span>
        </div>
        <div class="num mt-1.5 space-y-0.5 text-[11px]">
          <div class="flex items-baseline justify-between gap-2">
            <span class="font-sans text-ink-muted">Inflow</span>
            <span class="truncate font-semibold text-positive">
              {metrics.inflowByCurrency.length > 0
                ? formatCompactList(metrics.inflowByCurrency, true)
                : '0.00'}
            </span>
          </div>
          <div class="flex items-baseline justify-between gap-2">
            <span class="font-sans text-ink-muted">Outflow</span>
            <span class="truncate font-semibold text-negative">
              {metrics.outflowByCurrency.length > 0
                ? formatCompactList(metrics.outflowByCurrency)
                : '0.00'}
            </span>
          </div>
          <div class="flex items-baseline justify-between gap-2 border-t border-border pt-0.5">
            <span class="font-sans text-ink-secondary">Net Δ</span>
            <span class="truncate font-bold text-ink">
              {formatCompactList(periodFinalDisplay, true)}
            </span>
          </div>
        </div>
      </div>

      <!-- STOCK KPI 3: Latest EOD Reconciliation -->
      <div class="min-w-0 px-4 py-2.5">
        <div class="flex items-center justify-between text-[10px] font-medium text-ink-muted">
          <span>EOD Reconciliation</span>
          <span class="num">{accountNode?.latestAssertion?.date ?? '—'}</span>
        </div>
        {#if accountNode?.latestAssertion}
          {@const a = accountNode.latestAssertion}
          <div
            class="num mt-1.5 text-[13px] font-bold {a.passed ? 'text-positive' : 'text-negative'}"
          >
            {#if a.passed}
              Δ 0.00 PASS
            {:else}
              Δ {formatAmountDisplay(a.difference, { showPlus: true })} {a.currency} MISMATCH
            {/if}
          </div>
          <div class="num mt-0.5 truncate text-[10px] text-ink-muted">
            Expected {formatAmountDisplay(a.expected, {
              minDecimals: defaultDisplayDecimals(a.currency),
            })}
            {a.currency}
            {#if !a.passed}
              · Actual {formatAmountDisplay(a.actual, {
                minDecimals: defaultDisplayDecimals(a.currency),
              })}
            {/if}
          </div>
        {:else}
          <div class="mt-1.5 text-[11.5px] text-ink-muted">No EOD assertion recorded</div>
          {#if !accountNode?.isVirtual && !ledger.isMutationsLocked}
            <button
              type="button"
              onclick={() => ledger.openNewBalanceAssertion(accountName)}
              class="mt-1 text-[10.5px] font-medium text-accent hover:underline"
            >
              + Record assertion
            </button>
          {/if}
        {/if}
      </div>
    {/if}
  </div>

  <!-- Sub-Accounts Drilldown Strip (when viewing a parent account) -->
  {#if accountNode && accountNode.children.length > 0}
    <div
      class="flex items-center gap-1.5 overflow-x-auto border-b border-border bg-surface-subtle/20 px-4 py-1.5"
    >
      <span class="num shrink-0 text-[9.5px] font-semibold uppercase tracking-wider text-ink-muted">
        Children
      </span>
      {#each accountNode.children as child (child.name)}
        {@const childBals = showRawSign ? child.rollupBalances : child.displayRollupBalances}
        <button
          type="button"
          onclick={() => void ledger.openAccountView(child.name)}
          class="inline-flex shrink-0 items-center gap-1.5 rounded-[3px] border border-border bg-surface px-2 py-0.5 text-[11px] hover:border-border-strong"
          title={child.name}
        >
          <span class="font-semibold text-ink">{child.segment}</span>
          <span class="num text-[10.5px] text-ink-secondary">
            {childBals.length > 0 ? formatCompactList(childBals) : '0'}
          </span>
        </button>
      {/each}
    </div>
  {/if}

  <!-- Minimalist SVG Chart Band (Step-Balance for Stock | Monthly Cadence Bars for Flow) -->
  {#if showChart && ((isFlow && flowChartGeom) || (!isFlow && stepChartGeom))}
    <div class="border-b border-border bg-surface px-4 py-2">
      <div class="mb-1 flex items-center justify-between text-[10.5px] text-ink-muted">
        <span class="font-semibold text-ink">
          {#if isFlow}
            Monthly {rootType === 'expenses' ? 'Spend' : 'Income'} Cadence · {metrics.primaryCurrency}
          {:else}
            Running Balance Trajectory · {metrics.primaryCurrency}
          {/if}
        </span>
        <div class="flex items-center gap-3 font-mono text-[10px]">
          {#if isFlow}
            <span class="text-warning"
              >— — Avg {metrics.monthlyAvgFormatted} {metrics.primaryCurrency}/mo</span
            >
          {:else}
            <span class="inline-flex items-center gap-1"
              ><span class="h-1.5 w-1.5 rounded-full bg-ink"></span>EOD</span
            >
            <span class="inline-flex items-center gap-1"
              ><span class="h-1.5 w-1.5 rounded-full bg-positive"></span>Pass</span
            >
            <span class="inline-flex items-center gap-1"
              ><span class="h-1.5 w-1.5 rounded-full bg-negative"></span>Mismatch</span
            >
          {/if}
          <button
            type="button"
            onclick={() => (showChart = false)}
            class="rounded-[2px] px-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
            title="Hide chart"
          >
            Hide
          </button>
        </div>
      </div>

      {#if isFlow && flowChartGeom}
        <svg
          viewBox="0 0 {flowChartGeom.W} {flowChartGeom.H}"
          class="h-[96px] w-full"
          role="img"
          aria-label="Monthly flow bar chart"
        >
          <line
            x1={flowChartGeom.padL}
            y1={flowChartGeom.padT}
            x2={flowChartGeom.W - flowChartGeom.padR}
            y2={flowChartGeom.padT}
            stroke="var(--border-default)"
            stroke-width="1"
            stroke-dasharray="2 2"
          />
          <line
            x1={flowChartGeom.padL}
            y1={flowChartGeom.avgY}
            x2={flowChartGeom.W - flowChartGeom.padR}
            y2={flowChartGeom.avgY}
            stroke="var(--semantic-warning)"
            stroke-width="1"
            stroke-dasharray="4 3"
            opacity="0.75"
          />
          <line
            x1={flowChartGeom.padL}
            y1={flowChartGeom.H - flowChartGeom.padB}
            x2={flowChartGeom.W - flowChartGeom.padR}
            y2={flowChartGeom.H - flowChartGeom.padB}
            stroke="var(--border-default)"
            stroke-width="1"
          />
          <text
            x={flowChartGeom.padL - 6}
            y={flowChartGeom.padT + 3}
            text-anchor="end"
            fill="var(--text-muted)"
            class="num"
            font-size="9"
          >
            {flowChartGeom.topLabel}
          </text>
          <text
            x={flowChartGeom.padL - 6}
            y={flowChartGeom.avgY + 3}
            text-anchor="end"
            fill="var(--semantic-warning)"
            class="num"
            font-size="9"
          >
            {flowChartGeom.avgLabel}
          </text>
          <text
            x={flowChartGeom.padL - 6}
            y={flowChartGeom.H - flowChartGeom.padB + 3}
            text-anchor="end"
            fill="var(--text-muted)"
            class="num"
            font-size="9"
          >
            0
          </text>

          {#each flowChartGeom.rects as bar (bar.month)}
            <rect
              x={bar.x}
              y={bar.y}
              width={bar.w}
              height={bar.h}
              rx="1.5"
              fill="var(--text-primary)"
              opacity={bar.isLatest ? 0.92 : bar.isRecent ? 0.65 : 0.25}
            >
              <title>{bar.month}: {bar.formatted} {metrics.primaryCurrency}</title>
            </rect>
            <text
              x={bar.cx}
              y={Math.max(10, bar.y - 3)}
              text-anchor="middle"
              fill="var(--text-secondary)"
              class="num"
              font-size="8.5"
            >
              {bar.formatted}
            </text>
            <text
              x={bar.cx}
              y={flowChartGeom.H - 5}
              text-anchor="middle"
              fill="var(--text-muted)"
              class="num"
              font-size="9"
            >
              {bar.month}
            </text>
          {/each}
        </svg>
      {:else if !isFlow && stepChartGeom}
        <svg
          viewBox="0 0 {stepChartGeom.W} {stepChartGeom.H}"
          class="h-[96px] w-full"
          role="img"
          aria-label="Account step balance chart"
        >
          {#each stepChartGeom.gridLines as gl (gl.y)}
            <line
              x1={stepChartGeom.padL}
              y1={gl.y}
              x2={stepChartGeom.W - stepChartGeom.padR}
              y2={gl.y}
              stroke="var(--border-default)"
              stroke-width="1"
              stroke-dasharray="2 2"
            />
            <text
              x={stepChartGeom.padL - 6}
              y={gl.y + 3}
              text-anchor="end"
              fill="var(--text-muted)"
              class="num"
              font-size="9"
            >
              {gl.label}
            </text>
          {/each}

          <path d={stepChartGeom.areaPath} fill="var(--text-primary)" fill-opacity="0.045" />
          <path
            d={stepChartGeom.stepPath}
            fill="none"
            stroke="var(--text-primary)"
            stroke-width="1.5"
          />

          {#each stepChartGeom.coords as pt (pt.date)}
            <circle
              cx={pt.x}
              cy={pt.y}
              r={pt.assertion ? 3.5 : 2}
              fill={pt.assertion === 'pass'
                ? 'var(--semantic-positive)'
                : pt.assertion === 'fail'
                  ? 'var(--semantic-negative)'
                  : 'var(--text-primary)'}
              stroke={pt.assertion ? 'var(--bg-surface)' : 'none'}
              stroke-width="1.5"
            >
              <title>{pt.date}: {pt.formatted} {metrics.primaryCurrency}</title>
            </circle>
            {#if pt.showLabel}
              <text
                x={pt.x}
                y={stepChartGeom.H - 5}
                text-anchor="middle"
                fill="var(--text-muted)"
                class="num"
                font-size="8.5"
              >
                {pt.date.slice(5)}
              </text>
            {/if}
          {/each}
        </svg>
      {/if}
    </div>
  {/if}

  <!-- Statement Toolbar -->
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-1.5 text-[11px] text-ink-muted"
  >
    <div class="flex items-center gap-3">
      <span class="num font-semibold text-ink">
        {ledger.registerTotalCount}
        {ledger.registerTotalCount === 1 ? 'entry' : 'entries'}
      </span>
      <span class="hidden sm:inline">
        {exactOpeningAllowed
          ? isFlow
            ? flowCumMode === 'period'
              ? 'Period cumulative from 0 · Click M:N or split rows to inspect pool'
              : 'All-time cumulative · Exact native'
            : 'Exact running balance · Click split/M:N rows to inspect full journal'
          : 'Filtered activity cumulative (from 0)'}
      </span>
      {#if !showChart && ((isFlow && flowChartGeom) || (!isFlow && stepChartGeom))}
        <button
          type="button"
          onclick={() => (showChart = true)}
          class="rounded-[2px] border border-border bg-surface px-1.5 py-0.5 text-[10px] text-ink-secondary hover:text-ink"
        >
          Show chart
        </button>
      {/if}
    </div>

    <div class="flex items-center gap-2.5">
      {#if isFlow && exactOpeningAllowed}
        <div
          class="inline-flex overflow-hidden rounded-[3px] border border-border bg-surface text-[10.5px]"
          role="group"
          aria-label="Cumulative column mode"
        >
          <button
            type="button"
            onclick={() => (flowCumMode = 'period')}
            class="border-r border-border px-2 py-0.5 {flowCumMode === 'period'
              ? 'bg-ink font-semibold text-surface'
              : 'text-ink-muted hover:text-ink'}"
          >
            Period Cumul
          </button>
          <button
            type="button"
            onclick={() => (flowCumMode = 'all')}
            class="px-2 py-0.5 {flowCumMode === 'all'
              ? 'bg-ink font-semibold text-surface'
              : 'text-ink-muted hover:text-ink'}"
          >
            All-Time
          </button>
        </div>
      {/if}

      <button
        type="button"
        onclick={() => void ledger.toggleSortDirection()}
        class="inline-flex items-center gap-1 rounded-[3px] border border-border bg-surface px-2 py-0.5 text-[10.5px] text-ink-secondary hover:border-border-strong hover:text-ink"
        title="Toggle chronological sort order"
      >
        <Icon name={ledger.sortDirection === 'desc' ? 'sort-desc' : 'sort-asc'} size={11.5} />
        <span>{ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest'}</span>
      </button>

      <label class="inline-flex cursor-pointer select-none items-center gap-1 text-[10.5px]">
        <input
          type="checkbox"
          bind:checked={showAutoTrading}
          class="h-3 w-3 rounded-[2px] accent-exchange"
        />
        <span>Auto trading</span>
      </label>

      <div
        class="inline-flex overflow-hidden rounded-[3px] border border-border bg-surface text-[10.5px]"
        role="group"
        aria-label="Account view mode"
      >
        <button
          type="button"
          onclick={() => ledger.setAccountViewMode('statement')}
          aria-pressed={ledger.accountViewMode === 'statement'}
          class="border-r border-border px-2 py-0.5 {ledger.accountViewMode === 'statement'
            ? 'bg-ink font-semibold text-surface'
            : 'text-ink-muted hover:text-ink'}"
        >
          Statement
        </button>
        <button
          type="button"
          onclick={() => void ledger.drillToTransactions({ accountPrefix: accountName })}
          aria-pressed={ledger.accountViewMode === 'cards'}
          class="px-2 py-0.5 {ledger.accountViewMode === 'cards'
            ? 'bg-ink font-semibold text-surface'
            : 'text-ink-muted hover:text-ink'}"
        >
          Day Cards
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
        <div class="text-[13px] font-medium text-ink">No matching entries for {leafSegment}</div>
        <p class="max-w-xs text-[11.5px] text-ink-muted">
          Widen the time window (ALL) or record a new transaction.
        </p>
      </div>
    {:else}
      <table
        class="w-full min-w-[760px] table-fixed border-collapse"
        role="grid"
        aria-label="Account Statement"
      >
        <thead
          class="sticky top-0 z-10 border-b border-border bg-surface text-left font-mono text-[9.5px] font-semibold uppercase tracking-wider text-ink-muted"
        >
          <tr>
            <th class="w-[106px] whitespace-nowrap py-2 pl-4 pr-2">Date</th>
            {#if isFlow}
              <th class="px-2.5 py-2">Payee &amp; Detail</th>
              <th class="w-[56px] whitespace-nowrap px-1.5 py-2 text-center">Split</th>
              <th class="w-[172px] whitespace-nowrap px-2.5 py-2">
                {rootType === 'expenses' ? 'Paid From' : 'Deposited To'}
              </th>
            {:else}
              <th class="px-2.5 py-2">Counterparty &amp; Memo</th>
              <th class="w-[144px] px-2.5 py-2">Meta</th>
            {/if}
            <th class="w-[120px] whitespace-nowrap px-2.5 py-2 text-right">
              {isFlow ? (rootType === 'expenses' ? 'Expense' : 'Income') : 'Delta'}
            </th>
            <th class="w-[136px] whitespace-nowrap px-2.5 py-2 text-right" title="Running balance">
              {includeOpeningInRunning
                ? isFlow
                  ? 'All-Time Cumul'
                  : 'Running Bal'
                : isFlow
                  ? 'Period Cumul'
                  : 'Filtered Cumul'}
            </th>
            <th class="w-[64px] py-2 pl-1 pr-3" aria-label="Row actions"></th>
          </tr>
        </thead>

        <tbody class="divide-y divide-border/70 text-[12px]">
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
                onmousedown={() => (ledger.selectedRowIndex = item.rowIndex)}
                class="group transition-colors {bal.passed
                  ? 'bg-positive-soft/35 hover:bg-positive-soft/55'
                  : 'bg-negative-soft/50 hover:bg-negative-soft/70'} {isSelected
                  ? 'shadow-[inset_2.5px_0_0_0_var(--accent-primary)]'
                  : ''}"
              >
                <td class="num whitespace-nowrap py-2 pl-4 pr-2.5 text-[11px] text-ink-secondary"
                  >{bal.date}</td
                >
                <td class="px-2.5 py-2">
                  <div class="flex min-w-0 items-center gap-2">
                    <span
                      class="num shrink-0 rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wider {bal.passed
                        ? 'bg-positive-soft text-positive'
                        : 'bg-negative-soft text-negative'}"
                    >
                      {bal.passed ? 'EOD PASS' : 'MISMATCH'}
                    </span>
                    <span class="truncate text-[11.5px] font-medium text-ink">
                      EOD Balance Assertion · {bal.account === accountName
                        ? 'Verified'
                        : bal.account}
                    </span>
                  </div>
                </td>
                {#if isFlow}
                  <td class="px-2 py-2 text-center font-mono text-[10px] text-ink-muted">—</td>
                {/if}
                <td class="num truncate px-2.5 py-2 text-[10.5px] text-ink-secondary">
                  Exp {formatAmountDisplay(formatExactDecimal(expectedSigned), {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}
                </td>
                <td
                  class="num whitespace-nowrap px-2.5 py-2 text-right text-[11.5px] font-bold {bal.passed
                    ? 'text-positive'
                    : 'text-negative'}"
                >
                  {bal.passed
                    ? 'Δ 0.00'
                    : `Δ ${formatAmountDisplay(bal.difference, { showPlus: true })}`}
                </td>
                <td
                  class="num whitespace-nowrap px-2.5 py-2 text-right text-[12px] font-bold text-ink"
                >
                  {formatAmountDisplay(formatExactDecimal(actualSigned), {
                    minDecimals: defaultDisplayDecimals(bal.currency),
                  })}
                  <span class="ml-0.5 text-[9.5px] font-semibold text-ink-muted"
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
                      title="Delete balance assertion"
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
                onmousedown={() => (ledger.selectedRowIndex = item.rowIndex)}
                onclick={() => {
                  if (isExpandable) toggleExpanded(tx.id);
                }}
                ondblclick={() => ledger.openEditTransaction(tx)}
                class="group cursor-pointer transition-colors {isSelected || isExpanded
                  ? 'bg-accent-soft/35 shadow-[inset_2.5px_0_0_0_var(--accent-primary)]'
                  : 'hover:bg-surface-subtle/50'}"
              >
                <!-- Date (guaranteed single-line) -->
                <td
                  class="num whitespace-nowrap py-2 pl-4 pr-2.5 align-top text-[11px] text-ink-secondary"
                >
                  <div class="flex items-center gap-1.5">
                    <span>{tx.date}</span>
                    {#if tx.status === 'pending'}
                      <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" title="Pending"
                      ></span>
                    {/if}
                  </div>
                </td>

                {#if isFlow}
                  {@const flowCounterparties = getFlowCounterpartyAccounts(analyzed)}
                  <!-- FLOW COL 2: Self Postings Payee & Detail (never repeats current leaf account name!) -->
                  <td class="px-2.5 py-2 align-top">
                    {#if analyzed.selfPostings.length > 1}
                      <div class="space-y-0.5">
                        {#each analyzed.selfPostings as sp, sIdx (sIdx)}
                          {@const disp = applyAccountSign(sp.exactAmount, rootType, showRawSign)}
                          {@const primaryLabel = formatSelfPostingPrimary(sp.posting, tx.memo)}
                          <div class="flex items-baseline justify-between gap-2 text-[11.5px]">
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
                              <span class="num text-ink-muted/45">—</span>
                            {/if}
                            <span class="num shrink-0 text-[10.5px] text-ink-secondary">
                              {formatAmountDisplay(formatExactDecimal(disp), {
                                minDecimals: defaultDisplayDecimals(sp.posting.currency),
                              })}
                            </span>
                          </div>
                        {/each}
                      </div>
                      {#if tx.tags.length > 0 || tx.project}
                        <div
                          class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-muted"
                        >
                          {#each tx.tags as tag (tag)}
                            <span
                              class="num rounded-[2px] border border-border bg-surface px-1 text-[9px] text-ink-secondary"
                              >#{tag}</span
                            >
                          {/each}
                          {#if tx.project}
                            <span
                              class="num border-l-2 border-accent pl-1 text-[9px] font-semibold text-ink"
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
                            <span class="truncate text-[11px] text-ink-secondary">· {tx.memo}</span>
                          {/if}
                        {:else}
                          <span class="num text-ink-muted/45">—</span>
                        {/if}
                        {#if isExpandable}
                          <span class="num shrink-0 text-[9.5px] text-accent"
                            >[{isExpanded ? '▴' : '▾'}]</span
                          >
                        {/if}
                      </div>
                      {@const txLinks = [...new Set(tx.postings.flatMap((p) => p.links ?? []))]}
                      {#if (sp?.posting.memo && sp.posting.payee) || exprHero?.exprText || tx.tags.length > 0 || tx.project || txLinks.length > 0}
                        <div
                          class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-muted"
                        >
                          {#if sp?.posting.memo && sp.posting.payee}
                            <span class="truncate">{sp.posting.memo}</span>
                          {/if}
                          {#if exprHero?.exprText}
                            <span class="num truncate">({exprHero.exprText})</span>
                          {/if}
                          {#each txLinks as link (link)}
                            {@const linkKind = classifyPostingLink(link)}
                            <button
                              type="button"
                              onclick={(e) => {
                                e.stopPropagation();
                                void ledger.filterByLink(link);
                              }}
                              title="Filter linked group: ^{link}"
                              class="num inline-flex items-center gap-0.5 rounded-[2px] border px-1 text-[9px] font-semibold {linkKind ===
                              'rf'
                                ? 'border-exchange/35 bg-exchange-soft text-exchange hover:border-exchange'
                                : linkKind === 'rep'
                                  ? 'border-positive/35 bg-positive-soft text-positive hover:border-positive'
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
                              {formatPostingLinkLabel(link)}
                            </button>
                          {/each}
                          {#each tx.tags as tag (tag)}
                            <span
                              class="num rounded-[2px] border border-border bg-surface px-1 text-[9px] text-ink-secondary"
                              >#{tag}</span
                            >
                          {/each}
                          {#if tx.project}
                            <span
                              class="num border-l-2 border-accent pl-1 text-[9px] font-semibold text-ink"
                              >{tx.project}</span
                            >
                          {/if}
                        </div>
                      {/if}
                    {/if}
                  </td>

                  <!-- FLOW COL 3: Dedicated Topology Column (M→N / FX / Split) to the left of Paid From -->
                  <td class="whitespace-nowrap px-2 py-2 align-top text-center">
                    {#if analyzed.topology === 'pool-m-n'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-[9.5px] font-bold text-exchange"
                        data-testid="mn-pool-badge"
                        title="M:N balanced pool ({analyzed.sources.length} sources → {analyzed
                          .allocations.length} allocations) · click row to inspect"
                      >
                        {analyzed.sources.length}→{analyzed.allocations.length}
                      </span>
                    {:else if analyzed.topology === 'fx-exchange'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-[9.5px] font-bold text-exchange"
                        title="Multi-currency exchange · click row to inspect"
                      >
                        FX
                      </span>
                    {:else if analyzed.topology === 'star-1-n' || analyzed.topology === 'multi-self-1-other'}
                      <span
                        class="num inline-flex items-center rounded-[2px] border border-border bg-surface-subtle px-1.5 py-0.2 text-[9.5px] font-semibold text-ink-secondary"
                        title="Split transaction ({analyzed.sources.length} → {analyzed.allocations
                          .length}) · click row to inspect"
                      >
                        {analyzed.sources.length}→{analyzed.allocations.length}
                      </span>
                    {:else}
                      <span class="num text-[10px] text-ink-muted/40">—</span>
                    {/if}
                  </td>

                  <!-- FLOW COL 4: Uniform Paid From / Deposited To (Owner Emoji + Account Name, 1 account per line) -->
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
                          class="flex max-w-full items-center gap-1.5 text-left text-[11px] text-ink-secondary hover:text-accent"
                          title="Open {accPath}"
                        >
                          {#if accInfo.ownerEmoji}
                            <span
                              class="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[12px] leading-none"
                            >
                              {accInfo.ownerEmoji}
                            </span>
                          {:else if accInfo.ownerFallback}
                            <span
                              class="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[2px] bg-surface-subtle font-mono text-[8.5px] font-bold text-ink-secondary"
                            >
                              {accInfo.ownerFallback}
                            </span>
                          {/if}
                          <span class="truncate">{accInfo.shortName}</span>
                        </button>
                      {/each}
                    </div>
                  </td>
                {:else}
                  <!-- STOCK COL 2: Counterparty & Memo (strict topology honesty!) -->
                  <td class="px-2.5 py-2 align-top">
                    {#if analyzed.topology === 'pool-m-n'}
                      <div class="flex min-w-0 items-center gap-1.5">
                        <span
                          class="num shrink-0 rounded-[2px] border border-exchange/40 bg-exchange-soft px-1.5 py-0.2 text-[9px] font-bold uppercase text-exchange"
                          data-testid="mn-pool-badge"
                        >
                          {analyzed.sources.length}→{analyzed.allocations.length} POOL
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
                        <span class="num shrink-0 text-[9.5px] text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-[10px] text-ink-muted">
                        Shared pool · {analyzed.coSideCount} co-leg · {analyzed.oppositeCount} opposite
                        legs
                      </div>
                    {:else if analyzed.topology === 'fx-exchange'}
                      <div class="flex min-w-0 items-center gap-1.5">
                        <span
                          class="num shrink-0 rounded-[2px] border border-exchange/40 bg-exchange-soft px-1 py-0.2 text-[9px] font-bold text-exchange"
                        >
                          FX
                        </span>
                        <span class="truncate font-medium text-ink">
                          {tx.memo || 'Currency Exchange'}
                        </span>
                        <span class="num shrink-0 text-[9.5px] text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-[10px] text-ink-muted">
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
                          <span class="shrink-0 text-[12px] leading-none"
                            >{firstInfo.ownerEmoji}</span
                          >
                        {/if}
                        <span class="truncate font-medium text-ink">
                          {tx.memo || firstInfo?.shortName || 'Split'}
                        </span>
                        <span
                          class="num shrink-0 rounded-[2px] border border-border bg-surface-subtle px-1 py-0.2 text-[9px] text-ink-secondary"
                        >
                          +{analyzed.otherPostings.length} legs
                        </span>
                        <span class="num shrink-0 text-[9.5px] text-accent"
                          >[{isExpanded ? '▴' : '▾'}]</span
                        >
                      </div>
                      <div class="mt-0.5 truncate text-[10px] text-ink-muted">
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
                          <span class="shrink-0 text-[12px] leading-none"
                            >{otherInfo.ownerEmoji}</span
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
                            title="Open {other.posting.account}"
                          >
                            {otherInfo.shortName}
                          </button>
                        {/if}
                        {#if tx.memo}
                          <span class="truncate text-[11px] text-ink-secondary">· {tx.memo}</span>
                        {/if}
                      </div>
                      {#if payee || other?.posting.memo}
                        <div class="mt-0.5 flex items-center gap-1.5 text-[10px] text-ink-muted">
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

                  <!-- STOCK COL 3: Tags & Project -->
                  <td class="px-2.5 py-2 align-top">
                    <div class="flex flex-wrap items-center gap-1">
                      {#each [...new Set(tx.postings.flatMap((p) => p.links ?? []))] as link (link)}
                        {@const linkKind = classifyPostingLink(link)}
                        <button
                          type="button"
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.filterByLink(link);
                          }}
                          title="Filter linked group: ^{link}"
                          class="num inline-flex items-center gap-0.5 rounded-[2px] border px-1 text-[9px] font-semibold {linkKind ===
                          'rf'
                            ? 'border-exchange/35 bg-exchange-soft text-exchange hover:border-exchange'
                            : linkKind === 'rep'
                              ? 'border-positive/35 bg-positive-soft text-positive hover:border-positive'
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
                          {formatPostingLinkLabel(link)}
                        </button>
                      {/each}
                      {#each tx.tags as tag (tag)}
                        <button
                          type="button"
                          onclick={(e) => {
                            e.stopPropagation();
                            void ledger.setFilter({ tag, tagScope: 'effective' });
                          }}
                          class="num rounded-[2px] border border-border bg-surface px-1 py-0.2 text-[9.5px] text-ink-secondary hover:border-border-strong hover:text-ink"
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
                          class="num max-w-full truncate border-l-2 border-accent pl-1 text-[9.5px] font-semibold text-ink hover:text-accent"
                        >
                          {tx.project}
                        </button>
                      {/if}
                    </div>
                  </td>
                {/if}

                <!-- Delta / Expense / Income (strictly THIS account's own leg(s), guaranteed single-line!) -->
                <td class="num whitespace-nowrap px-2.5 py-2 align-top text-right">
                  {#each analyzed.selfNetByCurrency as itemAmt (itemAmt.currency)}
                    {@const parsed = parseExactDecimal(itemAmt.amount) ?? ZERO_DECIMAL}
                    {@const signed = applyAccountSign(parsed, rootType, showRawSign)}
                    {@const formatted = formatAmountDisplay(formatExactDecimal(signed), {
                      showPlus: !isFlow,
                      minDecimals: defaultDisplayDecimals(itemAmt.currency),
                    })}
                    {@const neg = isNegativeWire(formatExactDecimal(signed))}
                    <div
                      class="whitespace-nowrap text-[12.5px] font-bold {isFlow
                        ? neg
                          ? 'text-positive'
                          : 'text-ink'
                        : neg
                          ? 'text-negative'
                          : 'text-positive'}"
                    >
                      {formatted}
                      <span class="ml-0.5 text-[9px] font-semibold text-ink-muted"
                        >{itemAmt.currency}</span
                      >
                    </div>
                  {/each}
                </td>

                <!-- Running Bal / Period Cumul (dedicated width, zero action-icon collision or currency wrap!) -->
                <td class="num whitespace-nowrap px-2.5 py-2 align-top text-right">
                  <div class="space-y-0.5">
                    {#each runningList as rb (rb.currency)}
                      <div class="whitespace-nowrap text-[12px] font-bold text-ink">
                        {formatAmountDisplay(rb.amount, {
                          minDecimals: defaultDisplayDecimals(rb.currency),
                        })}
                        <span class="ml-0.5 text-[9px] font-semibold text-ink-muted"
                          >{rb.currency}</span
                        >
                      </div>
                    {/each}
                  </div>
                </td>

                <!-- Dedicated Trailing Row Actions Column -->
                <td class="whitespace-nowrap py-2 pl-1 pr-3 align-top text-right">
                  <div
                    class="inline-flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 {isSelected
                      ? 'opacity-100'
                      : ''}"
                  >
                    <button
                      type="button"
                      disabled={ledger.isMutationsLocked}
                      onclick={(e) => {
                        e.stopPropagation();
                        ledger.openEditTransaction(tx);
                      }}
                      class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                      title="Edit transaction (Enter / E)"
                    >
                      <Icon name="edit" size={11.5} />
                    </button>
                    <button
                      type="button"
                      disabled={ledger.isMutationsLocked}
                      onclick={(e) => {
                        e.stopPropagation();
                        ledger.openDuplicateTransaction(tx);
                      }}
                      class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-40"
                      title="Duplicate (D)"
                    >
                      <Icon name="copy" size={11.5} />
                    </button>
                    <button
                      type="button"
                      disabled={ledger.isMutationsLocked}
                      onclick={(e) => {
                        e.stopPropagation();
                        ledger.openPostingActions(tx);
                      }}
                      class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-accent disabled:opacity-40"
                      title="Refund / Installment / Repeat (R)"
                    >
                      <Icon name="split" size={11.5} />
                    </button>
                    <button
                      type="button"
                      disabled={ledger.isMutationsLocked}
                      onclick={(e) => {
                        e.stopPropagation();
                        void ledger.removeTransaction(tx.id);
                      }}
                      class="rounded-[2px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-negative disabled:opacity-40"
                      title="Delete"
                    >
                      <Icon name="trash" size={11.5} />
                    </button>
                  </div>
                </td>
              </tr>

              <!-- Expanded Balanced Journal Pool Drawer (honest two-sided pool for M:N, splits, and FX!) -->
              {#if isExpandable && isExpanded}
                <tr class="bg-surface-subtle/50" data-testid="balanced-journal-drawer">
                  <td colspan={isFlow ? 7 : 6} class="p-0">
                    <div class="border-l-[2.5px] border-accent px-4 py-2.5">
                      <div
                        class="mb-2 flex items-center justify-between border-b border-dashed border-border-strong pb-1 font-mono text-[10px] text-ink-muted"
                      >
                        <span>
                          COMPLETE BALANCED JOURNAL · tx #{tx.id}
                          {#if analyzed.topology === 'pool-m-n'}
                            (Unattributed M:N Pool)
                          {:else if analyzed.topology === 'fx-exchange'}
                            (Multi-Currency Exchange)
                          {/if}
                        </span>
                        <span class="font-bold text-positive">
                          {analyzed.isBalancedSingleCurrency ? 'Σ = 0.00 ✓' : 'Balanced ✓'}
                        </span>
                      </div>

                      <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                        <!-- Sources (− Outflow) -->
                        <div class="rounded-[3px] border border-border bg-surface p-2">
                          <div
                            class="mb-1 flex items-center justify-between border-b border-border pb-1 font-mono text-[9.5px] font-semibold uppercase tracking-wider text-ink-muted"
                          >
                            <span>Sources (− Outflow)</span>
                            <span>{formatCompactList(analyzed.sourceTotalsByCurrency)}</span>
                          </div>
                          <div class="space-y-0.5">
                            {#each analyzed.sources as leg, lIdx (lIdx)}
                              {@const lInfo = parsePostingAccountDisplay(
                                leg.posting.account,
                                knownOwners,
                                ownerEmojis,
                              )}
                              <div
                                class="flex items-center justify-between gap-2 rounded-[2px] px-1.5 py-1 text-[11px] {leg.isSelf
                                  ? 'bg-accent-soft/60 shadow-[inset_2px_0_0_0_var(--accent-primary)]'
                                  : ''}"
                              >
                                <div class="flex min-w-0 items-center gap-1.5">
                                  {#if lInfo.ownerEmoji}
                                    <span class="shrink-0 text-[12px] leading-none"
                                      >{lInfo.ownerEmoji}</span
                                    >
                                  {/if}
                                  <button
                                    type="button"
                                    onclick={() => void ledger.openAccountView(leg.posting.account)}
                                    class="truncate text-left hover:text-accent {leg.isSelf
                                      ? 'font-bold text-ink'
                                      : 'text-ink-secondary'}"
                                    title={leg.posting.account}
                                  >
                                    {leg.posting.account}
                                  </button>
                                  {#if leg.isSelf}
                                    <span
                                      class="num shrink-0 rounded-[2px] border border-accent/45 px-1 text-[8.5px] font-bold text-accent"
                                    >
                                      THIS
                                    </span>
                                  {:else if analyzed.topology === 'pool-m-n' && analyzed.selfPostings.some((s) => s.exactAmount.mantissa < 0n)}
                                    <span
                                      class="num shrink-0 rounded-[2px] border border-border px-1 text-[8.5px] font-semibold text-ink-muted"
                                    >
                                      CO-PAYER
                                    </span>
                                  {/if}
                                  {#if leg.posting.payee}
                                    <span class="truncate text-[10px] text-ink-muted"
                                      >@{leg.posting.payee}</span
                                    >
                                  {/if}
                                </div>
                                <span class="num shrink-0 font-bold text-negative">
                                  {formatAmountDisplay(formatExactDecimal(leg.exactAmount), {
                                    minDecimals: defaultDisplayDecimals(leg.posting.currency),
                                  })}
                                  <span class="ml-0.5 text-[9px] text-ink-muted"
                                    >{leg.posting.currency}</span
                                  >
                                </span>
                              </div>
                            {/each}
                          </div>
                        </div>

                        <!-- Allocations (+ Inflow) -->
                        <div class="rounded-[3px] border border-border bg-surface p-2">
                          <div
                            class="mb-1 flex items-center justify-between border-b border-border pb-1 font-mono text-[9.5px] font-semibold uppercase tracking-wider text-ink-muted"
                          >
                            <span>Allocations (+ Inflow)</span>
                            <span
                              >{formatCompactList(analyzed.allocationTotalsByCurrency, true)}</span
                            >
                          </div>
                          <div class="space-y-0.5">
                            {#each analyzed.allocations as leg, lIdx (lIdx)}
                              {@const lInfo = parsePostingAccountDisplay(
                                leg.posting.account,
                                knownOwners,
                                ownerEmojis,
                              )}
                              <div
                                class="flex items-center justify-between gap-2 rounded-[2px] px-1.5 py-1 text-[11px] {leg.isSelf
                                  ? 'bg-accent-soft/60 shadow-[inset_2px_0_0_0_var(--accent-primary)]'
                                  : ''}"
                              >
                                <div class="flex min-w-0 items-center gap-1.5">
                                  {#if lInfo.ownerEmoji}
                                    <span class="shrink-0 text-[12px] leading-none"
                                      >{lInfo.ownerEmoji}</span
                                    >
                                  {/if}
                                  <button
                                    type="button"
                                    onclick={() => void ledger.openAccountView(leg.posting.account)}
                                    class="truncate text-left hover:text-accent {leg.isSelf
                                      ? 'font-bold text-ink'
                                      : 'text-ink-secondary'}"
                                    title={leg.posting.account}
                                  >
                                    {leg.posting.account}
                                  </button>
                                  {#if leg.isSelf}
                                    <span
                                      class="num shrink-0 rounded-[2px] border border-accent/45 px-1 text-[8.5px] font-bold text-accent"
                                    >
                                      THIS
                                    </span>
                                  {:else if analyzed.topology === 'pool-m-n' && analyzed.selfPostings.some((s) => s.exactAmount.mantissa > 0n)}
                                    <span
                                      class="num shrink-0 rounded-[2px] border border-border px-1 text-[8.5px] font-semibold text-ink-muted"
                                    >
                                      CO-LEG
                                    </span>
                                  {/if}
                                  {#if leg.posting.payee}
                                    <span class="truncate text-[10px] text-ink-muted"
                                      >@{leg.posting.payee}</span
                                    >
                                  {/if}
                                  {#if leg.posting.memo}
                                    <span class="truncate text-[10px] text-ink-muted"
                                      >· {leg.posting.memo}</span
                                    >
                                  {/if}
                                </div>
                                <span class="num shrink-0 font-bold text-positive">
                                  {formatAmountDisplay(formatExactDecimal(leg.exactAmount), {
                                    showPlus: true,
                                    minDecimals: defaultDisplayDecimals(leg.posting.currency),
                                  })}
                                  <span class="ml-0.5 text-[9px] text-ink-muted"
                                    >{leg.posting.currency}</span
                                  >
                                </span>
                              </div>
                            {/each}
                          </div>
                        </div>
                      </div>
                    </div>
                  </td>
                </tr>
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
    class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-subtle/50 px-4 py-1.5 text-[11px] text-ink-secondary"
  >
    <div class="num flex flex-wrap items-center gap-2">
      {#if !isFlow && exactOpeningAllowed}
        <span class="font-sans text-ink-muted">Opening</span>
        <strong class="text-ink">{formatCompactList(openingDisplay)}</strong>
        <span class="text-ink-muted">+</span>
        <span class="font-sans text-ink-muted">Period Δ</span>
        <strong class="text-ink">{formatCompactList(periodFinalDisplay, true)}</strong>
        <span class="text-ink-muted">=</span>
        <span class="font-sans text-ink-muted">Closing</span>
        <strong class="text-ink">{formatCompactList(currentBalances)}</strong>
      {:else}
        <span class="font-sans text-ink-muted">
          {isFlow ? 'Period Total:' : 'Filtered Net:'}
        </span>
        <strong class="text-ink">{formatCompactList(periodFinalDisplay)}</strong>
      {/if}
    </div>

    {#if ledger.registerTotalPages > 1}
      <nav class="flex items-center gap-1" aria-label="Account statement pages">
        <span class="num mr-1 text-[10.5px] text-ink-muted">
          {ledger.registerPageStart + 1}–{ledger.registerPageEnd} / {ledger.registerTotalCount}
        </span>
        <button
          type="button"
          disabled={ledger.registerPage <= 0}
          onclick={() => goToPage(ledger.registerPage - 1)}
          class="rounded-[3px] border border-border bg-surface px-1.5 py-0.5 text-[10.5px] hover:border-border-strong disabled:opacity-40"
        >
          Prev
        </button>
        {#each pageTokens as token (token)}
          {#if token === 'ellipsis-left' || token === 'ellipsis-right'}
            <span class="px-1 text-ink-muted">…</span>
          {:else}
            <button
              type="button"
              onclick={() => goToPage(token)}
              class="num min-w-[22px] rounded-[3px] border px-1 py-0.5 text-center text-[10.5px] {ledger.registerPage ===
              token
                ? 'border-ink bg-ink font-semibold text-surface'
                : 'border-border bg-surface text-ink-secondary hover:border-border-strong'}"
            >
              {token + 1}
            </button>
          {/if}
        {/each}
        <button
          type="button"
          disabled={ledger.registerPage >= ledger.registerTotalPages - 1}
          onclick={() => goToPage(ledger.registerPage + 1)}
          class="rounded-[3px] border border-border bg-surface px-1.5 py-0.5 text-[10.5px] hover:border-border-strong disabled:opacity-40"
        >
          Next
        </button>
      </nav>
    {:else}
      <span class="num text-[10px] text-ink-muted">Exact BigInt · Zero Rounding</span>
    {/if}
  </footer>
</section>
