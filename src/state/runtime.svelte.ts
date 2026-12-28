import { tick } from 'svelte';
import type { LedgerApi, VersionedReads } from '../api/types';
import type { BudgetSource } from './budget';
import * as scrolling from '../lib/navigationScroll';
import { THEME_KEY, readPreference } from '../lib/preferences';

export type { RegisterWindowResponse, WorkspaceSwitchOutcome } from '../api/types';
export type LedgerStoreApi = LedgerApi & VersionedReads;
export type { DemoHealthMode } from '../api/mockBackend';
export { getLedgerClient, setDemoHealthMode } from '../api/client';
export const REGISTER_VIEW_STORAGE_KEY = 'ledger-register-view-mode';
export const native = false;
export { THEME_KEY, writePreference } from '../lib/preferences';

/** The classic frontend uses Svelte runes. Native Shell binds the same model to its signals. */
export function cell<T>(initial: T) {
  let value = $state.raw(initial);
  return {
    get: () => value,
    set: (next: T) => {
      value = next;
    },
  };
}

export function memo<T>(compute: () => T) {
  const value = $derived.by(compute);
  return () => value;
}

export function captureFocus() {
  const target = typeof document === 'undefined' ? null : document.activeElement;
  if (!target || !(target instanceof HTMLElement)) return;
  return () =>
    queueMicrotask(() => {
      if (target.isConnected) target.focus();
    });
}

export function initPreferences(store: {
  theme: 'dark' | 'light';
  registerViewPref: 'books' | 'days';
}) {
  if (typeof window === 'undefined') return;
  const saved = readPreference(THEME_KEY);
  if (saved === 'dark' || saved === 'light') store.theme = saved;
  else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) store.theme = 'dark';
  setColorScheme(store.theme);
  const view = readPreference(REGISTER_VIEW_STORAGE_KEY);
  if (view === 'books' || view === 'days') store.registerViewPref = view;
}
export function setColorScheme(theme: string) {
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
}
export function reloadWindow() {
  if (typeof window !== 'undefined') window.location.reload();
}
export function PageScope() {
  return null;
}
export function batch<T>(fn: () => T) {
  return fn();
}
export function readScroll(_page: string) {
  return scrolling.readScroll();
}
export async function restoreScroll(_page: string, scroll: ReturnType<typeof readScroll>) {
  await tick();
  await scrolling.restoreScroll(scroll);
}
export class LoadingFrame {
  schedule(fn: () => void) {
    fn();
    return () => {};
  }
  cancel() {}
}

// Budget dialogs on NSH pin the snapshot they opened on.
export type BudgetEdit<T extends unknown[] = []> = T;
export function budgetEdit<T extends unknown[]>(
  args: BudgetEdit<T>,
): [BudgetSource | undefined, ...T] {
  return [undefined, ...args];
}
