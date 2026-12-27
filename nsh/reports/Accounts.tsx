import { trackScroll } from '../runtime';
import { computed, List, signal, Text, View } from 'nsh';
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
import { Button, colors, compact, contentWidth, Empty, Field, Icon } from '../ui';
import { Choices } from './parts';
import { Statement } from './Statement';

const rootIcons = {
  assets: 'wallet',
  liabilities: 'credit-card',
  equity: 'landmark',
  income: 'arrow-down-left',
  expenses: 'arrow-up-right',
};

type AccountRow = {
  node: AccountTreeNodeDto;
  depth: number;
  expanded: boolean;
  last: boolean;
};

function flattenAccounts(
  roots: AccountTreeNodeDto[],
  expanded: Readonly<Record<string, boolean>>,
  searching: boolean,
) {
  const rows: AccountRow[] = [];
  function visit(node: AccountTreeNodeDto, depth: number) {
    const open = searching || (expanded[node.name] ?? true);
    rows.push({ node, depth, expanded: open, last: false });
    if (open) for (const child of node.children) visit(child, depth + 1);
  }
  for (const root of roots) {
    visit(root, 0);
    rows[rows.length - 1]!.last = true;
  }
  return rows;
}

type ListRow = { key: string; left?: AccountRow; right?: AccountRow };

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
  const left = flattenAccounts(select(LEFT_COLUMN_ROOTS), expanded, searching);
  const right = flattenAccounts(select(RIGHT_COLUMN_ROOTS), expanded, searching);
  if (!wide) return [...left, ...right].map((row) => ({ key: row.node.name, left: row }));
  return Array.from({ length: Math.max(left.length, right.length) }, (_, i) => ({
    key: (left[i] ?? right[i]!).node.name,
    left: left[i],
    right: right[i],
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
        <List
          class="flex-1"
          testID="accounts-page"
          ref={scroll.ref}
          onScroll={scroll.onScroll}
          contentStyle={{
            paddingHorizontal: compact() ? 14 : 24,
            paddingTop: 18,
            paddingBottom: 32,
          }}
          each={rows()}
          keyExtractor={(row) => row.key}
          estimatedItemSize={40}
          empty={<Empty text={t('No accounts')} />}
          header={
            <View class="gap-4 pb-4">
              <View class="flex-row items-center gap-2">
                <View class="flex-1 gap-1">
                  <Text class="text-[26px] font-semibold text-ink" role="header">
                    {t('Accounts')}
                  </Text>
                  <Text class="text-muted text-sm">
                    {ledger.filter.dateFrom
                      ? ledger.filter.dateFrom + ' → ' + ledger.effectiveAsOfDate
                      : t('As of {0}', ledger.effectiveAsOfDate)}
                  </Text>
                </View>
                <Button
                  label={t('Assert EOD')}
                  icon="scale"
                  small={compact()}
                  testID="accounts-assert"
                  disabled={ledger.isMutationsLocked}
                  onPress={() => ledger.openNewBalanceAssertion()}
                />
              </View>
              <If when={owners()}>
                {(info) => (
                  <Choices
                    id="accounts-owner"
                    label={t('Account owners')}
                    tabs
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
              <View class={compact() ? 'gap-3' : 'flex-row gap-3 items-center'}>
                <View
                  class={
                    compact() ? 'flex-row gap-1 items-center' : 'flex-1 flex-row gap-1 items-center'
                  }
                >
                  <Field
                    class="flex-1"
                    placeholder={t('Filter accounts...')}
                    accessibilityLabel={t('Filter accounts')}
                    value={query()}
                    onChange={(value) => {
                      ledger.accountTreeSearch = value;
                    }}
                    testID="accounts-search"
                  />
                  <If when={query()}>
                    <Button
                      label=""
                      icon="x"
                      tone="ghost"
                      testID="accounts-clear"
                      accessibilityLabel={t('Clear account filter')}
                      onPress={() => {
                        ledger.accountTreeSearch = '';
                      }}
                    />
                  </If>
                </View>
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Button
                    small
                    label={t('Expand')}
                    icon="chevron-down"
                    accessibilityLabel={t('Expand all')}
                    testID="accounts-expand"
                    onPress={() => expandAll(true)}
                  />
                  <Button
                    small
                    label={t('Collapse')}
                    icon="chevron-up"
                    accessibilityLabel={t('Collapse all')}
                    testID="accounts-collapse"
                    onPress={() => expandAll(false)}
                  />
                  <Button
                    label={raw() ? t('Raw ±') : t('Display ±')}
                    tone={raw() ? 'selected' : 'default'}
                    small
                    accessibilityLabel={t('Toggle Display Sign vs Raw Double-Entry Sign')}
                    testID="accounts-sign"
                    onPress={() => raw.update((v) => !v)}
                  />
                </View>
              </View>
            </View>
          }
        >
          {(row) => (
            <View class="flex-row gap-4">
              <AccountCell row={row().left} raw={raw()} searching={searching()} />
              <If when={wide()}>
                <AccountCell row={row().right} raw={raw()} searching={searching()} />
              </If>
            </View>
          )}
        </List>
      }
    >
      {(prefix) => (
        <Statement prefix={prefix()} raw={raw()} onToggleRaw={() => raw.update((v) => !v)} />
      )}
    </If>
  );
}

function AccountCell(props: { row?: AccountRow; raw: boolean; searching: boolean }) {
  return (
    <If when={props.row} else={<View class="flex-1" />}>
      {(row) => (
        <View
          class="min-w-0 flex-1 bg-paper border-x border-line px-2"
          classList={{
            'rounded-t-[3px] border-t pt-1.5': row().depth === 0,
            'rounded-b-[3px] border-b pb-1.5 mb-4': row().last,
          }}
        >
          <AccountEntry row={row()} raw={props.raw} searching={props.searching} />
        </View>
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
  return (
    <>
      <View
        class="flex-row gap-1 items-center rounded-[3px] hover:bg-subtle pr-1"
        classList={{ 'py-1.5': root() }}
        style={{ paddingLeft: Math.min(props.row.depth, 5) * (compact() ? 10 : 14) }}
      >
        <If
          when={node().children.length}
          else={
            <Text class="w-7 text-center text-muted/50" accessibilityElementsHidden>
              •
            </Text>
          }
        >
          <Text
            role="button"
            class="size-7 text-center text-[15px] leading-7 text-muted rounded-md hover:bg-selected focus-visible:outline-2 focus-visible:outline-accent"
            testID={'account-toggle-' + node().name}
            disabled={props.searching}
            accessibilityLabel={
              expanded() ? t('Collapse {0}', node().name) : t('Expand {0}', node().name)
            }
            accessibilityState={{ expanded: expanded() }}
            onPress={() => {
              ledger.accountTreeExpanded = {
                ...ledger.accountTreeExpanded,
                [node().name]: !expanded(),
              };
            }}
          >
            {expanded() ? '▾' : '▸'}
          </Text>
        </If>
        <View
          class="flex-1 min-w-0 flex-row items-center gap-2 py-2 rounded-md focus-visible:outline-2 focus-visible:outline-accent"
          role="button"
          testID={'account-open-' + node().name}
          accessibilityLabel={node().name}
          onPress={() => void ledger.openAccountView(node().name)}
        >
          <If when={root()}>
            <Icon name={rootIcons[node().rootType]} size={18} color={colors().accent} />
          </If>
          <View class="flex-1 min-w-0">
            <Text
              style={{ numberOfLines: 2 }}
              class="text-ink"
              classList={{
                'font-semibold text-[17px]': root(),
                'text-sm': !root(),
                'font-semibold': node().isVirtual,
                'opacity-50 line-through': node().isClosed,
              }}
            >
              {label()}
            </Text>
            <If when={node().isClosed}>
              <Text class="text-xs text-muted">{t('closed {0}', node().closeDate ?? '')}</Text>
            </If>
          </View>
          <If when={node().latestAssertion}>
            {(assertion) => (
              <Text
                class="text-[15px] font-semibold"
                style={{ color: assertion().passed ? colors().positive : colors().negative }}
              >
                {assertion().passed ? '✓' : '!'}
              </Text>
            )}
          </If>
          <Balances items={balances()} strong={root() || !node().isVirtual} />
        </View>
        <If when={canAssert()} else={<View class="w-7" />}>
          <AssertionButton name={node().name} />
        </If>
      </View>
      <If when={root() && expanded()}>
        <View class="mx-2 h-px bg-line" />
        <If when={!node().children.length}>
          <View class="items-center py-4">
            <Text class="text-xs text-muted">{t('No accounts')}</Text>
          </View>
        </If>
      </If>
    </>
  );
}

function AssertionButton(props: { name: string }) {
  const label = () => t('Add End-of-Day Balance Assertion for {0}', props.name);
  return (
    <Text
      role="button"
      class="size-6 text-center text-[16px] leading-6 text-secondary rounded-[3px] hover:bg-hover disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
      disabled={ledger.isMutationsLocked}
      testID={'account-assert-' + props.name}
      accessibilityLabel={label()}
      onPress={() => ledger.openNewBalanceAssertion(props.name)}
      tooltip={
        <Text class="px-2.5 py-1.5 max-w-[340px] rounded-md bg-ink text-xs text-paper">
          {label()}
        </Text>
      }
    >
      ⚖︎
    </Text>
  );
}

function Balance(props: { item: CurrencyAmount; strong: boolean }) {
  return (
    <Text
      class="text-sm tabular-nums text-right"
      classList={{ 'font-semibold': props.strong }}
      style={{ color: isNegativeWire(props.item.amount) ? colors().negative : colors().ink }}
    >
      {formatAmountDisplay(props.item.amount, {
        minDecimals: defaultDisplayDecimals(props.item.currency),
      })}
      <Text class="text-[11px] font-medium text-muted">{'  ' + props.item.currency}</Text>
    </Text>
  );
}

function Balances(props: { items: CurrencyAmount[]; strong: boolean }) {
  return (
    <View class="items-end gap-1 max-w-[56%]">
      <If when={!props.items.length}>
        <Text class="text-muted text-sm">—</Text>
      </If>
      <Each of={props.items} key={(item) => item.currency}>
        {(item) => <Balance item={item()} strong={props.strong} />}
      </Each>
    </View>
  );
}
