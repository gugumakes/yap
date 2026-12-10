import type { IsoDate, RegisterRowDto } from '../../api/types';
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

export interface DraftDayBounds {
  minDate?: IsoDate | null;
  maxDate?: IsoDate | null;
  allowWhenEmpty?: boolean;
  hasUnloadedOlderRows?: boolean;
  hasUnloadedNewerRows?: boolean;
}

/**
 * Groups consecutive loaded register rows by calendar date into virtualizable day blocks,
 * while collapsing unloaded row index spans into `chunkCols`-sized skeleton placeholder blocks.
 * Preserves exact canonical `rowIndex` order across transactions and balance assertions.
 */
export function buildRegisterDayBlocks(
  totalCount: number,
  rows: ReadonlyMap<number, RegisterRowDto>,
  chunkCols = 4,
  rangeStart = 0,
  rangeEnd = totalCount,
): RegisterVisualBlock[] {
  if (totalCount <= 0) return [];
  const start = Math.max(0, Math.min(rangeStart, totalCount));
  const end = Math.max(start, Math.min(rangeEnd, totalCount));
  if (start >= end) return [];
  const chunkSize = Math.max(1, chunkCols);
  const blocks: RegisterVisualBlock[] = [];

  let i = start;
  while (i < end) {
    const row = rows.get(i);
    if (!row) {
      const startIndex = i;
      let count = 0;
      while (i < end && count < chunkSize && !rows.has(i)) {
        i++;
        count++;
      }
      blocks.push({
        kind: 'skeleton',
        key: `skel:${startIndex}`,
        startIndex,
        endIndex: i - 1,
        count,
      });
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

export function estimateHorizontalItemStride(
  item: HorizontalLedgerItem | undefined,
  density: DayColumnDensity,
): number {
  if (item?.kind === 'month-divider') {
    return MONTH_DIVIDER_WIDTH_PX + DAY_COLUMN_GAP_PX;
  }
  return resolveDayColumnWidth(density) + DAY_COLUMN_GAP_PX;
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
  items: readonly HorizontalLedgerItem[],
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
  items: readonly HorizontalLedgerItem[],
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
