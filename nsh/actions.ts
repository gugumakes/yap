import type { Message } from './i18n';
import { primary } from './lib/shortcuts';
import { ledger, t } from './store';

export const overlay = () => ledger.overlay;
export const showOverlay = (name: ReturnType<typeof overlay>) => {
  ledger.overlay = name;
};
export const readOnly = () => ledger.busy || ledger.loading || ledger.isMutationsLocked;
const create = () =>
  ledger.openNewTransaction(
    ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
    ledger.filter.accountPrefix,
  );

// The palette, menu and sidebar share commands. Translate on read so a live
// menu follows changes to the language preference.
export function command(name: Message, icon: string, run: () => void, hint?: string) {
  return {
    get value() {
      return t(name);
    },
    icon,
    run,
    hint,
  };
}

export const actions = {
  create: command('New Transaction', 'plus', create, primary + 'N'),
  undo: command('Undo', 'undo', () => ledger.undo(), primary + 'Z'),
  redo: command('Redo', 'redo', () => ledger.redo(), primary + 'Shift+Z'),
  git: command('Git backup', 'git-branch', () => ledger.openGitBackupModal()),
  palette: command('Commands', 'command', () => showOverlay('palette'), primary + 'K'),
  settings: command('Settings', 'settings', () => showOverlay('settings')),
  shortcuts: command('Shortcuts', 'help', () => showOverlay('shortcuts'), '?'),
  rates: command('Exchange rates', 'globe', () => showOverlay('rates')),
  diagnostics: command('Workspace Diagnostics', 'circle-check', () => showOverlay('health')),
  reload: command('Reload workspace', 'refresh', () => ledger.reload()),
  switch: command('Switch workspace', 'arrow-left-right', () => ledger.switchWorkspace()),
  assertion: command(
    'New Balance Assertion',
    'scale',
    () => ledger.openNewBalanceAssertion(),
    primary + 'B',
  ),
  terminal: command('Open terminal', 'terminal', () => ledger.openWorkspaceIn('terminal')),
  folder: command('Open folder', 'folder', () => ledger.openWorkspaceIn('folder')),
};
