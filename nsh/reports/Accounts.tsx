import { searchInput } from '../controls';
import { trackScroll } from '../runtime';
import { token, computed, List, signal, Text, View } from 'nsh';
import { Row, ConditionalText, Meta } from '../primitives';
import { Button as Pressable, Input } from 'nsh/base';
import type { AccountRootType, AccountTreeNodeDto, CurrencyAmount } from '../api/types';
import {
  buildOwnerTabs,
  visitAccounts,
  filterAccountRootsByQuery,
  LEFT_COLUMN_ROOTS,
  OWNER_TAB_ALL,
  RIGHT_COLUMN_ROOTS,
  sliceAccountTreeForOwner,
} from './ownerTabs';
import { rootLabel } from '../lib/ledger/account';
import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../lib/decimal';
import { ledger, t } from '../store';
import { ToolButton, Swatch, rootColor, compact, contentWidth, Empty, Icon } from '../ui';
import { Choices, rootTitleColor } from './parts';
import { Statement } from './Statement';

type AccountRow = {
  node: AccountTreeNodeDto;
  depth: number;
  expanded: boolean;
  sectionIndex: number;
};

// Share a single scroll position and measured row height across both columns.
function accountRows(
  roots: AccountTreeNodeDto[],
  expanded: Readonly<Record<string, boolean>>,
  searching: boolean,
  wide: boolean,
) {
  const byType = new Map(roots.map((root) => [root.rootType, root]));
  function column(types: readonly AccountRootType[]) {
    const rows: AccountRow[] = [];
    function visit(node: AccountTreeNodeDto, depth: number, sectionIndex: number) {
      const open = searching || (expanded[node.name] ?? true);
      rows.push({ node, depth, expanded: open, sectionIndex });
      if (open) for (const child of node.children) visit(child, depth + 1, sectionIndex);
    }
    let index = 0;
    for (const type of types) {
      const root = byType.get(type);
      if (root) visit(root, 0, index++);
    }
    return rows;
  }
  const left = column(wide ? LEFT_COLUMN_ROOTS : [...LEFT_COLUMN_ROOTS, ...RIGHT_COLUMN_ROOTS]);
  const right = wide ? column(RIGHT_COLUMN_ROOTS) : [];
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
  const search = searchInput(query, (text) => {
    ledger.pushRoute();
    ledger.accountTreeSearch = text;
  });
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
    visitAccounts(roots(), (node) => {
      if (node.children.length) next[node.name] = expand;
    });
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
                    if (active() !== id) ledger.pushRoute();
                    ledger.accountsOwnerTab = id;
                  }}
                />
              )}
            </If>
            <Row class="flex-wrap gap-1.5 pb-1.5 ml-auto">
              <View class={compact() ? 'w-36' : 'w-44'}>
                <Input
                  testID="accounts-search"
                  class="h-[26px] rounded-[1.5px] border border-line bg-slip pl-7 pr-6 text-[13px] text-ink placeholder:text-muted focus:border-accent"
                  placeholder={t('Filter accounts...')}
                  accessibilityLabel={t('Filter accounts')}
                  value={search.model()}
                  onChange={({ value }) => search.model.set(value)}
                  returnKeyType="search"
                  submitBehavior="submit"
                  onSubmit={search.onSubmit}
                  autoCorrect={false}
                  autoCapitalize="none"
                />
                <View class="absolute left-2 top-0 bottom-0 justify-center pointer-events-none">
                  <Icon name="search" size={12} tone="muted" />
                </View>
                <ToolButton
                  when={search.model()}
                  testID="accounts-clear"
                  icon="x"
                  tone="ghost"
                  accessibilityLabel={t('Clear account filter')}
                  onPress={search.clear}
                  class="absolute right-1 top-0 w-5"
                />
              </View>
              <ToolButton
                testID="accounts-sign"
                accessibilityLabel={t('Toggle Display Sign vs Raw Double-Entry Sign')}
                pressed={raw()}
                label={raw() ? t('Raw ±') : t('Display ±')}
                onPress={() => raw.update((v) => !v)}
                class="h-[26px]"
                tone={raw() ? 'selected' : 'default'}
              />
              <Row class="h-[26px] overflow-hidden rounded-[1.5px] border border-line bg-slip">
                <ToolButton
                  testID="accounts-expand"
                  tone="ghost"
                  label={t('Expand')}
                  accessibilityLabel={t('Expand all')}
                  onPress={() => expandAll(true)}
                />
                <ToolButton
                  testID="accounts-collapse"
                  tone="ghost"
                  class="border-l border-line"
                  label={t('Collapse')}
                  accessibilityLabel={t('Collapse all')}
                  onPress={() => expandAll(false)}
                />
              </Row>
              <ToolButton
                testID="accounts-assert"
                icon="scale"
                label={t('Assert EOD')}
                disabled={ledger.isMutationsLocked}
                class="h-[26px]"
                onPress={() => ledger.openNewBalanceAssertion()}
              />
            </Row>
          </View>
          <List
            class="flex-1 bg-canvas"
            testID="accounts-page"
            {...scroll}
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
  const Toggle = () => (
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
  );
  return (
    <If
      when={root()}
      else={
        <Row
          class="gap-1 rounded-[1.5px] py-1 pr-1 hover:bg-hover/80"
          style={{ paddingLeft: Math.min(props.row.depth - 1, 5) * (compact() ? 10 : 14) }}
        >
          <If when={node().children.length} else={<View class="w-4 shrink-0" />}>
            <Toggle />
          </If>
          <Row
            class="flex-1 min-w-0 gap-1.5 focus-visible:outline-2 focus-visible:outline-accent"
            role="button"
            testID={'account-open-' + node().name}
            accessibilityLabel={node().name}
            onPress={() => void ledger.openAccountView(node().name)}
          >
            <Swatch fixed color={rootColor(node().rootType)} />
            <View class="flex-1 min-w-0">
              <Text
                class="text-[14px] line-clamp-2"
                classList={{
                  'font-bold text-secondary': node().isVirtual,
                  'text-ink': !node().isVirtual,
                  'opacity-55 line-through': node().isClosed,
                }}
              >
                {label()}
              </Text>
              <ConditionalText when={node().isClosed} class="text-[11px] text-muted">
                {t('closed {0}', node().closeDate ?? '')}
              </ConditionalText>
            </View>
            <If when={node().latestAssertion}>
              {(assertion) => (
                <Text
                  class="text-[13px] font-bold"
                  style={{ color: token(assertion().passed ? 'positive' : 'negative') }}
                >
                  {assertion().passed ? '✓' : '!'}
                </Text>
              )}
            </If>
            <Balances items={balances()} strong={!node().isVirtual} />
          </Row>
          <If when={canAssert()} else={<View class="w-5 shrink-0" />}>
            <AssertionButton name={node().name} />
          </If>
        </Row>
      }
    >
      <View
        classList={{
          'border-t border-dashed border-line mt-3 pt-3': props.row.sectionIndex > 0,
        }}
      >
        <View class="flex-row items-baseline justify-between gap-2 pb-1.5">
          <Row class="gap-1.5 min-w-0 shrink">
            <If when={node().children.length}>
              <Toggle />
            </If>
            <Row
              role="button"
              testID={'account-open-' + node().name}
              accessibilityLabel={node().name}
              onPress={() => void ledger.openAccountView(node().name)}
              class="gap-2 rounded-[1.5px] hover:bg-hover/60 px-0.5 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Swatch fixed color={rootColor(node().rootType)} />
              <Text
                class="font-display text-[19px] leading-[22px]"
                style={{ color: rootTitleColor(node().rootType) }}
              >
                {label()}
              </Text>
            </Row>
          </Row>
          <Balances items={balances()} root />
        </View>
        <View class="h-[3px] border-t border-b border-line mb-1.5" />
        <Meta when={expanded() && !node().children.length} class="py-1.5">
          {t('No accounts')}
        </Meta>
      </View>
    </If>
  );
}

function AssertionButton(props: { name: string }) {
  const label = () => t('Add End-of-Day Balance Assertion for {0}', props.name);
  return (
    <Meta
      role="button"
      class="size-5 text-center leading-5 rounded-[1.5px] hover:bg-hover hover:text-accent disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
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
    </Meta>
  );
}

function Balances(props: { items: CurrencyAmount[]; strong?: boolean; root?: boolean }) {
  return (
    <View
      class={
        props.root
          ? 'flex-row flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5 max-w-[66%]'
          : 'items-end gap-0.5 max-w-[54%]'
      }
    >
      <ConditionalText
        when={!props.items.length}
        class={props.root ? 'text-muted text-[14px] tabular-nums' : 'text-[13px] text-muted'}
      >
        {props.root ? '0.00' : '--'}
      </ConditionalText>
      <Each of={props.items} key={(item) => item.currency}>
        {(item) => (
          <Text
            class="tabular-nums text-right"
            classList={{
              'font-display text-[17px]': props.root,
              'text-[14px]': !props.root,
              'font-bold': props.strong,
            }}
            style={{ color: token(isNegativeWire(item().amount) ? 'negative' : 'ink') }}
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
