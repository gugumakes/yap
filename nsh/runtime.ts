import { cleanup, computed, locale, signal, Storage, type ScrollRef } from 'nsh';
import { writeBrowserPreference } from '../src/lib/preferences';

export function systemLanguage() {
  return typeof navigator === 'undefined' ? locale() : navigator.language;
}

export function writePreference(key: string, value: string) {
  // Keep settings in sync when the same WebView runs the classic frontend.
  if (typeof window !== 'undefined') writeBrowserPreference(key, value);
  // Storage can be disabled by the host. The setting still applies until restart.
  void Storage.setItem(key, value).catch(() => {});
}

export function cell<T>(initial: T) {
  const value = signal(initial);
  return { get: value, set: value.set };
}

export const memo = computed;

/** The web renderer mounts each NSH app in its own same-origin about:blank
 * frame. The WebView owns navigation, the document language and Tauri IPC. */
export function appWindow(): Window | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.location.href === 'about:blank' ? window.parent : window;
}

// Tauri v2 initializes the main frame only. The official API modules look up
// these handles on the calling window, including when releasing event listeners.
const host = appWindow();
if (host && host !== window && host.__TAURI_INTERNALS__) {
  for (const key of ['__TAURI_INTERNALS__', '__TAURI_EVENT_PLUGIN_INTERNALS__']) {
    if (!(key in window) && key in host) {
      Object.defineProperty(window, key, { value: Reflect.get(host, key) });
    }
  }
}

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
