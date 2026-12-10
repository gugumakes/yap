/**
 * Paper-and-Ink Plotter Palette & Per-Instance SVG Pattern Definitions.
 *
 * Strictly derives all visual encodings from the 5 accounting ink semantic tokens in DESIGN.md
 * (carbon ink, pine green, ochre warning, carbon-copy blue, vermilion, pencil gray) and attaches
 * a unique per-chart instance prefix to every `<pattern id="...">` to avoid DOM ID collisions.
 */

let nextPatternInstanceSeq = 1;

export function nextChartUid(prefix = 'chart'): string {
  const id = nextPatternInstanceSeq++;
  return `${prefix}-${id}`;
}

export interface InkPatternDef {
  id: string;
  kind:
    | 'hatch-45'
    | 'hatch-neg45-accent'
    | 'crosshatch-negative'
    | 'lines-h-positive'
    | 'dots-muted';
  width: number;
  height: number;
  bg: string;
  stroke: string;
  strokeWidth: number;
  rotate?: number;
}

export interface InkPatternSet {
  uid: string;
  hatch45: InkPatternDef;
  hatchNeg45Accent: InkPatternDef;
  crosshatchNegative: InkPatternDef;
  linesHPositive: InkPatternDef;
  dotsMuted: InkPatternDef;
  all: readonly InkPatternDef[];
}

export function getInkPatterns(uid: string): InkPatternSet {
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '-');
  const hatch45: InkPatternDef = {
    id: `${safeUid}-hatch-45`,
    kind: 'hatch-45',
    width: 5,
    height: 5,
    bg: 'var(--bg-paper)',
    stroke: 'var(--text-primary)',
    strokeWidth: 1.35,
    rotate: 45,
  };
  const hatchNeg45Accent: InkPatternDef = {
    id: `${safeUid}-hatch-neg45-accent`,
    kind: 'hatch-neg45-accent',
    width: 5,
    height: 5,
    bg: 'var(--accent-soft)',
    stroke: 'var(--accent-primary)',
    strokeWidth: 1.3,
    rotate: -45,
  };
  const crosshatchNegative: InkPatternDef = {
    id: `${safeUid}-crosshatch-negative`,
    kind: 'crosshatch-negative',
    width: 6,
    height: 6,
    bg: 'var(--semantic-negative-soft)',
    stroke: 'var(--semantic-negative)',
    strokeWidth: 1.1,
  };
  const linesHPositive: InkPatternDef = {
    id: `${safeUid}-lines-h-positive`,
    kind: 'lines-h-positive',
    width: 6,
    height: 4,
    bg: 'var(--semantic-positive-soft)',
    stroke: 'var(--semantic-positive)',
    strokeWidth: 1.15,
  };
  const dotsMuted: InkPatternDef = {
    id: `${safeUid}-dots-muted`,
    kind: 'dots-muted',
    width: 5,
    height: 5,
    bg: 'var(--bg-surface-subtle)',
    stroke: 'var(--text-muted)',
    strokeWidth: 1.1,
  };

  return {
    uid: safeUid,
    hatch45,
    hatchNeg45Accent,
    crosshatchNegative,
    linesHPositive,
    dotsMuted,
    all: [hatch45, hatchNeg45Accent, crosshatchNegative, linesHPositive, dotsMuted],
  };
}

export interface SeriesInkStyle {
  fill: string;
  stroke: string;
  fillOpacity: number;
  swatchClass: string;
}

export const CHART_INK_SERIES = [
  {
    name: 'accent-solid',
    stroke: 'var(--accent-primary)',
    solidFill: 'var(--accent-primary)',
    softFill: 'var(--accent-soft)',
    swatchClass: 'bg-accent',
  },
  {
    name: 'positive-solid',
    stroke: 'var(--semantic-positive)',
    solidFill: 'var(--semantic-positive)',
    softFill: 'var(--semantic-positive-soft)',
    swatchClass: 'bg-positive',
  },
  {
    name: 'warning-solid',
    stroke: 'var(--semantic-warning)',
    solidFill: 'var(--semantic-warning)',
    softFill: 'var(--semantic-warning-soft)',
    swatchClass: 'bg-warning',
  },
  {
    name: 'ink-hatch',
    stroke: 'var(--text-primary)',
    solidFill: 'var(--text-primary)',
    softFill: 'var(--bg-surface-subtle)',
    swatchClass: 'bg-ink',
  },
  {
    name: 'accent-hatch',
    stroke: 'var(--accent-primary)',
    solidFill: 'var(--accent-soft)',
    softFill: 'var(--accent-soft)',
    swatchClass: 'bg-accent',
  },
  {
    name: 'muted-dots',
    stroke: 'var(--text-muted)',
    solidFill: 'var(--text-muted)',
    softFill: 'var(--bg-surface-subtle)',
    swatchClass: 'bg-ink-muted',
  },
] as const;

export function getAssetSeriesStyle(index: number, patterns: InkPatternSet): SeriesInkStyle {
  switch (index % 6) {
    case 0:
      return {
        fill: 'var(--accent-primary)',
        stroke: 'var(--accent-primary)',
        fillOpacity: 0.24,
        swatchClass: 'bg-accent',
      };
    case 1:
      return {
        fill: 'var(--semantic-positive)',
        stroke: 'var(--semantic-positive)',
        fillOpacity: 0.22,
        swatchClass: 'bg-positive',
      };
    case 2:
      return {
        fill: `url(#${patterns.hatchNeg45Accent.id})`,
        stroke: 'var(--accent-primary)',
        fillOpacity: 0.9,
        swatchClass: 'bg-accent',
      };
    case 3:
      return {
        fill: 'var(--semantic-warning)',
        stroke: 'var(--semantic-warning)',
        fillOpacity: 0.2,
        swatchClass: 'bg-warning',
      };
    case 4:
      return {
        fill: `url(#${patterns.linesHPositive.id})`,
        stroke: 'var(--semantic-positive)',
        fillOpacity: 0.9,
        swatchClass: 'bg-positive',
      };
    default:
      return {
        fill: `url(#${patterns.dotsMuted.id})`,
        stroke: 'var(--text-muted)',
        fillOpacity: 0.95,
        swatchClass: 'bg-ink-muted',
      };
  }
}

export function getLiabilitySeriesStyle(index: number, patterns: InkPatternSet): SeriesInkStyle {
  switch (index % 3) {
    case 0:
      return {
        fill: `url(#${patterns.crosshatchNegative.id})`,
        stroke: 'var(--semantic-negative)',
        fillOpacity: 0.92,
        swatchClass: 'bg-negative',
      };
    case 1:
      return {
        fill: 'var(--semantic-negative)',
        stroke: 'var(--semantic-negative)',
        fillOpacity: 0.24,
        swatchClass: 'bg-negative',
      };
    default:
      return {
        fill: `url(#${patterns.dotsMuted.id})`,
        stroke: 'var(--semantic-negative)',
        fillOpacity: 0.85,
        swatchClass: 'bg-negative',
      };
  }
}
