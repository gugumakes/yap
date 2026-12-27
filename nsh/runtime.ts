import { cleanup, computed, signal, type ScrollRef } from 'nsh';

export function cell<T>(initial: T) {
  const value = signal(initial);
  return { get: value, set: value.set };
}

export const memo = computed;

// The shared navigation history stores coordinates only. Keep native handles
// scoped to their mounted view so going back never reuses a disposed ref.
type ScrollView = Pick<ScrollRef, 'scrollTo'>;
const scrollers = new Map<string, { view: ScrollView; x: number; y: number }>();

export function trackScroll(key: string) {
  let current: ScrollView | undefined;
  cleanup(() => {
    if (scrollers.get(key)?.view === current) scrollers.delete(key);
  });
  return {
    ref(view: ScrollView) {
      current = view;
      scrollers.set(key, { view, x: 0, y: 0 });
    },
    onScroll({ offset }: { offset: { x: number; y: number } }) {
      const entry = scrollers.get(key);
      if (entry && entry.view === current) {
        entry.x = offset.x;
        entry.y = offset.y;
      }
    },
  };
}

export function readScroll() {
  const offsets = new Map<string, [number, number]>();
  for (const [key, { x, y }] of scrollers) {
    if (x || y) offsets.set(key, [x, y]);
  }
  return offsets;
}

export function tick() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

export function restoreScroll(offsets: ReturnType<typeof readScroll>) {
  for (const [key, { view }] of scrollers) {
    const [x, y] = offsets.get(key) ?? [0, 0];
    view.scrollTo({ x, y, animated: false });
  }
}
