// NSH supplies a hovered row on desktop and for keyboard navigation. Touch
// presses provide only a point. Use the same D3 layouts as the native marks to
// identify the pressed row without creating a second layer of visible controls.
import { hierarchy, treemap } from 'd3-hierarchy';
import { sankey } from 'd3-sankey';
import type { Point } from 'nsh';
import type { SankeyLink } from 'nsh/base/plot';

export const tileSpacing = 4;
export const nodeSpacing = 18;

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

export function nodeIndex(
  count: number,
  links: SankeyLink[],
  width: number,
  height: number,
  nodeWidth: number,
  press: Point,
) {
  if (!count || !links.length || width <= nodeWidth || height <= 0) return -1;
  // d3-sankey mutates link endpoints, so only give it copies.
  const plot = sankey()
    .size([width, height])
    .nodeWidth(nodeWidth)
    .nodePadding(nodeSpacing)
    .iterations(6);
  const { nodes } = plot({
    nodes: Array.from({ length: count }, () => ({})),
    links: links.map((link) => ({ ...link })),
  });
  return nodes.findIndex(
    ({ x0, x1, y0, y1 }) =>
      press.x >= x0! - 5 && press.x <= x1! + 5 && press.y >= y0! - 5 && press.y <= y1! + 5,
  );
}
