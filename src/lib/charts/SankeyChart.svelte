<script lang="ts">
  import { t, systemLabel } from '../i18n/index.svelte';
  import {
    sankey,
    sankeyJustify,
    sankeyLinkHorizontal,
    type SankeyLink,
    type SankeyNode,
  } from 'd3-sankey';
  import type { SankeyLinkDto, SankeyNodeDto, ValuedTotalDto } from '../../api/types';
  import ChartTooltip, { type TooltipMetricRow } from './ChartTooltip.svelte';
  import { formatValuedCompact, parseWireNumber } from './format';
  import { getInkPatterns, nextChartUid } from './patterns';

  let {
    nodes,
    links,
    width = 760,
    height = 300,
    onDrillAccount,
  }: {
    nodes: SankeyNodeDto[];
    links: SankeyLinkDto[];
    width?: number;
    height?: number;
    onDrillAccount?: (accountPrefix: string) => void;
  } = $props();

  const uid = nextChartUid('sankey');
  const patterns = getInkPatterns(uid);

  type NodeDatum = SankeyNodeDto;
  interface LinkDatum {
    linkKey: string;
    sourceId: string;
    targetId: string;
    source: string;
    target: string;
    value: number;
    dto: SankeyLinkDto;
  }

  type LayoutNode = SankeyNode<NodeDatum, LinkDatum>;
  type LayoutLink = SankeyLink<NodeDatum, LinkDatum>;

  let hoveredNodeId = $state<string | null>(null);
  let hoveredLinkKey = $state<string | null>(null);
  let focusAnchor = $state<Element | null>(null);
  let pointerX = $state(0);
  let pointerY = $state(0);

  const layout = $derived.by(() => {
    if (nodes.length === 0 || links.length === 0) return null;
    const W = Math.max(420, width);
    const H = Math.max(220, height);
    const padL = 136;
    const padR = 148;
    const padT = 26;
    const padB = 14;

    const clonedNodes: NodeDatum[] = nodes.map((n) => ({
      ...n,
      label: !n.accountPrefix
        ? systemLabel(n.label)
        : n.id.startsWith('expense-direct:')
          ? t('{0} (Direct)', n.label.replace(/ \(Direct\)$/, ''))
          : n.label,
    }));
    const clonedLinks: LinkDatum[] = links
      .map((l, idx) => ({
        linkKey: `${l.source}->${l.target}#${idx}`,
        sourceId: l.source,
        targetId: l.target,
        source: l.source,
        target: l.target,
        value: parseWireNumber(l.value),
        dto: l,
      }))
      .filter((l) => l.value > 0);

    if (clonedLinks.length === 0) return null;

    const gen = sankey<NodeDatum, LinkDatum>()
      .nodeId((d) => d.id)
      .nodeAlign(sankeyJustify)
      .nodeWidth(12)
      .nodePadding(14)
      .extent([
        [padL, padT],
        [W - padR, H - padB],
      ]);

    const graph = gen({ nodes: clonedNodes, links: clonedLinks });
    const linkPath = sankeyLinkHorizontal<NodeDatum, LinkDatum>();

    // Precompute connected sets for hover highlighting (upstream + downstream paths)
    const forward = new Map<string, { target: string; key: string }[]>();
    const backward = new Map<string, { source: string; key: string }[]>();
    for (const l of graph.links) {
      let fw = forward.get(l.sourceId);
      if (!fw) {
        fw = [];
        forward.set(l.sourceId, fw);
      }
      fw.push({ target: l.targetId, key: l.linkKey });

      let bw = backward.get(l.targetId);
      if (!bw) {
        bw = [];
        backward.set(l.targetId, bw);
      }
      bw.push({ source: l.sourceId, key: l.linkKey });
    }

    return {
      W,
      H,
      padL,
      padR,
      nodes: graph.nodes as LayoutNode[],
      links: (graph.links as LayoutLink[]).map((l) => ({
        link: l,
        path: linkPath(l) ?? '',
        strokeWidth: Math.max(1.5, l.width ?? 1.5),
      })),
      forward,
      backward,
    };
  });

  const highlighted = $derived.by(() => {
    if (!layout) return null;
    if (hoveredLinkKey) {
      const found = layout.links.find((l) => l.link.linkKey === hoveredLinkKey);
      if (!found) return null;
      return {
        nodeIds: new Set<string>([found.link.sourceId, found.link.targetId]),
        linkKeys: new Set<string>([found.link.linkKey]),
      };
    }
    if (hoveredNodeId) {
      const nodeIds = new Set<string>([hoveredNodeId]);
      const linkKeys = new Set<string>();

      // Traverse downstream
      const qDown = [hoveredNodeId];
      while (qDown.length > 0) {
        const cur = qDown.shift()!;
        for (const edge of layout.forward.get(cur) ?? []) {
          linkKeys.add(edge.key);
          if (!nodeIds.has(edge.target)) {
            nodeIds.add(edge.target);
            qDown.push(edge.target);
          }
        }
      }
      // Traverse upstream
      const qUp = [hoveredNodeId];
      while (qUp.length > 0) {
        const cur = qUp.shift()!;
        for (const edge of layout.backward.get(cur) ?? []) {
          linkKeys.add(edge.key);
          if (!nodeIds.has(edge.source)) {
            nodeIds.add(edge.source);
            qUp.push(edge.source);
          }
        }
      }
      return { nodeIds, linkKeys };
    }
    return null;
  });

  function nodeFill(n: SankeyNodeDto): string {
    if (n.id === 'income:drawdown') return `url(#${patterns.crosshatchNegative.id})`;
    if (n.column === 'income' || n.column === 'savings') return 'var(--semantic-positive)';
    if (n.column === 'hub') return 'var(--text-primary)';
    return `url(#${patterns.hatch45.id})`;
  }

  function nodeStroke(n: SankeyNodeDto): string {
    if (n.id === 'income:drawdown') return 'var(--semantic-negative)';
    if (n.column === 'income' || n.column === 'savings') return 'var(--semantic-positive)';
    if (n.column === 'hub') return 'var(--text-primary)';
    return 'var(--text-primary)';
  }

  function linkStroke(l: LayoutLink): string {
    if (l.sourceId === 'income:drawdown') return 'var(--semantic-negative)';
    if (l.targetId === 'savings:net' || l.sourceId.startsWith('income:')) {
      return 'var(--semantic-positive)';
    }
    return 'var(--semantic-warning)';
  }

  function approxTextWidth(text: string, fontSize: number): number {
    let w = 0;
    for (const ch of text) {
      w += ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.62;
    }
    return w;
  }

  function formatSankeyNodeText(
    label: string,
    total: ValuedTotalDto,
    maxPx: number,
    fontSize = 12,
  ): string {
    const amount = formatValuedCompact(total);
    const suffix = ` · ${amount}`;
    const full = `${label}${suffix}`;
    if (approxTextWidth(full, fontSize) <= maxPx) return full;
    const suffixW = approxTextWidth(suffix, fontSize);
    const avail = Math.max(fontSize * 2, maxPx - suffixW);
    const ellipsisW = fontSize * 0.7;
    let out = '';
    let used = 0;
    for (const ch of label) {
      const cw = ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.62;
      if (used + cw + ellipsisW > avail) break;
      out += ch;
      used += cw;
    }
    return out.length > 0 ? `${out.trimEnd()}…${suffix}` : `…${suffix}`;
  }

  const tooltipData = $derived.by<{
    title: string;
    subtitle: string;
    total: ValuedTotalDto;
    tone: 'default' | 'positive' | 'negative' | 'warning';
    rows: TooltipMetricRow[];
    note: string | null;
  } | null>(() => {
    if (!layout) return null;
    if (hoveredLinkKey) {
      const found = layout.links.find((l) => l.link.linkKey === hoveredLinkKey);
      if (!found) return null;
      const src = layout.nodes.find((n) => n.id === found.link.sourceId);
      const tgt = layout.nodes.find((n) => n.id === found.link.targetId);
      return {
        title: `${src?.label ?? found.link.sourceId} → ${tgt?.label ?? found.link.targetId}`,
        subtitle: t('Flow Ribbon'),
        total: found.link.dto.total,
        tone: found.link.sourceId === 'income:drawdown' ? 'negative' : 'default',
        rows: [],
        note: null,
      };
    }
    if (hoveredNodeId) {
      const n = layout.nodes.find((item) => item.id === hoveredNodeId);
      if (!n) return null;
      const rows: TooltipMetricRow[] = [];
      if (n.accountPrefix) {
        rows.push({ label: t('Account'), value: n.accountPrefix });
      }
      return {
        title: n.label,
        subtitle: n.column.toUpperCase(),
        total: n.total,
        tone:
          n.id === 'income:drawdown'
            ? 'negative'
            : n.column === 'income' || n.column === 'savings'
              ? 'positive'
              : 'default',
        rows,
        note: n.accountPrefix && onDrillAccount ? t('Click node to drill into journal') : null,
      };
    }
    return null;
  });
</script>

{#if layout}
  <div class="relative">
    <svg
      viewBox="0 0 {layout.W} {layout.H}"
      class="w-full overflow-visible"
      style="height: {layout.H}px;"
      role="group"
      aria-label={t('Cashflow Sankey diagram')}
      data-testid="sankey-chart-svg"
      onmouseleave={() => {
        hoveredNodeId = null;
        hoveredLinkKey = null;
      }}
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
            stroke-width={patterns.hatch45.strokeWidth}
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
            stroke-width={patterns.crosshatchNegative.strokeWidth}
          />
        </pattern>
      </defs>

      <!-- Ribbons -->
      <g>
        {#each layout.links as item (item.link.linkKey)}
          {@const isActive = highlighted ? highlighted.linkKeys.has(item.link.linkKey) : false}
          {@const isDimmed = highlighted !== null && !isActive}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <path
            d={item.path}
            fill="none"
            stroke={linkStroke(item.link)}
            stroke-width={item.strokeWidth}
            stroke-opacity={isActive ? '0.62' : isDimmed ? '0.1' : '0.24'}
            data-sankey-link={item.link.linkKey}
            onmouseenter={(e) => {
              focusAnchor = null;
              hoveredNodeId = null;
              hoveredLinkKey = item.link.linkKey;
              pointerX = e.clientX;
              pointerY = e.clientY;
            }}
            onmousemove={(e) => {
              pointerX = e.clientX;
              pointerY = e.clientY;
            }}
          />
        {/each}
      </g>

      <!-- Nodes & Labels -->
      <g>
        {#each layout.nodes as node (node.id)}
          {@const x0 = node.x0 ?? 0}
          {@const x1 = node.x1 ?? 12}
          {@const y0 = node.y0 ?? 0}
          {@const y1 = node.y1 ?? 12}
          {@const nh = Math.max(3, y1 - y0)}
          {@const nw = Math.max(8, x1 - x0)}
          {@const isLeft = node.column === 'income'}
          {@const isHub = node.column === 'hub'}
          {@const isIntermediate = !isHub && !isLeft && (node.sourceLinks?.length ?? 0) > 0}
          {@const isDrillable = Boolean(node.accountPrefix && onDrillAccount)}
          {@const isActive = highlighted ? highlighted.nodeIds.has(node.id) : true}
          {#snippet sankeyNodeVisual()}
            <rect
              x={x0}
              y={y0}
              width={nw}
              height={nh}
              rx="0"
              fill={nodeFill(node)}
              stroke={nodeStroke(node)}
              stroke-width="1"
              stroke-dasharray={node.total.status === 'stale' ? '3 2' : undefined}
            />

            {#if isHub || isIntermediate}
              <text
                x={(x0 + x1) / 2}
                y={Math.max(11, y0 - 5)}
                text-anchor="middle"
                fill="var(--text-primary)"
                font-size="var(--text-caption)"
                font-weight="700"
                paint-order="stroke"
                stroke="var(--bg-paper)"
                stroke-width="3"
                stroke-linejoin="round"
                class="num"
              >
                {formatSankeyNodeText(node.label, node.total, isHub ? 160 : 140)}
              </text>
            {:else if isLeft}
              <text
                x={x0 - 6}
                y={y0 + nh / 2 + 3.5}
                text-anchor="end"
                fill={node.id === 'income:drawdown'
                  ? 'var(--semantic-negative)'
                  : 'var(--text-primary)'}
                font-size="var(--text-caption)"
                class="num"
              >
                {formatSankeyNodeText(node.label, node.total, layout.padL - 10)}
              </text>
            {:else}
              <text
                x={x1 + 6}
                y={y0 + nh / 2 + 3.5}
                text-anchor="start"
                fill={node.column === 'savings'
                  ? 'var(--semantic-positive)'
                  : 'var(--text-primary)'}
                font-size="var(--text-caption)"
                class="num"
              >
                {formatSankeyNodeText(node.label, node.total, layout.padR - 10)}
              </text>
            {/if}
          {/snippet}

          {#if isDrillable}
            <g
              class="cursor-pointer"
              role="button"
              tabindex="0"
              aria-label={t(
                '{0} · {1} — Drill into {2}',
                node.label,
                formatValuedCompact(node.total),
                node.accountPrefix,
              )}
              data-sankey-node={node.id}
              opacity={isActive ? '1' : '0.35'}
              onfocus={(e) => {
                focusAnchor = e.currentTarget;
                hoveredLinkKey = null;
                hoveredNodeId = node.id;
              }}
              onblur={() => {
                focusAnchor = null;
                hoveredNodeId = null;
              }}
              onmouseenter={(e) => {
                focusAnchor = null;
                hoveredLinkKey = null;
                hoveredNodeId = node.id;
                pointerX = e.clientX;
                pointerY = e.clientY;
              }}
              onmousemove={(e) => {
                pointerX = e.clientX;
                pointerY = e.clientY;
              }}
              onclick={() => {
                if (node.accountPrefix && onDrillAccount) {
                  onDrillAccount(node.accountPrefix);
                }
              }}
              onkeydown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && node.accountPrefix && onDrillAccount) {
                  e.preventDefault();
                  onDrillAccount(node.accountPrefix);
                }
              }}
            >
              {@render sankeyNodeVisual()}
            </g>
          {:else}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <g
              aria-label={`${node.label} · ${formatValuedCompact(node.total)}`}
              data-sankey-node={node.id}
              opacity={isActive ? '1' : '0.35'}
              onmouseenter={(e) => {
                focusAnchor = null;
                hoveredLinkKey = null;
                hoveredNodeId = node.id;
                pointerX = e.clientX;
                pointerY = e.clientY;
              }}
              onmousemove={(e) => {
                pointerX = e.clientX;
                pointerY = e.clientY;
              }}
            >
              {@render sankeyNodeVisual()}
            </g>
          {/if}
        {/each}
      </g>
    </svg>

    {#if tooltipData}
      <ChartTooltip
        anchorEl={focusAnchor}
        open={true}
        x={pointerX}
        y={pointerY}
        title={tooltipData.title}
        subtitle={tooltipData.subtitle}
        total={tooltipData.total}
        primaryTone={tooltipData.tone}
        rows={tooltipData.rows}
        footerNote={tooltipData.note}
      />
    {/if}
  </div>
{/if}
