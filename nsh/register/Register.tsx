import { trackScroll } from '../runtime';
import {
  computed,
  effect,
  List,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type Signal,
  type ListRef,
  type ScrollRef,
  type ReadonlyListSource,
} from 'nsh';
import { Block, Row, Caption, FinePrint, Meta, Note, Secondary } from '../primitives';
import type { RegisterRowDto } from '../api/types';
import { formatIsoWeekday } from '../lib/date';
import { getRowDate } from '../lib/ledger/account';
import { choices, ledger, t } from '../store';
import { Button, ToolButton, compact, contentWidth, Empty, Icon } from '../ui';
import { bindKeys } from '../controls';
import { EntryDetail, EntryRow, type StatementAccount } from './Entry';

import { Button as Pressable } from 'nsh/base';
import { readPreference, writePreference, DENSITY_KEY } from '../lib/preferences';
import type { DayColumnDensity } from './registerLayout';
import { Shelf } from './Shelf';
import { afterLast, ensureRows, first, selectedIndex } from './shelfLayout';

interface IndexedRow {
  index: number;
  row?: RegisterRowDto;
  date: string;
  firstOfDay: boolean;
}

function Pager(props: { years?: number[] }) {
  const years = computed(() => props.years?.slice().sort((a, b) => a - b));
  const index = () => years()?.indexOf(ledger.activeArchiveYear!) ?? ledger.registerPage;
  const total = () => years()?.length ?? ledger.registerTotalPages;
  function move(offset: number) {
    const next = index() + offset;
    const list = years();
    if (!list) void ledger.setRegisterPage(next);
    else if (list[next] !== undefined) ledger.setArchiveYear(list[next]);
  }
  return (
    <Row
      testID={years() ? 'archive-year' : 'register-pages'}
      class={compact() ? 'gap-1' : 'gap-2'}
      accessibilityLabel={years() ? t('Archive year') : t('Register pages')}
    >
      <ToolButton
        icon="chevron-left"
        accessibilityLabel={years() ? t('Previous year') : t('Previous page')}
        disabled={index() <= 0}
        onPress={() => move(-1)}
      />
      <Caption class="tabular-nums">
        {years() ? ledger.activeArchiveYear : t('Page {0} / {1}', index() + 1, total())}
      </Caption>
      <ToolButton
        icon="chevron-right"
        accessibilityLabel={years() ? t('Next year') : t('Next page')}
        disabled={index() < 0 || index() + 1 >= total()}
        onPress={() => move(1)}
      />
    </Row>
  );
}

function RowList(props: { account: StatementAccount; showAuto: boolean }) {
  const position = trackScroll('register');
  let list: ListRef | undefined;
  let detail: ScrollRef | undefined;
  const narrow = () => contentWidth() < 860;
  const selected = computed(() => ledger.getSelectedRow());
  const expanded = signal(false);
  const rows = computed<ReadonlyListSource<IndexedRow>>(() => {
    const start = first();
    const items = ledger.registerRows;
    return {
      length: Math.max(0, afterLast() - start),
      at(local: number) {
        const index = start + local;
        const row = items.get(index);
        const date = row ? (getRowDate(row) ?? '') : '';
        const previous = items.get(index - 1);
        return {
          row,
          index,
          date,
          firstOfDay: local === 0 || !previous || getRowDate(previous) !== date,
        };
      },
    };
  });
  function pick(index: number) {
    const wasSelected = index === selectedIndex();
    ledger.selectedRowIndex = index;
    expanded.set(!wasSelected || !expanded());
    if (narrow() && expanded()) {
      list?.scrollToIndex({ index: index - first(), animated: false, viewPosition: 0 });
    }
  }
  effect(() => {
    void selectedIndex();
    detail?.scrollTo({ y: 0, animated: false });
  });
  let firstVisible = first(),
    lastVisible = first();
  effect(() => {
    void ledger.selectionNavSeq;

    void ledger.sortDirection;
    untracked(() => {
      const i = selectedIndex();
      if (i < first() || i >= afterLast()) return;
      if (!ledger.getSelectedRow()) ensureRows(i, i);
      if (i === first() || i < firstVisible || i >= lastVisible) {
        list?.scrollToIndex({
          index: i - first(),
          animated: false,
          viewPosition: i === first() ? 0 : i === afterLast() - 1 ? 1 : 0.5,
        });
      }
    });
  });
  return (
    <View class="min-h-0 flex-1 flex-row gap-4">
      <View class="min-w-0 flex-1 overflow-hidden rounded-[3px] border border-line bg-paper">
        <List
          ref={(node: ListRef) => {
            list = node;
            position.ref(node);
          }}
          testID="register-list"
          onScroll={position.onScroll}
          class="flex-1"
          each={rows()}
          estimatedItemSize={62}
          keyExtractor={(item) => String(item.index)}
          onViewableItemsChange={({ viewableItems }) => {
            if (viewableItems.length === 0) return;
            const indices = viewableItems.map((token) => token.item.index);
            firstVisible = Math.min(...indices);
            lastVisible = Math.max(...indices);
            ensureRows(firstVisible, lastVisible);
          }}
        >
          {(item) => (
            <View>
              <Row
                when={item().firstOfDay && narrow() && item().date}
                class="justify-between border-b border-line bg-subtle px-4 py-2"
              >
                <Caption class="font-semibold tabular-nums">
                  {item().date} {formatIsoWeekday(item().date)}
                </Caption>
                <ToolButton
                  icon="plus"
                  tone="ghost"
                  accessibilityLabel={t('New Transaction') + ' ' + item().date}
                  disabled={ledger.isMutationsLocked}
                  onPress={() =>
                    ledger.openNewTransaction(item().date, ledger.filter.accountPrefix)
                  }
                />
              </Row>
              <If
                when={item().row}
                else={
                  <View class="h-20 items-center justify-center">
                    <If when={ledger.refreshError} else={<Note>{t('Loading...')}</Note>}>
                      <ToolButton
                        label={t('Retry')}
                        onPress={() => ensureRows(item().index, item().index)}
                      />
                    </If>
                  </View>
                }
              >
                {(row) => (
                  <>
                    <EntryRow
                      row={row()}
                      account={props.account}
                      showAuto={props.showAuto}
                      narrow={narrow()}
                      selected={selectedIndex() === item().index}
                      expanded={expanded() && selectedIndex() === item().index}
                      testID={'register-row-' + item().index}
                      onPress={() => pick(item().index)}
                    />
                    <Block
                      when={narrow() && expanded() && selectedIndex() === item().index}
                      class="border-b border-line p-4"
                    >
                      <EntryDetail
                        inline
                        row={row()}
                        account={props.account}
                        showAuto={props.showAuto}
                      />
                    </Block>
                  </>
                )}
              </If>
            </View>
          )}
        </List>
      </View>
      <Block
        when={!narrow()}
        class="overflow-hidden rounded-[3px] border border-line bg-paper"
        style={{ width: Math.min(440, Math.round(contentWidth() * 0.37)) }}
      >
        <Scroll
          ref={(node: ScrollRef) => {
            detail = node;
          }}
          class="flex-1"
          contentClass="p-5"
        >
          <If when={selected()} else={<Empty text={t('Loading...')} />}>
            {(row) => <EntryDetail row={row()} account={props.account} showAuto={props.showAuto} />}
          </If>
        </Scroll>
      </Block>
    </View>
  );
}

function savedDensity(value: string | null): DayColumnDensity {
  return value === 'compact' || value === 'wide' ? value : 'standard';
}

function Switches<K extends string>(props: {
  id: string;
  options: [K, string][];
  shortLabels?: Record<K, string>;
  value: K | null;
  onChange: (choice: K) => void;
}) {
  return (
    <Each of={props.options} key={(option) => option[0]}>
      {(item) => {
        const selected = () => item()[0] === props.value;
        return (
          <Pressable
            class="h-[22px] justify-center focus-visible:ring-2 focus-visible:ring-accent"
            style={{ paddingHorizontal: compact() ? 4 : 6 }}
            classList={{ 'bg-ink': selected(), 'bg-slip hover:bg-hover': !selected() }}
            testID={props.id + '-' + item()[0]}
            accessibilityLabel={item()[1]}
            accessibilityState={{ selected: selected() }}
            onPress={() => props.onChange(item()[0])}
          >
            <Text
              style={{ fontSize: compact() ? 12 : 13 }}
              classList={{ 'font-bold text-slip': selected(), 'text-secondary': !selected() }}
            >
              {props.shortLabels?.[item()[0]] ?? item()[1]}
            </Text>
          </Pressable>
        );
      }}
    </Each>
  );
}

type TradingOptions = { account: boolean; showAuto: Signal<boolean> };

const narrowFooter = () => contentWidth() < 520;

function TradingToggle(props: TradingOptions) {
  const trading = () => [t('Show auto'), 'Equity:Trading:*', t('legs')].join(' ');
  function label() {
    if (!props.account && narrowFooter()) return t('FX');
    if (props.account || contentWidth() < 1000) return t('Auto trading');
    return trading();
  }
  return (
    <Pressable
      testID="show-trading"
      role="checkbox"
      accessibilityState={{ checked: props.showAuto() }}
      accessibilityLabel={trading()}
      class="h-[22px] flex-row items-center gap-1 hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent"
      onPress={() => props.showAuto.update((visible) => !visible)}
    >
      <View
        class="size-[11px] rounded-[1px] border border-strong items-center justify-center"
        classList={{ 'bg-accent': props.showAuto(), 'bg-slip': !props.showAuto() }}
      >
        <If when={props.showAuto()}>
          <Icon name="check" size={10} tone="slip" />
        </If>
      </View>
      <Meta>{label()}</Meta>
    </Pressable>
  );
}

function RegisterInfo(props: TradingOptions & { density: Signal<DayColumnDensity> }) {
  function setDensity(value: DayColumnDensity) {
    props.density.set(value);
    writePreference(DENSITY_KEY, value);
  }
  const books = () => ledger.isBookshelfActive;
  const count = () =>
    books() ? (ledger.archiveIndex?.totalCount ?? 0) : ledger.registerTotalCount;
  const months = () => ledger.activeArchiveYearMonths.length;
  const group = () =>
    (props.account ? 'max-w-full flex-wrap gap-y-1 ' : '') +
    (compact() ? 'gap-x-[5px]' : 'gap-x-2');

  return (
    <Row class={'justify-between ' + group()}>
      <Row class={group()}>
        <Text class="text-[13px] font-bold text-ink">
          {count() === 1 ? t('1 entry') : t('{0} entries', count())}
        </Text>
        <FinePrint when={books() && months() > 0 && !compact()} class="uppercase">
          {'· ' + months() + ' ' + t(months() === 1 ? 'book' : 'books')}
        </FinePrint>
        <ToolButton
          when={!props.account && ledger.filter.accountPrefix}
          label={t('Statement view')}
          onPress={() => void ledger.openAccountView(ledger.filter.accountPrefix!)}
        />
        <If when={books() && ledger.archiveYearsForPager.length}>
          <Pager years={ledger.archiveYearsForPager} />
        </If>
        <If when={!books() && ledger.registerTotalPages > 1}>
          <Pager />
        </If>
        <If when={!props.account && ledger.isArchiveAutoFlattened}>
          <Pressable
            testID="auto-flatten-pill"
            class="h-[23px] justify-center rounded-[1.5px] border border-accent bg-selected px-2 border-dashed"
            onPress={() => void ledger.overrideAutoFlattenToBooks()}
          >
            <Text class="text-[12px] font-bold text-accent">
              {t('Auto-expanded') + ' · ' + t('View books')}
            </Text>
          </Pressable>
        </If>
        <If when={!props.account && contentWidth() > 1200}>
          <Each of={Object.entries(ledger.ownerEmojis)} key={(owner) => owner[0]}>
            {(owner) => <Secondary>{owner()[1] + ' ' + owner()[0]}</Secondary>}
          </Each>
        </If>
      </Row>
      <Row class={group()}>
        <Row
          when={!props.account}
          class="rounded-[1.5px] border border-line"
          accessibilityLabel={t('Register view mode')}
        >
          <Switches
            id="view"
            options={choices({ books: 'Books', days: 'Days' })}
            value={books() ? 'books' : 'days'}
            onChange={(mode) => void ledger.setRegisterViewPref(mode)}
          />
        </Row>
        <Pressable
          class="h-[24px] flex-row items-center gap-1 rounded-[1.5px] border border-line bg-slip px-[6px] hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
          testID="register-sort"
          accessibilityLabel={t('Toggle chronological sort order')}
          onPress={() => void ledger.toggleSortDirection()}
        >
          <Icon
            name={ledger.sortDirection === 'desc' ? 'arrow-down' : 'arrow-up'}
            size={12}
            tone="secondary"
          />
          <Secondary when={props.account || !narrowFooter()} class="font-bold">
            {t(ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest')}
          </Secondary>
        </Pressable>
        <Row
          when={!props.account}
          class="rounded-[1.5px] border border-line bg-subtle"
          accessibilityLabel={t('Day column width')}
        >
          <FinePrint when={!compact()} class="px-[5px] uppercase font-bold">
            {t('Folio')}
          </FinePrint>
          <Switches
            id="folio"
            options={choices({ compact: 'Compact', standard: 'Standard', wide: 'Wide' })}
            shortLabels={narrowFooter() ? { compact: 'S', standard: 'M', wide: 'L' } : undefined}
            value={props.density()}
            onChange={setDensity}
          />
        </Row>
        <TradingToggle {...props} />
      </Row>
    </Row>
  );
}

export function Register(props: { account?: StatementAccount }) {
  const showAuto = signal(false);
  const initial = readPreference(DENSITY_KEY);
  const density = signal<DayColumnDensity>(savedDensity(initial));
  bindKeys({ when: 'notEditing' }, () => {
    if (ledger.activeModal.kind !== 'none' || ledger.switchingWorkspace) return;
    return {
      home: () => ledger.moveSelection(first() - selectedIndex()),
      end: () => ledger.moveSelection(afterLast() - 1 - selectedIndex()),
    };
  });

  return (
    <View
      class="min-h-0 flex-1"
      classList={{ 'gap-2': !!props.account, 'bg-canvas': !props.account }}
      testID="transaction-register"
    >
      <If
        when={props.account}
        else={
          <>
            <Shelf density={density()} showAuto={showAuto()} />
            <Scroll
              horizontal
              scrollbar={false}
              testID="register-footer"
              class="h-[35px] shrink-0 border-t border-line bg-paper"
              contentClass={compact() ? 'grow px-1.5 justify-center' : 'grow px-3 justify-center'}
            >
              <RegisterInfo account={false} showAuto={showAuto} density={density} />
            </Scroll>
          </>
        }
      >
        {(account) => (
          <>
            <RegisterInfo account showAuto={showAuto} density={density} />
            <Empty when={ledger.loading} text={t('Loading...')} />
            <Block when={!ledger.loading && ledger.registerTotalCount === 0} class="items-center">
              <Empty text={t('No matching register entries')} />
              <Button
                when={ledger.hasActiveFilter}
                label={t('Clear all filters')}
                onPress={() => void ledger.resetFilter()}
              />
            </Block>
            <If when={!ledger.loading && ledger.registerTotalCount > 0}>
              <RowList account={account()} showAuto={showAuto()} />
            </If>
          </>
        )}
      </If>
    </View>
  );
}
