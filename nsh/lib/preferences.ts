import { Storage } from 'nsh';

export const LANGUAGE_KEY = 'ledger-language';
export const SIDEBAR_KEY = 'ledger-sidebar';
export const THEME_KEY = 'ledger-theme';
export const REGISTER_VIEW_STORAGE_KEY = 'ledger-register-view-mode';
export const DENSITY_KEY = 'ledger-register-col-density';

const saved = new Map<string, string | null>();

export async function loadPreferences() {
  await Promise.all(
    [LANGUAGE_KEY, THEME_KEY, SIDEBAR_KEY, REGISTER_VIEW_STORAGE_KEY, DENSITY_KEY].map(
      async (key) => {
        const value = await Storage.getItem(key).catch(() => null);
        if (!saved.has(key)) saved.set(key, value);
      },
    ),
  );
}

export function readPreference(key: string) {
  return saved.get(key) ?? null;
}

export function writePreference(key: string, value: string) {
  saved.set(key, value);
  // Keep the in-memory choice even if the host denies persistent storage.
  void Storage.setItem(key, value).catch(() => {});
}
