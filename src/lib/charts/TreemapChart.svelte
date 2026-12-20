<script lang="ts">
  import { t } from '../i18n/index.svelte';
  import { hierarchy, treemap, treemapSquarify } from 'd3-hierarchy';
  import type { AccountRootType, HierarchyBreakdownNodeDto } from '../../api/types';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import { formatPct, formatValuedCompact, parseWireNumber } from './format';
  import { getInkPatterns, nextChartUid } from './patterns';

  let {
    root,
    rootType,
    width = 680,
    height = 336,
    onDrillAccount,
  }: {
    root: HierarchyBreakdownNodeDto;
    rootType: AccountRootType;
    width?: number;
    height?: number;
    onDrillAccount?: (account: string, isLeaf: boolean) => void;
  } = $props();

  const uid = nextChartUid('treemap');
  const patterns = getInkPatterns(uid);

  let zoomAccount = $state<string | null>(null);
  let hoveredAccount = $state<string | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  function findPath(
    current: HierarchyBreakdownNodeDto,
    targetAccount: string,
    trail: HierarchyBreakdownNodeDto[] = [],
  ): HierarchyBreakdownNodeDto[] | null {
    const nextTrail = [...trail, current];
    if (current.account === targetAccount && !current.isLeaf && current.children.length > 0) {
      return nextTrail;
    }
    for (const child of current.children) {
      if (child.isLeaf) continue;
      const hit = findPath(child, targetAccount, nextTrail);
      if (hit) return hit;
    }
    return null;
  }

  const breadcrumbs = $derived.by<HierarchyBreakdownNodeDto[]>(() => {
    if (!zoomAccount || zoomAccount === root.account) return [root];
    return findPath(root, zoomAccount) ?? [root];
  });

  const activeNode = $derived(breadcrumbs[breadcrumbs.length - 1] ?? root);

  const tiles = $derived.by(() => {
    if (activeNode.children.length === 0) return [];
    const W = Math.max(280, width);
    const H = Math.max(200, height);

    const positiveVals = activeNode.children
      .map((c) => (c.total.status !== 'unvalued' ? parseWireNumber(c.total.amount) : 0))
      .filter((v) => v > 0);
    const minPos = positiveVals.length > 0 ? Math.min(...positiveVals) : 100;
    const unvaluedWeight = Math.max(minPos * 0.25, 1);

    const h = hierarchy<HierarchyBreakdownNodeDto>(activeNode, (d) =>
      d === activeNode ? d.children : null,
    ).sum((d) => {
      if (d === activeNode) return 0;
      if (d.total.status === 'unvalued') return unvaluedWeight;
      return Math.max(0.0001, parseWireNumber(d.total.amount));
    });

    const layoutRoot = treemap<HierarchyBreakdownNodeDto>()
      .tile(treemapSquarify)
      .size([W, H])
      .paddingInner(2)
      .paddingOuter(0)
      .round(true)(h);

    return (layoutRoot.children ?? []).map((leaf, idx) => ({
      idx,
      node: leaf.data,
      x: leaf.x0,
      y: leaf.y0,
      w: Math.max(0, leaf.x1 - leaf.x0),
      h: Math.max(0, leaf.y1 - leaf.y0),
      tileKey: `${leaf.data.account}:${leaf.data.segment}`,
    }));
  });

  function tileStyle(
    node: HierarchyBreakdownNodeDto,
    idx: number,
  ): { fill: string; stroke: string; fillOpacity: number; dash?: string } {
    if (node.total.status === 'unvalued') {
      return {
        fill: 'var(--bg-paper)',
        stroke: 'var(--semantic-negative)',
        fillOpacity: 1,
        dash: '3 2',
      };
    }
    const dash = node.total.status === 'stale' ? '3 2' : undefined;
    switch (rootType) {
      case 'expenses':
        return idx % 2 === 0
          ? {
              fill: `url(#${patterns.hatch45.id})`,
              stroke: 'var(--text-primary)',
              fillOpacity: 1,
              dash,
            }
          : {
              fill: 'var(--semantic-warning-soft)',
              stroke: 'var(--semantic-warning)',
              fillOpacity: 1,
              dash,
            };
      case 'assets':
        return idx % 2 === 0
          ? {
              fill: 'var(--accent-soft)',
              stroke: 'var(--accent-primary)',
              fillOpacity: 1,
              dash,
            }
          : {
              fill: `url(#${patterns.hatchNeg45Accent.id})`,
              stroke: 'var(--accent-primary)',
              fillOpacity: 1,
              dash,
            };
      case 'liabilities':
        return {
          fill: `url(#${patterns.crosshatchNegative.id})`,
          stroke: 'var(--semantic-negative)',
          fillOpacity: 1,
          dash,
        };
      case 'income':
      default:
        return idx % 2 === 0
          ? {
              fill: 'var(--semantic-positive-soft)',
              stroke: 'var(--semantic-positive)',
              fillOpacity: 1,
              dash,
            }
          : {
              fill: `url(#${patterns.linesHPositive.id})`,
              stroke: 'var(--semantic-positive)',
              fillOpacity: 1,
              dash,
            };
    }
  }

  function activateTile(node: HierarchyBreakdownNodeDto) {
    if (!node.isLeaf && node.children.length > 0) {
      zoomAccount = node.account;
      hoveredAccount = null;
      return;
    }
    onDrillAccount?.(node.account, true);
  }

  const hoveredTile = $derived(
    hoveredAccount ? (tiles.find((t) => t.tileKey === hoveredAccount) ?? null) : null,
  );

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredTile) return [];
    const rows: TooltipMetricRow[] = [
      { label: t('Account'), value: hoveredTile.node.account },
      { label: t('Share of total'), value: formatPct(hoveredTile.node.sharePct) },
    ];
    if (!hoveredTile.node.isLeaf && hoveredTile.node.children.length > 0) {
      rows.push({
        label: t('Sub-categories'),
        value: String(hoveredTile.node.children.length),
      });
    }
    return rows;
  });
</script>

<div>
  <!-- Breadcrumb Bar -->
  <div
    class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[1.5px] border border-dashed border-border bg-slip px-2.5 py-1.5 text-note"
    data-testid="treemap-breadcrumbs"
  >
    <div class="flex flex-wrap items-center gap-1">
      {#each breadcrumbs as crumb, idx (crumb.account)}
        {#if idx > 0}
          <span class="text-ink-muted">/</span>
        {/if}
        <button
          type="button"
          data-testid={`treemap-crumb-${crumb.segment}`}
          onclick={() => {
            zoomAccount = idx === 0 ? null : crumb.account;
          }}
          class="rounded-[1.5px] px-1.5 py-0.5 {idx === breadcrumbs.length - 1
            ? 'font-bold text-ink'
            : 'text-accent hover:bg-surface-hover hover:underline'}"
        >
          {idx === 0 ? t('All ({0})', t(rootType)) : crumb.segment}
        </button>
      {/each}
    </div>

    <div class="flex items-center gap-2">
      <span class="num text-note font-bold text-ink">
        {formatValuedCompact(activeNode.total)}
      </span>
      {#if activeNode.depth > 0 && onDrillAccount}
        <button
          type="button"
          onclick={() => onDrillAccount(activeNode.account, false)}
          class="num rounded-[1.5px] border border-border bg-paper px-1.5 py-0.5 text-caption font-bold text-accent hover:border-accent"
        >
          {t('Drill branch →')}
        </button>
      {/if}
    </div>
  </div>

  {#if tiles.length > 0}
    <svg
      viewBox="0 0 {Math.max(280, width)} {Math.max(200, height)}"
      class="w-full bg-paper"
      style="height: {Math.max(200, height)}px;"
      role="group"
      aria-label={t('{0} hierarchical treemap', root.account)}
      data-testid="treemap-chart-svg"
      onmouseleave={() => (hoveredAccount = null)}
    >
      <defs>
        <pattern
          id={patterns.hatch45.id}
          width={patterns.hatch45.width}
          height={patterns.hatch45.height}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect
            width={patterns.hatch45.width}
            height={patterns.hatch45.height}
            fill="var(--bg-paper)"
          />
          <line
            x1="0"
            y1="0"
            x2="0"
            y2={patterns.hatch45.height}
            stroke="var(--text-primary)"
            stroke-width="1.15"
            stroke-opacity="0.32"
          />
        </pattern>
        <pattern
          id={patterns.hatchNeg45Accent.id}
          width={patterns.hatchNeg45Accent.width}
          height={patterns.hatchNeg45Accent.height}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-45)"
        >
          <rect
            width={patterns.hatchNeg45Accent.width}
            height={patterns.hatchNeg45Accent.height}
            fill="var(--accent-soft)"
          />
          <line
            x1="0"
            y1="0"
            x2="0"
            y2={patterns.hatchNeg45Accent.height}
            stroke="var(--accent-primary)"
            stroke-width="1.15"
            stroke-opacity="0.35"
          />
        </pattern>
        <pattern
          id={patterns.crosshatchNegative.id}
          width={patterns.crosshatchNegative.width}
          height={patterns.crosshatchNegative.height}
          patternUnits="userSpaceOnUse"
        >
          <rect
            width={patterns.crosshatchNegative.width}
            height={patterns.crosshatchNegative.height}
            fill="var(--semantic-negative-soft)"
          />
          <path
            d="M 0 0 L 6 6 M 6 0 L 0 6"
            stroke="var(--semantic-negative)"
            stroke-width="0.95"
            stroke-opacity="0.35"
          />
        </pattern>
        <pattern
          id={patterns.linesHPositive.id}
          width={patterns.linesHPositive.width}
          height={patterns.linesHPositive.height}
          patternUnits="userSpaceOnUse"
        >
          <rect
            width={patterns.linesHPositive.width}
            height={patterns.linesHPositive.height}
            fill="var(--semantic-positive-soft)"
          />
          <line
            x1="0"
            y1="2"
            x2={patterns.linesHPositive.width}
            y2="2"
            stroke="var(--semantic-positive)"
            stroke-width="1"
            stroke-opacity="0.32"
          />
        </pattern>
      </defs>

      {#each tiles as tile (tile.tileKey)}
        {@const style = tileStyle(tile.node, tile.idx)}
        {@const isHovered = hoveredAccount === tile.tileKey}
        {@const isBranch = !tile.node.isLeaf && tile.node.children.length > 0}
        <g
          class="cursor-pointer"
          role="button"
          tabindex="0"
          aria-label="{tile.node.segment} {formatValuedCompact(tile.node.total)}"
          data-treemap-tile={tile.node.segment}
          data-treemap-account={tile.node.account}
          onfocus={(e) => {
            focusAnchor = e.currentTarget;
            hoveredAccount = tile.tileKey;
          }}
          onblur={() => {
            focusAnchor = null;
            hoveredAccount = null;
          }}
          onmouseenter={(e) => {
            focusAnchor = null;
            hoveredAccount = tile.tileKey;
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onmousemove={(e) => {
            pointerX = e.clientX;
            pointerY = e.clientY;
          }}
          onclick={() => activateTile(tile.node)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              activateTile(tile.node);
            }
          }}
        >
          <rect
            x={tile.x + 0.5}
            y={tile.y + 0.5}
            width={Math.max(1, tile.w - 1)}
            height={Math.max(1, tile.h - 1)}
            rx="0"
            fill={style.fill}
            fill-opacity={style.fillOpacity}
            stroke={isHovered ? 'var(--accent-primary)' : style.stroke}
            stroke-width={isHovered ? '1.75' : '1'}
            stroke-dasharray={style.dash}
          />

          {#if tile.w >= 68 && tile.h >= 36}
            <svg
              x={tile.x + 6}
              y={tile.y + 4}
              width={Math.max(0, tile.w - 12)}
              height={Math.max(0, tile.h - 8)}
            >
              <text
                x="0"
                y="12"
                fill="var(--text-primary)"
                font-size="var(--text-caption)"
                font-weight="700"
                class="num"
              >
                {tile.node.segment === '(Direct)' && tile.node.account === activeNode.account
                  ? t('(Direct)')
                  : tile.node.segment}{isBranch ? ' ▸' : ''}
              </text>
              <text
                x="0"
                y="26"
                fill={tile.node.total.status === 'unvalued'
                  ? 'var(--semantic-negative)'
                  : 'var(--text-secondary)'}
                font-size="var(--text-caption)"
                class="num"
              >
                {formatValuedCompact(tile.node.total)}
                {#if tile.node.sharePct !== null && tile.w >= 110}
                  · {formatPct(tile.node.sharePct)}
                {/if}
              </text>
            </svg>
          {/if}
        </g>
      {/each}
    </svg>

    <ChartTooltip
      anchorEl={focusAnchor}
      open={hoveredTile !== null}
      x={pointerX}
      y={pointerY}
      title={hoveredTile?.node.segment ?? ''}
      subtitle={hoveredTile && !hoveredTile.node.isLeaf && hoveredTile.node.children.length > 0
        ? t('Branch')
        : t('Leaf')}
      total={hoveredTile?.node.total ?? null}
      rows={tooltipRows}
      footerNote={hoveredTile && !hoveredTile.node.isLeaf && hoveredTile.node.children.length > 0
        ? t('Click tile to zoom in')
        : t('Click tile to drill down')}
    />
  {/if}
</div>
