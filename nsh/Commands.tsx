import {
  computed,
  effect,
  Keyboard,
  keymap,
  List,
  type ListRef,
  signal,
  Text,
  View,
  windowSize,
} from 'nsh';
import { Button as Pressable, Dialog, Input } from 'nsh/base';
import { accountRootType, rootDotClass } from './lib/ledger/account';
import { type FuzzyItem, rankFuzzyItems } from './lib/fuzzy';
import { DOUBLE_ESC_WINDOW_MS, isMacPlatform } from './lib/shortcuts';
import { filters, navigate, overlay, pages } from './Navigation';
import { focusSearch } from './register';
import { ledger, t } from './store';
import { colors, compact, Empty, Icon, Modal, Section } from './ui';

const primary = isMacPlatform() ? '⌘' : 'Ctrl+';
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

type Command = FuzzyItem & { icon: string; category?: string; hint?: string; run: () => void };

function commands(): Command[] {
  const actions: Command[] = [
    ...pages.map((page) => ({
      value: t(page.name),
      sublabel: t('Go to {0}', t(page.name)),
      icon: page.icon,
      category: t('Page'),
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
        category,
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

function Keycap(props: { keys: string }) {
  return (
    <Text class="rounded-[1.5px] border border-strong bg-subtle px-[5px] py-px text-[12px] font-bold text-secondary">
      {props.keys}
    </Text>
  );
}

export function Palette() {
  const term = signal('');
  const index = signal(0);
  const all = computed(commands);
  const matches = computed(() =>
    term().trim() ? rankFuzzyItems(all(), term(), 100).map((hit) => hit.item) : all(),
  );
  const rowHeight = 32;
  const height = () => Math.min(320, windowSize().height * 0.55, matches().length * rowHeight);
  const selected = () => Math.max(0, Math.min(matches().length - 1, index()));
  let list: ListRef | undefined;
  let scrollY = 0;
  function move(delta: number) {
    const n = matches().length;
    if (!n) return;
    const next = (selected() + delta + n) % n;
    index.set(next);
    const top = next * rowHeight;
    if (top < scrollY || top + rowHeight > scrollY + height()) {
      list?.scrollToIndex({ index: next, viewPosition: top < scrollY ? 0 : 1, animated: false });
    }
  }
  function execute(command = matches()[selected()]) {
    if (!command || !ledger.commandPaletteOpen) return;
    ledger.closeCommandPalette();
    command.run();
  }
  keymap.bind(
    { up: () => move(-1), down: () => move(1) },
    { when: 'always', repeat: true, overFocused: true },
  );
  return (
    <Dialog
      accessibilityLabel={t('Commands')}
      onCancel={() => ledger.closeCommandPalette()}
      class="mx-auto rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip shadow-xl"
      backdropClass="bg-black/40"
      style={{
        width: Math.min(570, windowSize().width - 24),
        marginTop: windowSize().height * 0.12,
      }}
    >
      <View class="h-[42px] flex-row items-center gap-[8px] px-[11px] bg-paper border-b border-dashed border-line">
        <Icon name="command" size={15} color={colors().muted} />
        <Input
          autoFocus
          testID="command-search"
          value={term()}
          accessibilityLabel={t('Search commands, accounts, tags and payees')}
          placeholder={t('Search commands, accounts, tags and payees')}
          class="flex-1 min-w-0 text-[16px] text-ink placeholder:text-muted"
          autoCorrect={false}
          autoCapitalize="none"
          onChange={({ value }) => {
            list?.scrollTo({ y: 0, animated: false });
            index.set(0);
            term.set(value);
          }}
          onSubmit={() => execute()}
        />
        <Pressable accessibilityLabel={t('Close')} onPress={() => ledger.closeCommandPalette()}>
          <Keycap keys="Esc" />
        </Pressable>
      </View>
      <If when={matches().length} else={<Empty text={t('No matching commands')} />}>
        <List
          testID="command-results"
          ref={(node: ListRef) => {
            list = node;
          }}
          onScroll={({ offset }) => {
            scrollY = offset.y;
          }}
          style={{ height: height() }}
          estimatedItemSize={rowHeight}
          each={matches()}
          keyExtractor={(_, i) => String(i)}
        >
          {(item, position) => {
            const active = () => position() === selected();
            const root = () => accountRootType(item().value);
            return (
              <Pressable
                onPress={() => execute(item())}
                accessibilityLabel={item().value}
                accessibilityState={{ selected: active() }}
                class="flex-row gap-[8px] items-center px-[10px] rounded-[1.5px]"
                style={{ height: rowHeight }}
                classList={{ 'bg-selected': active(), 'hover:bg-subtle': !active() }}
              >
                <If
                  when={item().category === t('Account')}
                  else={
                    <Icon
                      name={item().icon}
                      size={13}
                      color={active() ? colors().accent : colors().muted}
                    />
                  }
                >
                  <View class="w-[13px] items-center">
                    <View
                      class={
                        'size-[5px] rounded-[1px] ' +
                        (root() === 'equity' ? 'bg-muted' : rootDotClass(root()))
                      }
                    />
                  </View>
                </If>
                <Text
                  class="text-[15px] truncate flex-1"
                  classList={{ 'text-accent font-bold': active(), 'text-ink': !active() }}
                >
                  {item().value}
                </Text>
                <Text class="rounded-[1.5px] border border-line bg-paper px-[5px] py-px text-[11px] font-bold text-muted uppercase tracking-[0.04em]">
                  {item().category ?? t('Action')}
                </Text>
                <If when={item().hint}>{(hint) => <Keycap keys={hint()} />}</If>
              </Pressable>
            );
          }}
        </List>
      </If>
    </Dialog>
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
            <Keycap keys={item()[0]} />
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
