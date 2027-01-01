import {
  batch,
  computed,
  effect,
  Image,
  List,
  Scroll,
  signal,
  Text,
  token,
  View,
  type ListRef,
  type ScrollRef,
} from 'nsh';
import { Button, Checkbox } from 'nsh/base';
import expand from '../../assets/accounts/expand.svg';
import collapse from '../../assets/accounts/collapse.svg';
import opened from '../../assets/accounts/opened.svg';
import closed from '../../assets/accounts/closed.svg';
import folder from '../../assets/accounts/folder.svg';
import { AccountPicker, FavouriteStar, ownerIcon } from '../AccountPicker';
import type { AccountTreeNodeDto as Node, CurrencyAmount } from '../api/types';
import { defaultDisplayDecimals, formatAmountDisplay, isNegativeWire } from '../lib/decimal';
import { isTradingAccount, ROOT_ORDER, rootLabel } from '../lib/ledger/account';
import { Row, ConditionalText, Meta } from '../primitives';
import { trackScroll } from '../runtime';
import { ledger, t } from '../store';
import { compact, Empty, Hint, Icon, rootColor, Swatch, ToolButton } from '../ui';
import { findAccountTreeNode } from './accountAnalysis';
import { accountColumns, nonEmptyAccounts, type AccountColumn } from './accountColumns';
import { Statement } from './Statement';

function expanded(root: Node) {
  return (
    ledger.accountTreeExpanded[root.name] ??
    (root.rootType === 'assets' || root.rootType === 'income')
  );
}

export function Accounts() {
  return (
    <If when={ledger.filter.accountPrefix} else={<AccountBook />}>
      {(prefix) => <Statement prefix={prefix()} />}
    </If>
  );
}

function AccountBook() {
  const scroll = trackScroll('accounts');
  let scroller: ScrollRef;
  const offsets = new Map<string, number>();
  const roots = computed(() =>
    [...ledger.accountTree].sort(
      (a, b) => ROOT_ORDER.indexOf(a.rootType) - ROOT_ORDER.indexOf(b.rootType),
    ),
  );
  const all = computed(() => roots().every(expanded));
  function toggleAll() {
    const open = !all();
    ledger.accountTreeExpanded = Object.fromEntries(roots().map((root) => [root.name, open]));
  }
  function jump(name: string) {
    if (!name) return;
    const root = name.split(':')[0]!;
    // A sliced report prunes untouched accounts. Their filtered statement
    // remains reachable without clearing any of the user's global filters.
    const target = findAccountTreeNode(roots(), name);
    if (!target) {
      void ledger.openAccountView(name);
      return;
    }
    ledger.pushRoute();
    batch(() => {
      ledger.accountTreeExpanded = { ...ledger.accountTreeExpanded, [root]: true };
      ledger.accountPaths = { ...ledger.accountPaths, [root]: name };
      if (ledger.hideEmptyAccounts && !nonEmptyAccounts([target]).length)
        ledger.hideEmptyAccounts = false;
    });
    scroller.scrollTo({ y: offsets.get(root) ?? 0, animated: false });
  }
  return (
    <View class="flex-1 min-h-0 bg-canvas py-2.5" style={{ paddingHorizontal: compact() ? 6 : 20 }}>
      <View
        class="flex-1 min-h-0 w-full max-w-[1320px] self-center rounded-[3px] border border-strong bg-paper shadow-sm"
        style={{ paddingHorizontal: compact() ? 7 : 21, paddingBottom: compact() ? 8 : 25 }}
      >
        <View
          class="absolute top-0 bottom-0 left-0 w-[13px] bg-linear-to-r from-ink/5 to-transparent border-r border-margin pointer-events-none"
          classList={{ hidden: compact() }}
        />
        <Row testID="accounts-toolbar" class="h-[54px] gap-2.5">
          <View class="flex-1 min-w-0 max-w-[352px]">
            <AccountPicker
              boxClass="h-7 flex-row items-center gap-[7px] rounded-[1.5px] bg-slip border border-strong px-2 focus-within:border-accent"
              inputClass="flex-1 min-w-0 text-sm text-ink placeholder:text-muted"
              onPick={jump}
            />
          </View>
          <Button
            testID={all() ? 'accounts-collapse' : 'accounts-expand'}
            accessibilityLabel={all() ? t('Collapse all') : t('Expand all')}
            onPress={toggleAll}
            class="size-7 items-center justify-center rounded-[2px] bg-slip border border-line hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
          >
            <Image
              src={all() ? collapse : expand}
              class="size-[18px]"
              style={{ tintColor: token('secondary') }}
            />
          </Button>
          <Checkbox
            testID="accounts-hide-empty"
            checked={ledger.hideEmptyAccounts}
            onChange={({ checked }) => {
              ledger.hideEmptyAccounts = checked;
            }}
            class="ml-auto flex-row h-[30px] items-center gap-1.5 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            classList={{ 'w-[111px]': !compact() }}
            indicatorClass="size-[15px] items-center justify-center border border-strong rounded-[2px] bg-slip"
            indicator={
              <If when={ledger.hideEmptyAccounts}>
                <Icon name="check" size={13} tone="accent" />
              </If>
            }
          >
            <Text class="text-[13px] text-secondary">{t('Hide empty')}</Text>
          </Checkbox>
        </Row>
        <Scroll
          testID="accounts-page"
          class="flex-1 min-h-0"
          ref={(node: ScrollRef) => {
            scroller = node;
            scroll.ref(node);
          }}
          onScroll={scroll.onScroll}
        >
          <If when={!roots().length}>
            <Empty text={t('No accounts')} />
          </If>
          <Each of={roots()} key={(root) => root.name}>
            {(root) => (
              <View
                class="mb-2 bg-slip border border-line rounded-[2px] shadow-xs"
                onLayout={({ bounds }) => offsets.set(root().name, bounds.origin.y)}
              >
                <RootHeader root={root()} />
                <If when={expanded(root())}>
                  <Folders root={root()} />
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </View>
  );
}

function RootHeader(props: { root: Node }) {
  const name = () => props.root.name;
  const open = () => expanded(props.root);
  return (
    <Row class="group min-h-[46px] border-t-2 border-ink px-3 gap-[9px] hover:bg-hover">
      <Row
        class="flex-1 min-w-0 gap-[9px] min-h-11 focus-visible:outline-2 focus-visible:outline-accent"
        role="button"
        accessibilityLabel={open() ? t('Collapse {0}', name()) : t('Expand {0}', name())}
        accessibilityState={{ expanded: open() }}
        testID={'account-toggle-' + name()}
        onPress={() => {
          ledger.accountTreeExpanded = { ...ledger.accountTreeExpanded, [name()]: !open() };
        }}
      >
        <Image
          src={open() ? opened : closed}
          class="size-4"
          style={{ tintColor: token('secondary') }}
        />
        <View
          class="size-2 rounded-[1px]"
          style={{ backgroundColor: rootColor(props.root.rootType) }}
        />
        <Text class="font-display text-xl leading-6 text-ink">
          {rootLabel(props.root.rootType)}
        </Text>
        <Row class="flex-1 min-w-0 flex-wrap justify-end py-1">
          <Each of={props.root.rollupBalances} key={(item) => item.currency}>
            {(item, index) => (
              <Row class="h-7">
                <View class="w-px h-[15px] bg-line" classList={{ 'opacity-0': !index() }} />
                <View style={{ paddingHorizontal: compact() ? 4 : 18 }}>
                  <Amount item={item()} total />
                </View>
              </Row>
            )}
          </Each>
        </Row>
      </Row>
      <OpenStatement name={name()} />
    </Row>
  );
}

function Folders(props: { root: Node }) {
  const path = computed(() => ledger.accountPaths[props.root.name]);
  const columns = computed(() =>
    accountColumns(
      props.root,
      path(),
      ledger.hideEmptyAccounts,
      ledger.ownerMode ? ledger.knownOwners : null,
    ),
  );
  const width = signal(0);
  const count = () => columns().length;
  const cellWidth = computed(() =>
    Math.max(Math.min(276, width()), width() / Math.max(1, count())),
  );
  const height = computed(() =>
    Math.min(
      288,
      Math.max(
        42,
        ...columns().map((column) => column.rows.reduce((sum, row) => sum + rowHeight(row), 0)),
      ),
    ),
  );
  let strip: ScrollRef;
  effect(() => {
    const end = count() * cellWidth() - width();
    strip?.scrollTo({ x: path() === undefined ? 0 : Math.max(0, end), animated: false });
  });
  function select(node: Node) {
    const key = props.root.name;
    ledger.accountPaths = { ...ledger.accountPaths, [key]: node.name };
  }
  return (
    <View class="border-t border-strong" onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <If when={count()} else={<Meta class="px-4 py-3">{t('No accounts')}</Meta>}>
        <Scroll
          horizontal
          ref={(node: ScrollRef) => {
            strip = node;
          }}
          style={{ height: height() }}
        >
          <Each of={columns()} key={(column) => column.key}>
            {(column, index) => (
              <View
                style={{ width: cellWidth(), height: height() }}
                classList={{ 'border-l border-strong/80': index() > 0 }}
              >
                <FolderColumn column={column()} select={select} />
              </View>
            )}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}

function rowHeight(node: Node) {
  const count = node.rollupBalances.length;
  if (!count || (!node.children.length && count === 1)) return 42;
  return 48 + Math.ceil(count / 2) * 21;
}

function FolderColumn(props: { column: AccountColumn; select: (node: Node) => void }) {
  let list: ListRef;
  effect(() => {
    const row = props.column.selected;
    if (row)
      list?.scrollToIndex({
        index: props.column.rows.indexOf(row),
        animated: false,
        viewPosition: 0.5,
      });
  });
  return (
    <List
      ref={(node: ListRef) => {
        list = node;
      }}
      testID={'account-column-' + props.column.key}
      class="flex-1"
      scrollbar={false}
      each={props.column.rows}
      keyExtractor={(row) => row.name}
      estimatedItemSize={52}
    >
      {(row) => (
        <AccountEntry
          node={row()}
          selected={props.column.selected?.name === row().name}
          owner={props.column.owners}
          select={props.select}
        />
      )}
    </List>
  );
}

function AccountEntry(props: {
  node: Node;
  selected: boolean;
  owner: boolean;
  select: (node: Node) => void;
}) {
  const node = () => props.node;
  const name = () => node().name;
  const branch = () => !!node().children.length;
  const amounts = () => node().rollupBalances;
  const stacked = () => branch() || amounts().length > 1;
  const icon = () => (props.owner ? (ownerIcon(name()) ?? '·') : null);
  const real = () =>
    !node().isVirtual && !(node().rootType === 'equity' && isTradingAccount(name()));
  const open = () => void ledger.openAccountView(name());
  return (
    <Row
      class="group border-b border-line/70 pl-3 pr-2 hover:bg-hover"
      classList={{ 'bg-selected': props.selected }}
      style={{ minHeight: rowHeight(node()) }}
    >
      <View
        class="absolute top-0 bottom-0 left-0 w-0.5"
        classList={{ 'bg-accent': props.selected }}
      />
      <View
        class="flex-1 min-w-0 justify-center py-1 focus-visible:outline-2 focus-visible:outline-accent"
        style={{ minHeight: rowHeight(node()) - 1 }}
        role="button"
        testID={
          (branch() ? 'account-folder-' : 'account-open-') + (name() || node().rootType + '-other')
        }
        accessibilityLabel={name() || t('Other')}
        accessibilityState={{ selected: props.selected }}
        onPress={() => (branch() ? props.select(node()) : open())}
      >
        <Row class="gap-[7px]" classList={{ 'h-7': stacked() }}>
          <If
            when={icon()}
            else={
              <If
                when={branch()}
                else={
                  <Swatch
                    fixed
                    color={amounts().length ? rootColor(node().rootType) : token('strong')}
                  />
                }
              >
                <Image src={folder} class="size-4" style={{ tintColor: token('secondary') }} />
              </If>
            }
          >
            {(symbol) => <Text class="text-base text-ink">{symbol()}</Text>}
          </If>
          <Text
            class="min-w-0 flex-1 truncate"
            classList={{
              'font-bold text-[15px]': stacked(),
              'text-sm': !stacked(),
              'text-accent': props.selected,
              'text-ink': !props.selected && !!amounts().length,
              'text-muted': !props.selected && !amounts().length,
              'line-through opacity-55': node().isClosed,
            }}
          >
            {node().segment}
          </Text>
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
          <If when={stacked() ? undefined : amounts()[0]}>
            {(item) => (
              <Amount
                item={item()}
                selected={props.selected}
                hideCurrency={node().segment === item().currency}
              />
            )}
          </If>
          <Meta when={!branch() && !amounts().length}>—</Meta>
          <If when={real()}>
            <FavouriteButton name={name()} selected={props.selected} />
          </If>
          <If when={branch() && name()}>
            <OpenStatement name={name()} />
          </If>
        </Row>
        <Row when={stacked() && amounts().length} class="flex-wrap">
          <Each of={amounts()} key={(item) => item.currency}>
            {(item) => (
              <View class="min-w-1/2 flex-1 items-end justify-center min-h-[21px] pl-1">
                <Amount item={item()} selected={props.selected} />
              </View>
            )}
          </Each>
        </Row>
        <ConditionalText when={node().isClosed} class="text-[11px] text-muted">
          {t('closed {0}', node().closeDate ?? '')}
        </ConditionalText>
      </View>
    </Row>
  );
}

function OpenStatement(props: { name: string }) {
  return (
    <ToolButton
      testID={'account-open-' + props.name}
      icon="arrow-up-right"
      tone="ghost"
      class={compact() ? undefined : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}
      accessibilityLabel={t('Open {0}', props.name)}
      onPress={() => void ledger.openAccountView(props.name)}
    />
  );
}

function FavouriteButton(props: { name: string; selected: boolean }) {
  const saved = () => ledger.favouriteAccounts.has(props.name);
  const label = () =>
    saved() ? t('Remove {0} from favourites', props.name) : t('Add {0} to favourites', props.name);
  return (
    <Button
      class="size-5 items-center justify-center rounded-[2px] hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent"
      classList={{
        'opacity-0 group-hover:opacity-100 focus-visible:opacity-100':
          !saved() && !compact() && !props.selected,
      }}
      testID={'account-favourite-' + props.name}
      accessibilityLabel={label()}
      accessibilityState={{ pressed: saved() }}
      tooltip={<Hint text={label()} />}
      disabled={ledger.isMutationsLocked}
      onPress={() => void ledger.setAccountFavourite(props.name, !saved())}
    >
      <If when={saved()} else={<Text class="text-base text-muted">☆</Text>}>
        <FavouriteStar />
      </If>
    </Button>
  );
}

function Amount(props: {
  item: CurrencyAmount;
  selected?: boolean;
  total?: boolean;
  hideCurrency?: boolean;
}) {
  return (
    <Text
      class="tabular-nums text-right font-bold"
      classList={{ 'text-[17px]': props.total, 'text-sm': !props.total }}
      style={{
        color: token(
          isNegativeWire(props.item.amount) ? 'negative' : props.selected ? 'accent' : 'ink',
        ),
      }}
    >
      {formatAmountDisplay(props.item.amount, {
        minDecimals: defaultDisplayDecimals(props.item.currency),
      })}
      <Text
        class="tracking-[0.25px]"
        classList={{
          'text-xs': props.total,
          'text-[11px]': !props.total,
          'text-muted': !props.selected,
        }}
      >
        {props.hideCurrency ? '' : ' ' + props.item.currency}
      </Text>
    </Text>
  );
}
