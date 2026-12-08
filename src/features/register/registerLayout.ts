import type { AccountRootType, IsoDate, RegisterRowDto } from '../../api/types';
import {
  defaultDisplayDecimals,
  formatAmountDisplay,
  formatExactDecimal,
  isNegativeExact,
  isPositiveExact,
  parsePostingAmount,
} from '../../lib/decimal';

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

export interface PostingAccountDisplay {
  rootType: AccountRootType;
  owner: string | null;
  ownerEmoji: string | null;
  ownerFallback: string | null;
  shortName: string;
  fullName: string;
  isTrading: boolean;
}

export interface HeroAmountDisplay {
  sign: '+' | '-' | '';
  intPart: string;
  fracPart: string;
  fracIsZero: boolean;
  exprText: string | null;
  tone: 'positive' | 'negative' | 'neutral';
  plainText: string;
}

const VALID_ROOTS = new Set<AccountRootType>([
  'assets',
  'liabilities',
  'equity',
  'income',
  'expenses',
]);

export function accountRootType(account: string): AccountRootType {
  const first = account.split(':')[0]?.toLowerCase() as AccountRootType | undefined;
  return first && VALID_ROOTS.has(first) ? first : 'equity';
}

export function isTradingAccount(account: string): boolean {
  const parts = account.split(':');
  if (parts.length < 2) return false;
  const root = parts[0]?.toLowerCase();
  return (root === 'equity' || root === 'expenses') && parts[1] === 'Trading';
}

/**
 * Detects 2nd-level account segments representing owners/entities (e.g. `Bohan`, `Family`, `Gugucool`).
 * Includes every explicitly configured key in `ownerEmojis`, plus any 2nd-level segment (excluding `Trading`)
 * that appears across at least 2 distinct root types in the workspace account catalog.
 */
export function detectKnownOwners(
  accounts: readonly { name: string }[],
  ownerEmojis: Readonly<Record<string, string>>,
): Set<string> {
  const owners = new Set<string>();
  for (const key of Object.keys(ownerEmojis)) {
    const trimmed = key.trim();
    if (trimmed && trimmed !== 'Trading') {
      owners.add(trimmed);
    }
  }

  const rootsBySecondSegment = new Map<string, Set<string>>();
  for (const acc of accounts) {
    if (isTradingAccount(acc.name)) continue;
    const parts = acc.name.split(':');
    if (parts.length < 3) continue;
    const root = parts[0]!.toLowerCase();
    const seg = parts[1]!;
    if (!seg || seg === 'Trading') continue;
    let roots = rootsBySecondSegment.get(seg);
    if (!roots) {
      roots = new Set();
      rootsBySecondSegment.set(seg, roots);
    }
    roots.add(root);
  }

  for (const [seg, roots] of rootsBySecondSegment.entries()) {
    if (roots.size >= 2) {
      owners.add(seg);
    }
  }
  return owners;
}

function visualTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // Count CJK / fullwidth characters as ~2 columns, ASCII as 1
    width += code >= 0x2e80 ? 2 : 1;
  }
  return width;
}

function abbreviateAccountSegments(segments: readonly string[]): string {
  if (segments.length === 0) return '';
  if (segments.length === 1) return segments[0]!;
  const last = segments[segments.length - 1]!;
  const prev = segments[segments.length - 2]!;
  if (visualTextWidth(last) >= 10) {
    return last;
  }
  const combined = `${prev}:${last}`;
  return visualTextWidth(combined) <= 16 ? combined : last;
}

const accountDisplayCache = new WeakMap<
  ReadonlySet<string>,
  WeakMap<Readonly<Record<string, string>>, Map<string, PostingAccountDisplay>>
>();

export function parsePostingAccountDisplay(
  account: string,
  knownOwners: ReadonlySet<string>,
  ownerEmojis: Readonly<Record<string, string>>,
): PostingAccountDisplay {
  let byEmojis = accountDisplayCache.get(knownOwners);
  if (!byEmojis) {
    byEmojis = new WeakMap();
    accountDisplayCache.set(knownOwners, byEmojis);
  }
  let cache = byEmojis.get(ownerEmojis);
  if (!cache) {
    cache = new Map();
    byEmojis.set(ownerEmojis, cache);
  }
  const hit = cache.get(account);
  if (hit) return hit;

  const rootType = accountRootType(account);
  const parts = account.split(':');
  const trading = isTradingAccount(account);

  let result: PostingAccountDisplay;
  if (trading) {
    result = {
      rootType,
      owner: null,
      ownerEmoji: null,
      ownerFallback: null,
      shortName: parts.slice(1).join(':') || account,
      fullName: account,
      isTrading: true,
    };
  } else {
    const candidateOwner = parts.length >= 3 ? parts[1]! : null;
    const owner = candidateOwner && knownOwners.has(candidateOwner) ? candidateOwner : null;
    const ownerEmoji = owner ? (ownerEmojis[owner] ?? null) : null;
    const ownerFallback = owner && !ownerEmoji ? owner.slice(0, 1).toUpperCase() : null;

    const semanticSegments = owner ? parts.slice(2) : parts.slice(1);
    const shortName = abbreviateAccountSegments(semanticSegments) || account;

    result = {
      rootType,
      owner,
      ownerEmoji,
      ownerFallback,
      shortName,
      fullName: account,
      isTrading: false,
    };
  }

  if (cache.size < 4096) {
    cache.set(account, result);
  }
  return result;
}

const heroAmountCache = new Map<string, HeroAmountDisplay>();

export function formatHeroAmount(raw: string, currency: string): HeroAmountDisplay {
  const cacheKey = `${raw}\0${currency}`;
  const hit = heroAmountCache.get(cacheKey);
  if (hit) return hit;

  const parsed = parsePostingAmount(raw);
  let result: HeroAmountDisplay;
  if (!parsed) {
    result = {
      sign: '',
      intPart: raw,
      fracPart: '',
      fracIsZero: false,
      exprText: null,
      tone: 'neutral',
      plainText: raw,
    };
  } else {
    const tone: HeroAmountDisplay['tone'] = isNegativeExact(parsed.sum)
      ? 'negative'
      : isPositiveExact(parsed.sum)
        ? 'positive'
        : 'neutral';

    const formatted = formatAmountDisplay(formatExactDecimal(parsed.sum), {
      showPlus: true,
      minDecimals: defaultDisplayDecimals(currency),
    });

    let sign: '+' | '-' | '' = '';
    let unsigned = formatted;
    if (formatted.startsWith('+')) {
      sign = '+';
      unsigned = formatted.slice(1);
    } else if (formatted.startsWith('-')) {
      sign = '-';
      unsigned = formatted.slice(1);
    }

    const dotIdx = unsigned.indexOf('.');
    const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
    const fracPart = dotIdx >= 0 ? unsigned.slice(dotIdx) : '';
    const fracIsZero = fracPart.length > 1 && /^0+$/.test(fracPart.slice(1));

    result = {
      sign,
      intPart,
      fracPart,
      fracIsZero,
      exprText: parsed.terms.length > 1 ? raw : null,
      tone,
      plainText: formatted,
    };
  }

  if (heroAmountCache.size >= 4096) {
    heroAmountCache.clear();
  }
  heroAmountCache.set(cacheKey, result);
  return result;
}

export function getRowDate(row: RegisterRowDto): IsoDate | null {
  if (row.kind === 'transaction' && row.transaction) return row.transaction.date;
  if (row.kind === 'balance' && row.balanceAssertion) return row.balanceAssertion.date;
  return null;
}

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
