import { trackScroll } from '../runtime';
import { computed, Scroll, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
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
import { Button, colors, compact, contentWidth, Empty, Field, Hint, Icon } from '../ui';
import { Choices } from './parts';
import { Statement } from './Statement';

const rootIcons = {
  assets: 'wallet',
  liabilities: 'credit-card',
  equity: 'landmark',
  income: 'arrow-down-left',
  expenses: 'arrow-up-right',
};

// Count virtual groups too, but stop walking as soon as the tree exceeds the limit.
function largeTree(roots: AccountTreeNodeDto[]) {
  let count = 0;
  function visit(node: AccountTreeNodeDto): boolean {
    return ++count > 40 || node.children.some(visit);
  }
  return roots.some(visit);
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
  const foldDeep = computed(() => largeTree(ledger.accountTree));
  const visible = computed(() => filterAccountRootsByQuery(roots(), query()));
  const wide = () => contentWidth() >= 900;
  const columns = computed(() => {
    const byType = new Map(visible().map((root) => [root.rootType, root]));
    const select = (types: readonly AccountRootType[]) =>
      types.map((type) => byType.get(type)).filter((root): root is AccountTreeNodeDto => !!root);
    return [select(LEFT_COLUMN_ROOTS), select(RIGHT_COLUMN_ROOTS)];
  });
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
        <Scroll class="flex-1" testID="accounts-page" ref={scroll.ref} onScroll={scroll.onScroll}>
          <View
            class="gap-4 pb-8"
            style={{ paddingHorizontal: compact() ? 14 : 24, paddingTop: 18 }}
          >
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
            <If when={visible().length} else={<Empty text={t('No accounts')} />}>
              <View class={wide() ? 'flex-row gap-4 items-start' : 'gap-4'}>
                <Each of={columns()} key="index">
                  {(column) => (
                    <View class={wide() ? 'min-w-0 flex-1 gap-4' : 'gap-4'}>
                      <Each of={column()} key={(root) => root.name}>
                        {(root) => (
                          <View class="rounded-[3px] bg-paper border border-line px-2 py-1.5">
                            <Branch
                              node={root()}
                              depth={0}
                              raw={raw()}
                              searching={!!query().trim()}
                              foldDeep={foldDeep()}
                            />
                          </View>
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </Scroll>
      }
    >
      {(prefix) => (
        <Statement prefix={prefix()} raw={raw()} onToggleRaw={() => raw.update((v) => !v)} />
      )}
    </If>
  );
}

function Branch(props: {
  node: AccountTreeNodeDto;
  depth: number;
  raw: boolean;
  searching: boolean;
  foldDeep: boolean;
}) {
  const node = () => props.node;
  const root = () => props.depth === 0;
  const expanded = () =>
    props.searching || (ledger.accountTreeExpanded[node().name] ?? (root() || !props.foldDeep));
  const label = () => (root() ? rootLabel(node().rootType) : node().segment);
  const canAssert = () => !root() && !node().isVirtual;
  const balances = () => (props.raw ? node().rollupBalances : node().displayRollupBalances);
  return (
    <>
      <View
        class="flex-row gap-1 items-center rounded-[3px] hover:bg-subtle pr-1"
        classList={{ 'py-1.5': root() }}
        style={{ paddingLeft: Math.min(props.depth, 5) * (compact() ? 10 : 14) }}
      >
        <If
          when={node().children.length}
          else={
            <Text class="w-7 text-center text-muted/50" accessibilityElementsHidden>
              •
            </Text>
          }
        >
          <View
            role="button"
            class="size-7 items-center justify-center rounded-md hover:bg-selected focus-visible:outline-2 focus-visible:outline-accent"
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
            <Text class="text-[15px] text-muted" accessibilityElementsHidden>
              {expanded() ? '▾' : '▸'}
            </Text>
          </View>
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
      <If when={(root() || node().children.length) && expanded()}>
        <If when={root()}>
          <View class="mx-2 h-px bg-line" />
          <If when={!node().children.length}>
            <View class="items-center py-4">
              <Text class="text-xs text-muted">{t('No accounts')}</Text>
            </View>
          </If>
        </If>
        <Each of={node().children} key={(child) => child.name}>
          {(child) => (
            <Branch
              node={child()}
              raw={props.raw}
              depth={props.depth + 1}
              searching={props.searching}
              foldDeep={props.foldDeep}
            />
          )}
        </Each>
      </If>
    </>
  );
}

function AssertionButton(props: { name: string }) {
  const hovered = signal(false);
  const label = () => t('Add End-of-Day Balance Assertion for {0}', props.name);
  return (
    <Pressable
      class="size-6 items-center justify-center rounded-[3px] hover:bg-hover disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"
      disabled={ledger.isMutationsLocked}
      testID={'account-assert-' + props.name}
      accessibilityLabel={label()}
      onPress={() => ledger.openNewBalanceAssertion(props.name)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      tooltip={hovered() ? <Hint text={label()} /> : undefined}
    >
      <Text class="text-[16px] text-secondary" accessibilityElementsHidden>
        ⚖︎
      </Text>
    </Pressable>
  );
}

function Balances(props: { items: CurrencyAmount[]; strong: boolean }) {
  return (
    <View class="items-end gap-1 max-w-[56%]">
      <If when={!props.items.length}>
        <Text class="text-muted text-sm">—</Text>
      </If>
      <Each of={props.items} key={(item) => item.currency}>
        {(item) => (
          <View class="flex-row items-center gap-1.5">
            <Text
              class="text-sm tabular-nums"
              classList={{ 'font-semibold': props.strong }}
              style={{ color: isNegativeWire(item().amount) ? colors().negative : colors().ink }}
            >
              {formatAmountDisplay(item().amount, {
                minDecimals: defaultDisplayDecimals(item().currency),
              })}
            </Text>
            <Text class="text-[11px] font-medium text-muted">{item().currency}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
