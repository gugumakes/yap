import { windowSize } from 'nsh';
import * as layout from './registerLayout';
import { ledger } from '../store';

export const selectedIndex = () => ledger.selectionIndex;
export const first = () => ledger.selectionStart;
export const afterLast = () => ledger.selectionEnd;
export function selectRow(index: number) {
  ledger.selectionIndex = index;
}

export function ensureRows(from: number, to: number) {
  if (ledger.isBookshelfActive) void ledger.ensureArchiveMonthRangeLoaded(from, to);
  else void ledger.ensureRangeLoaded(from, to);
}

export type Spine = Extract<
  layout.BookshelfLedgerItem,
  { kind: 'closed-spine' | 'opened-book-cover' }
>;
export type Day = Extract<layout.BookshelfLedgerItem, { kind: 'day' | 'draft-day' }>;
export const sidePad = 12;

/** Use the register's day grouping, unloaded ranges and draft placement rules. */
export function registerItems(): layout.BookshelfLedgerItem[] {
  const date = ledger.activeDraftDate;
  const draft = date && !ledger.isDraftDateOutOfRegisterSpan(date) ? date : null;
  const books = ledger.isBookshelfActive;
  const month = books ? ledger.openArchiveMonth : null;
  const filter = month
    ? layout.clampFilterToMonth(ledger.globalQueryFilter, month)
    : ledger.globalQueryFilter;
  const rows = books ? ledger.archiveMonthRows : ledger.registerRows;
  const desc = ledger.sortDirection === 'desc';
  const bounds = {
    minDate: filter.dateFrom,
    maxDate: filter.dateTo,
    allowWhenEmpty: !ledger.hasSliceFilter,
    hasUnloadedOlderRows: !rows.has(desc ? afterLast() - 1 : first()),
    hasUnloadedNewerRows: !rows.has(desc ? first() : afterLast() - 1),
  };
  if (!books) {
    const days = layout.buildRegisterDayBlocks(
      ledger.registerTotalCount,
      rows,
      4,
      first(),
      afterLast(),
    );
    return layout.buildHorizontalLedgerItems(days, draft, ledger.sortDirection, bounds);
  }
  const months = ledger.activeArchiveYearMonths();
  const bucket = months.find((m) => m.yearMonth === month);
  const unloaded = bucket
    ? Math.max(
        0,
        Math.min(31, bucket.dayCount - layout.countLoadedDistinctDates(ledger.archiveMonthRows)),
      )
    : 31;
  const total = ledger.archiveMonthTotalCount;
  return layout.buildBookshelfLedgerItems({
    yearMonths: months,
    openMonth: month,
    openMonthDayBlocks: month
      ? layout.buildRegisterDayBlocks(total, ledger.archiveMonthRows, 4, 0, total, unloaded)
      : [],
    openMonthLoading: ledger.archiveMonthLoading,
    openMonthError: ledger.archiveMonthError,
    draftDate: draft,
    sortDirection: ledger.sortDirection,
    activeYear: ledger.activeArchiveYear,
    openMonthBounds: bounds,
    allowDraftVolume: !ledger.hasSliceFilter,
  });
}

export function shelfLayout(
  items: layout.BookshelfLedgerItem[],
  density: layout.DayColumnDensity,
  viewport: number,
) {
  const draft = ledger.activeDraftDate;
  const preview = draft && ledger.isDraftDateOutOfRegisterSpan(draft) ? draft : null;
  const printing = ledger.activeModal.kind === 'transaction';
  const dayWidth = Math.min(
    layout.resolveDayColumnWidth(density),
    Math.max(220, viewport - sidePad * 2),
  );
  const gap = layout.DAY_COLUMN_GAP_PX;
  const reserve =
    viewport >= dayWidth + layout.OPENED_BOOK_COVER_WIDTH_PX + gap + sidePad * 2
      ? layout.OPENED_BOOK_COVER_WIDTH_PX + gap
      : 0;
  const widthFor = (item: layout.BookshelfLedgerItem) =>
    Math.min(dayWidth, layout.estimateHorizontalItemStride(item, density) - gap);
  let target = draft && !preview ? layout.findBlockIndexForDate(items, draft) : -1;
  if (target < 0 && draft && !preview)
    target = layout.findBookshelfItemIndexForMonth(items, draft.slice(0, 7));
  const targetItem = items[target];
  const dock = layout.computePrinterAndTargetLayout({
    viewportWidth: viewport,
    windowWidth: windowSize().width,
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
