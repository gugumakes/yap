/**
 * Lightweight prefix + fuzzy subsequence scoring for Account / Payee / Tag / Project
 * and the Cmd+K Command Palette, ranked by match quality + recency + historical frequency (§6.1).
 */

export interface FuzzyItem {
  readonly value: string;
  readonly label?: string;
  readonly sublabel?: string;
  readonly usageCount?: number;
  /** Optional ISO YYYY-MM-DD of most recent usage for recency weighting (§6.1) */
  readonly lastUsedDate?: string | null;
}

export interface ScoredFuzzyItem<T extends FuzzyItem> {
  readonly item: T;
  readonly score: number;
}

export function fuzzyScore(query: string, candidate: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const c = candidate.toLowerCase();

  if (c === q) return 1000;
  if (c.startsWith(q)) return 800 - (c.length - q.length);

  // Segment prefix match (e.g., "cmb" matching "Assets:Bank:CMB")
  const segments = c.split(/[:/\s_-]+/);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === q) return 750 - i * 10;
    if (seg.startsWith(q)) return 650 - i * 10 - (seg.length - q.length);
  }

  const substrIdx = c.indexOf(q);
  if (substrIdx >= 0) {
    return 500 - substrIdx * 2 - (c.length - q.length);
  }

  // Subsequence match with consecutive & boundary bonuses
  let qi = 0;
  let score = 100;
  let consecutive = 0;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      qi++;
      consecutive++;
      score += 12 + consecutive * 6;
      if (
        ci === 0 ||
        c[ci - 1] === ':' ||
        c[ci - 1] === '/' ||
        c[ci - 1] === '-' ||
        c[ci - 1] === ' '
      ) {
        score += 20;
      }
    } else {
      consecutive = 0;
      score -= 1;
    }
  }

  return qi === q.length ? Math.max(1, score) : 0;
}

function computeRecencyBonus(
  lastUsedDate: string | null | undefined,
  newestDate: string | null,
): number {
  if (!lastUsedDate || !newestDate) return 0;
  const parseUtc = (iso: string): number | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y!, m! - 1, d!);
  };
  const tItem = parseUtc(lastUsedDate);
  const tNewest = parseUtc(newestDate);
  if (tItem === null || tNewest === null) return 0;
  const ageDays = Math.max(0, Math.round((tNewest - tItem) / 86_400_000));
  if (ageDays <= 3) return 45;
  if (ageDays <= 14) return 32;
  if (ageDays <= 45) return 18;
  if (ageDays <= 180) return 8;
  return 2;
}

export function rankFuzzyItems<T extends FuzzyItem>(
  items: readonly T[],
  query: string,
  limit = 12,
): ScoredFuzzyItem<T>[] {
  const q = query.trim();
  const scored: ScoredFuzzyItem<T>[] = [];

  let newestDate: string | null = null;
  for (const item of items) {
    if (item.lastUsedDate && (!newestDate || item.lastUsedDate > newestDate)) {
      newestDate = item.lastUsedDate;
    }
  }

  for (const item of items) {
    const usageBonus = Math.min(70, (item.usageCount ?? 0) * 4);
    const recencyBonus = computeRecencyBonus(item.lastUsedDate, newestDate);
    if (!q) {
      scored.push({ item, score: 100 + usageBonus + recencyBonus });
      continue;
    }
    const primary = fuzzyScore(q, item.value);
    const labelScore = item.label ? fuzzyScore(q, item.label) : 0;
    const subScore = item.sublabel ? Math.floor(fuzzyScore(q, item.sublabel) * 0.6) : 0;
    const best = Math.max(primary, labelScore, subScore);
    if (best > 0) {
      scored.push({ item, score: best + usageBonus + recencyBonus });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.item.lastUsedDate ?? '').localeCompare(a.item.lastUsedDate ?? '') ||
      a.item.value.localeCompare(b.item.value),
  );
  return scored.slice(0, limit);
}
