import { tick } from 'svelte';

// Keep offsets for scrolled containers only, never references to the mounted page.
export function readScroll() {
  const positions = new Map<string, [number, number]>();
  if (typeof document === 'undefined') return positions;
  for (const el of document.querySelectorAll<HTMLElement>(
    '[data-back-scroll], [data-day-col-body]',
  )) {
    const key = el.dataset.backScroll ?? el.dataset.dayColBody;
    if (key && (el.scrollLeft || el.scrollTop)) positions.set(key, [el.scrollLeft, el.scrollTop]);
  }
  return positions;
}

export async function restoreScroll(positions: ReturnType<typeof readScroll>) {
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll<HTMLElement>('[data-back-scroll]')) {
    const [left, top] = positions.get(el.dataset.backScroll!) ?? [0, 0];
    if (el.scrollLeft === left && el.scrollTop === top) continue;
    el.scrollLeft = left;
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  }
  // Horizontal scrolling can mount different virtualized day columns.
  await tick();
  for (const el of document.querySelectorAll<HTMLElement>('[data-day-col-body]')) {
    el.scrollTop = positions.get(el.dataset.dayColBody!)?.[1] ?? 0;
  }
}
