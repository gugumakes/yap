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

export function formatAxisTick(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${sign}${Math.round(abs / 1_000)}k`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}
