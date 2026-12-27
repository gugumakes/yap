import { trackScroll } from '../runtime';
import { computed, List, signal, Text, View } from 'nsh';
import { Button as Pressable, Input } from 'nsh/base';
import type { AccountRootType, AccountTreeNodeDto, CurrencyAmount } from '../api/types';
import {
  buildOwnerTabs,
  filterAccountRootsByQuery,
  LEFT_COLUMN_ROOTS,
  OWNER_TAB_ALL,
  RIGHT_COLUMN_ROOTS,
  sliceAccountTreeForOwner,
} from '../features/accounts/ownerTabs';
import { rootLabel } from '../lib/ledger/account';
import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../lib/decimal';
import { ledger, t } from '../store';
import { colors, compact, contentWidth, Empty, Icon } from '../ui';
import { Choices, rootColor, rootTitleColor } from './parts';
import { Statement } from './Statement';

type AccountRow = {
  node: AccountTreeNodeDto;
  depth: number;
  expanded: boolean;
  sectionIndex: number;
};

function flattenAccounts(
  roots: AccountTreeNodeDto[],
  expanded: Readonly<Record<string, boolean>>,
  searching: boolean,
) {
  const rows: AccountRow[] = [];
  function visit(node: AccountTreeNodeDto, depth: number, sectionIndex: number) {
    const open = searching || (expanded[node.name] ?? true);
    rows.push({ node, depth, expanded: open, sectionIndex });
    if (open) for (const child of node.children) visit(child, depth + 1, sectionIndex);
  }
  roots.forEach((root, sectionIndex) => {
    visit(root, 0, sectionIndex);
  });
  return rows;
}

type ListRow = {
  key: string;
  left?: AccountRow;
  right?: AccountRow;
  first?: boolean;
  last?: boolean;
};

// Share a single scroll position and measured row height across both columns.
function accountRows(
  roots: AccountTreeNodeDto[],
  expanded: Readonly<Record<string, boolean>>,
  searching: boolean,
  wide: boolean,
): ListRow[] {
  const byType = new Map(roots.map((root) => [root.rootType, root]));
  const select = (types: readonly AccountRootType[]) =>
    types.map((type) => byType.get(type)).filter((root): root is AccountTreeNodeDto => !!root);
  if (!wide) {
    const all = flattenAccounts(
      [...select(LEFT_COLUMN_ROOTS), ...select(RIGHT_COLUMN_ROOTS)],
      expanded,
      searching,
    );
    return all.map((row, i) => ({
      key: row.node.name,
      left: row,
      first: i === 0,
      last: i === all.length - 1,
    }));
  }
  const left = flattenAccounts(select(LEFT_COLUMN_ROOTS), expanded, searching);
  const right = flattenAccounts(select(RIGHT_COLUMN_ROOTS), expanded, searching);
  const count = Math.max(left.length, right.length);
  return Array.from({ length: count }, (_, i) => ({
    key: (left[i] ?? right[i]!).node.name,
    left: left[i],
    right: right[i],
    first: i === 0,
    last: i === count - 1,
  }));
}

export function Accounts() {
  const scroll = trackScroll('accounts');
  const query = () => ledger.accountTreeSearch;
  const raw = signal(false);
  const owners = computed(() =>
    ledger.ownerMode
      ? buildOwnerTabs(ledger.accountTree, ledger.catalog.accounts, ledger.ownerEmojis)
      : null,
  );
  const active = () =>
    owners()?.tabs.some((item) => item.id === ledger.accountsOwnerTab)
      ? ledger.accountsOwnerTab
      : OWNER_TAB_ALL;
  const roots = computed(() => {
    const tabs = owners();
    return tabs && active() !== OWNER_TAB_ALL
      ? sliceAccountTreeForOwner(ledger.accountTree, active(), tabs.knownOwners)
      : ledger.accountTree;
  });
  const visible = computed(() => filterAccountRootsByQuery(roots(), query()));
  const wide = computed(() => contentWidth() >= 900);
  const searching = computed(() => !!query().trim());
  const rows = computed(() =>
    accountRows(visible(), ledger.accountTreeExpanded, searching(), wide()),
  );
  function expandAll(expand: boolean) {
    const next = { ...ledger.accountTreeExpanded };
    function visit(nodes: AccountTreeNodeDto[]) {
      for (const node of nodes) {
        if (node.children.length) {
          next[node.name] = expand;
          visit(node.children);
        }
      }
    }
    visit(roots());
    ledger.accountTreeExpanded = next;
  }
  return (
    <If
      when={ledger.filter.accountPrefix}
      else={
        <View class="flex-1 min-h-0 bg-canvas">
          <View
            testID="accounts-toolbar"
            class="flex-row flex-wrap items-end justify-between gap-2 bg-paper border-b border-line px-3.5 pt-1.5"
          >
            <If when={owners()}>
              {(info) => (
                <Choices
                  id="accounts-owner"
                  label={t('Account owners')}
                  tabs
                  borderless
                  options={info().tabs.map(
                    (item) =>
                      [item.id, [item.emoji, item.label].filter(Boolean).join(' ')] as const,
                  )}
                  value={active()}
                  onChange={(id) => {
                    ledger.accountsOwnerTab = id;
                  }}
                />
              )}
            </If>
            <View class="flex-row flex-wrap items-center gap-1.5 pb-1.5 ml-auto">
              <View class={compact() ? 'w-36' : 'w-44'}>
                <Input
                  testID="accounts-search"
                  class="h-[26px] rounded-[1.5px] border border-line bg-slip pl-7 pr-6 text-[13px] text-ink placeholder:text-muted focus:border-accent"
                  placeholder={t('Filter accounts...')}
                  accessibilityLabel={t('Filter accounts')}
                  value={query()}
                  onChange={({ value }) => {
                    ledger.accountTreeSearch = value;
                  }}
                  autoCorrect={false}
                  autoCapitalize="none"
                />
                <View class="absolute left-2 top-0 bottom-0 justify-center pointer-events-none">
                  <Icon name="search" size={12} color={colors().muted} />
                </View>
                <If when={query()}>
                  <Pressable
                    testID="accounts-clear"
                    accessibilityLabel={t('Clear account filter')}
                    onPress={() => {
                      ledger.accountTreeSearch = '';
                    }}
                    class="absolute right-1 top-0 bottom-0 w-5 items-center justify-center rounded-[1.5px] hover:bg-hover"
                  >
                    <Icon name="x" size={11.5} color={colors().muted} />
                  </Pressable>
                </If>
              </View>
              <Pressable
                testID="accounts-sign"
                accessibilityLabel={t('Toggle Display Sign vs Raw Double-Entry Sign')}
                accessibilityState={{ pressed: raw() }}
                onPress={() => raw.update((v) => !v)}
                class="h-[26px] rounded-[1.5px] border px-2 items-center justify-center focus-visible:outline-2 focus-visible:outline-accent"
                classList={{
                  'border-dashed border-accent/55 bg-selected': raw(),
                  'border-line bg-slip hover:border-strong hover:bg-hover': !raw(),
                }}
              >
                <Text
                  class={
                    raw()
                      ? 'text-[12px] font-bold text-accent'
                      : 'text-[12px] font-bold text-secondary'
                  }
                >
                  {raw() ? t('Raw ±') : t('Display ±')}
                </Text>
              </Pressable>
              <View class="flex-row h-[26px] overflow-hidden rounded-[1.5px] border border-line bg-slip">
                <Pressable
                  testID="accounts-expand"
                  accessibilityLabel={t('Expand all')}
                  onPress={() => expandAll(true)}
                  class="px-2 items-center justify-center hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <Text class="text-[12px] font-bold text-secondary">{t('Expand')}</Text>
                </Pressable>
                <Pressable
                  testID="accounts-collapse"
                  accessibilityLabel={t('Collapse all')}
                  onPress={() => expandAll(false)}
                  class="border-l border-line px-2 items-center justify-center hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <Text class="text-[12px] font-bold text-secondary">{t('Collapse')}</Text>
                </Pressable>
              </View>
              <Pressable
                testID="accounts-assert"
                accessibilityLabel={t('Assert EOD')}
                disabled={ledger.isMutationsLocked}
                onPress={() => ledger.openNewBalanceAssertion()}
                class="h-[26px] flex-row items-center gap-1 rounded-[1.5px] border border-line bg-slip px-2 hover:border-strong hover:bg-hover disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <Icon name="scale" size={12} color={colors().ink} />
                <Text class="text-[12px] font-bold text-ink">{t('Assert EOD')}</Text>
              </Pressable>
            </View>
          </View>
          <List
            class="flex-1 bg-canvas"
            testID="accounts-page"
            ref={scroll.ref}
            onScroll={scroll.onScroll}
            contentStyle={{
              paddingHorizontal: compact() ? 10 : 14,
              paddingTop: 14,
              paddingBottom: 28,
            }}
            each={rows()}
            keyExtractor={(row) => row.key}
            estimatedItemSize={32}
            empty={<Empty text={t('No accounts')} />}
          >
            {(row) => (
              <View
                class="w-full max-w-[1320px] self-center bg-paper border-x border-line flex-row"
                classList={{
                  'rounded-t-[3px] border-t pt-3': !!row().first,
                  'rounded-b-[3px] border-b pb-4': !!row().last,
                }}
              >
                <View
                  class="flex-1 min-w-0"
                  style={{ paddingLeft: 20, paddingRight: wide() ? 20 : 14 }}
                >
                  <View class="absolute top-0 bottom-0 left-0 w-[14px] bg-linear-to-r from-ink/5 to-transparent border-r border-margin pointer-events-none" />
                  <If when={row().left}>
                    {(entry) => <AccountEntry row={entry()} raw={raw()} searching={searching()} />}
                  </If>
                </View>
                <If when={wide()}>
                  <View class="w-[3px] border-l border-r border-line self-stretch" />
                  <View class="flex-1 min-w-0 px-5">
                    <If when={row().right}>
                      {(entry) => (
                        <AccountEntry row={entry()} raw={raw()} searching={searching()} />
                      )}
                    </If>
                  </View>
                </If>
              </View>
            )}
          </List>
        </View>
      }
    >
      {(prefix) => (
        <Statement prefix={prefix()} raw={raw()} onToggleRaw={() => raw.update((v) => !v)} />
      )}
    </If>
  );
}

function AccountEntry(props: { row: AccountRow; raw: boolean; searching: boolean }) {
  const node = () => props.row.node;
  const root = () => props.row.depth === 0;
  const expanded = () => props.row.expanded;
  const label = () => (root() ? rootLabel(node().rootType) : node().segment);
  const canAssert = () => !root() && !node().isVirtual;
  const balances = () => (props.raw ? node().rollupBalances : node().displayRollupBalances);
  const toggle = () => {
    ledger.accountTreeExpanded = {
      ...ledger.accountTreeExpanded,
      [node().name]: !expanded(),
    };
  };
  return (
    <If
      when={root()}
      else={
        <View
          class="flex-row items-center gap-1 rounded-[1.5px] py-1 pr-1 hover:bg-hover/80"
          style={{ paddingLeft: Math.min(props.row.depth - 1, 5) * (compact() ? 10 : 14) }}
        >
          <If when={node().children.length} else={<View class="w-4 shrink-0" />}>
            <Pressable
              testID={'account-toggle-' + node().name}
              disabled={props.searching}
              accessibilityLabel={
                expanded() ? t('Collapse {0}', node().name) : t('Expand {0}', node().name)
              }
              accessibilityState={{ expanded: expanded() }}
              onPress={toggle}
              class="size-4 items-center justify-center rounded-[1.5px] hover:bg-subtle disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Text class="text-[11px] text-muted">{expanded() ? '▾' : '▸'}</Text>
            </Pressable>
          </If>
          <View
            class="flex-1 min-w-0 flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-accent"
            role="button"
            testID={'account-open-' + node().name}
            accessibilityLabel={node().name}
            onPress={() => void ledger.openAccountView(node().name)}
          >
            <View
              class="size-[5px] rounded-[1px] shrink-0"
              style={{ backgroundColor: rootColor(node().rootType) }}
            />
            <View class="flex-1 min-w-0">
              <Text
                style={{ numberOfLines: 2 }}
                class="text-[14px]"
                classList={{
                  'font-bold text-secondary': node().isVirtual,
                  'text-ink': !node().isVirtual,
                  'opacity-55 line-through': node().isClosed,
                }}
              >
                {label()}
              </Text>
              <If when={node().isClosed}>
                <Text class="text-[11px] text-muted">
                  {t('closed {0}', node().closeDate ?? '')}
                </Text>
              </If>
            </View>
            <If when={node().latestAssertion}>
              {(assertion) => (
                <Text
                  class="text-[13px] font-bold"
                  style={{ color: assertion().passed ? colors().positive : colors().negative }}
                >
                  {assertion().passed ? '✓' : '!'}
                </Text>
              )}
            </If>
            <Balances items={balances()} strong={!node().isVirtual} />
          </View>
          <If when={canAssert()} else={<View class="w-5 shrink-0" />}>
            <AssertionButton name={node().name} />
          </If>
        </View>
      }
    >
      <View
        classList={{
          'border-t border-dashed border-line mt-3 pt-3': props.row.sectionIndex > 0,
        }}
      >
        <View class="flex-row items-baseline justify-between gap-2 pb-1.5">
          <View class="flex-row items-center gap-1.5 min-w-0 shrink">
            <If when={node().children.length}>
              <Pressable
                testID={'account-toggle-' + node().name}
                disabled={props.searching}
                accessibilityLabel={
                  expanded() ? t('Collapse {0}', node().name) : t('Expand {0}', node().name)
                }
                accessibilityState={{ expanded: expanded() }}
                onPress={toggle}
                class="size-4 items-center justify-center rounded-[1.5px] hover:bg-subtle disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <Text class="text-[11px] text-muted">{expanded() ? '▾' : '▸'}</Text>
              </Pressable>
            </If>
            <View
              role="button"
              testID={'account-open-' + node().name}
              accessibilityLabel={node().name}
              onPress={() => void ledger.openAccountView(node().name)}
              class="flex-row items-center gap-2 rounded-[1.5px] hover:bg-hover/60 px-0.5 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <View
                class="size-[5px] rounded-[1px] shrink-0"
                style={{ backgroundColor: rootColor(node().rootType) }}
              />
              <Text
                class="font-display text-[19px]"
                style={{ color: rootTitleColor(node().rootType), lineHeight: 22 }}
              >
                {label()}
              </Text>
            </View>
          </View>
          <RootBalances items={balances()} />
        </View>
        <View class="h-[3px] border-t border-b border-line mb-1.5" />
        <If when={expanded() && !node().children.length}>
          <Text class="py-1.5 text-[13px] text-muted">{t('No accounts')}</Text>
        </If>
      </View>
    </If>
  );
}

function AssertionButton(props: { name: string }) {
  const label = () => t('Add End-of-Day Balance Assertion for {0}', props.name);
  return (
    <Text
      role="button"
      class="size-5 text-center text-[13px] leading-5 text-muted rounded-[1.5px] hover:bg-hover hover:text-accent disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
      disabled={ledger.isMutationsLocked}
      testID={'account-assert-' + props.name}
      accessibilityLabel={label()}
      onPress={() => ledger.openNewBalanceAssertion(props.name)}
      tooltip={
        <Text class="px-2.5 py-1.5 max-w-[340px] rounded-[2px] bg-ink text-xs text-paper">
          {label()}
        </Text>
      }
    >
      ⚖︎
    </Text>
  );
}

function RootBalances(props: { items: CurrencyAmount[] }) {
  return (
    <View class="flex-row flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5 max-w-[66%]">
      <If when={!props.items.length}>
        <Text class="text-muted text-[14px] tabular-nums">0.00</Text>
      </If>
      <Each of={props.items} key={(item) => item.currency}>
        {(item) => (
          <Text
            class="font-display text-[17px] tabular-nums text-right"
            style={{ color: isNegativeWire(item().amount) ? colors().negative : colors().ink }}
          >
            {formatAmountDisplay(item().amount, {
              minDecimals: defaultDisplayDecimals(item().currency),
            })}
            <Text class="text-[11px] font-bold uppercase text-muted">{' ' + item().currency}</Text>
          </Text>
        )}
      </Each>
    </View>
  );
}

function Balance(props: { item: CurrencyAmount; strong: boolean }) {
  return (
    <Text
      class="text-[14px] tabular-nums text-right"
      classList={{ 'font-bold': props.strong }}
      style={{ color: isNegativeWire(props.item.amount) ? colors().negative : colors().ink }}
    >
      {formatAmountDisplay(props.item.amount, {
        minDecimals: defaultDisplayDecimals(props.item.currency),
      })}
      <Text class="text-[11px] font-bold uppercase text-muted">{' ' + props.item.currency}</Text>
    </Text>
  );
}

function Balances(props: { items: CurrencyAmount[]; strong: boolean }) {
  return (
    <View class="items-end gap-0.5 max-w-[54%]">
      <If when={!props.items.length}>
        <Text class="text-muted text-[13px]">--</Text>
      </If>
      <Each of={props.items} key={(item) => item.currency}>
        {(item) => <Balance item={item()} strong={props.strong} />}
      </Each>
    </View>
  );
}
