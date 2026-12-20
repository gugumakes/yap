import { t, type Message } from './index.svelte';

// The desktop and demo backends supply history descriptions as text.
// Match only built-in actions, leaving names, dates and custom descriptions intact.
const actions = [
  'Create {0} transactions',
  'Add {0} txs',
  'Create {0} budget allocations',
  'Update {0} on-budget accounts',
  'Add tx {0}',
  'Edit tx {0}',
  'Delete tx {0}',
  'Balance assertion {0}',
  'Delete assertion {0}',
  'Create transaction {0}',
  'Update transaction {0}',
  'Delete transaction {0}',
  'Create balance assertion {0}',
  'Update balance assertion {0}',
  'Delete balance assertion {0}',
  'Create project {0}',
  'Update project {0}',
  'Close project {0}',
  'Set budget start date to {0}',
  'Update on-budget status for {0}',
  'Create budget envelope {0}',
  'Update budget envelope {0}',
  'Delete budget envelope {0}',
  'Set budget cap for {0}',
  'Remove budget cap for {0}',
  'Create budget allocation {0}',
  'Update budget allocation {0}',
  'Delete budget allocation {0}',
] as const satisfies readonly Message[];

export function historyLabel(description: string): string {
  for (const action of actions) {
    const [prefix = '', suffix = ''] = action.split('{0}');
    if (!description.startsWith(prefix) || !description.endsWith(suffix)) continue;
    const value = description.slice(prefix.length, description.length - suffix.length);
    if (suffix && !/^\d+$/.test(value)) continue;
    return t(action, value);
  }
  if (description === 'Resolve budget payments' || description === 'Clear budget start date') {
    return t(description);
  }
  const sync = /^Sync (\d+) FX rates for (\d{4}-\d{2}-\d{2})$/.exec(description);
  return sync ? t('Sync {0} FX rates for {1}', sync[1], sync[2]) : description;
}
