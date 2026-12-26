/// <reference types="svelte" />

export { tick } from 'svelte';
export { readScroll, restoreScroll } from '../lib/navigationScroll';
export { writeBrowserPreference as writePreference } from '../lib/preferences';

export function systemLanguage() {
  return typeof navigator === 'undefined' ? 'en-US' : navigator.language;
}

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

export function appWindow() {
  return typeof window === 'undefined' ? undefined : window;
}
