import { appWindow, cell, systemLanguage, writePreference } from '#yap-runtime';
import { LANGUAGE_KEY, readPreference } from '../preferences';
import zhCN from './zh-CN.json';

// English source messages are also the fallback. Only pass application copy to t,
// never workspace data. Numbered arguments can be reordered by translators.
export type Message = keyof typeof zhCN;
export const languages = { 'en-US': 'English', 'zh-CN': '简体中文' } as const;
export type Locale = keyof typeof languages;
type Preference = Locale | 'system';
const catalogs: Record<Locale, Partial<Record<Message, string>>> = {
  'en-US': {},
  'zh-CN': zhCN,
};

export function resolveLocale(preference: string | null, system: string): Locale {
  if (preference && Object.hasOwn(languages, preference)) return preference as Locale;
  const language = system.toLowerCase().split(/[-_]/)[0];
  return (
    (Object.keys(languages) as Locale[]).find((code) => code.split('-')[0] === language) ?? 'en-US'
  );
}

const preference = cell<Preference>('system');
const locale = cell<Locale>('en-US');

export function currentLocale() {
  return locale.get();
}

export function languagePreference() {
  return preference.get();
}

function applyLanguage(value: string | null) {
  preference.set(value && Object.hasOwn(languages, value) ? (value as Locale) : 'system');
  locale.set(resolveLocale(preference.get(), systemLanguage()));
  const root = appWindow()?.document.documentElement;
  if (root) root.lang = locale.get();
}

export function setLanguage(value: string) {
  applyLanguage(value);
  writePreference(LANGUAGE_KEY, preference.get());
}

export function initLanguage(initial: string | null = null) {
  const saved = readPreference(LANGUAGE_KEY);
  applyLanguage(initial && Object.hasOwn(languages, initial) ? initial : saved);
  function onLanguageChange() {
    if (preference.get() === 'system') applyLanguage('system');
  }
  const host = appWindow();
  host?.addEventListener('languagechange', onLanguageChange);
  return () => host?.removeEventListener('languagechange', onLanguageChange);
}

// Numbered placeholders must be contiguous from {0}. Literal memo tokens
// such as {i} and {n} are passed through to the ledger's template editor.
export type ArgumentsFor<
  S extends string,
  Args extends unknown[] = [],
> = S extends `${string}{${Args['length']}}${string}` ? ArgumentsFor<S, [...Args, unknown]> : Args;

export function t<S extends Message>(message: S, ...args: ArgumentsFor<S>): string {
  const template = catalogs[locale.get()][message] ?? message;
  if (!args.length) return template;
  return template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
}

// For synthetic labels supplied by the desktop and demo backends only.
export function systemLabel(label: string): string {
  const catalog = catalogs[locale.get()];
  return Object.hasOwn(catalog, label) ? (catalog[label as Message] ?? label) : label;
}
