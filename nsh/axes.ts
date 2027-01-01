import { computed } from 'nsh';
import { formatAxisTick } from './lib/charts/format';
import { formatShortMonthTick } from './lib/date';
import { currentLocale } from './store';

// Plot caches formatted ticks. A new formatter invalidates them even when the
// scale and tick indices stay the same after a date or language change.
export const amountTick = computed(() => {
  currentLocale();
  return (amount: number) => formatAxisTick(amount);
});

export function monthTicks(rows: readonly { month: string }[]) {
  const labels = rows.map((row) => formatShortMonthTick(row.month));
  return (index: number) => labels[index] ?? '';
}
