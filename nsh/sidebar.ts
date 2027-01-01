import { computed, signal, windowSize } from 'nsh';
import { ledger, resetOn } from './store';
import { readPreference, SIDEBAR_KEY, writePreference } from './lib/preferences';

export const railWidth = 60;
// At phone widths expansion covers the page rather than squeezing it further.
const floating = () => windowSize().width < 600;
export const drawerOpen = resetOn(
  () => floating() && (ledger.overlay ?? ledger.activeModal.kind),
  false,
);
const preference = signal<boolean | null>(null);

export function initSidebar() {
  const saved = readPreference(SIDEBAR_KEY);
  preference.set(saved === null ? null : saved === 'collapsed');
}

export const collapsed = computed(() =>
  floating() ? !drawerOpen() : (preference() ?? windowSize().width < 1024),
);
export const sidebarWidth = () => (collapsed() ? railWidth : 196);
export const workspaceWidth = () => windowSize().width - (floating() ? railWidth : sidebarWidth());

export function toggleSidebar() {
  if (floating()) {
    drawerOpen.set(!drawerOpen());
    return;
  }
  const next = !collapsed();
  preference.set(next);
  writePreference(SIDEBAR_KEY, next ? 'collapsed' : 'expanded');
}
