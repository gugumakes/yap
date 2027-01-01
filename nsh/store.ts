import { linkedSignal } from 'nsh';
export { ledger } from './ledgerStore';
export { choices, currentLocale, selectItems, systemLabel, t } from './i18n';

// Track the source of a local choice, without resetting it on unrelated renders.
export function resetOn<T>(source: () => unknown, initial: T) {
  return linkedSignal(() => {
    source();
    return initial;
  });
}
