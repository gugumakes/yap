import { computed, effect, Keyboard, keymap, platform, signal, Text, View, windowSize } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { type FuzzyItem, rankFuzzyItems } from '../src/lib/fuzzy';
import { DOUBLE_ESC_WINDOW_MS, isMacPlatform } from '../src/lib/shortcuts';
import { filters, navigate, overlay, pages } from './Navigation';
import { focusSearch } from './register';
import { ledger, t } from './store';
import { Button, colors, compact, Empty, Field, Icon, Modal, Section } from './ui';

const primary =
  platform.os === 'macos' || platform.os === 'ios' || (platform.os === 'web' && isMacPlatform())
    ? '⌘'
    : 'Ctrl+';
const blocked = () =>
  ledger.discardConfirmOpen ||
  !!ledger.budgetImpact ||
  ledger.switchingWorkspace ||
  !!overlay() ||
  ledger.gitBackupModalOpen ||
  ledger.budgetModalOpen ||
  ledger.shortcutsHelpOpen;
const idle = () => !blocked() && !ledger.commandPaletteOpen && ledger.activeModal.kind === 'none';
const readOnly = () => ledger.busy || ledger.loading || ledger.isMutationsLocked;
const create = () =>
  ledger.openNewTransaction(
    ledger.isRegisterActive ? ledger.getSelectedRowDate() : null,
    ledger.filter.accountPrefix,
  );
const edit = () => {
  const transaction = ledger.getSelectedRow()?.transaction;
  if (transaction) ledger.openEditTransaction(transaction);
};

function search() {
  if (ledger.activePage === 'budgets') navigate('transactions');
  if (compact()) filters.set(true);
  setTimeout(focusSearch, 0);
}

/** Scope native key bindings to the visible page so text editing, dialogs and pickers retain their own keys. */
export function bindCommands() {
  let lastEscape = 0;
  effect(() => {
    if (blocked()) return;
    return keymap.bind(
      'mod+k',
      () =>
        ledger.commandPaletteOpen ? ledger.closeCommandPalette() : ledger.openCommandPalette(),
      { when: 'always' },
    );
  });
  effect(() => {
    if (!idle()) {
      lastEscape = 0;
      return;
    }
    let goUntil = 0;
    const dialogKeys = keymap.bind(
      {
        'mod+n': create,
        'mod+b': () => ledger.openNewBalanceAssertion(),
      },
      { when: 'always' },
    );
    const register = () => ledger.isRegisterActive;
    const visit = (key: string, action?: () => void) => {
      const page = pages.find((p) => p.chord === key);
      const go = Date.now() <= goUntil;
      goUntil = 0;
      if (go && page) navigate(page.id);
      else if (register()) action?.();
    };
    const keys = keymap.bind(
      {
        'mod+left': () => {
          if (ledger.canGoBack) void ledger.goBack();
        },
        'mod+z': () => {
          if (!readOnly() && ledger.summary?.canUndo) void ledger.undo();
        },
        'mod+shift+z': () => {
          if (!readOnly() && ledger.summary?.canRedo) void ledger.redo();
        },
        'shift+/': () => ledger.openShortcutsHelp(),
        '/': search,
        g: () => {
          goUntil = Date.now() + 700;
        },
        t: () => visit('t'),
        b: () => visit('b'),
        a: () => visit('a', create),
        d: () =>
          visit('d', () => {
            const tx = ledger.getSelectedRow()?.transaction;
            if (tx) ledger.openDuplicateTransaction(tx);
          }),
        r: () =>
          visit('r', () => {
            const tx = ledger.getSelectedRow()?.transaction;
            if (tx) ledger.openPostingActions(tx);
          }),
      },
      { when: 'notEditing' },
    );
    const escape =
      ledger.activePage === 'budgets'
        ? undefined
        : keymap.bind(
            'escape',
            () => {
              const now = Date.now();
              goUntil = 0;
              Keyboard.dismiss();
              filters.set(false);
              if (lastEscape && now - lastEscape <= DOUBLE_ESC_WINDOW_MS) {
                lastEscape = 0;
                void ledger.resetAccountTreeFilter();
              } else {
                lastEscape = now;
                void ledger.resetFilterBar();
              }
            },
            { when: 'always' },
          );
    const rows = register()
      ? keymap.bind(
          {
            enter: edit,
            e: edit,
            c: () => ledger.clearSelectedTransaction(),
          },
          { when: 'notEditing' },
        )
      : undefined;
    function day(direction: 1 | -1) {
      if (ledger.activePage === 'transactions') ledger.moveSelectionByDay(direction);
      else ledger.moveSelection(direction);
    }
    const movement = register()
      ? keymap.bind(
          {
            up: () => ledger.moveSelection(-1),
            k: () => ledger.moveSelection(-1),
            down: () => ledger.moveSelection(1),
            j: () => ledger.moveSelection(1),
            left: () => day(-1),
            right: () => day(1),
          },
          { when: 'notEditing', repeat: true },
        )
      : undefined;
    return () => {
      dialogKeys();
      keys();
      escape?.();
      rows?.();
      movement?.();
    };
  });
}

type Command = FuzzyItem & { icon: string; hint?: string; run: () => void };

function commands(): Command[] {
  const actions: Command[] = [
    ...pages.map((page) => ({
      value: t(page.name),
      sublabel: t('Go to {0}', t(page.name)),
      icon: page.icon,
      hint: 'G ' + page.chord.toUpperCase(),
      run: () => navigate(page.id),
    })),
    { value: t('Search transactions'), icon: 'search', hint: '/', run: search },
    { value: t('Clear Global Filters'), icon: 'x', hint: 'Esc', run: () => ledger.resetFilter() },
    {
      value: t('Filter: Pending Transactions'),
      icon: 'clock',
      run: () => ledger.drillToTransactions({ status: 'pending' }),
    },
    {
      value: t('Filter: Exchange Transactions'),
      icon: 'arrow-left-right',
      run: () => ledger.drillToTransactions({ kind: 'exchange' }),
    },
    { value: t('Exchange rates'), icon: 'globe', run: () => overlay.set('rates') },
    { value: t('Git backup'), icon: 'git-branch', run: () => ledger.openGitBackupModal() },
    { value: t('Workspace Diagnostics'), icon: 'circle-check', run: () => overlay.set('health') },
    { value: t('Reload workspace'), icon: 'refresh', run: () => ledger.reload() },
    { value: t('Shortcuts'), icon: 'help', hint: '?', run: () => ledger.openShortcutsHelp() },
    {
      value: ledger.theme === 'dark' ? t('Light mode') : t('Dark mode'),
      icon: 'moon',
      run: () => ledger.toggleTheme(),
    },
    { value: t('Settings'), icon: 'settings', run: () => overlay.set('workspace') },
  ];
  if (!readOnly()) {
    actions.unshift(
      { value: t('New Transaction'), icon: 'plus', hint: primary + 'N', run: create },
      {
        value: t('New Balance Assertion'),
        icon: 'scale',
        hint: primary + 'B',
        run: () => ledger.openNewBalanceAssertion(),
      },
      { value: t('New Project'), icon: 'folder', run: () => ledger.openNewProjectInBudgets() },
    );
    if (ledger.summary?.canUndo)
      actions.push({
        value: t('Undo'),
        icon: 'undo',
        hint: primary + 'Z',
        run: () => ledger.undo(),
      });
    if (ledger.summary?.canRedo)
      actions.push({
        value: t('Redo'),
        icon: 'redo',
        hint: primary + 'Shift+Z',
        run: () => ledger.redo(),
      });
    if (!ledger.fxSyncing)
      actions.push({
        value: t('Sync rates'),
        icon: 'refresh',
        run: () => ledger.syncLatestFxRates(),
      });
  }
  const catalog = ledger.filterCatalog;
  function items(
    collection: readonly { name: string; usageCount: number; lastUsedDate?: string | null }[],
    category: string,
    icon: string,
    run: (value: string) => void,
  ) {
    for (const item of collection)
      actions.push({
        value: item.name,
        sublabel: category,
        hint: category,
        icon,
        usageCount: item.usageCount,
        lastUsedDate: item.lastUsedDate,
        run: () => run(item.name),
      });
  }
  items(catalog.accounts, t('Account'), 'wallet', (name) => ledger.openAccountView(name));
  items(catalog.projects, t('Project'), 'folder', (name) =>
    ledger.drillToTransactions({ project: name }),
  );
  items(catalog.tags, t('Tag'), 'sliders', (name) => ledger.drillToTransactions({ tag: name }));
  items(catalog.payees, t('Payee'), 'receipt', (name) =>
    ledger.drillToTransactions({ payee: name }),
  );
  return actions;
}

export function Palette() {
  const term = signal('');
  const index = signal(0);
  const all = computed(commands);
  const matches = computed(() =>
    term().trim() ? rankFuzzyItems(all(), term(), 100).map((hit) => hit.item) : all(),
  );
  const limit = () => Math.max(2, Math.min(9, Math.floor((windowSize().height - 270) / 48)));
  const selected = () => Math.max(0, Math.min(matches().length - 1, index()));
  const start = () => Math.floor(selected() / limit()) * limit();
  const visible = computed(() => matches().slice(start(), start() + limit()));
  function move(delta: number) {
    const n = matches().length;
    if (n) index.set((selected() + delta + n) % n);
  }
  function execute(command = matches()[selected()]) {
    if (!command || !ledger.commandPaletteOpen) return;
    ledger.closeCommandPalette(false);
    command.run();
  }
  keymap.bind(
    { up: () => move(-1), down: () => move(1) },
    { when: 'always', repeat: true, overFocused: true },
  );
  return (
    <Modal
      title={t('Commands')}
      width={570}
      onClose={() => ledger.closeCommandPalette()}
      footer={
        <>
          <Text class="text-xs text-muted grow">{t('Use arrows to select and Enter to run')}</Text>
          <If when={matches().length > limit()}>
            <Button
              label=""
              icon="chevron-left"
              small
              accessibilityLabel={t('Previous')}
              disabled={!start()}
              onPress={() => index.set(start() - limit())}
            />
            <Text class="text-xs text-muted">
              {1 + start() / limit()} / {Math.ceil(matches().length / limit())}
            </Text>
            <Button
              label=""
              icon="chevron-right"
              small
              accessibilityLabel={t('Next')}
              disabled={start() + limit() >= matches().length}
              onPress={() => index.set(start() + limit())}
            />
          </If>
        </>
      }
    >
      <Field
        autoFocus
        testID="command-search"
        value={term()}
        placeholder={t('Search commands, accounts, tags and payees')}
        onChange={(v) => {
          index.set(0);
          term.set(v);
        }}
        onSubmit={() => execute()}
      />
      <If when={!matches().length}>
        <Empty text={t('No matching commands')} />
      </If>
      <View class="gap-1">
        <Each of={visible()} key="index">
          {(item, position) => {
            const active = () => position() + start() === selected();
            return (
              <Pressable
                onPress={() => execute(item())}
                accessibilityLabel={item().value}
                class="flex-row h-10 gap-3 items-center px-3 rounded-[3px]"
                classList={{ 'bg-selected': active(), 'hover:bg-subtle': !active() }}
              >
                <Icon
                  name={item().icon}
                  size={18}
                  color={active() ? colors().accent : colors().muted}
                />
                <Text class="text-ink text-sm font-medium truncate flex-1">{item().value}</Text>
                <If when={item().hint}>
                  <Text class="text-xs text-muted">{item().hint}</Text>
                </If>
              </Pressable>
            );
          }}
        </Each>
      </View>
    </Modal>
  );
}

function Bindings(props: { title: string; items: readonly (readonly [string, string])[] }) {
  return (
    <View class="gap-2">
      <Section title={props.title} />
      <Each of={props.items}>
        {(item) => (
          <View class="flex-row gap-3 items-center">
            <Text class="text-sm text-ink flex-1">{item()[1]}</Text>
            <Text class="rounded-md px-2 py-1 bg-subtle text-xs font-semibold text-ink">
              {item()[0]}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function Shortcuts() {
  return (
    <Modal title={t('Keyboard shortcuts')} width={540} onClose={() => ledger.closeShortcutsHelp()}>
      <Bindings
        title={t('General')}
        items={[
          [primary + '←', t('Return to previous view')],
          [primary + 'K', t('Commands')],
          ['/', t('Search transactions')],
          ['?', t('Keyboard shortcuts')],
          [primary + 'N', t('New Transaction')],
          [primary + 'B', t('New Balance Assertion')],
          [primary + 'Z', t('Undo')],
          [primary + 'Shift+Z', t('Redo')],
          ['Esc', t('Clear filters')],
          ['Esc Esc', t('Clear account filter')],
        ]}
      />
      <Bindings
        title={t('Navigation')}
        items={pages.map((p) => ['G ' + p.chord.toUpperCase(), t(p.name)] as const)}
      />
      <Bindings
        title={t('Transactions')}
        items={[
          ['J / K', t('Next / previous entry')],
          ['← / →', t('Previous / next day')],
          ['Enter / E', t('Edit transaction')],
          ['D', t('Duplicate')],
          ['A', t('New transaction on selected date')],
          ['C', t('Clear selected transaction')],
          ['R', t('Posting actions')],
          [primary + 'Enter', t('Save')],
          [primary + 'Shift+Enter', t('Save and add another')],
          [primary + '.', t('Toggle pending')],
          [primary + 'D', t('Duplicate posting')],
          [primary + 'Backspace', t('Remove posting')],
        ]}
      />
    </Modal>
  );
}
