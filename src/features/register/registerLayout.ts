import type { IsoDate, RegisterRowDto } from '../../api/types';
import { getRowDate } from '../../lib/ledger/account';

export {
  accountRootType,
  detectKnownOwners,
  getRowDate,
  isTradingAccount,
  parsePostingAccountDisplay,
  type PostingAccountDisplay,
} from '../../lib/ledger/account';
export { formatHeroAmount, type HeroAmountDisplay } from '../../lib/ledger/currency';

export interface IndexedRegisterRow {
  rowIndex: number;
  row: RegisterRowDto;
}

export type DaySection =
  | { kind: 'transactions'; items: IndexedRegisterRow[] }
  | { kind: 'balances'; items: IndexedRegisterRow[] };

export type RegisterVisualBlock =
  | {
      kind: 'day';
      key: string;
      date: IsoDate;
      startIndex: number;
      endIndex: number;
      txCount: number;
      balanceCount: number;
      sections: DaySection[];
    }
  | {
      kind: 'skeleton';
      key: string;
      startIndex: number;
      endIndex: number;
      count: number;
    };

/**
 * Groups consecutive loaded register rows by calendar date into virtualizable day blocks,
 * while collapsing unloaded row index spans into `maxCols`-sized skeleton placeholder blocks.
 * Preserves exact canonical `rowIndex` order across transactions and balance assertions.
 */
export function buildRegisterDayBlocks(
  totalCount: number,
  rows: ReadonlyMap<number, RegisterRowDto>,
  maxCols: number,
  rangeStart = 0,
  rangeEnd = totalCount,
): RegisterVisualBlock[] {
  if (totalCount <= 0) return [];
  const start = Math.max(0, Math.min(rangeStart, totalCount));
  const end = Math.max(start, Math.min(rangeEnd, totalCount));
  if (start >= end) return [];
  const chunkSize = Math.max(1, maxCols);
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
 * Computes responsive grid column count clamped to user's `maxCols` preference (2..5),
 * accounting for the fixed left date rail (104px + gap + row horizontal padding).
 */
export function computeEffectiveColumns(containerWidth: number, maxCols: number): number {
  const clampedMax = Math.max(1, Math.min(5, Math.floor(maxCols)));
  if (containerWidth <= 0) return clampedMax;
  // Left date rail (104px) + gap (12px) + row padding (32px) = 148px
  const gridWidth = Math.max(0, containerWidth - 148);
  const fit = Math.max(1, Math.floor((gridWidth + 8) / 252));
  return Math.max(1, Math.min(clampedMax, fit));
}

export function estimateDayBlockHeight(
  block: RegisterVisualBlock,
  columns: number,
  showAutoTrading: boolean,
  expandedTxIds: ReadonlySet<number>,
): number {
  if (block.kind === 'skeleton') {
    return 108;
  }
  const cols = Math.max(1, columns);
  // Continuous ledger row vertical padding + border (22px)
  let height = 22;
  for (const section of block.sections) {
    if (section.kind === 'balances') {
      height += section.items.length * 40;
    } else {
      const items = section.items;
      for (let rowStart = 0; rowStart < items.length; rowStart += cols) {
        let rowMaxCardHeight = 88;
        for (let c = 0; c < cols && rowStart + c < items.length; c++) {
          const tx = items[rowStart + c]!.row.transaction;
          if (!tx) continue;
          const visibleCount = showAutoTrading
            ? tx.postings.length
            : tx.postings.filter((p) => !p.autoTrading).length;
          const hiddenAutoCount = tx.postings.length - visibleCount;
          const hasHeader =
            Boolean(tx.memo) ||
            tx.status === 'pending' ||
            tx.kind === 'exchange' ||
            hiddenAutoCount > 0;
          const expanded = expandedTxIds.has(tx.id);
          const displayedPostings = expanded ? visibleCount : Math.min(3, visibleCount);
          const hasOverflowToggle = visibleCount > 3;
          const hasFooter = tx.tags.length > 0 || Boolean(tx.project);
          const postingHeight = cols >= 4 ? 36 : 38;
          const cardHeight =
            14 +
            (hasHeader ? 24 : 0) +
            Math.max(2, displayedPostings) * postingHeight +
            (hasOverflowToggle ? 26 : 0) +
            (hasFooter ? 26 : 0);
          if (cardHeight > rowMaxCardHeight) {
            rowMaxCardHeight = cardHeight;
          }
        }
        height += rowMaxCardHeight + 8;
      }
    }
  }
  return height;
}
