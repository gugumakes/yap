import type {
  IsoDate,
  RegisterFilter,
  RegisterMonthBucketDto,
  RegisterRowDto,
} from '../../api/types';
import { getRowDate } from '../../lib/ledger/account';

export {
  accountRootType,
  detectKnownOwners,
  getRowDate,
  isTradingAccount,
  parsePostingAccountDisplay,
  rootDotClass,
  type PostingAccountDisplay,
} from '../../lib/ledger/account';
export { formatHeroAmount, type HeroAmountDisplay } from '../../lib/ledger/currency';

export type DayColumnDensity = 'compact' | 'standard' | 'wide';

export const DAY_COLUMN_GAP_PX = 12;
export const MONTH_DIVIDER_WIDTH_PX = 28;
export const OPENED_BOOK_COVER_WIDTH_PX = 56;
export const OPENED_BOOK_ENDCAP_WIDTH_PX = 14;
export const PRINTER_WIDTH_WIDE_PX = 424;
export const PRINTER_WIDTH_COMPACT_PX = 396;
export const PRINTER_WIDE_BREAKPOINT_PX = 1200;
export const PRINTER_DOCK_GAP_PX = 16;

export type PrinterAlignmentMode = 'left-of-center-printer' | 'paired-center' | 'center-overlap';

export interface PrinterDockLayout {
  mode: PrinterAlignmentMode;
  printerWidthPx: number;
  /** Horizontal offset from exact viewport center (0 = dead-center; positive = minimal right nudge on medium viewports so the full day fits unobstructed on the left) */
  printerShiftFromCenterPx: number;
  /** Left edge of NO.80 PRESS in scroller/viewport coordinates */
  printerLeftPx: number;
  /** Ideal left edge of the target day/spine column in scroller/viewport coordinates */
  targetLeftPx: number;
  /** Leading virtualizer slack needed in flat Days mode so item 0 can reach targetLeftPx */
  leadingSlackPx: number;
  /** Trailing virtualizer slack needed so even the last column can scroll to targetLeftPx */
  trailingSlackPx: number;
}

/**
 * Computes responsive horizontal placement for the bottom-centered `NO.80 PRESS` printer
 * and its synced target day/spine column:
 * 1. Wide viewports (`left-of-center-printer`): printer stays dead-center; target sits flush
 *    to the printer's left with `gap` clearance and zero overlap.
 * 2. Medium viewports (`paired-center`): when `[target + gap + printer]` still fits side-by-side
 *    inside the safe viewport span, nudges the printer rightward by ONLY the exact pixel deficit
 *    so the target day stays 100% unobstructed on the left while keeping the printer near center.
 * 3. Narrow viewports (`center-overlap`): when side-by-side cannot fit at all, both printer and
 *    target day center horizontally so the entire day column stays within viewport bounds.
 */
export function computePrinterAndTargetLayout(params: {
  viewportWidth: number;
  targetItemWidth: number;
  scrollerPadX?: number;
  stickyLeftReserve?: number;
  gap?: number;
}): PrinterDockLayout {
  const {
    viewportWidth,
    targetItemWidth,
    scrollerPadX = 12,
    stickyLeftReserve = 0,
    gap = PRINTER_DOCK_GAP_PX,
  } = params;

  if (viewportWidth <= 0) {
    return {
      mode: 'left-of-center-printer',
      printerWidthPx: PRINTER_WIDTH_WIDE_PX,
      printerShiftFromCenterPx: 0,
      printerLeftPx: 0,
      targetLeftPx: scrollerPadX + stickyLeftReserve,
      leadingSlackPx: 0,
      trailingSlackPx: PRINTER_WIDTH_WIDE_PX + gap * 2,
    };
  }

  const basePrinterW =
    viewportWidth >= PRINTER_WIDE_BREAKPOINT_PX ? PRINTER_WIDTH_WIDE_PX : PRINTER_WIDTH_COMPACT_PX;
  const printerWidthPx = Math.min(basePrinterW, Math.max(0, viewportWidth - scrollerPadX * 2));
  const centeredPrinterLeft = Math.max(
    scrollerPadX,
    Math.floor((viewportWidth - printerWidthPx) / 2),
  );

  const minTargetLeft = scrollerPadX + stickyLeftReserve;
  const maxRightEdge = Math.max(minTargetLeft, viewportWidth - scrollerPadX);
  const availableWidth = Math.max(0, maxRightEdge - minTargetLeft);

  // Tier 1: fits completely to the left of the dead-center printer
  const leftOfCenteredPrinter = centeredPrinterLeft - gap - targetItemWidth;
  if (leftOfCenteredPrinter >= minTargetLeft) {
    const targetLeftPx = leftOfCenteredPrinter;
    return {
      mode: 'left-of-center-printer',
      printerWidthPx,
      printerShiftFromCenterPx: 0,
      printerLeftPx: centeredPrinterLeft,
      targetLeftPx,
      leadingSlackPx: Math.max(0, Math.round(targetLeftPx - scrollerPadX)),
      trailingSlackPx: Math.max(
        0,
        Math.ceil(viewportWidth - scrollerPadX - (targetLeftPx + targetItemWidth)),
      ),
    };
  }

  // Tier 2: fits side-by-side without overlap by minimally nudging the printer rightward
  const pairWidth = targetItemWidth + gap + printerWidthPx;
  if (pairWidth <= availableWidth) {
    const targetLeftPx = minTargetLeft;
    const printerLeftPx = targetLeftPx + targetItemWidth + gap;
    return {
      mode: 'paired-center',
      printerWidthPx,
      printerShiftFromCenterPx: Math.max(0, Math.round(printerLeftPx - centeredPrinterLeft)),
      printerLeftPx,
      targetLeftPx,
      leadingSlackPx: Math.max(0, Math.round(targetLeftPx - scrollerPadX)),
      trailingSlackPx: Math.max(
        0,
        Math.ceil(viewportWidth - scrollerPadX - (targetLeftPx + targetItemWidth)),
      ),
    };
  }

  // Tier 3: truly narrow viewport -> printer dead-center & target day centered horizontally so the full day stays inside the frame
  const targetLeftPx =
    minTargetLeft + Math.max(0, Math.floor((availableWidth - targetItemWidth) / 2));
  return {
    mode: 'center-overlap',
    printerWidthPx,
    printerShiftFromCenterPx: 0,
    printerLeftPx: centeredPrinterLeft,
    targetLeftPx,
    leadingSlackPx: Math.max(0, Math.round(targetLeftPx - scrollerPadX)),
    trailingSlackPx: Math.max(
      0,
      Math.ceil(viewportWidth - scrollerPadX - (targetLeftPx + targetItemWidth)),
    ),
  };
}

export const MONTH_ABBR_EN = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const;

export const MONTH_FULL_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function formatMonthShort(month: number): string {
  return MONTH_ABBR_EN[month - 1] ?? String(month).padStart(2, '0');
}

export function formatMonthFull(month: number): string {
  return MONTH_FULL_EN[month - 1] ?? String(month).padStart(2, '0');
}

/**
 * Scales bound ledger spine thickness cleanly by monthly entry volume.
 */
export function resolveBookSpineWidth(entryCount: number): number {
  if (entryCount >= 60) return 88;
  if (entryCount >= 25) return 78;
  return 68;
}

/**
 * Returns exact `[YYYY-MM-01, YYYY-MM-DD]` calendar bounds for a `YYYY-MM` key (leap-year safe).
 */
export function monthDateBounds(yearMonth: string): { start: IsoDate; end: IsoDate } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(yearMonth);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    start: `${m[1]}-${m[2]}-01`,
    end: `${m[1]}-${m[2]}-${String(lastDay).padStart(2, '0')}`,
  };
}

/**
 * Intersects a global `RegisterFilter` with a single `YYYY-MM` calendar month window.
 */
export function clampFilterToMonth(filter: RegisterFilter, yearMonth: string): RegisterFilter {
  const bounds = monthDateBounds(yearMonth);
  if (!bounds) return filter;
  const dateFrom =
    filter.dateFrom && filter.dateFrom > bounds.start ? filter.dateFrom : bounds.start;
  const dateTo = filter.dateTo && filter.dateTo < bounds.end ? filter.dateTo : bounds.end;
  return {
    ...filter,
    dateFrom,
    dateTo,
  };
}

export function resolveDayColumnWidth(density: DayColumnDensity): number {
  switch (density) {
    case 'compact':
      return 292;
    case 'wide':
      return 368;
    case 'standard':
    default:
      return 324;
  }
}

export interface IndexedRegisterRow {
  rowIndex: number;
  row: RegisterRowDto;
}

export type DaySection =
  | { kind: 'transactions'; items: IndexedRegisterRow[] }
  | { kind: 'balances'; items: IndexedRegisterRow[] };

export type RegisterDayBlock = {
  kind: 'day';
  key: string;
  date: IsoDate;
  startIndex: number;
  endIndex: number;
  txCount: number;
  balanceCount: number;
  sections: DaySection[];
};

export type RegisterSkeletonBlock = {
  kind: 'skeleton';
  key: string;
  startIndex: number;
  endIndex: number;
  count: number;
};

export type RegisterVisualBlock = RegisterDayBlock | RegisterSkeletonBlock;

export type HorizontalLedgerItem =
  | (RegisterDayBlock & { folioNumber: number })
  | RegisterSkeletonBlock
  | {
      kind: 'month-divider';
      key: string;
      yearMonth: string;
      label: string;
    }
  | {
      kind: 'draft-day';
      key: string;
      date: IsoDate;
    };

export type BookshelfLedgerItem =
  | HorizontalLedgerItem
  | {
      kind: 'closed-spine';
      key: string;
      yearMonth: string;
      bucket: RegisterMonthBucketDto;
      isDraftVolume?: boolean;
    }
  | {
      kind: 'opened-book-cover';
      key: string;
      yearMonth: string;
      bucket: RegisterMonthBucketDto;
    }
  | {
      kind: 'opened-book-error';
      key: string;
      yearMonth: string;
      message: string;
    }
  | {
      kind: 'opened-book-endcap';
      key: string;
      yearMonth: string;
    };

export interface DraftDayBounds {
  minDate?: IsoDate | null;
  maxDate?: IsoDate | null;
  allowWhenEmpty?: boolean;
  hasUnloadedOlderRows?: boolean;
  hasUnloadedNewerRows?: boolean;
}

const DEFAULT_MAX_SKELETON_BLOCKS = 32;

/**
 * Counts distinct calendar dates present in the loaded rows of `[rangeStart, rangeEnd)`.
 */
export function countLoadedDistinctDates(
  rows: ReadonlyMap<number, RegisterRowDto>,
  rangeStart = 0,
  rangeEnd = Infinity,
): number {
  const dates = new Set<string>();
  for (const [idx, row] of rows) {
    if (idx < rangeStart || idx >= rangeEnd) continue;
    dates.add(getRowDate(row) ?? 'unknown');
  }
  return dates.size;
}

/**
 * Groups consecutive loaded register rows by calendar date into virtualizable day blocks,
 * while collapsing unloaded row index spans into bounded skeleton placeholder blocks
 * (preventing runaway horizontal track bloat on busy single days or huge months).
 * Preserves exact canonical `rowIndex` order across transactions and balance assertions.
 */
export function buildRegisterDayBlocks(
  totalCount: number,
  rows: ReadonlyMap<number, RegisterRowDto>,
  chunkCols = 4,
  rangeStart = 0,
  rangeEnd = totalCount,
  maxSkeletonBlocks: number = DEFAULT_MAX_SKELETON_BLOCKS,
): RegisterVisualBlock[] {
  if (totalCount <= 0) return [];
  const start = Math.max(0, Math.min(rangeStart, totalCount));
  const end = Math.max(start, Math.min(rangeEnd, totalCount));
  if (start >= end) return [];
  const chunkSize = Math.max(1, chunkCols);
  const skeletonBudget = Math.max(0, Math.floor(maxSkeletonBlocks));
  const blocks: RegisterVisualBlock[] = [];

  let i = start;
  while (i < end) {
    const row = rows.get(i);
    if (!row) {
      const gapStart = i;
      while (i < end && !rows.has(i)) {
        i++;
      }
      const gapEnd = i - 1;
      const gapLen = gapEnd - gapStart + 1;
      if (skeletonBudget === 0) {
        continue;
      }
      const rawCount = Math.ceil(gapLen / chunkSize);
      const step = rawCount <= skeletonBudget ? chunkSize : Math.ceil(gapLen / skeletonBudget);
      for (let cursor = gapStart; cursor <= gapEnd; cursor += step) {
        const bEnd = Math.min(gapEnd, cursor + step - 1);
        blocks.push({
          kind: 'skeleton',
          key: `skel:${cursor}`,
          startIndex: cursor,
          endIndex: bEnd,
          count: bEnd - cursor + 1,
        });
      }
      continue;
    }

    const date = getRowDate(row) ?? 'unknown';
    const startIndex = i;
    const sections: DaySection[] = [];
    let txCount = 0;
    let balanceCount = 0;

    while (i < end) {
      const next = rows.get(i);
      if (!next) break;
      const nextDate = getRowDate(next) ?? 'unknown';
      if (nextDate !== date) break;

      const sectionKind = next.kind === 'balance' ? 'balances' : 'transactions';
      if (sectionKind === 'balances') balanceCount++;
      else txCount++;

      const lastSection = sections[sections.length - 1];
      if (lastSection && lastSection.kind === sectionKind) {
        lastSection.items.push({ rowIndex: i, row: next });
      } else {
        sections.push({ kind: sectionKind, items: [{ rowIndex: i, row: next }] });
      }
      i++;
    }

    blocks.push({
      kind: 'day',
      key: `day:${date}:${startIndex}`,
      date,
      startIndex,
      endIndex: i - 1,
      txCount,
      balanceCount,
      sections,
    });
  }

  return blocks;
}

function formatMonthDividerLabel(yearMonth: string): string {
  if (yearMonth.length >= 7 && yearMonth[4] === '-') {
    return `${yearMonth.slice(0, 4)} · ${yearMonth.slice(5, 7)}`;
  }
  return yearMonth;
}

/**
 * Transforms day/skeleton blocks into horizontal folio columns:
 * - Assigns 1-based folio numbers (`№ 0001`) to each loaded day column.
 * - Optionally inserts a temporary `draft-day` column in chronological order when `draftDate`
 *   falls within the current span/bounds and has no existing entries.
 * - Inserts `28px` vertical `month-divider` strips (`YYYY · MM`) whenever adjacent dated columns cross months.
 */
export function buildHorizontalLedgerItems(
  blocks: readonly RegisterVisualBlock[],
  draftDate: IsoDate | null = null,
  sortDirection: 'desc' | 'asc' = 'desc',
  bounds?: DraftDayBounds,
): HorizontalLedgerItem[] {
  const dayBlocks = blocks.filter((b): b is RegisterDayBlock => b.kind === 'day');
  const hasExactDay = draftDate !== null && dayBlocks.some((b) => b.date === draftDate);

  let shouldInsertDraftDay = false;
  if (draftDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(draftDate) && !hasExactDay) {
    if (dayBlocks.length > 0) {
      let loadedMin = dayBlocks[0]!.date;
      let loadedMax = dayBlocks[0]!.date;
      for (const db of dayBlocks) {
        if (db.date < loadedMin) loadedMin = db.date;
        if (db.date > loadedMax) loadedMax = db.date;
      }
      const minDate = bounds?.minDate !== undefined ? bounds.minDate : loadedMin;
      const maxDate = bounds?.maxDate !== undefined ? bounds.maxDate : loadedMax;
      const afterMin = minDate === null || draftDate >= minDate;
      const beforeMax = maxDate === null || draftDate <= maxDate;
      const fallsIntoUnloadedOlder = Boolean(bounds?.hasUnloadedOlderRows) && draftDate < loadedMin;
      const fallsIntoUnloadedNewer = Boolean(bounds?.hasUnloadedNewerRows) && draftDate > loadedMax;
      shouldInsertDraftDay =
        afterMin && beforeMax && !fallsIntoUnloadedOlder && !fallsIntoUnloadedNewer;
    } else if (bounds?.allowWhenEmpty) {
      const afterMin = !bounds.minDate || draftDate >= bounds.minDate;
      const beforeMax = !bounds.maxDate || draftDate <= bounds.maxDate;
      shouldInsertDraftDay = afterMin && beforeMax;
    }
  }

  const staged: HorizontalLedgerItem[] = [];
  let draftInserted = false;

  for (const block of blocks) {
    if (block.kind === 'day') {
      if (
        shouldInsertDraftDay &&
        !draftInserted &&
        draftDate !== null &&
        (sortDirection === 'desc' ? draftDate > block.date : draftDate < block.date)
      ) {
        staged.push({
          kind: 'draft-day',
          key: `draft-day:${draftDate}`,
          date: draftDate,
        });
        draftInserted = true;
      }
      staged.push({
        ...block,
        folioNumber: block.startIndex + 1,
      });
    } else {
      staged.push(block);
    }
  }

  if (shouldInsertDraftDay && !draftInserted && draftDate !== null) {
    staged.push({
      kind: 'draft-day',
      key: `draft-day:${draftDate}`,
      date: draftDate,
    });
  }

  const output: HorizontalLedgerItem[] = [];
  let prevYearMonth: string | null = null;

  for (let idx = 0; idx < staged.length; idx++) {
    const item = staged[idx]!;
    if (item.kind === 'day' || item.kind === 'draft-day') {
      const ym = item.date.slice(0, 7);
      if (prevYearMonth !== null && ym !== prevYearMonth && /^\d{4}-\d{2}$/.test(ym)) {
        output.push({
          kind: 'month-divider',
          key: `month:${prevYearMonth}->${ym}:${idx}`,
          yearMonth: ym,
          label: formatMonthDividerLabel(ym),
        });
      }
      prevYearMonth = ym;
    }
    output.push(item);
  }

  return output;
}

/**
 * Builds the unified horizontal shelf item list for Bookshelf mode:
 * - Closed monthly ledger spines (`closed-spine`) for every collapsed month in the active year.
 * - Inline expansion for the single currently opened month (`opened-book-cover` + day columns + `opened-book-endcap`).
 * - Optional temporary dashed draft spine when the open POS printer targets an empty month in the active year.
 */
export function buildBookshelfLedgerItems(params: {
  yearMonths: readonly RegisterMonthBucketDto[];
  openMonth: string | null;
  openMonthDayBlocks: readonly RegisterVisualBlock[];
  openMonthLoading: boolean;
  openMonthError?: string | null;
  draftDate: IsoDate | null;
  sortDirection: 'desc' | 'asc';
  activeYear: number | null;
  openMonthBounds?: DraftDayBounds;
  allowDraftVolume?: boolean;
}): BookshelfLedgerItem[] {
  const {
    yearMonths,
    openMonth,
    openMonthDayBlocks,
    openMonthLoading,
    openMonthError = null,
    draftDate,
    sortDirection,
    activeYear,
    openMonthBounds,
    allowDraftVolume = true,
  } = params;

  const validDraft = draftDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(draftDate) ? draftDate : null;
  const draftYear = validDraft ? Number(validDraft.slice(0, 4)) : null;
  const draftYm = validDraft ? validDraft.slice(0, 7) : null;
  const hasDraftMonthBucket =
    draftYm !== null && yearMonths.some((bucket) => bucket.yearMonth === draftYm);

  const shouldInsertDraftSpine =
    allowDraftVolume &&
    validDraft !== null &&
    draftYm !== null &&
    draftYear !== null &&
    !hasDraftMonthBucket &&
    (activeYear === null || draftYear === activeYear);

  const draftBucket: RegisterMonthBucketDto | null =
    shouldInsertDraftSpine && draftYm !== null && draftYear !== null
      ? {
          year: draftYear,
          month: Number(draftYm.slice(5, 7)),
          yearMonth: draftYm,
          txCount: 0,
          balanceCount: 0,
          dayCount: 0,
          pendingCount: 0,
          failedAssertionCount: 0,
        }
      : null;

  const output: BookshelfLedgerItem[] = [];
  let draftSpineInserted = false;

  const pushDraftSpine = () => {
    if (!draftBucket || draftSpineInserted) return;
    output.push({
      kind: 'closed-spine',
      key: `draft-spine:${draftBucket.yearMonth}`,
      yearMonth: draftBucket.yearMonth,
      bucket: draftBucket,
      isDraftVolume: true,
    });
    draftSpineInserted = true;
  };

  for (const bucket of yearMonths) {
    if (
      draftBucket &&
      !draftSpineInserted &&
      (sortDirection === 'desc'
        ? draftBucket.yearMonth > bucket.yearMonth
        : draftBucket.yearMonth < bucket.yearMonth)
    ) {
      pushDraftSpine();
    }

    if (bucket.yearMonth === openMonth) {
      output.push({
        kind: 'opened-book-cover',
        key: `book-cover:${bucket.yearMonth}`,
        yearMonth: bucket.yearMonth,
        bucket,
      });

      if (openMonthLoading && openMonthDayBlocks.length === 0) {
        const skelCount = Math.min(3, Math.max(1, bucket.dayCount || 1));
        for (let k = 0; k < skelCount; k++) {
          output.push({
            kind: 'skeleton',
            key: `book-skel:${bucket.yearMonth}:${k}`,
            startIndex: 0,
            endIndex: 0,
            count: 1,
          });
        }
      } else if (openMonthError && openMonthDayBlocks.length === 0) {
        output.push({
          kind: 'opened-book-error',
          key: `book-err:${bucket.yearMonth}`,
          yearMonth: bucket.yearMonth,
          message: openMonthError,
        });
      } else {
        const monthDraft = validDraft && draftYm === bucket.yearMonth ? validDraft : null;
        const monthItems = buildHorizontalLedgerItems(
          openMonthDayBlocks,
          monthDraft,
          sortDirection,
          openMonthBounds,
        );
        for (const mi of monthItems) {
          if (mi.kind !== 'month-divider') {
            output.push(mi);
          }
        }
      }

      output.push({
        kind: 'opened-book-endcap',
        key: `book-endcap:${bucket.yearMonth}`,
        yearMonth: bucket.yearMonth,
      });
    } else {
      output.push({
        kind: 'closed-spine',
        key: `spine:${bucket.yearMonth}`,
        yearMonth: bucket.yearMonth,
        bucket,
      });
    }
  }

  pushDraftSpine();
  return output;
}

export function estimateHorizontalItemStride(
  item: BookshelfLedgerItem | undefined,
  density: DayColumnDensity,
): number {
  if (!item) return resolveDayColumnWidth(density) + DAY_COLUMN_GAP_PX;
  switch (item.kind) {
    case 'month-divider':
      return MONTH_DIVIDER_WIDTH_PX + DAY_COLUMN_GAP_PX;
    case 'closed-spine':
      return (
        resolveBookSpineWidth(item.bucket.txCount + item.bucket.balanceCount) + DAY_COLUMN_GAP_PX
      );
    case 'opened-book-cover':
      return OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX;
    case 'opened-book-endcap':
      return OPENED_BOOK_ENDCAP_WIDTH_PX + DAY_COLUMN_GAP_PX;
    default:
      return resolveDayColumnWidth(density) + DAY_COLUMN_GAP_PX;
  }
}

/**
 * Binary-searches the visual block containing `rowIndex`.
 */
export function findBlockIndexForRow(
  blocks: readonly RegisterVisualBlock[],
  rowIndex: number,
): number {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const block = blocks[mid]!;
    if (rowIndex < block.startIndex) {
      hi = mid - 1;
    } else if (rowIndex > block.endIndex) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Finds the horizontal item index (`day` or `skeleton`) containing `rowIndex`.
 */
export function findHorizontalItemIndexForRow(
  items: readonly BookshelfLedgerItem[],
  rowIndex: number,
): number {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'day' || item.kind === 'skeleton') {
      if (rowIndex >= item.startIndex && rowIndex <= item.endIndex) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Finds the horizontal item index (`day` or `draft-day`) matching `date`.
 */
export function findBlockIndexForDate(
  items: readonly BookshelfLedgerItem[],
  date: IsoDate,
): number {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if ((item.kind === 'day' || item.kind === 'draft-day') && item.date === date) {
      return i;
    }
  }
  return -1;
}

/**
 * Finds the horizontal item index (`closed-spine` or `opened-book-cover`) matching `yearMonth`.
 */
export function findBookshelfItemIndexForMonth(
  items: readonly BookshelfLedgerItem[],
  yearMonth: string,
): number {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (
      (item.kind === 'closed-spine' || item.kind === 'opened-book-cover') &&
      item.yearMonth === yearMonth
    ) {
      return i;
    }
  }
  return -1;
}

export interface OpenedBookStickySpan {
  yearMonth: string;
  bucket: RegisterMonthBucketDto;
  startPx: number;
  widthPx: number;
}

/**
 * Computes the horizontal pixel span (`startPx`, `widthPx`) for the single opened month book
 * so its spine cover can use native CSS `position: sticky; left: 0` across all day columns of
 * that month, staying pinned while scrolling rightward and gliding off smoothly as later books enter.
 */
export function computeOpenedBookStickySpan(
  items: readonly BookshelfLedgerItem[],
  density: DayColumnDensity,
  leadingSlackPx = 0,
): OpenedBookStickySpan | null {
  let cursorPx = leadingSlackPx;
  let coverStartPx: number | null = null;
  let coverYearMonth: string | null = null;
  let coverBucket: RegisterMonthBucketDto | null = null;
  let endPx: number | null = null;

  for (const item of items) {
    const stride = estimateHorizontalItemStride(item, density);
    if (item.kind === 'opened-book-cover') {
      coverStartPx = cursorPx;
      coverYearMonth = item.yearMonth;
      coverBucket = item.bucket;
    } else if (item.kind === 'opened-book-endcap' && coverStartPx !== null) {
      endPx = Math.max(coverStartPx + OPENED_BOOK_COVER_WIDTH_PX, cursorPx - DAY_COLUMN_GAP_PX);
      break;
    }
    cursorPx += stride;
  }

  if (coverStartPx === null || coverYearMonth === null || coverBucket === null) {
    return null;
  }

  const resolvedEndPx =
    endPx ?? Math.max(coverStartPx + OPENED_BOOK_COVER_WIDTH_PX, cursorPx - DAY_COLUMN_GAP_PX);
  return {
    yearMonth: coverYearMonth,
    bucket: coverBucket,
    startPx: coverStartPx,
    widthPx: Math.max(OPENED_BOOK_COVER_WIDTH_PX, resolvedEndPx - coverStartPx),
  };
}

export interface DayColumnScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export type WheelArbitrationResult =
  | 'native-horizontal'
  | 'native-vertical'
  | 'absorb-boundary'
  | 'pan-horizontal'
  | 'noop';

export const WHEEL_GESTURE_IDLE_MS = 160;
export const WHEEL_BOUNDARY_BREAKOUT_PX = 110;
export const WHEEL_CONTINUOUS_BREAKOUT_PX = 180;
export const WHEEL_MAX_STRETCH_PX = 7;

export interface WheelArbitrationState {
  colKey: string | null;
  lastWheelAtMs: number;
  lastDir: -1 | 0 | 1;
  lastAbsDeltaY: number;
  latchedVertical: boolean;
  inMomentumTail: boolean;
  brokeOutHorizontal: boolean;
  overscrollPx: number;
}

export interface WheelGestureInput {
  deltaX: number;
  deltaY: number;
  shiftKey: boolean;
  colKey: string | null;
  columnMetrics: DayColumnScrollMetrics | null;
  nowMs: number;
}

export interface WheelGestureDecision {
  action: WheelArbitrationResult;
  /** Signed vertical rubber-band offset in px (+ pulls down at top edge, - pulls up at bottom edge). */
  stretchPx: number;
}

export function createWheelArbitrationState(): WheelArbitrationState {
  return {
    colKey: null,
    lastWheelAtMs: -Infinity,
    lastDir: 0,
    lastAbsDeltaY: 0,
    latchedVertical: false,
    inMomentumTail: false,
    brokeOutHorizontal: false,
    overscrollPx: 0,
  };
}

function resetWheelState(state: WheelArbitrationState): void {
  state.colKey = null;
  state.lastDir = 0;
  state.lastAbsDeltaY = 0;
  state.latchedVertical = false;
  state.inMomentumTail = false;
  state.brokeOutHorizontal = false;
  state.overscrollPx = 0;
}

/**
 * Stateful Option-B wheel / trackpad arbitrator with inertial momentum absorption and boundary detent:
 * 1. Native horizontal swipe (`|deltaX| > |deltaY|`) passes straight through to browser scrolling.
 * 2. `Shift + Wheel`, pointer outside `[data-day-col-body]`, or non-overflowing day columns pan horizontally immediately.
 * 3. Inside a vertically overflowing day column:
 *    - Consumes native vertical scroll while headroom exists and latches the active vertical gesture.
 *    - Absorbs decaying inertial momentum at top/bottom boundaries with a subtle rubber-band stretch hint (`stretchPx`)
 *      so fast vertical flicks on mildly overflowing columns never leak into simultaneous horizontal panning.
 *    - Requires intentional overscroll push (`WHEEL_BOUNDARY_BREAKOUT_PX` / `WHEEL_CONTINUOUS_BREAKOUT_PX`) past the
 *      boundary before breaking out into horizontal ledger panning.
 */
export function resolveHorizontalWheelGesture(
  state: WheelArbitrationState,
  input: WheelGestureInput,
): WheelGestureDecision {
  const { deltaX, deltaY, shiftKey, colKey, columnMetrics, nowMs } = input;

  if (Math.abs(deltaX) > Math.abs(deltaY)) {
    resetWheelState(state);
    return { action: 'native-horizontal', stretchPx: 0 };
  }
  if (deltaY === 0) {
    return { action: 'noop', stretchPx: 0 };
  }
  if (shiftKey || !columnMetrics || columnMetrics.scrollHeight <= columnMetrics.clientHeight + 1) {
    resetWheelState(state);
    return { action: 'pan-horizontal', stretchPx: 0 };
  }

  const dir: -1 | 1 = deltaY > 0 ? 1 : -1;
  const absY = Math.abs(deltaY);
  const isNewGesture =
    nowMs - state.lastWheelAtMs > WHEEL_GESTURE_IDLE_MS ||
    state.colKey !== colKey ||
    state.lastDir !== dir;

  if (isNewGesture) {
    state.colKey = colKey;
    state.lastDir = dir;
    state.latchedVertical = false;
    state.inMomentumTail = false;
    state.brokeOutHorizontal = false;
    state.overscrollPx = 0;
    state.lastAbsDeltaY = 0;
  }

  const hasDownwardHeadroom =
    dir > 0 &&
    columnMetrics.scrollTop + columnMetrics.clientHeight < columnMetrics.scrollHeight - 1;
  const hasUpwardHeadroom = dir < 0 && columnMetrics.scrollTop > 1;

  if (hasDownwardHeadroom || hasUpwardHeadroom) {
    state.latchedVertical = true;
    state.inMomentumTail = false;
    state.brokeOutHorizontal = false;
    state.overscrollPx = 0;
    state.lastAbsDeltaY = absY;
    state.lastWheelAtMs = nowMs;
    return { action: 'native-vertical', stretchPx: 0 };
  }

  if (state.brokeOutHorizontal) {
    state.lastAbsDeltaY = absY;
    state.lastWheelAtMs = nowMs;
    return { action: 'pan-horizontal', stretchPx: 0 };
  }

  // Passive decaying inertial tail from a vertical scroll (including gentle 2-4% per-frame OS trackpad friction):
  // Once an event after consuming vertical headroom decreases (`absY < lastAbsDeltaY`), latch `inMomentumTail`
  // until the gesture ends (`isNewGesture`) or the user actively re-accelerates (`absY > lastAbsDeltaY * 1.15`).
  if (state.latchedVertical && !isNewGesture && state.lastAbsDeltaY > 0) {
    if (state.inMomentumTail) {
      if (absY > state.lastAbsDeltaY * 1.15) {
        state.inMomentumTail = false;
      }
    } else if (absY < state.lastAbsDeltaY) {
      state.inMomentumTail = true;
    }
  }

  if (state.inMomentumTail) {
    state.lastAbsDeltaY = absY;
    state.lastWheelAtMs = nowMs;
    const ratio = Math.min(1, absY / 45);
    const stretchPx = -dir * (Math.round(WHEEL_MAX_STRETCH_PX * 0.75 * ratio * 10) / 10);
    return { action: 'absorb-boundary', stretchPx };
  }

  const threshold = state.latchedVertical
    ? WHEEL_CONTINUOUS_BREAKOUT_PX
    : WHEEL_BOUNDARY_BREAKOUT_PX;
  state.overscrollPx += absY;
  state.lastAbsDeltaY = absY;
  state.lastWheelAtMs = nowMs;

  if (state.overscrollPx >= threshold) {
    state.brokeOutHorizontal = true;
    state.overscrollPx = 0;
    return { action: 'pan-horizontal', stretchPx: 0 };
  }

  const progress = Math.min(1, state.overscrollPx / threshold);
  const eased = 1 - Math.pow(1 - progress, 1.7);
  const stretchPx = -dir * (Math.round(WHEEL_MAX_STRETCH_PX * eased * 10) / 10);
  return { action: 'absorb-boundary', stretchPx };
}

/**
 * Stateless single-event helper preserved for simple unit checks.
 */
export function resolveHorizontalWheelAction(
  deltaX: number,
  deltaY: number,
  shiftKey: boolean,
  columnMetrics: DayColumnScrollMetrics | null,
): WheelArbitrationResult {
  if (Math.abs(deltaX) > Math.abs(deltaY)) {
    return 'native-horizontal';
  }
  if (deltaY === 0) {
    return 'noop';
  }
  if (shiftKey || !columnMetrics) {
    return 'pan-horizontal';
  }
  if (columnMetrics.scrollHeight > columnMetrics.clientHeight + 1) {
    const hasDownwardHeadroom =
      deltaY > 0 &&
      columnMetrics.scrollTop + columnMetrics.clientHeight < columnMetrics.scrollHeight - 1;
    const hasUpwardHeadroom = deltaY < 0 && columnMetrics.scrollTop > 1;
    if (hasDownwardHeadroom || hasUpwardHeadroom) {
      return 'native-vertical';
    }
    return 'absorb-boundary';
  }
  return 'pan-horizontal';
}
