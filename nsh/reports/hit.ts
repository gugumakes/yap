// Use the same D3 layouts as the native marks for pointer and touch targets.
import { hierarchy, treemap } from 'd3-hierarchy';
import { sankey } from 'd3-sankey';
import type { Point } from 'nsh';
import type { SankeyLink } from 'nsh/base/plot';

export const tileSpacing = 4;
export const nodeSpacing = 18;
export const nodeHitRadius = 12;

export function tileIndex(values: (number | null)[], width: number, height: number, press: Point) {
  if (!values.length || !width || !height) return -1;
  const root = hierarchy(-1, (i) => (i === -1 ? values.keys() : null))
    .sum((i) => values[i] ?? 0)
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const tiles = treemap<number>().size([width, height]).paddingInner(tileSpacing)(root).leaves();
  return (
    tiles.find(
      ({ x0, x1, y0, y1 }) => press.x >= x0 && press.x <= x1 && press.y >= y0 && press.y <= y1,
    )?.data ?? -1
  );
}

export function nodeTargets(count: number, links: SankeyLink[], height: number) {
  if (!count || !links.length || height <= 0) return [];
  // D3 relaxes y independently of width. Keep column positions in [0, 1] so a
  // layout event can adjust the horizontal scale without rebuilding every row.
  // d3-sankey mutates link endpoints, so only give it copies.
  const plot = sankey().size([1, height]).nodeWidth(0).nodePadding(nodeSpacing).iterations(6);
  const { nodes } = plot({
    nodes: Array.from({ length: count }, () => ({})),
    links: links.map((link) => ({ ...link })),
  });
  // NSH centers each column after D3's relaxation, including sparse columns.
  const columns = new Map<number, { top: number; bottom: number }>();
  for (const { x0, y0, y1 } of nodes) {
    const column = columns.get(x0!) ?? { top: height, bottom: 0 };
    column.top = Math.min(column.top, y0!);
    column.bottom = Math.max(column.bottom, y1!);
    columns.set(x0!, column);
  }
  return nodes.map(({ x0, y0, y1 }) => {
    const { top, bottom } = columns.get(x0!)!;
    const halfHeight = Math.max(1, y1! - y0!) / 2;
    return {
      x: x0!,
      y: y0! + halfHeight + (height - top - bottom) / 2,
      halfHeight,
    };
  });
}

// Leave half a bar on either side of the normalized node centers.
export function nodeDomain(width: number, nodeWidth: number): [number, number] {
  const inset = nodeWidth / (2 * (width - nodeWidth));
  return [-inset, 1 + inset];
}

export function nodeIndex(
  targets: ReturnType<typeof nodeTargets>,
  width: number,
  nodeWidth: number,
  press: Point,
) {
  let nearest = -1;
  let distance = nodeHitRadius;
  for (const [index, node] of targets.entries()) {
    const dx = Math.abs(press.x - (node.x * (width - nodeWidth) + nodeWidth / 2));
    const dy = Math.abs(press.y - node.y);
    if (dx <= nodeWidth / 2 + 5 && dy <= node.halfHeight + 5) return index;
    const d = Math.hypot(dx, dy);
    if (d <= distance) {
      nearest = index;
      distance = d;
    }
  }
  return nearest;
}
