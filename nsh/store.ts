import {
  type ArgumentsFor,
  currentLocale,
  type Message,
  systemLabel as sharedLabel,
} from '../src/lib/i18n/index.svelte';
import extra from './zh-CN.json';

export { ledger } from '../src/state/ledger.svelte';
export { currentLocale };

/** Only for synthetic labels from the ledger service. Keep user data verbatim. */
export function systemLabel(message: string) {
  return currentLocale() === 'zh-CN' && Object.hasOwn(extra, message)
    ? extra[message as keyof typeof extra]
    : sharedLabel(message);
}

export function t<S extends Message | keyof typeof extra>(message: S, ...values: ArgumentsFor<S>) {
  const template = systemLabel(message);
  return values.length
    ? template.replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)]))
    : template;
}
