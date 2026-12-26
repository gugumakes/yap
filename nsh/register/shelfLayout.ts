import {
  buildBookshelfLedgerItems,
  buildHorizontalLedgerItems,
  buildRegisterDayBlocks,
  computePrinterAndTargetLayout,
  countLoadedDistinctDates,
  DAY_COLUMN_GAP_PX,
  estimateHorizontalItemStride,
  findBlockIndexForDate,
  findBookshelfItemIndexForMonth,
  monthDateBounds,
  OPENED_BOOK_COVER_WIDTH_PX,
  resolveDayColumnWidth,
  type BookshelfLedgerItem,
  type DayColumnDensity,
} from '../../src/features/register/registerLayout';
import { ledger } from '../store';

export const selectedIndex = () =>
  ledger.isBookshelfActive ? ledger.archiveMonthSelectedIndex : ledger.selectedRowIndex;
export const first = () => (ledger.isBookshelfActive ? 0 : ledger.registerPageStart);
export const afterLast = () =>
  ledger.isBookshelfActive ? ledger.archiveMonthTotalCount : ledger.registerPageEnd;

export function selectRow(index: number) {
  if (ledger.isBookshelfActive) ledger.archiveMonthSelectedIndex = index;
  else ledger.selectedRowIndex = index;
}

export function ensureRows(from: number, to: number) {
  if (ledger.isBookshelfActive) void ledger.ensureArchiveMonthRangeLoaded(from, to);
  else void ledger.ensureRangeLoaded(from, to);
}

export type Spine = Extract<BookshelfLedgerItem, { kind: 'closed-spine' | 'opened-book-cover' }>;
export type Day = Extract<BookshelfLedgerItem, { kind: 'day' | 'draft-day' }>;
export const sidePad = 12;

/** Share the classic register's day grouping, unloaded ranges and draft placement rules. */
export function registerItems(): BookshelfLedgerItem[] {
  const date = ledger.activeDraftDate;
  const draft = date && !ledger.isDraftDateOutOfRegisterSpan(date) ? date : null;
  const min = ledger.filter.dateFrom;
  const max = ledger.filter.dateTo ?? ledger.registerCutoff;
  if (!ledger.isBookshelfActive) {
    const days = buildRegisterDayBlocks(
      ledger.registerTotalCount,
      ledger.registerRows,
      4,
      first(),
      afterLast(),
    );
    return buildHorizontalLedgerItems(days, draft, ledger.sortDirection, {
      minDate: min,
      maxDate: max,
      allowWhenEmpty: !ledger.hasSliceFilter,
      hasUnloadedOlderRows: ledger.hasUnloadedOlderRowsOnPage,
      hasUnloadedNewerRows: ledger.hasUnloadedNewerRowsOnPage,
    });
  }
  const month = ledger.openArchiveMonth;
  const bounds = month ? monthDateBounds(month) : null;
  const months = ledger.activeArchiveYearMonths;
  const bucket = months.find((m) => m.yearMonth === month);
  const unloaded = bucket
    ? Math.max(0, Math.min(31, bucket.dayCount - countLoadedDistinctDates(ledger.archiveMonthRows)))
    : 31;
  const total = ledger.archiveMonthTotalCount;
  return buildBookshelfLedgerItems({
    yearMonths: months,
    openMonth: month,
    openMonthDayBlocks: month
      ? buildRegisterDayBlocks(total, ledger.archiveMonthRows, 4, 0, total, unloaded)
      : [],
    openMonthLoading: ledger.archiveMonthLoading,
    openMonthError: ledger.archiveMonthError,
    draftDate: draft,
    sortDirection: ledger.sortDirection,
    activeYear: ledger.activeArchiveYear,
    openMonthBounds: {
      minDate: min && bounds && min > bounds.start ? min : (bounds?.start ?? min),
      maxDate: max && bounds && max < bounds.end ? max : (bounds?.end ?? max),
      allowWhenEmpty: !ledger.hasSliceFilter,
      hasUnloadedOlderRows: ledger.hasUnloadedOlderRowsInOpenMonth,
      hasUnloadedNewerRows: ledger.hasUnloadedNewerRowsInOpenMonth,
    },
    allowDraftVolume: !ledger.hasSliceFilter,
  });
}

export function shelfLayout(
  items: BookshelfLedgerItem[],
  density: DayColumnDensity,
  viewport: number,
) {
  const draft = ledger.activeDraftDate;
  const preview = draft && ledger.isDraftDateOutOfRegisterSpan(draft) ? draft : null;
  const printing = ledger.activeModal.kind === 'transaction';
  const dayWidth = Math.min(resolveDayColumnWidth(density), Math.max(220, viewport - sidePad * 2));
  const gap = DAY_COLUMN_GAP_PX;
  const reserve =
    viewport >= dayWidth + OPENED_BOOK_COVER_WIDTH_PX + gap + sidePad * 2
      ? OPENED_BOOK_COVER_WIDTH_PX + gap
      : 0;
  const widthFor = (item: BookshelfLedgerItem) =>
    Math.min(dayWidth, estimateHorizontalItemStride(item, density) - gap);
  let target = draft && !preview ? findBlockIndexForDate(items, draft) : -1;
  if (target < 0 && draft && !preview)
    target = findBookshelfItemIndexForMonth(items, draft.slice(0, 7));
  const targetItem = items[target];
  const dock = computePrinterAndTargetLayout({
    viewportWidth: viewport,
    targetItemWidth: targetItem ? widthFor(targetItem) : dayWidth,
    scrollerPadX: sidePad,
    stickyLeftReserve:
      !preview && ledger.openArchiveMonth && targetItem?.kind !== 'closed-spine' ? reserve : 0,
  });
  let x =
    sidePad +
    (printing && draft && !preview && !ledger.isBookshelfActive ? dock.leadingSlackPx : 0);
  const columns = items.map((item) => {
    const width = widthFor(item);
    const column = { item, x, width };
    x += width + gap;
    return column;
  });
  const cover = columns.find((c) => c.item.kind === 'opened-book-cover');
  const end = columns.find((c) => c.item.kind === 'opened-book-endcap');
  return {
    columns,
    dayWidth,
    reserve,
    cover,
    end,
    dock,
    target,
    preview,
    width: Math.max(viewport, x + (printing && !preview ? dock.trailingSlackPx : 0)),
  };
}
