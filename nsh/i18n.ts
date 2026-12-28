import { computed, locale, signal } from 'nsh';
import { LANGUAGE_KEY, readPreference, writePreference } from './lib/preferences';
import base from '../src/lib/i18n/zh-CN.json';
import native from './zh-CN.json';

// Keep the native-only messages separate while shipping both catalogs with NSH.
const zhCN = { ...base, ...native };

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

export const languagePreference = signal<Preference>('system');
export const currentLocale = computed(() => resolveLocale(languagePreference(), locale()));

function preference(value: string | null): Preference {
  return value && Object.hasOwn(languages, value) ? (value as Locale) : 'system';
}

export function setLanguage(value: string) {
  const next = preference(value);
  languagePreference.set(next);
  writePreference(LANGUAGE_KEY, next);
}

export function initLanguage() {
  languagePreference.set(preference(readPreference(LANGUAGE_KEY)));
}

// Numbered placeholders must be contiguous from {0}. Literal memo tokens
// such as {i} and {n} are passed through to the ledger's template editor.
export type ArgumentsFor<
  S extends string,
  Args extends unknown[] = [],
> = S extends `${string}{${Args['length']}}${string}` ? ArgumentsFor<S, [...Args, unknown]> : Args;

export function t<S extends Message>(message: S, ...args: ArgumentsFor<S>): string {
  const template = systemLabel(message);
  if (!args.length) return template;
  return template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
}

// For synthetic labels supplied by the ledger only.
export function systemLabel(label: string): string {
  const catalog = catalogs[currentLocale()];
  return Object.hasOwn(catalog, label) ? (catalog[label as Message] ?? label) : label;
}

// Stable string keys identify choices across locales. A false label hides an option.
export type Label = Exclude<Message, `${string}{0}${string}`>;
export function choices<K extends string>(labels: Record<K, Label | false>) {
  const items: [K, string][] = [];
  for (const key in labels) {
    const label = labels[key];
    if (label) items.push([key, t(label)]);
  }
  return items;
}

export function selectItems(labels: Record<string, Label>) {
  return choices(labels).map(([value, title]) => ({ value, title }));
}
