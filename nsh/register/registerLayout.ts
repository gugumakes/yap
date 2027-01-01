import { monthDateRange, monthName } from '../lib/date';
import type { IsoDate, RegisterFilter, RegisterMonthBucketDto, RegisterRowDto } from '../api/types';
import { getRowDate } from '../lib/ledger/account';

export {
  accountRootType,
  detectKnownOwners,
  getRowDate,
  isTradingAccount,
  parsePostingAccountDisplay,
  type PostingAccountDisplay,
} from '../lib/ledger/account';
export { formatHeroAmount, type HeroAmountDisplay } from '../lib/ledger/currency';

export type DayColumnDensity = 'compact' | 'standard' | 'wide';

export const DAY_COLUMN_GAP_PX = 12;
export const MONTH_DIVIDER_WIDTH_PX = 28;
export const OPENED_BOOK_COVER_WIDTH_PX = 56;
export const OPENED_BOOK_ENDCAP_WIDTH_PX = 14;
export const PRINTER_WIDTH_WIDE_PX = 424;
export const PRINTER_WIDTH_COMPACT_PX = 396;
export const PRINTER_WIDE_BREAKPOINT_PX = 1200;
export const PRINTER_DOCK_GAP_PX = 16;

export function printerWidth(windowWidth: number) {
  return windowWidth >= PRINTER_WIDE_BREAKPOINT_PX
    ? PRINTER_WIDTH_WIDE_PX
    : PRINTER_WIDTH_COMPACT_PX;
}

// Keep the printer centered when possible. Otherwise nudge it just enough
// to fit the selected day, or center both if the pair cannot fit.
export function computePrinterAndTargetLayout(params: {
  viewportWidth: number;
  windowWidth?: number;
  targetItemWidth: number;
  scrollerPadX?: number;
  stickyLeftReserve?: number;
  gap?: number;
}) {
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

  const basePrinterW = printerWidth(params.windowWidth ?? viewportWidth);
  const printerWidthPx = Math.min(basePrinterW, Math.max(0, viewportWidth - scrollerPadX * 2));
  const centeredPrinterLeft = Math.max(
    scrollerPadX,
    Math.floor((viewportWidth - printerWidthPx) / 2),
  );

  const minTargetLeft = scrollerPadX + stickyLeftReserve;
  const availableWidth = Math.max(0, viewportWidth - scrollerPadX - minTargetLeft);
  const pairFits = targetItemWidth + gap + printerWidthPx <= availableWidth;
  const left = centeredPrinterLeft - gap - targetItemWidth;
  const targetLeftPx =
    left >= minTargetLeft
      ? left
      : pairFits
        ? minTargetLeft
        : minTargetLeft + Math.max(0, Math.floor((availableWidth - targetItemWidth) / 2));
  const printerLeftPx =
    left < minTargetLeft && pairFits ? targetLeftPx + targetItemWidth + gap : centeredPrinterLeft;
  return {
    mode:
      left >= minTargetLeft
        ? 'left-of-center-printer'
        : pairFits
          ? 'paired-center'
          : 'center-overlap',
    printerWidthPx,
    printerShiftFromCenterPx: Math.round(printerLeftPx - centeredPrinterLeft),
    printerLeftPx,
    targetLeftPx,
    leadingSlackPx: Math.max(0, Math.round(targetLeftPx - scrollerPadX)),
    trailingSlackPx: Math.max(
      0,
      Math.ceil(viewportWidth - scrollerPadX - targetLeftPx - targetItemWidth),
    ),
  };
}

export function formatMonthShort(month: number): string {
  return monthName(month).toUpperCase();
}

export function formatMonthFull(month: number): string {
  return monthName(month, true);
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
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) return null;
  const { from: start, to: end } = monthDateRange(yearMonth);
  return { start, end };
}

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
  return { compact: 292, standard: 324, wide: 368 }[density];
}

export interface IndexedRegisterRow {
  rowIndex: number;
  row: RegisterRowDto;
}

export type RegisterDayBlock = {
  kind: 'day';
  key: string;
  date: IsoDate;
  startIndex: number;
  endIndex: number;
  txCount: number;
  balanceCount: number;
  items: IndexedRegisterRow[];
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
  | { kind: 'month-divider'; key: string; yearMonth: string; label: string }
  | { kind: 'draft-day'; key: string; date: IsoDate };

type BookItem = { key: string; yearMonth: string };
export type BookshelfLedgerItem =
  | HorizontalLedgerItem
  | (BookItem & { kind: 'closed-spine'; bucket: RegisterMonthBucketDto; isDraftVolume?: boolean })
  | (BookItem & { kind: 'opened-book-cover'; bucket: RegisterMonthBucketDto })
  | (BookItem & { kind: 'opened-book-error'; message: string })
  | (BookItem & { kind: 'opened-book-endcap' });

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
  const end = Math.min(rangeEnd, totalCount);
  const budget = Math.floor(maxSkeletonBlocks);
  const blocks: RegisterVisualBlock[] = [];
  let i = Math.max(0, rangeStart);
  while (i < end) {
    const row = rows.get(i);
    const startIndex = i;
    if (!row) {
      while (i < end && !rows.has(i)) i++;
      if (budget <= 0) continue;
      const step = Math.max(1, chunkCols, Math.ceil((i - startIndex) / budget));
      for (let start = startIndex; start < i; start += step) {
        const count = Math.min(step, i - start);
        blocks.push({
          kind: 'skeleton',
          key: `skel:${start}`,
          startIndex: start,
          endIndex: start + count - 1,
          count,
        });
      }
      continue;
    }

    const date = getRowDate(row) ?? 'unknown';
    const items: IndexedRegisterRow[] = [];
    let balanceCount = 0;
    while (i < end) {
      const next = rows.get(i);
      if (!next || (getRowDate(next) ?? 'unknown') !== date) break;
      if (next.kind === 'balance') balanceCount++;
      items.push({ rowIndex: i++, row: next });
    }
    blocks.push({
      kind: 'day',
      key: `day:${date}:${startIndex}`,
      date,
      startIndex,
      endIndex: i - 1,
      txCount: i - startIndex - balanceCount,
      balanceCount,
      items,
    });
  }
  return blocks;
}

// A loaded day or month may already own this draft. Never synthesize
// a second column, or a day inside an unloaded end of the window.
function draftPosition(
  blocks: readonly RegisterVisualBlock[],
  date: IsoDate,
  order: 'asc' | 'desc',
  bounds: DraftDayBounds,
) {
  let min: string | undefined;
  let max: string | undefined;
  let slot = blocks.length;
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'day') continue;
    if (block.date === date) return -1;
    if (!min || block.date < min) min = block.date;
    if (!max || block.date > max) max = block.date;
    if (slot === blocks.length && (order === 'asc' ? date < block.date : date > block.date))
      slot = index;
  }
  const { minDate = min, maxDate = max } = bounds;
  if (!min && !bounds.allowWhenEmpty) return -1;
  if ((minDate && date < minDate) || (maxDate && date > maxDate)) return -1;
  if (min && date < min && bounds.hasUnloadedOlderRows) return -1;
  if (max && date > max && bounds.hasUnloadedNewerRows) return -1;
  return slot;
}

export function buildHorizontalLedgerItems(
  blocks: readonly RegisterVisualBlock[],
  draftDate: IsoDate | null = null,
  sortDirection: 'desc' | 'asc' = 'desc',
  bounds: DraftDayBounds = {},
): HorizontalLedgerItem[] {
  const slot =
    draftDate && /^\d{4}-\d{2}-\d{2}$/.test(draftDate)
      ? draftPosition(blocks, draftDate, sortDirection, bounds)
      : -1;
  const output: HorizontalLedgerItem[] = [];
  let previous = '';
  function append(item: HorizontalLedgerItem) {
    if ('date' in item) {
      const yearMonth = item.date.slice(0, 7);
      if (previous && yearMonth !== previous && /^\d{4}-\d{2}$/.test(yearMonth)) {
        output.push({
          kind: 'month-divider',
          key: `month:${previous}->${yearMonth}:${output.length}`,
          yearMonth,
          label: yearMonth.replace('-', ' · '),
        });
      }
      previous = yearMonth;
    }
    output.push(item);
  }
  for (let i = 0; i <= blocks.length; i++) {
    if (slot === i && draftDate)
      append({ kind: 'draft-day', key: 'draft-day:' + draftDate, date: draftDate });
    const block = blocks[i];
    if (block)
      append(block.kind === 'day' ? { ...block, folioNumber: block.startIndex + 1 } : block);
  }
  return output;
}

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
    openMonthDayBlocks: days,
    openMonthError,
    draftDate,
    sortDirection,
    activeYear,
  } = params;
  const draft = draftDate && /^\d{4}-\d{2}-\d{2}$/.test(draftDate) ? draftDate : null;
  const ym = draft?.slice(0, 7);
  const output: BookshelfLedgerItem[] = [];
  for (const bucket of yearMonths) {
    const { yearMonth } = bucket;
    if (yearMonth !== openMonth) {
      output.push({ kind: 'closed-spine', key: 'spine:' + yearMonth, yearMonth, bucket });
      continue;
    }
    output.push({ kind: 'opened-book-cover', key: 'book-cover:' + yearMonth, yearMonth, bucket });
    if (!days.length && params.openMonthLoading) {
      for (let i = 0; i < Math.min(3, Math.max(1, bucket.dayCount)); i++)
        output.push({
          kind: 'skeleton',
          key: `book-skel:${yearMonth}:${i}`,
          startIndex: 0,
          endIndex: 0,
          count: 1,
        });
    } else if (!days.length && openMonthError) {
      output.push({
        kind: 'opened-book-error',
        key: 'book-err:' + yearMonth,
        yearMonth,
        message: openMonthError,
      });
    } else {
      const items = buildHorizontalLedgerItems(
        days,
        ym === yearMonth ? draft : null,
        sortDirection,
        params.openMonthBounds,
      );
      for (const item of items) if (item.kind !== 'month-divider') output.push(item);
    }
    output.push({ kind: 'opened-book-endcap', key: 'book-endcap:' + yearMonth, yearMonth });
  }

  if (!ym || params.allowDraftVolume === false || yearMonths.some((m) => m.yearMonth === ym))
    return output;
  const year = Number(ym.slice(0, 4));
  if (activeYear !== null && year !== activeYear) return output;
  const index = output.findIndex(
    (item) =>
      'bucket' in item && (sortDirection === 'asc' ? item.yearMonth > ym : item.yearMonth < ym),
  );
  output.splice(index < 0 ? output.length : index, 0, {
    kind: 'closed-spine',
    key: 'draft-spine:' + ym,
    yearMonth: ym,
    isDraftVolume: true,
    bucket: {
      year,
      month: Number(ym.slice(5)),
      yearMonth: ym,
      txCount: 0,
      balanceCount: 0,
      dayCount: 0,
      pendingCount: 0,
      failedAssertionCount: 0,
    },
  });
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

export function findHorizontalItemIndexForRow(items: readonly BookshelfLedgerItem[], row: number) {
  return items.findIndex(
    (item) => 'startIndex' in item && row >= item.startIndex && row <= item.endIndex,
  );
}

export function findBlockIndexForDate(items: readonly BookshelfLedgerItem[], date: IsoDate) {
  return items.findIndex((item) => 'date' in item && item.date === date);
}

export function findBookshelfItemIndexForMonth(
  items: readonly BookshelfLedgerItem[],
  month: string,
) {
  return items.findIndex((item) => 'bucket' in item && item.yearMonth === month);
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

// Keep a vertical gesture in its column through the momentum tail. A deliberate
// push past the boundary starts paging horizontally.
export function resolveHorizontalWheelGesture(
  state: WheelArbitrationState,
  input: WheelGestureInput,
): WheelGestureDecision {
  const { deltaX, deltaY, shiftKey, colKey, columnMetrics, nowMs } = input;

  const absY = Math.abs(deltaY);
  if (Math.abs(deltaX) > absY) {
    Object.assign(state, createWheelArbitrationState());
    return { action: 'native-horizontal', stretchPx: 0 };
  }
  if (!deltaY) return { action: 'noop', stretchPx: 0 };
  if (shiftKey || !columnMetrics || columnMetrics.scrollHeight <= columnMetrics.clientHeight + 1) {
    Object.assign(state, createWheelArbitrationState());
    return { action: 'pan-horizontal', stretchPx: 0 };
  }
  const dir = deltaY > 0 ? 1 : -1;
  if (
    nowMs - state.lastWheelAtMs > WHEEL_GESTURE_IDLE_MS ||
    state.colKey !== colKey ||
    state.lastDir !== dir
  )
    Object.assign(state, createWheelArbitrationState(), { colKey, lastDir: dir });
  const last = state.lastAbsDeltaY;
  state.lastAbsDeltaY = absY;
  state.lastWheelAtMs = nowMs;

  const { scrollTop, clientHeight, scrollHeight } = columnMetrics;
  if (dir > 0 ? scrollTop + clientHeight < scrollHeight - 1 : scrollTop > 1) {
    state.latchedVertical = true;
    state.inMomentumTail = state.brokeOutHorizontal = false;
    state.overscrollPx = 0;
    return { action: 'native-vertical', stretchPx: 0 };
  }
  if (state.brokeOutHorizontal) return { action: 'pan-horizontal', stretchPx: 0 };

  // Latch even a gently decaying trackpad tail until deliberate acceleration.
  if (state.latchedVertical && last > 0)
    state.inMomentumTail = state.inMomentumTail ? absY <= last * 1.15 : absY < last;
  const absorb = (ratio: number): WheelGestureDecision => ({
    action: 'absorb-boundary',
    stretchPx: (-dir * Math.round(WHEEL_MAX_STRETCH_PX * ratio * 10)) / 10,
  });
  if (state.inMomentumTail) return absorb(0.75 * Math.min(1, absY / 45));
  const threshold = state.latchedVertical
    ? WHEEL_CONTINUOUS_BREAKOUT_PX
    : WHEEL_BOUNDARY_BREAKOUT_PX;
  state.overscrollPx += absY;
  if (state.overscrollPx < threshold)
    return absorb(1 - Math.pow(1 - state.overscrollPx / threshold, 1.7));
  state.brokeOutHorizontal = true;
  state.overscrollPx = 0;
  return { action: 'pan-horizontal', stretchPx: 0 };
}
