import { cleanup, computed, context, signal, type ScrollRef } from 'nsh';
import type { BudgetSource } from '../src/state/budget';
import type { AppPage } from './ledgerStore';
export { batch, setColorScheme } from 'nsh';
export { writePreference, THEME_KEY, REGISTER_VIEW_STORAGE_KEY } from './lib/preferences';
export { createNativeLedgerClient as getLedgerClient } from './api/nativeClient';
export type { LedgerStoreApi, RegisterWindowResponse, WorkspaceSwitchOutcome } from './api/types';

export const native = true;
export function captureFocus(): (() => void) | undefined {
  return undefined;
}
export function initPreferences(_target: unknown) {}
export function reloadWindow() {}
export type DemoHealthMode = 'healthy';
export function setDemoHealthMode(_mode: DemoHealthMode) {}

export const PageScope = context<AppPage | null>(null);

export function cell<T>(initial: T) {
  const value = signal(initial);
  return { get: value, set: value.set };
}

export const memo = computed;

// The shared navigation history stores coordinates only. Keep native handles
// scoped to their mounted view so going back never reuses a disposed ref.
type ScrollView = Pick<ScrollRef, 'scrollTo'>;
const scrollers = new Map<
  string,
  { page: AppPage | null; view: ScrollView; x: number; y: number }
>();

export function trackScroll(key: string) {
  // The account statement and the transaction shelf both use "register".
  const page = PageScope();
  key = page + '/' + key;
  let current: ScrollView | undefined;
  cleanup(() => {
    if (scrollers.get(key)?.view === current) scrollers.delete(key);
  });
  return {
    ref(view: ScrollView) {
      current = view;
      scrollers.set(key, { page, view, x: 0, y: 0 });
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

export function readScroll(page: AppPage) {
  const offsets = new Map<string, [number, number]>();
  for (const [key, entry] of scrollers) {
    if (entry.page === page) offsets.set(key.slice(page.length + 1), [entry.x, entry.y]);
  }
  return offsets;
}

export function restoreScroll(page: AppPage, offsets: ReturnType<typeof readScroll>) {
  for (const [key, [x, y]] of offsets) {
    const entry = scrollers.get(page + '/' + key);
    if (entry && (entry.x !== x || entry.y !== y)) {
      entry.view.scrollTo({ x, y, animated: false });
    }
  }
}

// Loading indicators belong to the request that scheduled them. Disposing a
// controller cancels its frame even if the native promise has not settled yet.
export class LoadingFrame {
  private pending: number | null = null;
  schedule(show: () => void) {
    this.cancel();
    const id = requestAnimationFrame(() => {
      this.pending = null;
      show();
    });
    this.pending = id;
    return () => {
      if (this.pending === id) this.cancel();
    };
  }
  cancel() {
    if (this.pending !== null) cancelAnimationFrame(this.pending);
    this.pending = null;
  }
}

// Budget dialogs on NSH pin the snapshot they opened on.
export type BudgetEdit<T extends unknown[] = []> = [source: BudgetSource, ...T];
export function budgetEdit<T extends unknown[]>(
  args: BudgetEdit<T>,
): [BudgetSource | undefined, ...T] {
  return args;
}
