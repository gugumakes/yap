// Keep existing browser and Tauri preferences when switching renderers.
// Some WebViews disable storage even when they expose window.localStorage.
export const LANGUAGE_KEY = 'ledger-language';
export const THEME_KEY = 'ledger-theme';

export function readPreference(key: string) {
  try {
    return typeof window === 'undefined' ? null : (window.localStorage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

export function writeBrowserPreference(key: string, value: string) {
  try {
    window.localStorage?.setItem(key, value);
  } catch {
    // The new preference still applies to the current session.
  }
}
