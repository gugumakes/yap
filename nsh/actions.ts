import type { Message } from './i18n';
import { signal } from 'nsh';
import { primary } from './lib/shortcuts';
import { ledger, t } from './store';

export const overlay = signal<'workspace' | 'rates' | 'date' | 'health' | null>(null);
export const readOnly = () => ledger.busy || ledger.loading || ledger.isMutationsLocked;
const create = () =>
  ledger.openNewTransaction(
    ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
    ledger.filter.accountPrefix,
  );

// The palette, menu and header share commands. Translate on read so a live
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
  palette: command('Commands', 'command', () => ledger.openCommandPalette()),
  shortcuts: command('Shortcuts', 'help', () => ledger.openShortcutsHelp(), '?'),
  rates: command('Exchange rates', 'globe', () => overlay.set('rates')),
  diagnostics: command('Workspace Diagnostics', 'circle-check', () => overlay.set('health')),
  reload: command('Reload workspace', 'refresh', () => ledger.reload()),
  switch: command('Switch workspace', 'arrow-left-right', () => ledger.switchWorkspace()),
  assertion: command(
    'New Balance Assertion',
    'scale',
    () => ledger.openNewBalanceAssertion(),
    primary + 'B',
  ),
  terminal: command('Open terminal', 'terminal', () => ledger.openWorkspaceInTerminal()),
  folder: command('Open folder', 'folder', () => ledger.openWorkspaceInFolder()),
};
