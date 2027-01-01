import { cleanup, computed, effect, Keyboard, keymap, signal, Text, View, windowSize } from 'nsh';
import { Row, Body } from './primitives';
import { Button as Pressable, Dialog, Command as CommandList } from 'nsh/base';
import { accountRootType } from './lib/ledger/account';
import { type FuzzyItem, rankFuzzyItems } from './lib/fuzzy';
import { escapeSequence, primary } from './lib/shortcuts';
import { drawerOpen } from './sidebar';
import { filters, navigate, pages } from './Navigation';
import { actions, readOnly, overlay, showOverlay, command } from './actions';
import { focusSearch } from './register';
import { ledger, t } from './store';
import { Swatch, rootColor, compact, Empty, Icon, Modal, Section } from './ui';

const blocked = () =>
  ledger.discardConfirmOpen ||
  !!ledger.budgetImpact ||
  ledger.switchingWorkspace ||
  ledger.hasPageModal ||
  (!!overlay() && overlay() !== 'palette');
const idle = () => !blocked() && overlay() !== 'palette' && ledger.activeModal.kind === 'none';
export function back() {
  if (idle()) void ledger.goBack();
}
const create = actions.create.run;
function selected(
  action: 'openEditTransaction' | 'openDuplicateTransaction' | 'openPostingActions',
) {
  const tx = ledger.getSelectedRow()?.transaction;
  if (tx) ledger[action](tx);
}
const edit = () => selected('openEditTransaction');

function search() {
  if (ledger.activePage === 'budgets') navigate('transactions');
  drawerOpen.set(false);
  if (compact()) filters.set(true);
  setTimeout(focusSearch, 0);
}

/** Scope native key bindings to the visible page so text editing, dialogs and pickers retain their own keys. */
export function bindCommands() {
  const escape = escapeSequence();
  effect(() => {
    if (blocked()) return;
    return keymap.bind(
      'mod+k',
      () => (overlay() === 'palette' ? showOverlay(null) : actions.palette.run()),
      { when: 'always' },
    );
  });
  effect(() => {
    if (!idle()) {
      escape.reset();
      return;
    }
    let goUntil = 0;
    function visit(key: string, action?: () => void) {
      const page = pages.find((p) => p.chord === key);
      const go = Date.now() <= goUntil;
      goUntil = 0;
      if (go && page) navigate(page.id);
      else if (ledger.isRegisterActive) action?.();
    }
    const shortcuts = (keys: Record<string, () => void>, repeat = false) =>
      cleanup(keymap.bind(keys, { when: 'notEditing', repeat }));
    cleanup(keymap.bind({ 'mod+n': create, 'mod+b': actions.assertion.run }, { when: 'always' }));
    shortcuts({
      'mod+left': back,
      'mod+z': () => {
        if (!readOnly() && ledger.summary?.canUndo) actions.undo.run();
      },
      'mod+shift+z': () => {
        if (!readOnly() && ledger.summary?.canRedo) actions.redo.run();
      },
      'shift+/': actions.shortcuts.run,
      '/': search,
      g: () => {
        goUntil = Date.now() + 700;
      },
      t: () => visit('t'),
      b: () => visit('b'),
      a: () => visit('a', create),
      d: () => visit('d', () => selected('openDuplicateTransaction')),
      r: () => visit('r', () => selected('openPostingActions')),
    });
    function clearFilters() {
      goUntil = 0;
      Keyboard.dismiss();
      filters.set(false);
      if (escape.press()) void ledger.resetAccountTreeFilter();
      else void ledger.resetFilter();
    }
    if (drawerOpen())
      cleanup(keymap.bind('escape', () => drawerOpen.set(false), { when: 'always' }));
    else if (ledger.activePage !== 'budgets')
      cleanup(keymap.bind('escape', clearFilters, { when: 'always' }));
    if (!ledger.isRegisterActive) return;
    function day(direction: 1 | -1) {
      if (ledger.activePage === 'transactions') ledger.moveSelectionByDay(direction);
      else ledger.moveSelection(direction);
    }
    const up = () => ledger.moveSelection(-1);
    const down = () => ledger.moveSelection(1);
    shortcuts({ enter: edit, e: edit, c: () => ledger.clearSelectedTransaction() });
    shortcuts({ up, k: up, down, j: down, left: () => day(-1), right: () => day(1) }, true);
  });
}

type Command = FuzzyItem & { icon: string; category?: string; hint?: string; run: () => void };

function commands(): Command[] {
  const list: Command[] = [
    ...pages.map((page) => ({
      value: t(page.name),
      sublabel: t('Go to {0}', t(page.name)),
      icon: page.icon,
      category: t('Page'),
      hint: 'G ' + page.chord.toUpperCase(),
      run: () => navigate(page.id),
    })),
    command('Search transactions', 'search', search, '/'),
    command('Clear Global Filters', 'x', () => ledger.resetFilter(), 'Esc'),
    command('Filter: Pending Transactions', 'clock', () =>
      ledger.drillToTransactions({ status: 'pending' }),
    ),
    command('Filter: Exchange Transactions', 'arrow-left-right', () =>
      ledger.drillToTransactions({ kind: 'exchange' }),
    ),
    actions.rates,
    actions.git,
    actions.diagnostics,
    actions.reload,
    actions.shortcuts,
    command(ledger.theme === 'dark' ? 'Light mode' : 'Dark mode', 'moon', () =>
      ledger.toggleTheme(),
    ),
    actions.settings,
  ];
  if (!readOnly()) {
    list.unshift(
      actions.create,
      actions.assertion,
      command('New Project', 'folder', () => ledger.navigate('budgets', 'project')),
    );
    if (ledger.summary?.canUndo) list.push(actions.undo);
    if (ledger.summary?.canRedo) list.push(actions.redo);
    if (!ledger.fxSyncing)
      list.push(command('Sync rates', 'refresh', () => ledger.syncLatestFxRates()));
  }
  const catalog = ledger.filterCatalog;
  function items(
    collection: readonly { name: string; usageCount: number; lastUsedDate?: string | null }[],
    category: string,
    icon: string,
    run: (value: string) => void,
  ) {
    for (const item of collection)
      list.push({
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
  return list;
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
  const all = computed(() =>
    commands().map((item) => ({ ...item, id: JSON.stringify([item.category, item.value]) })),
  );
  const byId = computed(() => new Map(all().map((item) => [item.id, item])));
  const items = computed(() => {
    const matches = term().trim()
      ? rankFuzzyItems(all(), term(), 100).map((hit) => hit.item)
      : all();
    return matches.map(({ id, value }) => ({ id, label: value }));
  });
  const close = () => showOverlay(null);
  return (
    <Dialog
      accessibilityLabel={t('Commands')}
      onCancel={close}
      class="mx-auto rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip shadow-xl"
      backdropClass="bg-scrim/40"
      style={{
        width: Math.min(570, windowSize().width - 24),
        marginTop: windowSize().height * 0.12,
      }}
    >
      <CommandList
        testID="command-results"
        autoFocus
        filterable={false}
        items={items()}
        query={term()}
        onQueryChange={({ query }) => term.set(query)}
        onSelect={({ id }) => {
          if (overlay() !== 'palette') return;
          const item = byId().get(id);
          close();
          item?.run();
        }}
        onCancel={close}
        accessibilityLabel={t('Commands')}
        searchAccessibilityLabel={t('Search commands, accounts, tags and payees')}
        placeholder={t('Search commands, accounts, tags and payees')}
        searchBarClass="h-[42px] flex-row items-center gap-[8px] px-[11px] bg-paper border-b border-dashed border-line"
        searchClass="flex-1 min-w-0 text-[16px] text-ink placeholder:text-muted"
        searchPrefix={<Icon name="command" size={15} tone="muted" />}
        searchSuffix={
          <Pressable accessibilityLabel={t('Close')} onPress={close}>
            <Keycap keys="Esc" />
          </Pressable>
        }
        empty={<Empty text={t('No matching commands')} />}
        listStyle={{ maxHeight: Math.min(320, windowSize().height * 0.55) }}
        itemClass="group h-8 px-2.5 rounded-[1.5px] focus:bg-selected"
        renderItem={({ id, label }) => {
          const item = byId().get(id);
          if (!item) return null;
          return (
            <Row class="flex-1 min-w-0 gap-2">
              <If
                when={item.category === t('Account')}
                else={<Icon name={item.icon} size={13} tone="muted" />}
              >
                <View class="w-[13px] items-center">
                  <Swatch color={rootColor(accountRootType(label))} />
                </View>
              </If>
              <Text class="text-[15px] truncate flex-1 min-w-0 text-ink group-focus:text-accent group-focus:font-bold">
                {label}
              </Text>
              <Text class="rounded-[1.5px] border border-line bg-paper px-[5px] py-px text-[11px] font-bold text-muted uppercase tracking-[0.04em]">
                {item.category ?? t('Action')}
              </Text>
              <If when={item.hint}>{(hint) => <Keycap keys={hint()} />}</If>
            </Row>
          );
        }}
      />
    </Dialog>
  );
}

function Bindings(props: { title: string; items: readonly (readonly [string, string])[] }) {
  return (
    <View class="gap-2">
      <Section title={props.title} />
      <Each of={props.items}>
        {(item) => (
          <Row class="gap-3">
            <Body class="flex-1">{item()[1]}</Body>
            <Keycap keys={item()[0]} />
          </Row>
        )}
      </Each>
    </View>
  );
}

export function Shortcuts() {
  return (
    <Modal title={t('Keyboard shortcuts')} width={540} onClose={() => showOverlay(null)}>
      <Bindings
        title={t('General')}
        items={[
          [primary + '←', t('Return to previous view')],
          [primary + 'K', t('Commands')],
          [primary + '/', t('Toggle sidebar')],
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
