<script lang="ts">
  import { restoreScroll } from '../../state/viewSnapshots';
  import { t } from '../../lib/i18n/index.svelte';
  import { createVirtualizer, type VirtualItem } from '@tanstack/svelte-virtual';
  import { tick, untrack } from 'svelte';
  import Icon from '../../lib/components/Icon.svelte';
  import LinkBadge from '../../lib/components/LinkBadge.svelte';
  import OwnerBadge from '../../lib/components/OwnerBadge.svelte';
  import PaginationBar from '../../lib/components/PaginationBar.svelte';
  import { formatIsoWeekday } from '../../lib/date';
  import { defaultDisplayDecimals, formatAmountDisplay } from '../../lib/decimal';
  import { parsePostingAccountDisplay, rootDotClass, rootLabel } from '../../lib/ledger/account';
  import { formatHeroAmount } from '../../lib/ledger/currency';
  import { ledger, REGISTER_VIEW_PAGE_SIZE } from '../../state/ledger.svelte';
  import TxRowActions from '../shared/TxRowActions.svelte';
  import {
    buildBookshelfLedgerItems,
    buildHorizontalLedgerItems,
    buildRegisterDayBlocks,
    computeOpenedBookStickySpan,
    computePrinterAndTargetLayout,
    countLoadedDistinctDates,
    createWheelArbitrationState,
    DAY_COLUMN_GAP_PX,
    estimateHorizontalItemStride,
    findBlockIndexForDate,
    findBookshelfItemIndexForMonth,
    findHorizontalItemIndexForRow,
    formatMonthFull,
    formatMonthShort,
    MONTH_DIVIDER_WIDTH_PX,
    monthDateBounds,
    OPENED_BOOK_COVER_WIDTH_PX,
    OPENED_BOOK_ENDCAP_WIDTH_PX,
    PRINTER_DOCK_GAP_PX,
    resolveBookSpineWidth,
    resolveDayColumnWidth,
    resolveHorizontalWheelGesture,
    type BookshelfLedgerItem,
    type DayColumnDensity,
    type DaySection,
  } from './registerLayout';

  const COL_DENSITY_STORAGE_KEY = 'ledger-register-col-density';
  const SCROLLER_SIDE_PAD_PX = 12; // px-[12px] left + right
  const INITIAL_ROWS_PER_DAY = 60;
  const DAY_ROWS_STEP = 60;
  const REGISTER_CHUNK_SIZE = 200;
  const BUSY_DAY_AUTO_FETCH_CUTOFF = 150;

  const DENSITY_OPTIONS: readonly { id: DayColumnDensity; label: string }[] = $derived([
    { id: 'compact', label: t('Compact') },
    { id: 'standard', label: t('Standard') },
    { id: 'wide', label: t('Wide') },
  ]);

  function loadInitialDensity(): DayColumnDensity {
    if (typeof window === 'undefined') return 'standard';
    const saved = window.localStorage?.getItem(COL_DENSITY_STORAGE_KEY);
    if (saved === 'compact' || saved === 'standard' || saved === 'wide') return saved;
    return 'standard';
  }

  let wheelHostEl = $state<HTMLDivElement | null>(null);
  let scrollEl = $state<HTMLDivElement | null>(null);
  let scrollerClientWidth = $state<number>(0);
  let columnDensity = $state<DayColumnDensity>(loadInitialDensity());
  let virtualItems = $state.raw<VirtualItem[]>([]);
  let totalSize = $state<number>(0);
  let showAutoTrading = $state<boolean>(false);
  let stretchColKey = $state<string | null>(null);
  let stretchOffsetPx = $state<number>(0);
  let stretchActive = $state<boolean>(false);
  let stretchReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  let dayRowLimits = $state<Record<string, number>>({});
  ledger.viewSnapshots.track(
    'register',
    () => ({
      columnDensity,
      showAutoTrading,
      dayRowLimits: { ...dayRowLimits },
      left: scrollEl?.scrollLeft ?? 0,
      dayOffsets: [
        ...(scrollEl?.querySelectorAll<HTMLElement>('[data-day-group] .day-col-scroll') ?? []),
      ]
        .filter((el) => el.scrollTop > 0)
        .map((el) => ({
          date: el.closest<HTMLElement>('[data-day-group]')!.dataset.dayGroup,
          top: el.scrollTop,
        })),
    }),
    async (state) => {
      ({ columnDensity, showAutoTrading, dayRowLimits } = state);
      await restoreScroll(scrollEl, 0, state.left);
      // Horizontal virtualization mounts day columns after the scroll event.
      await tick();
      for (const { date, top } of state.dayOffsets) {
        const body = scrollEl?.querySelector<HTMLElement>(
          `[data-day-group="${date}"] .day-col-scroll`,
        );
        if (body) body.scrollTop = top;
      }
    },
  );

  const wheelState = createWheelArbitrationState();

  function sliceDaySections(
    sections: readonly DaySection[],
    limit: number,
  ): { sections: DaySection[]; renderedCount: number; totalLoadedCount: number } {
    let totalLoadedCount = 0;
    for (const s of sections) {
      totalLoadedCount += s.items.length;
    }
    if (totalLoadedCount <= limit) {
      return {
        sections: sections as DaySection[],
        renderedCount: totalLoadedCount,
        totalLoadedCount,
      };
    }
    const sliced: DaySection[] = [];
    let remaining = limit;
    for (const s of sections) {
      if (remaining <= 0) break;
      if (s.items.length <= remaining) {
        sliced.push(s);
        remaining -= s.items.length;
      } else {
        sliced.push({ kind: s.kind, items: s.items.slice(0, remaining) });
        remaining = 0;
      }
    }
    return { sections: sliced, renderedCount: limit, totalLoadedCount };
  }

  function loadChunkAt(startIndex: number) {
    if (isBooksMode) {
      if (!ledger.openArchiveMonth || ledger.archiveMonthTotalCount <= 0) return;
      const end = Math.min(ledger.archiveMonthTotalCount - 1, startIndex + REGISTER_CHUNK_SIZE - 1);
      if (end >= startIndex) {
        void ledger.ensureArchiveMonthRangeLoaded(startIndex, end);
      }
    } else {
      if (ledger.registerPageEnd <= 0) return;
      const end = Math.min(ledger.registerPageEnd - 1, startIndex + REGISTER_CHUNK_SIZE - 1);
      if (end >= startIndex) {
        void ledger.ensureRangeLoaded(startIndex, end);
      }
    }
  }

  function expandDayColumnRows(
    limitKey: string,
    currentLimit: number,
    totalLoadedInDay: number,
    dayEndIndex: number,
    hasUnloadedContinuation: boolean,
  ) {
    const nextLimit = currentLimit + DAY_ROWS_STEP;
    dayRowLimits = { ...dayRowLimits, [limitKey]: nextLimit };
    if (hasUnloadedContinuation && nextLimit >= totalLoadedInDay) {
      loadChunkAt(dayEndIndex + 1);
    }
  }

  function handleDayColBodyScroll(
    e: Event,
    limitKey: string,
    currentLimit: number,
    renderedCount: number,
    totalLoadedInDay: number,
    dayEndIndex: number,
    hasUnloadedContinuation: boolean,
  ) {
    if (renderedCount >= totalLoadedInDay && !hasUnloadedContinuation) return;
    const target = e.currentTarget as HTMLElement | null;
    if (!target) return;
    const distanceToBottom = target.scrollHeight - target.scrollTop - target.clientHeight;
    if (distanceToBottom <= 120) {
      expandDayColumnRows(
        limitKey,
        currentLimit,
        totalLoadedInDay,
        dayEndIndex,
        hasUnloadedContinuation,
      );
    }
  }

  const columnWidthPx = $derived(resolveDayColumnWidth(columnDensity));
  const isCompactDensity = $derived(columnDensity === 'compact');
  const isWideDensity = $derived(columnDensity === 'wide');

  const ownerEmojis = $derived(ledger.ownerEmojis);
  const ownerEmojiEntries = $derived(Object.entries(ownerEmojis));
  const knownOwners = $derived(ledger.knownOwners);
  const hasOwnerColumn = $derived(knownOwners.size > 0);

  const activeDraftDate = $derived(ledger.activeDraftDate);
  const editingTxId = $derived(ledger.editingTxId);
  const lastPastedTx = $derived(ledger.lastPastedTx);
  const isBooksMode = $derived(ledger.effectiveRegisterViewMode === 'books');
  const isPrinterOpen = $derived(ledger.activeModal.kind === 'transaction');
  const activeSelectedIndex = $derived(
    isBooksMode ? ledger.archiveMonthSelectedIndex : ledger.selectedRowIndex,
  );

  function selectRowIndex(event: MouseEvent, idx: number) {
    // Nested drill-down buttons must not change the selection before capture.
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    if (isBooksMode) {
      ledger.archiveMonthSelectedIndex = idx;
    } else {
      ledger.selectedRowIndex = idx;
    }
  }

  const dayBlocks = $derived.by(() =>
    isBooksMode
      ? []
      : buildRegisterDayBlocks(
          ledger.registerTotalCount,
          ledger.registerRows,
          4,
          ledger.registerPageStart,
          ledger.registerPageEnd,
        ),
  );

  const openArchiveBucket = $derived.by(() =>
    isBooksMode && ledger.openArchiveMonth
      ? (ledger.activeArchiveYearMonths.find((m) => m.yearMonth === ledger.openArchiveMonth) ??
        null)
      : null,
  );

  const openMonthDayBlocks = $derived.by(() => {
    if (!isBooksMode || !ledger.openArchiveMonth) return [];
    const loadedDates = countLoadedDistinctDates(ledger.archiveMonthRows);
    const maxSkels = openArchiveBucket
      ? Math.max(0, Math.min(31, openArchiveBucket.dayCount - loadedDates))
      : 31;
    return buildRegisterDayBlocks(
      ledger.archiveMonthTotalCount,
      ledger.archiveMonthRows,
      4,
      0,
      ledger.archiveMonthTotalCount,
      maxSkels,
    );
  });

  const isOutOfFilterDraft = $derived(
    activeDraftDate !== null ? ledger.isDraftDateOutOfRegisterSpan(activeDraftDate) : false,
  );

  const horizontalItems = $derived.by<BookshelfLedgerItem[]>(() => {
    if (isBooksMode) {
      const openYm = ledger.openArchiveMonth;
      const ymBounds = openYm ? monthDateBounds(openYm) : null;
      const filterMin = ledger.filter.dateFrom;
      const filterMax = ledger.filter.dateTo ?? ledger.registerCutoff;
      const openMin =
        ymBounds && filterMin && filterMin > ymBounds.start
          ? filterMin
          : (ymBounds?.start ?? filterMin);
      const openMax =
        ymBounds && filterMax && filterMax < ymBounds.end
          ? filterMax
          : (ymBounds?.end ?? filterMax);

      return buildBookshelfLedgerItems({
        yearMonths: ledger.activeArchiveYearMonths,
        openMonth: openYm,
        openMonthDayBlocks,
        openMonthLoading: ledger.archiveMonthLoading,
        openMonthError: ledger.archiveMonthError,
        draftDate: activeDraftDate && !isOutOfFilterDraft ? activeDraftDate : null,
        sortDirection: ledger.sortDirection,
        activeYear: ledger.activeArchiveYear,
        openMonthBounds: {
          minDate: openMin,
          maxDate: openMax,
          allowWhenEmpty: !ledger.hasSliceFilter,
          hasUnloadedOlderRows: ledger.hasUnloadedOlderRowsInOpenMonth,
          hasUnloadedNewerRows: ledger.hasUnloadedNewerRowsInOpenMonth,
        },
        allowDraftVolume: !ledger.hasSliceFilter,
      });
    }

    return buildHorizontalLedgerItems(
      dayBlocks,
      activeDraftDate && !isOutOfFilterDraft ? activeDraftDate : null,
      ledger.sortDirection,
      {
        minDate: ledger.filter.dateFrom,
        maxDate: ledger.filter.dateTo ?? ledger.registerCutoff,
        allowWhenEmpty: !ledger.hasSliceFilter,
        hasUnloadedOlderRows: ledger.hasUnloadedOlderRowsOnPage,
        hasUnloadedNewerRows: ledger.hasUnloadedNewerRowsOnPage,
      },
    );
  });

  const hasPinnedOutOfFilterPreview = $derived(activeDraftDate !== null && isOutOfFilterDraft);

  // Target column width & sticky-cover reserve for centering NO.80 PRESS while keeping the active day unobstructed on its left
  const activePrinterTargetMeta = $derived.by(() => {
    if (hasPinnedOutOfFilterPreview) {
      return { targetWidth: columnWidthPx, stickyReserve: 0 };
    }
    if (isBooksMode) {
      const openYm = ledger.openArchiveMonth;
      if (openYm && (!activeDraftDate || activeDraftDate.slice(0, 7) === openYm)) {
        return {
          targetWidth: columnWidthPx,
          stickyReserve: OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX,
        };
      }
      const draftYm = activeDraftDate?.slice(0, 7) ?? null;
      const spineBucket = draftYm
        ? (ledger.activeArchiveYearMonths.find((m) => m.yearMonth === draftYm) ?? null)
        : null;
      const spineWidth = spineBucket
        ? resolveBookSpineWidth(spineBucket.txCount + spineBucket.balanceCount)
        : 78;
      return { targetWidth: spineWidth, stickyReserve: 0 };
    }
    return { targetWidth: columnWidthPx, stickyReserve: 0 };
  });

  const printerLayout = $derived.by(() =>
    computePrinterAndTargetLayout({
      viewportWidth: scrollerClientWidth,
      targetItemWidth: activePrinterTargetMeta.targetWidth,
      scrollerPadX: SCROLLER_SIDE_PAD_PX,
      stickyLeftReserve: activePrinterTargetMeta.stickyReserve,
      gap: PRINTER_DOCK_GAP_PX,
    }),
  );

  // Keep medium-screen horizontal printer nudge pre-warmed (frozen during 200ms retract) so NO.80 PRESS always rises & retracts straight vertically
  $effect(() => {
    if (isPrinterOpen || !ledger.exitingPrinterVisible) {
      ledger.printerHorizontalShiftPx = printerLayout.printerShiftFromCenterPx;
    }
  });

  $effect(() => {
    return () => {
      ledger.printerHorizontalShiftPx = 0;
    };
  });

  // Trailing slack when NO.80 PRESS is open so even the rightmost book/day column can scroll clear to the left of the centered printer
  const trailingPrinterSlackPx = $derived(
    isPrinterOpen && !hasPinnedOutOfFilterPreview ? printerLayout.trailingSlackPx : 0,
  );

  // Leading horizontal slack in flat Days mode so even Column 0 can align beside (or centered with) NO.80 PRESS
  const leadingAlignSlackPx = $derived.by(() => {
    if (isBooksMode || !isPrinterOpen || !activeDraftDate || isOutOfFilterDraft) return 0;
    return printerLayout.leadingSlackPx;
  });

  // Sticky left-spine track spanning the single opened month book so its cover stays pinned while scrolling rightward
  const openBookStickySpan = $derived.by(() =>
    isBooksMode && ledger.openArchiveMonth
      ? computeOpenedBookStickySpan(horizontalItems, columnDensity, leadingAlignSlackPx)
      : null,
  );

  function goToPage(nextPage: number) {
    void ledger.setRegisterPage(nextPage);
    scrollEl?.scrollTo({ left: 0 });
  }

  function setColumnDensity(next: DayColumnDensity) {
    columnDensity = next;
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(COL_DENSITY_STORAGE_KEY, next);
    }
  }

  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    scrollerClientWidth = el.clientWidth;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      scrollerClientWidth = el.clientWidth;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  $effect(() => {
    return () => {
      if (stretchReleaseTimer !== null) {
        clearTimeout(stretchReleaseTimer);
        stretchReleaseTimer = null;
      }
    };
  });

  const virtualizerStore = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    horizontal: true,
    count: 0,
    getScrollElement: () => scrollEl,
    estimateSize: (index) => estimateHorizontalItemStride(horizontalItems[index], columnDensity),
    getItemKey: (index) => horizontalItems[index]?.key ?? index,
    overscan: 2,
  });

  let virtualizerInstance: {
    setOptions: (opts: Record<string, unknown>) => void;
    scrollToIndex: (index: number, opts?: { align?: 'auto' | 'center' | 'start' | 'end' }) => void;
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

  $effect(() => {
    const items = horizontalItems;
    const el = scrollEl;
    const density = columnDensity;
    const padStart = leadingAlignSlackPx;
    const padEnd = trailingPrinterSlackPx;
    const _v = ledger.registerLoadedVersion;
    const _mv = ledger.archiveMonthLoadedVersion;
    void _v;
    void _mv;

    if (virtualizerInstance && el) {
      virtualizerInstance.setOptions({
        horizontal: true,
        count: items.length,
        paddingStart: padStart,
        paddingEnd: padEnd,
        getScrollElement: () => el,
        getItemKey: (index: number) => items[index]?.key ?? index,
        estimateSize: (index: number) => estimateHorizontalItemStride(items[index], density),
        overscan: 3,
      });
      virtualizerInstance.measure();
    }
  });

  // Auto-scroll target day column or closed month spine to the left of centered NO.80 PRESS (or viewport center on narrow screens) whenever activeDraftDate changes
  let lastAlignedDraftKey = '';
  $effect(() => {
    const draft = activeDraftDate;
    const outOfSpan = isOutOfFilterDraft;
    const items = horizontalItems;
    const el = scrollEl;
    const padStart = leadingAlignSlackPx;
    const density = columnDensity;
    const colW = columnWidthPx;
    const clientW = scrollerClientWidth;
    const booksMode = isBooksMode;
    const openYm = ledger.openArchiveMonth;
    const printerOpen = isPrinterOpen;
    if (!draft) {
      lastAlignedDraftKey = '';
      return;
    }
    if (outOfSpan || !virtualizerInstance || !el || items.length === 0) return;
    const effectiveWidth = clientW || el.clientWidth;
    let targetIdx = findBlockIndexForDate(items, draft);
    if (targetIdx < 0 && booksMode) {
      targetIdx = findBookshelfItemIndexForMonth(items, draft.slice(0, 7));
    }
    if (targetIdx < 0) return;

    const targetItem = items[targetIdx];
    const itemWidth = targetItem
      ? estimateHorizontalItemStride(targetItem, density) - DAY_COLUMN_GAP_PX
      : colW;
    const targetStickyReserve =
      booksMode && openYm && targetItem && targetItem.kind !== 'closed-spine'
        ? OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX
        : 0;
    const alignLayout = computePrinterAndTargetLayout({
      viewportWidth: effectiveWidth,
      targetItemWidth: itemWidth,
      scrollerPadX: SCROLLER_SIDE_PAD_PX,
      stickyLeftReserve: targetStickyReserve,
      gap: PRINTER_DOCK_GAP_PX,
    });
    const desiredLeftPx = printerOpen
      ? alignLayout.targetLeftPx
      : SCROLLER_SIDE_PAD_PX + targetStickyReserve;
    const key = `${draft}:${items.length}:${ledger.sortDirection}:${padStart}:${colW}:${effectiveWidth}:${booksMode}:${openYm ?? ''}:${printerOpen}:${alignLayout.mode}:${desiredLeftPx}`;
    if (key === lastAlignedDraftKey) return;

    lastAlignedDraftKey = key;
    let itemStart = padStart;
    for (let i = 0; i < targetIdx; i++) {
      itemStart += estimateHorizontalItemStride(items[i], density);
    }
    const targetScrollLeft = Math.max(
      0,
      Math.round(SCROLLER_SIDE_PAD_PX + itemStart - desiredLeftPx),
    );
    el.scrollLeft = targetScrollLeft;
    el.dispatchEvent(new Event('scroll'));
  });

  // Scroll an opened month book smoothly into view when user clicks its spine
  let lastOpenedBookSeq = 0;
  $effect(() => {
    const openSeq = ledger.archiveMonthOpenSeq;
    const openYm = ledger.openArchiveMonth;
    if (openSeq === lastOpenedBookSeq || !openYm || !isBooksMode) return;
    lastOpenedBookSeq = openSeq;
    const items = untrack(() => horizontalItems);
    if (virtualizerInstance && items.length > 0) {
      const idx = findBookshelfItemIndexForMonth(items, openYm);
      if (idx >= 0) {
        virtualizerInstance.scrollToIndex(idx, { align: 'start' });
      }
    }
  });

  // Option-B intelligent wheel arbitration: attached to outer host so both main folio and pinned preview share wheel arbitration
  $effect(() => {
    const host = wheelHostEl;
    const el = scrollEl;
    if (!host || !el) return;

    function clearStretchImmediate() {
      if (stretchReleaseTimer !== null) {
        clearTimeout(stretchReleaseTimer);
        stretchReleaseTimer = null;
      }
      if (stretchOffsetPx !== 0 || stretchActive) {
        stretchOffsetPx = 0;
        stretchActive = false;
      }
    }

    function handleWheel(e: WheelEvent) {
      if (!el) return;
      const target = e.target instanceof Element ? e.target : null;
      const colBody = target?.closest<HTMLElement>('[data-day-col-body]') ?? null;
      const colKey = colBody?.getAttribute('data-day-col-body') ?? null;
      const metrics = colBody
        ? {
            scrollTop: colBody.scrollTop,
            clientHeight: colBody.clientHeight,
            scrollHeight: colBody.scrollHeight,
          }
        : null;
      const nowMs =
        typeof e.timeStamp === 'number' && e.timeStamp > 0
          ? e.timeStamp
          : typeof performance !== 'undefined'
            ? performance.now()
            : Date.now();
      const decision = resolveHorizontalWheelGesture(wheelState, {
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        shiftKey: e.shiftKey,
        colKey,
        columnMetrics: metrics,
        nowMs,
      });

      if (decision.action === 'pan-horizontal') {
        e.preventDefault();
        clearStretchImmediate();
        el.scrollLeft += e.deltaY;
      } else if (decision.action === 'absorb-boundary') {
        e.preventDefault();
        if (colKey && decision.stretchPx !== 0) {
          stretchColKey = colKey;
          stretchOffsetPx = decision.stretchPx;
          stretchActive = true;
          if (stretchReleaseTimer !== null) clearTimeout(stretchReleaseTimer);
          stretchReleaseTimer = setTimeout(() => {
            stretchReleaseTimer = null;
            stretchActive = false;
            stretchOffsetPx = 0;
          }, 120);
        }
      } else {
        clearStretchImmediate();
      }
    }

    host.addEventListener('wheel', handleWheel, { passive: false });
    return () => host.removeEventListener('wheel', handleWheel);
  });

  // Reset per-day vertical expansion caps when switching book, page, view mode, or sort order
  $effect(() => {
    const _openYm = ledger.openArchiveMonth;
    const _page = ledger.registerPage;
    const _books = isBooksMode;
    const _sort = ledger.sortDirection;
    void _openYm;
    void _page;
    void _books;
    void _sort;
    untrack(() => {
      if (Object.keys(dayRowLimits).length > 0) {
        dayRowLimits = {};
      }
    });
  });

  // Trigger bounded windowed page fetching when visible range of day columns changes.
  // Bounded to at most one 200-row chunk per skeleton, and pauses auto-fetching immediately
  // after a busy day (>= 150 rows in one column) so opening a dense day never cascades requests.
  $effect(() => {
    if (virtualItems.length === 0 || horizontalItems.length === 0) return;
    let minLoadedRow = Infinity;
    let maxLoadedRow = -1;
    let firstSkelStart: number | null = null;
    let firstSkelEnd = -1;

    for (const vi of virtualItems) {
      const item = horizontalItems[vi.index];
      if (!item) continue;
      if (item.kind === 'day') {
        if (item.startIndex < minLoadedRow) minLoadedRow = item.startIndex;
        if (item.endIndex > maxLoadedRow) maxLoadedRow = item.endIndex;
      } else if (
        item.kind === 'skeleton' &&
        !item.key.startsWith('book-skel:') &&
        firstSkelStart === null
      ) {
        let prevDayCount = 0;
        for (let k = vi.index - 1; k >= 0; k--) {
          const prev = horizontalItems[k];
          if (prev?.kind === 'day') {
            prevDayCount = prev.txCount + prev.balanceCount;
            break;
          }
          if (prev?.kind === 'opened-book-cover' || prev?.kind === 'closed-spine') {
            break;
          }
        }
        if (prevDayCount < BUSY_DAY_AUTO_FETCH_CUTOFF) {
          firstSkelStart = item.startIndex;
          firstSkelEnd = Math.min(item.endIndex, item.startIndex + REGISTER_CHUNK_SIZE - 1);
        }
      }
    }

    const reqMin = firstSkelStart !== null ? Math.min(minLoadedRow, firstSkelStart) : minLoadedRow;
    const reqMax = firstSkelStart !== null ? Math.max(maxLoadedRow, firstSkelEnd) : maxLoadedRow;

    if (reqMax >= reqMin && reqMin !== Infinity) {
      if (isBooksMode) {
        if (ledger.openArchiveMonth) {
          void ledger.ensureArchiveMonthRangeLoaded(reqMin, reqMax);
        }
      } else {
        void ledger.ensureRangeLoaded(reqMin, reqMax);
      }
    }
  });

  // Keep selected slip/assertion scrolled into view horizontally AND vertically on keyboard navigation
  let lastScrolledNavSeq = 0;
  $effect(() => {
    const navSeq = ledger.selectionNavSeq;
    if (navSeq === lastScrolledNavSeq) return;
    lastScrolledNavSeq = navSeq;
    const idx = untrack(() => activeSelectedIndex);
    const items = untrack(() => horizontalItems);
    if (virtualizerInstance && items.length > 0 && idx >= 0) {
      const itemIdx = findHorizontalItemIndexForRow(items, idx);
      if (itemIdx >= 0) {
        virtualizerInstance.scrollToIndex(itemIdx, { align: 'auto' });
        const span = untrack(() => openBookStickySpan);
        const el = scrollEl;
        if (span && el) {
          let itemStart = untrack(() => leadingAlignSlackPx);
          const density = untrack(() => columnDensity);
          for (let i = 0; i < itemIdx; i++) {
            itemStart += estimateHorizontalItemStride(items[i], density);
          }
          const minClearLeft = OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX;
          if (itemStart > span.startPx && el.scrollLeft > itemStart - minClearLeft) {
            el.scrollLeft = Math.max(0, itemStart - minClearLeft);
          }
        }
        void tick().then(() => {
          const rowNode = scrollEl?.querySelector<HTMLElement>(`[data-row-index="${idx}"]`);
          rowNode?.scrollIntoView?.({ block: 'nearest' });
        });
      }
    }
  });
</script>

<div
  class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-desk"
  data-testid="transactions-page"
>
  <!-- Register Meta Bar -->
  <div
    class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-3.5 py-1.5 text-note text-ink-muted"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2.5">
      <span class="num font-bold text-ink">
        {#if isBooksMode && ledger.archiveIndex}
          {ledger.archiveIndex.totalCount}
          {ledger.archiveIndex.totalCount === 1 ? t('entry') : t('entries')}
        {:else}
          {ledger.registerTotalCount}
          {ledger.registerTotalCount === 1 ? t('entry') : t('entries')}
        {/if}
      </span>
      {#if isBooksMode && ledger.activeArchiveYearMonths.length > 0}
        <span class="num text-caption uppercase tracking-[0.05em] text-ink-muted">
          · {ledger.activeArchiveYearMonths.length}
          {ledger.activeArchiveYearMonths.length === 1 ? t('book') : t('books')}
        </span>
      {/if}
      {#if ledger.filter.accountPrefix}
        <button
          type="button"
          onclick={() => void ledger.openAccountView(ledger.filter.accountPrefix!)}
          class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note font-bold text-ink hover:border-border-strong"
          title={t('Open Single Account statement with running balance')}
        >
          <span>{t('Statement view')}</span>
        </button>
      {/if}
      {#if isBooksMode && ledger.archiveYearsForPager.length > 0}
        <div
          class="inline-flex items-center overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
          role="group"
          aria-label={t('Archive year')}
          data-testid="register-year-pager"
        >
          <span
            class="select-none border-r border-border bg-surface-subtle px-1.5 py-0.5 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
          >
            {t('Year')}
          </span>
          {#each ledger.archiveYearsForPager as year (year)}
            {@const isDraftYear = !(ledger.archiveIndex?.years ?? []).includes(year)}
            <button
              type="button"
              onclick={() => {
                ledger.setArchiveYear(year);
                scrollEl?.scrollTo({ left: 0 });
              }}
              aria-pressed={ledger.activeArchiveYear === year}
              data-archive-year={year}
              data-draft-year={isDraftYear ? 'true' : undefined}
              class="num border-r border-border px-2 py-0.5 text-note last:border-r-0 {ledger.activeArchiveYear ===
              year
                ? isDraftYear
                  ? 'bg-accent font-bold text-slip'
                  : 'bg-ink font-bold text-slip'
                : isDraftYear
                  ? 'text-accent hover:bg-accent-soft'
                  : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
            >
              {year}
            </button>
          {/each}
        </div>
      {:else if !isBooksMode && ledger.registerTotalPages > 1}
        <div
          class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-1 py-0.5 text-note text-ink-secondary"
          data-testid="register-top-pager"
        >
          <button
            type="button"
            disabled={ledger.registerPage <= 0}
            onclick={() => goToPage(ledger.registerPage - 1)}
            class="rounded-[1.5px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-35"
            aria-label={t('Previous page')}
            title={t('Previous page ({0} entries/page)', REGISTER_VIEW_PAGE_SIZE)}
          >
            <Icon name="chevron-left" size={12} />
          </button>
          <span class="num px-1 font-bold text-ink">
            {t('Page {0} / {1}', ledger.registerPage + 1, ledger.registerTotalPages)}
          </span>
          <button
            type="button"
            disabled={ledger.registerPage >= ledger.registerTotalPages - 1}
            onclick={() => goToPage(ledger.registerPage + 1)}
            class="rounded-[1.5px] p-0.5 text-ink-muted hover:bg-surface-hover hover:text-ink disabled:opacity-35"
            aria-label={t('Next page')}
            title={t('Next page ({0} entries/page)', REGISTER_VIEW_PAGE_SIZE)}
          >
            <Icon name="chevron-right" size={12} />
          </button>
        </div>
      {/if}
      {#if ledger.isArchiveAutoFlattened}
        <button
          type="button"
          data-testid="auto-flatten-pill"
          onclick={() => ledger.overrideAutoFlattenToBooks()}
          class="inline-flex items-center gap-1 rounded-[1.5px] border border-dashed border-accent/60 bg-accent-soft/65 px-2 py-0.5 text-caption font-bold text-accent hover:border-accent"
          title={t('Filtered results auto-expanded into day columns. Click to view monthly books.')}
        >
          <span>{t('Auto-expanded')}</span>
          <span class="opacity-60">·</span>
          <span class="underline decoration-dotted underline-offset-2">{t('View books')}</span>
        </button>
      {/if}
      {#if ownerEmojiEntries.length > 0}
        <div
          class="hidden items-center gap-2.5 text-note text-ink-secondary xl:inline-flex"
          title={t('Configured in workspace.toml [owner_emojis]')}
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

    <div class="flex flex-wrap items-center gap-2.5">
      <!-- Monthly Bookshelf vs Daily Columns view toggle -->
      <div
        class="inline-flex items-center overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
        role="group"
        aria-label={t('Register view mode')}
        data-testid="register-view-mode-toggle"
      >
        <button
          type="button"
          onclick={() => ledger.setRegisterViewPref('books')}
          aria-pressed={isBooksMode}
          data-view-mode="books"
          title={t('Monthly bound ledgers with yearly pagination')}
          class="border-r border-border px-2 py-0.5 text-note {isBooksMode
            ? 'bg-ink font-bold text-slip'
            : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
        >
          {t('Books')}
        </button>
        <button
          type="button"
          onclick={() => ledger.setRegisterViewPref('days')}
          aria-pressed={!isBooksMode}
          data-view-mode="days"
          title={t('Continuous horizontal day columns')}
          class="px-2 py-0.5 text-note {!isBooksMode
            ? 'bg-ink font-bold text-slip'
            : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
        >
          {t('Days')}
        </button>
      </div>

      <!-- Sort direction -->
      <button
        type="button"
        onclick={() => void ledger.toggleSortDirection()}
        class="inline-flex items-center gap-1 rounded-[1.5px] border border-border bg-slip px-2 py-0.5 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
        title={t('Toggle chronological sort order')}
      >
        <Icon name={ledger.sortDirection === 'desc' ? 'sort-desc' : 'sort-asc'} size={12} />
        <span>{ledger.sortDirection === 'desc' ? t('Newest') : t('Oldest')}</span>
      </button>

      <!-- Day column width selector -->
      <div
        class="inline-flex items-center overflow-hidden rounded-[1.5px] border border-border bg-slip text-note"
        role="group"
        aria-label={t('Day column width')}
      >
        <span
          class="select-none border-r border-border bg-surface-subtle px-1.5 py-0.5 text-caption font-bold uppercase tracking-[0.06em] text-ink-muted"
        >
          {t('Folio')}
        </span>
        {#each DENSITY_OPTIONS as opt (opt.id)}
          <button
            type="button"
            onclick={() => setColumnDensity(opt.id)}
            aria-pressed={columnDensity === opt.id}
            class="border-r border-border px-2 py-0.5 text-note last:border-r-0 {columnDensity ===
            opt.id
              ? 'bg-ink font-bold text-slip'
              : 'text-ink-secondary hover:bg-surface-hover hover:text-ink'}"
          >
            {opt.label}
          </button>
        {/each}
      </div>

      <label class="inline-flex cursor-pointer select-none items-center gap-1.5 text-note">
        <input
          type="checkbox"
          bind:checked={showAutoTrading}
          class="h-3 w-3 rounded-[1.5px] border-border accent-exchange"
        />
        <span>{t('Show auto')} <span class="num">Equity:Trading:*</span> {t('legs')}</span>
      </label>
    </div>
  </div>

  {#snippet pendingPasteSlot()}
    <div
      data-testid="pending-paste-slot"
      class="flex items-center justify-between gap-2 rounded-[2px] border border-dashed border-accent/70 bg-accent-soft/65 px-2.5 py-2 text-note font-bold text-accent select-none"
    >
      <span>{t('⇢ Pending paste slot')}</span>
      <span class="num text-caption uppercase tracking-[0.06em]">NO.80 PRESS</span>
    </div>
  {/snippet}

  {#snippet skeletonDayColumn()}
    <div
      class="flex h-full flex-col overflow-hidden rounded-[3px] border border-border bg-paper"
      style="width: {columnWidthPx}px;"
    >
      <div class="accounting-double-rule flex items-center justify-between bg-paper px-3 py-2">
        <div class="h-4 w-28 animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
        <div class="h-3 w-12 animate-pulse rounded-[1.5px] bg-surface-subtle"></div>
      </div>
      <div class="paper-ruled ledger-spine flex flex-1 flex-col gap-2 py-2.5 pr-2.5">
        {#each [0, 1, 2] as sIdx (sIdx)}
          <div
            class="h-[88px] animate-pulse rounded-[2px] border border-border border-t-2 border-t-border-strong bg-slip"
          ></div>
        {/each}
      </div>
    </div>
  {/snippet}

  <!-- Horizontal Day-Column Area + Optional Out-of-Filter Folio Preview -->
  <div
    bind:this={wheelHostEl}
    class="relative flex min-h-0 flex-1 flex-row overflow-hidden bg-desk"
  >
    <!-- Horizontal Day-Column Folio Canvas on Desk (explicit 12px horizontal gutter independent of 12.5px root rem) -->
    <div
      bind:this={scrollEl}
      data-testid="register-horizontal-scroller"
      class="relative min-h-0 min-w-0 flex-1 overflow-x-auto overflow-y-hidden bg-desk px-[12px] py-2.5"
    >
      {#if ledger.loading}
        <div class="flex h-full items-stretch gap-3">
          {#each [0, 1, 2, 3] as idx (idx)}
            {@render skeletonDayColumn()}
          {/each}
        </div>
      {:else if horizontalItems.length === 0}
        <div class="flex h-full flex-col items-center justify-center gap-2 text-center">
          <div
            class="rounded-[3px] border border-dashed border-border-strong bg-paper p-3 text-ink-muted"
          >
            <Icon name="filter" size={20} />
          </div>
          <div class="ink-display text-amount text-ink">{t('No matching register entries')}</div>
          <p class="max-w-xs text-body text-ink-muted">
            {t('Adjust your active filters or press New to type a transaction slip.')}
          </p>
          {#if ledger.hasActiveFilter}
            <button
              type="button"
              onclick={() => void ledger.resetFilter()}
              class="mt-1 rounded-[1.5px] border border-border-strong bg-slip px-3 py-1 text-compact font-bold text-accent hover:bg-surface-hover"
            >
              {t('Clear all filters')}
            </button>
          {/if}
        </div>
      {:else}
        <div
          class="relative h-full"
          style="width: {Math.max(0, totalSize - DAY_COLUMN_GAP_PX)}px;"
          role="listbox"
          aria-label={t('Transaction Register')}
        >
          {#each virtualItems as vItem (vItem.key)}
            {@const item = horizontalItems[vItem.index]}
            <div
              data-index={vItem.index}
              style="position: absolute; top: 0; bottom: 0; left: 0; width: {Math.max(
                0,
                vItem.size - DAY_COLUMN_GAP_PX,
              )}px; transform: translateX({vItem.start}px);"
            >
              {#if !item || item.kind === 'skeleton'}
                <div class="relative h-full">
                  {@render skeletonDayColumn()}
                  {#if item && !item.key.startsWith('book-skel:')}
                    <div
                      class="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-3"
                    >
                      <button
                        type="button"
                        data-testid="skeleton-load-more"
                        onclick={() => loadChunkAt(item.startIndex)}
                        class="pointer-events-auto num rounded-[1.5px] border border-border-strong bg-slip px-2.5 py-1 text-note font-bold text-ink shadow-sm hover:border-accent hover:text-accent"
                      >
                        {t(
                          'Load next entries ({0}–{1})',
                          item.startIndex + 1,
                          Math.min(item.endIndex + 1, item.startIndex + REGISTER_CHUNK_SIZE),
                        )}
                      </button>
                    </div>
                  {/if}
                </div>
              {:else if item.kind === 'opened-book-error'}
                <section
                  data-testid="opened-book-error"
                  data-error-month={item.yearMonth}
                  role="alert"
                  class="flex h-full flex-col justify-center gap-3 overflow-hidden rounded-[3px] border border-dashed border-negative/60 bg-paper px-4 py-5 text-center shadow-[0_1px_3px_rgba(28,25,22,0.08)]"
                  style="width: {columnWidthPx}px;"
                >
                  <div
                    class="mx-auto rounded-[2px] border border-negative/40 bg-negative-soft p-2 text-negative"
                  >
                    <Icon name="alert-octagon" size={18} />
                  </div>
                  <div class="ink-display text-amount text-ink">
                    {t('Failed to open {0} ledger', item.yearMonth)}
                  </div>
                  <p class="num text-note leading-[1.45] text-negative">
                    {item.message}
                  </p>
                  <div class="mt-1 flex items-center justify-center gap-2">
                    <button
                      type="button"
                      data-testid="opened-book-retry"
                      onclick={() => void ledger.reloadOpenArchiveMonth()}
                      class="rounded-[1.5px] border border-border-strong bg-slip px-3 py-1 text-note font-bold text-ink hover:bg-surface-hover"
                    >
                      {t('Retry')}
                    </button>
                    <button
                      type="button"
                      data-testid="opened-book-fold"
                      onclick={() => ledger.closeArchiveMonth()}
                      class="rounded-[1.5px] border border-border bg-paper px-3 py-1 text-note font-bold text-ink-secondary hover:border-border-strong hover:text-ink"
                    >
                      {t('Fold book')}
                    </button>
                  </div>
                </section>
              {:else if item.kind === 'closed-spine'}
                {@const totalEntries = item.bucket.txCount + item.bucket.balanceCount}
                {@const spineWidthPx = resolveBookSpineWidth(totalEntries)}
                {@const isSpineDraftTarget =
                  !isOutOfFilterDraft &&
                  activeDraftDate !== null &&
                  activeDraftDate.slice(0, 7) === item.yearMonth}
                {@const isSpineJustLanded =
                  lastPastedTx !== null && lastPastedTx.date.slice(0, 7) === item.yearMonth}
                <button
                  type="button"
                  data-month-spine={item.yearMonth}
                  data-draft-spine={item.isDraftVolume ? 'true' : undefined}
                  data-spine-target={isSpineDraftTarget ? 'true' : undefined}
                  data-spine-landed={isSpineJustLanded ? 'true' : undefined}
                  disabled={item.isDraftVolume}
                  onclick={() => {
                    if (!item.isDraftVolume) {
                      void ledger.toggleArchiveMonth(item.yearMonth);
                    }
                  }}
                  style="width: {spineWidthPx}px;"
                  title={item.isDraftVolume
                    ? t('Draft volume {0} (will be created on save)', item.yearMonth)
                    : t(
                        'Open {0} {1} ledger ({2} {3}, {4} {5})',
                        formatMonthFull(item.bucket.month),
                        item.bucket.year,
                        totalEntries,
                        totalEntries === 1 ? t('entry') : t('entries'),
                        item.bucket.dayCount,
                        item.bucket.dayCount === 1 ? t('day') : t('days'),
                      )}
                  class="book-spine-btn group relative flex h-full cursor-pointer items-stretch overflow-visible rounded-[3px] text-left focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default {isSpineJustLanded
                    ? 'animate-spine-pulse'
                    : ''}"
                >
                  {#if isSpineJustLanded}
                    <span
                      data-testid="spine-landed-badge"
                      class="animate-stamp-pop num pointer-events-none absolute -top-2 right-1 z-20 rounded-[2px] border border-positive bg-positive px-1.5 py-[1px] text-caption font-bold text-slip shadow-sm"
                    >
                      {lastPastedTx?.mutationKind === 'update' ? '✓' : '+1'}
                    </span>
                  {/if}

                  <!-- Natural Raw-Linen Book Spine (Prototype Parchment Cloth + Double-Line Binding Bands + Right Page Stack) -->
                  <div
                    class="relative flex min-w-0 flex-1 flex-col items-center justify-between overflow-hidden rounded-[3px_2px_2px_3px] border py-3 pr-2.5 pl-1.5 text-center {item.isDraftVolume
                      ? 'border-dashed border-accent bg-paper/90 text-ink shadow-[2px_4px_10px_rgba(24,19,12,0.08)]'
                      : isSpineDraftTarget
                        ? 'book-spine-surface book-spine-target border-accent text-ink'
                        : 'book-spine-surface border-border-strong text-ink group-hover:border-ink-secondary'}"
                  >
                    <!-- Top Double-Line Bookbinding Band -->
                    <div
                      class="w-[calc(100%-6px)] {item.isDraftVolume
                        ? 'h-[4px] border-y border-dashed border-accent/45'
                        : 'book-spine-band'}"
                    ></div>

                    <!-- Recessed Cream Month Plaque -->
                    <div
                      class="mt-2 flex w-[calc(100%-6px)] flex-col items-center rounded-[1.5px] border px-1 py-2 text-center shadow-[inset_0_0_0_1px_var(--bg-paper)] {item.isDraftVolume
                        ? 'border-dashed border-accent/60 bg-accent-soft/55'
                        : isSpineDraftTarget
                          ? 'border-accent bg-slip'
                          : 'border-border-strong bg-slip'}"
                    >
                      <span class="num text-stamp tracking-[0.08em] text-ink-muted">
                        {item.bucket.year}
                      </span>
                      <span class="ink-display mt-0.5 text-total leading-[1.08] text-ink">
                        {String(item.bucket.month).padStart(2, '0')}
                      </span>
                      <span
                        class="num mt-0.5 text-caption font-bold uppercase tracking-[0.14em] {isSpineDraftTarget
                          ? 'text-accent'
                          : 'text-ink-secondary'}"
                      >
                        {formatMonthShort(item.bucket.month)}
                      </span>
                    </div>

                    {#if isSpineDraftTarget}
                      <div
                        class="num mt-1.5 rounded-[1.5px] border border-dashed border-accent bg-accent-soft px-1 py-[1px] text-center text-stamp font-bold uppercase tracking-[0.08em] text-accent"
                      >
                        {item.isDraftVolume ? t('NEW VOL') : t('TARGET')}
                      </div>
                    {/if}

                    <!-- Vertical Spine Title -->
                    <div class="my-auto flex flex-1 items-center justify-center py-2">
                      <span
                        class="num select-none text-caption tracking-[0.16em] {item.isDraftVolume
                          ? 'font-bold text-accent'
                          : 'text-ink-secondary'}"
                        style="writing-mode: vertical-rl;"
                      >
                        {item.isDraftVolume
                          ? t('DRAFT LEDGER')
                          : t('{0} FOLIO', formatMonthFull(item.bucket.month).toUpperCase())}
                      </span>
                    </div>

                    <!-- Spine Entry & Day Counters + Health Micro-Dots -->
                    <div class="flex flex-col items-center gap-1 pb-1.5">
                      {#if item.bucket.pendingCount > 0 || item.bucket.failedAssertionCount > 0}
                        <div class="flex items-center gap-1.5">
                          {#if item.bucket.pendingCount > 0}
                            <span
                              class="h-[6px] w-[6px] rounded-[1px] bg-warning"
                              title={t('{0} pending', item.bucket.pendingCount)}
                            ></span>
                          {/if}
                          {#if item.bucket.failedAssertionCount > 0}
                            <span
                              class="h-[6px] w-[6px] rounded-[1px] bg-negative"
                              title={t(
                                '{0} EOD balance mismatch',
                                item.bucket.failedAssertionCount,
                              )}
                            ></span>
                          {/if}
                        </div>
                      {/if}
                      <span
                        class="num text-note font-bold {item.isDraftVolume
                          ? 'text-accent'
                          : 'text-ink'}"
                      >
                        {item.isDraftVolume ? '0 tx' : `${totalEntries}`}
                      </span>
                      <span class="num text-stamp uppercase tracking-[0.06em] text-ink-muted">
                        {item.isDraftVolume ? t('empty') : t('{0}d', item.bucket.dayCount)}
                      </span>
                    </div>

                    <!-- Bottom Double-Line Bookbinding Band -->
                    <div
                      class="w-[calc(100%-6px)] {item.isDraftVolume
                        ? 'h-[4px] border-y border-dashed border-accent/45'
                        : 'book-spine-band'}"
                    ></div>
                  </div>
                </button>
              {:else if item.kind === 'opened-book-cover'}
                <!-- Virtualizer slot spacer; interactive sticky book cover renders in the dedicated sticky track below -->
                <div
                  class="h-full"
                  style="width: {OPENED_BOOK_COVER_WIDTH_PX}px;"
                  aria-hidden="true"
                ></div>
              {:else if item.kind === 'opened-book-endcap'}
                <div
                  data-opened-book-endcap={item.yearMonth}
                  style="width: {OPENED_BOOK_ENDCAP_WIDTH_PX}px;"
                  class="animate-book-spread book-open-endcap h-full rounded-r-[3px] border border-l-0 border-border-strong shadow-[2px_2px_6px_rgba(28,25,22,0.1)] select-none"
                  aria-hidden="true"
                ></div>
              {:else if item.kind === 'month-divider'}
                <div
                  data-month-divider={item.yearMonth}
                  class="flex h-full flex-col items-center justify-between rounded-[3px] border border-dashed border-border-strong bg-paper/80 py-3 select-none"
                  style="width: {MONTH_DIVIDER_WIDTH_PX}px;"
                  aria-label={t('Month divider {0}', item.label)}
                >
                  <span class="h-1.5 w-1.5 rounded-[1px] bg-border-strong"></span>
                  <span
                    class="num text-caption font-bold uppercase tracking-[0.14em] text-ink-muted"
                    style="writing-mode: vertical-rl;"
                  >
                    {item.label}
                  </span>
                  <span class="h-1.5 w-1.5 rounded-[1px] bg-border-strong"></span>
                </div>
              {:else if item.kind === 'draft-day'}
                {@const draftWeekday = formatIsoWeekday(item.date)}
                <section
                  data-day-group={item.date}
                  data-draft-day-column={item.date}
                  class="flex h-full flex-col overflow-hidden rounded-[3px] border border-dashed border-accent bg-paper shadow-[0_1px_3px_rgba(28,25,22,0.08)]"
                  style="width: {columnWidthPx}px;"
                >
                  <header
                    class="accounting-double-rule flex shrink-0 items-baseline justify-between gap-2 bg-accent-soft/60 px-3 py-2 select-none"
                  >
                    <div class="flex shrink-0 items-baseline gap-1.5">
                      <span
                        class="ink-display whitespace-nowrap text-title leading-[1.15] tracking-[0.01em] text-ink"
                      >
                        {item.date}
                      </span>
                      {#if draftWeekday}
                        <span
                          class="num text-caption font-bold uppercase tracking-[0.06em] text-accent"
                        >
                          {draftWeekday}
                        </span>
                      {/if}
                    </div>
                    <span
                      class="num rounded-[1.5px] border border-dashed border-accent/60 bg-slip px-1.5 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-accent"
                    >
                      {t('Draft Folio')}
                    </span>
                  </header>

                  <div
                    data-day-col-body={item.date}
                    class="day-col-scroll paper-ruled ledger-spine flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto py-2.5 pr-2.5"
                  >
                    <div class="px-1 text-note text-ink-muted">
                      {t('No entries recorded on {0} yet.', item.date)}
                    </div>
                    {@render pendingPasteSlot()}
                  </div>
                </section>
              {:else if item.kind === 'day'}
                {@const weekday = formatIsoWeekday(item.date)}
                {@const isDraftTarget = !isOutOfFilterDraft && activeDraftDate === item.date}
                {@const isDayJustPasted = lastPastedTx?.date === item.date}
                {@const scopeRows = isBooksMode ? ledger.archiveMonthRows : ledger.registerRows}
                {@const scopeEnd = isBooksMode
                  ? ledger.archiveMonthTotalCount
                  : ledger.registerPageEnd}
                {@const hasUnloadedContinuation =
                  item.endIndex + 1 < scopeEnd && !scopeRows.has(item.endIndex + 1)}
                {@const dayLimitKey = `${isBooksMode ? (ledger.openArchiveMonth ?? 'books') : `days:${ledger.registerPage}`}:${item.date}`}
                {@const baseDayLimit = dayRowLimits[dayLimitKey] ?? INITIAL_ROWS_PER_DAY}
                {@const selectedWithinDay =
                  activeSelectedIndex >= item.startIndex && activeSelectedIndex <= item.endIndex
                    ? activeSelectedIndex - item.startIndex + 1
                    : 0}
                {@const effectiveDayLimit = Math.max(baseDayLimit, selectedWithinDay)}
                {@const slicedDay = sliceDaySections(item.sections, effectiveDayLimit)}
                {@const remainingLoadedInDay = slicedDay.totalLoadedCount - slicedDay.renderedCount}
                <section
                  data-day-group={item.date}
                  data-draft-target={isDraftTarget ? 'true' : undefined}
                  class="flex h-full flex-col overflow-hidden rounded-[3px] border bg-paper shadow-[0_1px_3px_rgba(28,25,22,0.08)] {isDraftTarget
                    ? 'border-accent'
                    : 'border-border'}"
                  style="width: {columnWidthPx}px;"
                >
                  <!-- Sticky Day Folio Header -->
                  <header
                    class="accounting-double-rule flex shrink-0 items-baseline justify-between gap-2 px-3 py-2 select-none {isDraftTarget
                      ? 'bg-accent-soft/55'
                      : 'bg-paper'}"
                  >
                    <div class="flex shrink-0 items-baseline gap-1.5">
                      <span
                        class="ink-display whitespace-nowrap text-title leading-[1.15] tracking-[0.01em] text-ink"
                      >
                        {item.date}
                      </span>
                      {#if weekday}
                        <span
                          class="num text-caption font-bold uppercase tracking-[0.06em] {isDraftTarget
                            ? 'text-accent'
                            : 'text-ink-secondary'}"
                        >
                          {weekday}
                        </span>
                      {/if}
                    </div>

                    <div
                      class="num flex min-w-0 flex-wrap justify-end gap-x-1.5 text-right text-caption uppercase tracking-[0.06em] text-ink-muted"
                    >
                      <span>
                        {#if item.txCount > 0}
                          {item.txCount}{hasUnloadedContinuation ? '+' : ''}
                          {item.txCount === 1 && !hasUnloadedContinuation ? t('tx') : t('txs')}
                        {/if}
                        {#if item.txCount > 0 && item.balanceCount > 0}
                          ·
                        {/if}
                        {#if item.balanceCount > 0}
                          {item.balanceCount} {item.balanceCount === 1 ? t('bal') : t('bals')}
                        {/if}
                      </span>
                      <span class="font-bold text-ink-secondary">
                        № {String(item.folioNumber).padStart(4, '0')}
                      </span>
                    </div>
                  </header>

                  <!-- Cotton Paper Folio Body with 24px Ruled Lines & Vermilion Spine (Hidden Native Scrollbar + Rubber-Band Edge Stretch) -->
                  <div
                    data-day-col-body={item.date}
                    onscroll={(e) =>
                      handleDayColBodyScroll(
                        e,
                        dayLimitKey,
                        effectiveDayLimit,
                        slicedDay.renderedCount,
                        slicedDay.totalLoadedCount,
                        item.endIndex,
                        hasUnloadedContinuation,
                      )}
                    class="day-col-scroll paper-ruled ledger-spine min-h-0 flex-1 overflow-y-auto py-2.5 pr-2.5"
                  >
                    <div
                      data-day-col-stretch={stretchColKey === item.date && stretchOffsetPx !== 0
                        ? 'true'
                        : undefined}
                      class="flex flex-col gap-2 {stretchColKey === item.date && stretchActive
                        ? 'day-col-stretch-active'
                        : 'day-col-stretch'}"
                      style={stretchColKey === item.date && stretchOffsetPx !== 0
                        ? `transform: translate3d(0, ${stretchOffsetPx}px, 0);`
                        : undefined}
                    >
                      {#each slicedDay.sections as section, sIdx (`${item.key}:${section.kind}:${sIdx}`)}
                        {#if section.kind === 'balances'}
                          <div class="flex flex-col gap-1.5">
                            {#each section.items as entry (entry.rowIndex)}
                              {@const bal = entry.row.balanceAssertion!}
                              {@const isSelected = activeSelectedIndex === entry.rowIndex}
                              {@const accInfo = parsePostingAccountDisplay(
                                bal.account,
                                knownOwners,
                                ownerEmojis,
                              )}
                              <div
                                role="option"
                                aria-selected={isSelected}
                                tabindex="-1"
                                data-row-index={entry.rowIndex}
                                onmousedown={(event) => selectRowIndex(event, entry.rowIndex)}
                                class="group flex flex-col gap-1 rounded-[1.5px] border border-dashed px-2.5 py-1.5 text-note {bal.passed
                                  ? 'border-positive/60 bg-positive-soft text-ink'
                                  : 'border-negative/65 bg-negative-soft text-ink'} {isSelected
                                  ? 'register-selected'
                                  : ''}"
                              >
                                <div
                                  class="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1"
                                >
                                  <div class="flex min-w-0 items-center gap-1.5">
                                    <span
                                      class="num inline-flex shrink-0 items-center gap-1 text-caption font-bold uppercase tracking-[0.06em] {bal.passed
                                        ? 'text-positive'
                                        : 'text-negative'}"
                                    >
                                      <Icon
                                        name={bal.passed ? 'check-circle' : 'alert-octagon'}
                                        size={10.5}
                                      />
                                      {bal.passed ? t('EOD PASS') : t('EOD MISMATCH')}
                                    </span>
                                    <OwnerBadge info={accInfo} size="sm" emptyPlaceholder="none" />
                                    <button
                                      type="button"
                                      onclick={(e) => {
                                        e.stopPropagation();
                                        void ledger.openAccountView(bal.account);
                                      }}
                                      title={t('Open Single Account view: {0}', bal.account)}
                                      class="truncate font-bold text-ink hover:text-accent"
                                    >
                                      {accInfo.owner ? accInfo.shortName : bal.account}
                                    </button>
                                  </div>

                                  <div class="ml-auto flex shrink-0 items-center gap-1.5">
                                    <span class="num text-compact font-bold text-ink">
                                      {formatAmountDisplay(bal.expected, {
                                        minDecimals: defaultDisplayDecimals(bal.currency),
                                      })}
                                      <span
                                        class="ml-0.5 text-caption font-bold uppercase text-ink-muted"
                                      >
                                        {bal.currency}
                                      </span>
                                    </span>
                                    {#if !ledger.isMutationsLocked}
                                      <button
                                        type="button"
                                        onclick={(e) => {
                                          e.stopPropagation();
                                          void ledger.removeBalanceAssertion(bal.id);
                                        }}
                                        aria-label={t('Delete balance assertion')}
                                        class="rounded-[1.5px] p-0.5 text-ink-muted opacity-0 hover:bg-slip hover:text-negative group-hover:opacity-100 {isSelected
                                          ? 'opacity-100'
                                          : ''}"
                                        title={t('Delete balance assertion')}
                                      >
                                        <Icon name="trash" size={11.5} />
                                      </button>
                                    {/if}
                                  </div>
                                </div>

                                {#if !bal.passed}
                                  <div class="num text-right text-note font-bold text-negative">
                                    {t(
                                      'actual {0} (Δ {1})',
                                      formatAmountDisplay(bal.actual),
                                      formatAmountDisplay(bal.difference, { showPlus: true }),
                                    )}
                                  </div>
                                {/if}
                              </div>
                            {/each}
                          </div>
                        {:else}
                          <div class="flex flex-col gap-2">
                            {#each section.items as entry (entry.rowIndex)}
                              {@const tx = entry.row.transaction!}
                              {@const isSelected = activeSelectedIndex === entry.rowIndex}
                              {@const isDetachedEditing =
                                editingTxId !== null && editingTxId === tx.id}
                              {@const isCardJustPasted =
                                isDayJustPasted &&
                                (lastPastedTx?.id === tx.id ||
                                  (lastPastedTx?.id === null && entry === section.items[0]))}
                              {@const visiblePostings = showAutoTrading
                                ? tx.postings
                                : tx.postings.filter((p) => !p.autoTrading)}
                              {@const hiddenAutoCount = tx.postings.length - visiblePostings.length}
                              {@const hasHeader =
                                Boolean(tx.memo) ||
                                tx.status === 'pending' ||
                                tx.kind === 'exchange' ||
                                hiddenAutoCount > 0}
                              {@const hasFooter = tx.tags.length > 0 || Boolean(tx.project)}

                              {#if isDetachedEditing}
                                <div
                                  role="option"
                                  aria-selected={isSelected}
                                  tabindex="-1"
                                  data-tx-card={tx.id}
                                  data-detached-slot="true"
                                  data-row-index={entry.rowIndex}
                                  onmousedown={(event) => selectRowIndex(event, entry.rowIndex)}
                                  class="flex flex-col gap-1 rounded-[2px] border border-dashed border-accent bg-accent-soft/55 px-2.5 py-3 text-note text-accent select-none"
                                >
                                  <div class="flex items-center justify-between gap-2">
                                    <span
                                      class="num text-caption font-bold uppercase tracking-[0.08em]"
                                    >
                                      {t('Detached for Editing')}
                                    </span>
                                    <span class="num text-caption">{t('id {0}', tx.id)}</span>
                                  </div>
                                  <div class="ink-display truncate text-lead text-ink/75">
                                    {tx.memo || t('Editing in NO.80 PRESS →')}
                                  </div>
                                </div>
                              {:else}
                                <div
                                  role="option"
                                  aria-selected={isSelected}
                                  tabindex="-1"
                                  data-tx-card={tx.id}
                                  data-row-index={entry.rowIndex}
                                  onmousedown={(event) => selectRowIndex(event, entry.rowIndex)}
                                  ondblclick={() => ledger.openEditTransaction(tx)}
                                  class="group relative flex min-w-0 flex-col rounded-[2px] border border-t-2 px-2.5 py-2 shadow-[0_1px_2px_rgba(28,25,22,0.06)] {isCardJustPasted
                                    ? 'animate-slip-land'
                                    : ''} {isSelected
                                    ? 'register-selected border-t-accent'
                                    : 'border-border border-t-ink bg-slip hover:border-border-strong'}"
                                >
                                  <!-- Headerless slips: hover corner-docked action strip inside slip bounds -->
                                  {#if !hasHeader}
                                    <div
                                      class="pointer-events-none absolute right-0 top-0 z-10 flex items-center gap-0.5 rounded-bl-[1.5px] border-b border-l border-border bg-slip px-1 py-0.5 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100"
                                    >
                                      <TxRowActions {tx} iconSize={11} includeTestId={true} />
                                    </div>
                                  {/if}

                                  <!-- Optional Slip Header: Status Stamp / FX Stamp / Ink Title / Hover Actions -->
                                  {#if hasHeader}
                                    <div
                                      class="mb-1 flex min-w-0 items-center justify-between gap-1.5 border-b border-dashed border-border pb-1"
                                    >
                                      <div class="flex min-w-0 items-center gap-1.5">
                                        {#if tx.status === 'pending'}
                                          <span
                                            class="num inline-flex shrink-0 items-center rounded-[1.5px] border border-dashed border-warning/55 bg-warning-soft px-1 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-warning"
                                            title={t('Pending')}
                                          >
                                            {t('Pending')}
                                          </span>
                                        {/if}

                                        {#if tx.kind === 'exchange'}
                                          <span
                                            class="num inline-flex shrink-0 items-center gap-0.5 rounded-[1.5px] border border-dashed border-exchange/55 bg-exchange-soft px-1 py-[1px] text-caption font-bold uppercase tracking-[0.06em] text-exchange"
                                          >
                                            <Icon name="arrows-exchange" size={9.5} />
                                            {t('FX')}
                                          </span>
                                        {/if}

                                        {#if tx.memo}
                                          <span
                                            class="ink-display min-w-0 line-clamp-2 wrap-anywhere text-lead leading-[1.35] text-ink"
                                            title={tx.memo}
                                          >
                                            {tx.memo}
                                          </span>
                                        {/if}

                                        {#if hiddenAutoCount > 0}
                                          <span
                                            class="num shrink-0 rounded-[1.5px] border border-dashed border-exchange/40 bg-exchange-soft px-1 py-[1px] text-caption font-bold text-exchange"
                                            title={t(
                                              'Symmetric auto-generated Equity:Trading legs ensuring per-currency zero sum',
                                            )}
                                          >
                                            {t('+{0} trading', hiddenAutoCount)}
                                          </span>
                                        {/if}
                                      </div>

                                      <div
                                        class="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100 {isSelected
                                          ? 'opacity-100'
                                          : ''}"
                                      >
                                        <TxRowActions {tx} iconSize={11} includeTestId={true} />
                                      </div>
                                    </div>
                                  {/if}

                                  <!-- Posting Rows: All visible business legs rendered directly in vertical folio -->
                                  <div class="flex min-w-0 flex-col gap-1.5 py-0.5">
                                    {#each visiblePostings as p, pIdx (pIdx)}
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
                                        class="flex min-w-0 flex-col gap-0.5 {p.autoTrading
                                          ? 'opacity-65'
                                          : ''}"
                                      >
                                        <div class="flex min-w-0 items-baseline gap-1.5">
                                          <span
                                            class="h-[5px] w-[5px] shrink-0 self-center rounded-[1px] {rootDotClass(
                                              accInfo.rootType,
                                            )}"
                                            title={rootLabel(accInfo.rootType)}
                                          ></span>

                                          {#if hasOwnerColumn}
                                            <span class="self-center">
                                              <OwnerBadge
                                                info={accInfo}
                                                size={isCompactDensity ? 'sm' : 'md'}
                                                showTrading={true}
                                                tradingOverride={p.autoTrading}
                                                testAttr="register"
                                              />
                                            </span>
                                          {/if}

                                          <button
                                            type="button"
                                            onclick={(e) => {
                                              e.stopPropagation();
                                              void ledger.openAccountView(p.account);
                                            }}
                                            title={t('Open Single Account view: {0}', p.account)}
                                            class="max-w-[56%] shrink truncate text-left leading-[1.4] hover:text-accent {isCompactDensity
                                              ? 'text-compact'
                                              : 'text-body'} {p.autoTrading
                                              ? 'text-exchange'
                                              : 'text-ink'}"
                                          >
                                            {accInfo.shortName}
                                          </button>

                                          {#if p.autoTrading}
                                            <span
                                              class="num shrink-0 rounded-[1.5px] border border-dashed border-exchange/45 bg-exchange-soft px-1 text-caption font-bold uppercase text-exchange"
                                            >
                                              auto
                                            </span>
                                          {/if}

                                          {#each p.links ?? [] as link (link)}
                                            <LinkBadge
                                              {link}
                                              size="xs"
                                              active={ledger.filter.link === link}
                                              dataPostingLink={true}
                                              onclick={(e) => {
                                                e.stopPropagation();
                                                void ledger.filterByLink(link);
                                              }}
                                            />
                                          {/each}

                                          <span class="slip-dots" aria-hidden="true"></span>

                                          <div
                                            class="num inline-flex shrink-0 items-baseline justify-end whitespace-nowrap leading-[1.1] {hero.tone ===
                                            'positive'
                                              ? 'text-positive'
                                              : hero.tone === 'negative'
                                                ? 'text-negative'
                                                : 'text-ink-muted'}"
                                            title={hero.exprText
                                              ? `${hero.plainText} ${p.currency} (${hero.exprText})`
                                              : `${hero.plainText} ${p.currency}`}
                                          >
                                            <span class="ink-display inline-flex items-baseline">
                                              {#if hero.sign}
                                                <span
                                                  class="mr-[0.5px] {isCompactDensity
                                                    ? 'text-body'
                                                    : 'text-lead'}"
                                                >
                                                  {hero.sign}
                                                </span>
                                              {/if}
                                              <span
                                                class={isCompactDensity
                                                  ? 'text-lead'
                                                  : isWideDensity
                                                    ? 'text-amount'
                                                    : 'text-section'}
                                              >
                                                {hero.intPart}
                                              </span>
                                              {#if hero.fracPart}
                                                <span
                                                  class="text-body {hero.fracIsZero
                                                    ? 'opacity-55'
                                                    : 'opacity-90'}"
                                                >
                                                  {hero.fracPart}
                                                </span>
                                              {/if}
                                            </span>
                                            <span
                                              class="ml-1 inline-block min-w-[23px] text-right text-caption font-bold uppercase tracking-[0.04em] text-ink-muted"
                                            >
                                              {p.currency}
                                            </span>
                                          </div>
                                        </div>

                                        {#if hasSubLine}
                                          <div
                                            class="flex min-w-0 flex-wrap items-center gap-1 pl-[11px] text-note leading-[1.35] text-ink-muted"
                                          >
                                            {#if p.payee}
                                              <button
                                                type="button"
                                                onclick={(e) => {
                                                  e.stopPropagation();
                                                  void ledger.setFilter({ payee: p.payee });
                                                }}
                                                title={t('Filter by payee: {0}', p.payee)}
                                                class="max-w-full truncate text-ink-secondary hover:text-accent"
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
                                                title={t('Posting-level Tag')}
                                                class="num shrink-0 rounded-[1.5px] bg-surface-subtle px-1 text-caption text-ink-muted hover:text-ink"
                                              >
                                                #{pTag}
                                              </button>
                                            {/each}

                                            {#if p.memo}
                                              <span class="min-w-0 truncate" title={p.memo}>
                                                {p.memo}
                                              </span>
                                            {/if}

                                            {#if hero.exprText}
                                              <span
                                                class="num min-w-0 truncate text-caption text-warning"
                                                title={t(
                                                  'Raw posting expression: {0}',
                                                  hero.exprText,
                                                )}
                                              >
                                                ({hero.exprText})
                                              </span>
                                            {/if}
                                          </div>
                                        {/if}
                                      </div>
                                    {/each}
                                  </div>

                                  <!-- Bottom Footer: Square #tags at bottom-left, Project stamp at bottom-right -->
                                  {#if hasFooter}
                                    <div
                                      class="mt-1.5 flex min-h-[18px] min-w-0 items-center justify-between gap-1.5 border-t border-dashed border-border pt-1"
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
                                            class="num inline-flex shrink-0 items-center rounded-[1.5px] border border-border bg-paper px-1 py-[1px] text-caption text-ink-secondary hover:border-border-strong hover:text-ink"
                                            title={t('Transaction-level Tag')}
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
                                            class="num inline-flex max-w-full items-center gap-1 truncate rounded-[1.5px] border border-dashed border-accent/45 bg-accent-soft/65 px-1.5 py-[1px] text-caption font-bold text-accent hover:border-accent"
                                            title={t('Transaction-level Project: {0}', tx.project)}
                                          >
                                            <span
                                              class="h-[4px] w-[4px] shrink-0 rounded-[1px] bg-accent"
                                            ></span>
                                            <span class="truncate">{tx.project}</span>
                                          </button>
                                        </div>
                                      {/if}
                                    </div>
                                  {/if}
                                </div>
                              {/if}
                            {/each}
                          </div>
                        {/if}
                      {/each}

                      {#if remainingLoadedInDay > 0 || hasUnloadedContinuation}
                        <button
                          type="button"
                          data-testid="day-col-load-more"
                          onclick={() =>
                            expandDayColumnRows(
                              dayLimitKey,
                              effectiveDayLimit,
                              slicedDay.totalLoadedCount,
                              item.endIndex,
                              hasUnloadedContinuation,
                            )}
                          class="num mt-0.5 flex items-center justify-center gap-1.5 rounded-[1.5px] border border-dashed border-border-strong bg-slip/85 px-2.5 py-1.5 text-note font-bold text-ink-secondary hover:border-accent hover:text-accent"
                        >
                          {#if remainingLoadedInDay > 0}
                            <span>
                              {t(
                                'Show more ({0} / {1} loaded{2})',
                                slicedDay.renderedCount,
                                slicedDay.totalLoadedCount,
                                hasUnloadedContinuation ? '+' : '',
                              )}
                            </span>
                          {:else}
                            <span
                              >{t(
                                'Load next entries ({0} more)',
                                scopeEnd - item.endIndex - 1,
                              )}</span
                            >
                          {/if}
                        </button>
                      {/if}

                      {#if isDraftTarget}
                        {@render pendingPasteSlot()}
                      {/if}
                    </div>
                  </div>
                </section>
              {/if}
            </div>
          {/each}

          <!-- Sticky Left-Edge Opened Book Spine Track: stays pinned at left while scrolling rightward through the open month -->
          {#if openBookStickySpan}
            {@const openEntries =
              openBookStickySpan.bucket.txCount + openBookStickySpan.bucket.balanceCount}
            <div
              data-sticky-book-track={openBookStickySpan.yearMonth}
              class="pointer-events-none absolute top-0 bottom-0 z-25"
              style="left: {openBookStickySpan.startPx}px; width: {openBookStickySpan.widthPx}px;"
            >
              <div
                class="pointer-events-auto sticky top-0 left-0 h-full"
                style="width: {OPENED_BOOK_COVER_WIDTH_PX}px;"
              >
                <button
                  type="button"
                  data-opened-book={openBookStickySpan.yearMonth}
                  data-close-month-spine={openBookStickySpan.yearMonth}
                  data-testid="close-opened-book"
                  onclick={() => ledger.closeArchiveMonth()}
                  style="width: {OPENED_BOOK_COVER_WIDTH_PX}px;"
                  title={t(
                    'Fold {0} {1} book closed',
                    formatMonthFull(openBookStickySpan.bucket.month),
                    openBookStickySpan.bucket.year,
                  )}
                  class="animate-book-spread book-open-cover group flex h-full cursor-pointer flex-col items-center justify-between rounded-l-[3px] rounded-r-[1.5px] border border-ink py-2.5 hover:opacity-92"
                >
                  <div class="mx-1.5 h-[4px] w-[70%] border-y border-current/35"></div>

                  <div class="mt-1.5 flex flex-col items-center px-1 text-center">
                    <span class="num text-stamp opacity-70">
                      {openBookStickySpan.bucket.year}
                    </span>
                    <span class="ink-display mt-0.5 text-total leading-none">
                      {String(openBookStickySpan.bucket.month).padStart(2, '0')}
                    </span>
                    <span
                      class="num mt-0.5 text-stamp font-bold uppercase tracking-[0.12em] opacity-85"
                    >
                      {formatMonthShort(openBookStickySpan.bucket.month)}
                    </span>
                  </div>

                  <div class="my-auto flex flex-1 flex-col items-center justify-center gap-2 py-2">
                    <span
                      class="num text-stamp font-bold uppercase tracking-[0.14em] opacity-80 group-hover:opacity-100"
                      style="writing-mode: vertical-rl;"
                    >
                      {t('FOLD BOOK')}
                    </span>
                    <Icon
                      name="chevron-left"
                      size={12}
                      class="opacity-75 group-hover:opacity-100"
                    />
                  </div>

                  <div class="flex flex-col items-center gap-0.5 pb-1">
                    <span class="num text-caption font-bold">{openEntries}</span>
                    <span class="num text-stamp uppercase opacity-70">
                      {t('{0}d', openBookStickySpan.bucket.dayCount)}
                    </span>
                  </div>

                  <div class="mx-1.5 h-[4px] w-[70%] border-y border-current/35"></div>
                </button>
              </div>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!-- State C: Floating Read-Only Out-of-Filter / Out-of-Page Folio Preview aligned left of centered NO.80 PRESS (or centered on narrow viewports) -->
    {#if activeDraftDate && isOutOfFilterDraft}
      {@const preview =
        ledger.draftDatePreview?.date === activeDraftDate ? ledger.draftDatePreview : null}
      {@const previewWeekday = formatIsoWeekday(activeDraftDate)}
      <div
        data-testid="out-of-filter-folio-preview-lane"
        data-layout-mode={printerLayout.mode}
        style="left: {Math.round(printerLayout.targetLeftPx)}px;"
        class="pointer-events-auto absolute top-0 bottom-0 z-30 flex py-2.5"
      >
        <section
          data-testid="out-of-filter-folio-preview"
          data-preview-date={activeDraftDate}
          class="flex h-full flex-col overflow-hidden rounded-[3px] border border-dashed border-warning/75 bg-paper shadow-[0_6px_22px_rgba(28,25,22,0.18)]"
          style="width: {columnWidthPx}px;"
        >
          <div
            class="border-b border-dashed border-warning/55 bg-warning-soft px-2.5 py-1 text-caption font-bold uppercase tracking-[0.06em] text-warning select-none"
          >
            {t('Out of current filter/page · Read-only preview {0}', activeDraftDate)}
          </div>

          <header
            class="accounting-double-rule flex shrink-0 items-baseline justify-between gap-2 bg-paper px-3 py-2 select-none"
          >
            <div class="flex shrink-0 items-baseline gap-1.5">
              <span
                class="ink-display whitespace-nowrap text-title leading-[1.15] tracking-[0.01em] text-ink"
              >
                {activeDraftDate}
              </span>
              {#if previewWeekday}
                <span class="num text-caption font-bold uppercase tracking-[0.06em] text-ink-muted">
                  {previewWeekday}
                </span>
              {/if}
            </div>
            <span class="num text-caption font-bold uppercase text-ink-muted">
              {#if !preview || preview.loading}
                {t('Loading...')}
              {:else if preview.error}
                {t('Error')}
              {:else}
                {preview.totalCount} {preview.totalCount === 1 ? t('entry') : t('entries')}
              {/if}
            </span>
          </header>

          <div
            data-day-col-body={activeDraftDate}
            class="day-col-scroll paper-ruled ledger-spine min-h-0 flex-1 overflow-y-auto py-2.5 pr-2.5"
          >
            <div
              data-day-col-stretch={stretchColKey === activeDraftDate && stretchOffsetPx !== 0
                ? 'true'
                : undefined}
              class="flex flex-col gap-2 {stretchColKey === activeDraftDate && stretchActive
                ? 'day-col-stretch-active'
                : 'day-col-stretch'}"
              style={stretchColKey === activeDraftDate && stretchOffsetPx !== 0
                ? `transform: translate3d(0, ${stretchOffsetPx}px, 0);`
                : undefined}
            >
              {#if !preview || preview.loading}
                <div class="h-16 animate-pulse rounded-[2px] border border-border bg-slip"></div>
              {:else if preview.error}
                <div
                  data-testid="folio-preview-error"
                  role="alert"
                  class="rounded-[1.5px] border border-dashed border-negative/60 bg-negative-soft px-2.5 py-2 text-note text-negative"
                >
                  {t('Preview unavailable: {0}', preview.error)}
                </div>
              {:else if preview.rows.length === 0}
                <div class="px-1 text-note text-ink-muted">
                  {t('No existing ledger entries on {0}.', activeDraftDate)}
                </div>
              {:else}
                {#each preview.rows as pRow, pRowIdx (pRowIdx)}
                  {#if pRow.kind === 'transaction' && pRow.transaction}
                    {@const pTx = pRow.transaction}
                    {@const pPostings = pTx.postings.filter((p) => !p.autoTrading)}
                    <div
                      class="flex flex-col gap-1 rounded-[2px] border border-border border-t-2 border-t-ink/60 bg-slip/90 px-2.5 py-1.5 opacity-90"
                    >
                      {#if pTx.memo}
                        <div
                          class="ink-display truncate border-b border-dashed border-border pb-0.5 text-body text-ink"
                        >
                          {pTx.memo}
                        </div>
                      {/if}
                      {#each pPostings as p, lIdx (lIdx)}
                        {@const pAccInfo = parsePostingAccountDisplay(
                          p.account,
                          knownOwners,
                          ownerEmojis,
                        )}
                        {@const pHero = formatHeroAmount(p.amount, p.currency)}
                        <div class="flex min-w-0 items-baseline gap-1.5 text-compact">
                          <span
                            class="h-[5px] w-[5px] shrink-0 self-center rounded-[1px] {rootDotClass(
                              pAccInfo.rootType,
                            )}"
                          ></span>
                          <span class="truncate text-ink-secondary">{pAccInfo.shortName}</span>
                          <span class="slip-dots"></span>
                          <span
                            class="ink-display num shrink-0 text-lead {pHero.tone === 'positive'
                              ? 'text-positive'
                              : pHero.tone === 'negative'
                                ? 'text-negative'
                                : 'text-ink-muted'}"
                          >
                            {pHero.plainText}
                            <span class="num text-stamp text-ink-muted">{p.currency}</span>
                          </span>
                        </div>
                      {/each}
                    </div>
                  {:else if pRow.kind === 'balance' && pRow.balanceAssertion}
                    {@const pBal = pRow.balanceAssertion}
                    <div
                      class="flex items-center justify-between gap-2 rounded-[1.5px] border border-dashed border-positive/55 bg-positive-soft px-2 py-1 text-note"
                    >
                      <span class="truncate font-bold text-ink">{pBal.account}</span>
                      <span class="num shrink-0 font-bold text-positive">
                        {pBal.expected}
                        {pBal.currency}
                      </span>
                    </div>
                  {/if}
                {/each}
              {/if}

              {@render pendingPasteSlot()}
            </div>
          </div>
        </section>
      </div>
    {/if}
  </div>

  {#if !isBooksMode && ledger.registerTotalPages > 1}
    <PaginationBar
      page={ledger.registerPage}
      totalPages={ledger.registerTotalPages}
      pageStart={ledger.registerPageStart}
      pageEnd={ledger.registerPageEnd}
      totalCount={ledger.registerTotalCount}
      pageSize={REGISTER_VIEW_PAGE_SIZE}
      variant="full"
      ariaLabel={t('Register pages')}
      onPageChange={goToPage}
    />
  {/if}
</div>
