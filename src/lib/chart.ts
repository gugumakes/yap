import { currentLocale } from './i18n/index.svelte';
/**
 * Shared SVG chart geometry and axis tick formatting helpers.
 */

export function niceCeiling(rawMax: number): number {
  if (rawMax <= 0) return 1000;
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const norm = rawMax / mag;
  if (norm <= 1.2) return 1.2 * mag;
  if (norm <= 2) return 2 * mag;
  if (norm <= 3) return 3 * mag;
  if (norm <= 4) return 4 * mag;
  if (norm <= 5) return 5 * mag;
  if (norm <= 6) return 6 * mag;
  if (norm <= 8) return 8 * mag;
  return 10 * mag;
}

const chineseCompact = new Intl.NumberFormat('zh-CN', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

// Only for chart labels. The ledger retains exact decimal amounts.
export function formatCompactMagnitude(abs: number): string | null {
  if (abs < 1_000) return null;
  if (currentLocale() === 'zh-CN') return chineseCompact.format(abs);
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${Math.round(abs / 1_000)}k`;
  return `${(abs / 1_000).toFixed(1)}k`;
}

export function formatAxisTick(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  return sign + (formatCompactMagnitude(abs) ?? Math.round(abs));
}
