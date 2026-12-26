import { trackScroll } from '../runtime';
import {
  computed,
  effect,
  keymap,
  List,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ListRef,
  type ScrollRef,
  type ReadonlyListSource,
} from 'nsh';
import type { RegisterRowDto } from '../../src/api/types';
import { formatIsoWeekday, monthName } from '../../src/lib/date';
import { getRowDate } from '../../src/lib/ledger/account';
import { ledger, t } from '../store';
import { Button, compact, contentWidth, Empty, Heading } from '../ui';
import { blocked, Choice } from '../controls';
import { EntryDetail, EntryRow, type StatementAccount } from './Entry';

interface IndexedRow {
  index: number;
  row?: RegisterRowDto;
  date: string;
  firstOfDay: boolean;
}

const selectedIndex = () =>
  ledger.isBookshelfActive ? ledger.archiveMonthSelectedIndex : ledger.selectedRowIndex;
const total = () =>
  ledger.isBookshelfActive ? ledger.archiveMonthTotalCount : ledger.registerTotalCount;
const first = () => (ledger.isBookshelfActive ? 0 : ledger.registerPageStart);
const afterLast = () =>
  ledger.isBookshelfActive ? ledger.archiveMonthTotalCount : ledger.registerPageEnd;

function entryCount(n: number) {
  return n === 1 ? t('1 entry') : t('{0} entries', n);
}

function ensureRows(from: number, to: number) {
  if (ledger.isBookshelfActive) void ledger.ensureArchiveMonthRangeLoaded(from, to);
  else void ledger.ensureRangeLoaded(from, to);
}

function ArchiveBar() {
  const folded = signal(false);
  // Use the first month in the user's sort order when entering a year. A
  // manual fold stays closed until a different month or year is selected.
  effect(() => {
    const month = ledger.activeArchiveYearMonths[0]?.yearMonth;
    if (month && !folded() && !ledger.openArchiveMonth && !ledger.activeDraftDate) {
      untracked(() => void ledger.openArchiveMonthBook(month));
    }
  });
  return (
    <View
      class={
        compact()
          ? 'w-full flex-row items-center gap-3'
          : 'min-w-0 flex-1 flex-row items-center gap-3'
      }
    >
      <Choice
        class="w-24"
        accessibilityLabel={t('Archive year')}
        testID="archive-year"
        value={String(ledger.activeArchiveYear ?? '')}
        items={ledger.archiveYearsForPager.map((year) => ({
          value: String(year),
          title: String(year),
        }))}
        onChange={(year) => {
          folded.set(false);
          ledger.setArchiveYear(Number(year));
        }}
      />
      <Scroll
        horizontal
        class="h-10 flex-1"
        contentClass="flex-row items-center gap-1.5"
        scrollbar={false}
      >
        <Each of={ledger.activeArchiveYearMonths} key={(item) => item.yearMonth}>
          {(item) => (
            <Button
              small
              label={monthName(item().month)}
              testID={'month-' + item().yearMonth}
              accessibilityLabel={t(
                'Open {0} {1} ledger ({2} {3}, {4} {5})',
                monthName(item().month, true),
                item().year,
                item().txCount,
                t('Transactions'),
                item().dayCount,
                t('Days'),
              )}
              tone={ledger.openArchiveMonth === item().yearMonth ? 'selected' : 'default'}
              onPress={() => {
                folded.set(ledger.openArchiveMonth === item().yearMonth);
                void ledger.toggleArchiveMonth(item().yearMonth);
              }}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}

function ArchiveOverview() {
  return (
    <Scroll class="flex-1" contentClass="gap-2">
      <Each of={ledger.activeArchiveYearMonths} key={(item) => item.yearMonth}>
        {(month) => (
          <View class="flex-row flex-wrap items-center gap-3 rounded-xl border border-line bg-paper p-3">
            <Button
              label={monthName(month().month, true)}
              icon="book-open"
              tone="ghost"
              onPress={() => void ledger.openArchiveMonthBook(month().yearMonth)}
            />
            <Text class="text-sm text-muted">{t('{0} transactions', month().txCount)}</Text>
            <If when={month().pendingCount}>
              <Text class="text-sm text-warning">{t('{0} pending', month().pendingCount)}</Text>
            </If>
            <If when={month().failedAssertionCount}>
              <Text class="text-sm text-negative">
                {t('{0} EOD balance mismatch', month().failedAssertionCount)}
              </Text>
            </If>
          </View>
        )}
      </Each>
    </Scroll>
  );
}

function Pager() {
  return (
    <View class="flex-row items-center justify-end gap-2" accessibilityLabel={t('Register pages')}>
      <Button
        label=""
        icon="chevron-left"
        small
        accessibilityLabel={t('Previous page')}
        disabled={ledger.registerPage <= 0}
        onPress={() => void ledger.setRegisterPage(ledger.registerPage - 1)}
      />
      <Text class="text-xs tabular-nums text-muted">
        {t('Page {0} / {1}', ledger.registerPage + 1, ledger.registerTotalPages)}
      </Text>
      <Button
        label=""
        icon="chevron-right"
        small
        accessibilityLabel={t('Next page')}
        disabled={ledger.registerPage + 1 >= ledger.registerTotalPages}
        onPress={() => void ledger.setRegisterPage(ledger.registerPage + 1)}
      />
    </View>
  );
}

function RowList(props: { account?: StatementAccount; showAuto: boolean }) {
  const position = trackScroll('register');
  let list: ListRef | undefined;
  let detail: ScrollRef | undefined;
  const narrow = () => contentWidth() < 860;
  const selected = computed(() => ledger.getSelectedRow());
  const expanded = signal(false);
  const rows = computed<ReadonlyListSource<IndexedRow>>(() => {
    const start = first();
    const items = ledger.isBookshelfActive ? ledger.archiveMonthRows : ledger.registerRows;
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
    if (ledger.isBookshelfActive) ledger.archiveMonthSelectedIndex = index;
    else ledger.selectedRowIndex = index;
    expanded.set(!wasSelected || !expanded());
    if (narrow() && expanded()) {
      list?.scrollToIndex({ index: index - first(), animated: false, viewPosition: 0 });
    }
  }
  effect(() => {
    void selectedIndex();
    detail?.scrollTo({ y: 0, animated: false });
  });
  effect(() => {
    if (blocked() || ledger.activeModal.kind !== 'none' || ledger.switchingWorkspace) return;
    return keymap.bind(
      {
        home: () => ledger.moveSelection(first() - selectedIndex()),
        end: () => ledger.moveSelection(afterLast() - 1 - selectedIndex()),
      },
      { when: 'notEditing' },
    );
  });
  let firstVisible = first(),
    lastVisible = first();
  effect(() => {
    void ledger.selectionNavSeq;
    void ledger.archiveMonthOpenSeq;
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
      <View class="min-w-0 flex-1 overflow-hidden rounded-[14px] border border-line bg-paper">
        <List
          ref={(node: ListRef) => {
            list = node;
            position.ref(node);
          }}
          testID="register-list"
          onScroll={position.onScroll}
          class="flex-1"
          each={rows()}
          estimatedItemSize={props.account ? 62 : 112}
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
              <If when={item().firstOfDay && (!props.account || narrow()) && item().date}>
                <View class="flex-row items-center justify-between border-b border-line bg-subtle px-4 py-2">
                  <Text class="text-xs font-semibold tabular-nums text-muted">
                    {item().date} {formatIsoWeekday(item().date)}
                  </Text>
                  <Button
                    label=""
                    icon="plus"
                    tone="ghost"
                    small
                    accessibilityLabel={t('New Transaction') + ' ' + item().date}
                    disabled={ledger.isMutationsLocked}
                    onPress={() =>
                      ledger.openNewTransaction(item().date, ledger.filter.accountPrefix)
                    }
                  />
                </View>
              </If>
              <If
                when={item().row}
                else={
                  <View class="h-20 items-center justify-center">
                    <If
                      when={ledger.refreshError}
                      else={<Text class="text-sm text-muted">{t('Loading...')}</Text>}
                    >
                      <Button
                        label={t('Retry')}
                        small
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
                    <If when={narrow() && expanded() && selectedIndex() === item().index}>
                      <View class="border-b border-line p-4">
                        <EntryDetail
                          inline
                          row={row()}
                          account={props.account}
                          showAuto={props.showAuto}
                        />
                      </View>
                    </If>
                  </>
                )}
              </If>
            </View>
          )}
        </List>
      </View>
      <If when={!narrow()}>
        <View
          class="overflow-hidden rounded-[14px] border border-line bg-paper"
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
              {(row) => (
                <EntryDetail row={row()} account={props.account} showAuto={props.showAuto} />
              )}
            </If>
          </Scroll>
        </View>
      </If>
    </View>
  );
}

export function Register(props: { account?: StatementAccount }) {
  const showAuto = signal(false);
  const books = () => ledger.isBookshelfActive;
  const count = () =>
    books() ? (ledger.archiveIndex?.totalCount ?? 0) : ledger.registerTotalCount;
  const sorting = () => (
    <Button
      label={t(ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest')}
      icon={ledger.sortDirection === 'desc' ? 'arrow-down' : 'arrow-up'}
      small
      testID="register-sort"
      accessibilityLabel={t('Toggle chronological sort order')}
      onPress={() => void ledger.toggleSortDirection()}
    />
  );
  return (
    <View
      class="min-h-0 flex-1 gap-3"
      testID="transaction-register"
      style={{
        paddingHorizontal: props.account ? 0 : compact() ? 14 : 24,
        paddingVertical: props.account ? 0 : 18,
      }}
    >
      <If when={!props.account}>
        <Heading title={t('Transactions')} subtitle={entryCount(count())}>
          <If when={ledger.filter.accountPrefix}>
            {(prefix) => (
              <Button
                label={t('Statement view')}
                small
                onPress={() => void ledger.openAccountView(prefix())}
              />
            )}
          </If>
          <Button
            label={compact() ? '' : t('Check balance')}
            accessibilityLabel={t('End-of-Day Balance Assertion')}
            icon="scale"
            testID="new-assertion"
            small
            disabled={ledger.isMutationsLocked || ledger.busy}
            onPress={() => ledger.openNewBalanceAssertion()}
          />
          <Button
            label={t('Books')}
            icon="book-open"
            tone={books() ? 'selected' : 'default'}
            small
            testID="view-books"
            onPress={() => void ledger.setRegisterViewPref('books')}
          />
          <Button
            label={t('Days')}
            icon="list"
            tone={books() ? 'default' : 'selected'}
            small
            testID="view-days"
            onPress={() => void ledger.setRegisterViewPref('days')}
          />
          {sorting()}
        </Heading>
      </If>
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={props.account}>{sorting()}</If>
        <If when={books() && ledger.archiveYearsForPager.length > 0}>
          <ArchiveBar />
        </If>
        <Text
          class="text-xs font-medium tabular-nums text-muted"
          classList={{ grow: !books() || compact() }}
        >
          {books() && ledger.openArchiveMonth
            ? ledger.openArchiveMonth + '   ·   ' + entryCount(total())
            : props.account
              ? entryCount(count())
              : ledger.isArchiveAutoFlattened
                ? t('Auto-expanded')
                : ''}
        </Text>
        <Button
          label={t('Auto trading')}
          icon={showAuto() ? 'check' : 'arrow-left-right'}
          small
          tone={showAuto() ? 'selected' : 'ghost'}
          testID="show-trading"
          onPress={() => showAuto.update((v) => !v)}
        />
        <If when={!books() && ledger.registerTotalPages > 1}>
          <Pager />
        </If>
      </View>
      <If when={books() && ledger.archiveMonthError}>
        {(message) => (
          <View class="items-center gap-2">
            <Text class="text-sm text-negative">{message()}</Text>
            <Button label={t('Retry')} onPress={() => void ledger.reloadOpenArchiveMonth()} />
          </View>
        )}
      </If>
      <If when={ledger.loading || (books() && ledger.archiveMonthLoading)}>
        <Empty text={t('Loading...')} />
      </If>
      <If
        when={
          !ledger.loading && !(books() && (ledger.archiveMonthLoading || ledger.archiveMonthError))
        }
      >
        <If when={count() === 0}>
          <View class="items-center">
            <Empty text={t('No matching register entries')} />
            <If when={ledger.hasActiveFilter}>
              <Button label={t('Clear all filters')} onPress={() => void ledger.resetFilter()} />
            </If>
          </View>
        </If>
        <If when={books() && !ledger.openArchiveMonth && count() > 0}>
          <ArchiveOverview />
        </If>
        <If when={total() > 0}>
          <RowList account={props.account} showAuto={showAuto()} />
        </If>
      </If>
    </View>
  );
}
