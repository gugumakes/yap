import { t, currentLocale } from '../i18n/index.svelte';
import type { AccountRootType, IsoDate, RegisterRowDto } from '../../api/types';
import { negExact, type ExactDecimal } from '../decimal';

export const OWNER_TAB_ALL = '__all__';
export const OWNER_TAB_OTHER = '__other__';

export const ROOT_ORDER: readonly AccountRootType[] = [
  'assets',
  'liabilities',
  'equity',
  'income',
  'expenses',
];

export const ROOT_LABEL: Readonly<Record<AccountRootType, string>> = {
  assets: 'Assets',
  liabilities: 'Liabilities',
  equity: 'Equity',
  income: 'Income',
  expenses: 'Expenses',
};

export const DISPLAY_NEGATED_ROOTS: ReadonlySet<AccountRootType> = new Set<AccountRootType>([
  'liabilities',
  'equity',
  'income',
]);

const VALID_ROOTS: ReadonlySet<AccountRootType> = new Set<AccountRootType>(ROOT_ORDER);

export interface PostingAccountDisplay {
  rootType: AccountRootType;
  owner: string | null;
  ownerEmoji: string | null;
  ownerFallback: string | null;
  shortName: string;
  fullName: string;
  isTrading: boolean;
}

export function accountRootType(
  account: string,
  fallback: AccountRootType = 'equity',
): AccountRootType {
  const first = account.split(':')[0]?.toLowerCase() as AccountRootType | undefined;
  return first && VALID_ROOTS.has(first) ? first : fallback;
}

export function isDisplaySignFlipped(rootType: AccountRootType): boolean {
  return DISPLAY_NEGATED_ROOTS.has(rootType);
}

export function applyAccountSign(
  val: ExactDecimal,
  rootType: AccountRootType,
  showRawSign: boolean,
): ExactDecimal {
  if (!showRawSign && isDisplaySignFlipped(rootType)) {
    return negExact(val);
  }
  return val;
}

export function rootLabel(rootType: AccountRootType): string {
  return currentLocale() === 'en-US' ? ROOT_LABEL[rootType] : t(rootType);
}

export function rootDotClass(rootType: AccountRootType | null): string {
  switch (rootType) {
    case 'expenses':
      return 'bg-warning';
    case 'assets':
      return 'bg-accent';
    case 'liabilities':
      return 'bg-negative';
    case 'income':
      return 'bg-positive';
    case 'equity':
      return 'bg-ink-muted';
    default:
      return 'bg-border-strong';
  }
}

export function rootBarClass(rootType: AccountRootType | null): string {
  return rootDotClass(rootType);
}

export function rootAccentClass(rootType: AccountRootType): string {
  switch (rootType) {
    case 'assets':
      return 'text-accent';
    case 'liabilities':
      return 'text-negative';
    case 'equity':
      return 'text-ink-secondary';
    case 'income':
      return 'text-positive';
    case 'expenses':
      return 'text-warning';
  }
}

export function isTradingAccount(account: string): boolean {
  const parts = account.split(':');
  if (parts.length < 2) return false;
  const root = parts[0]?.toLowerCase();
  return (root === 'equity' || root === 'expenses') && parts[1] === 'Trading';
}

export function getRowDate(row: RegisterRowDto): IsoDate | null {
  if (row.kind === 'transaction' && row.transaction) return row.transaction.date;
  if (row.kind === 'balance' && row.balanceAssertion) return row.balanceAssertion.date;
  return null;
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
