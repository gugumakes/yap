import { trackScroll, writePreference } from '../runtime';
import {
  computed,
  effect,
  keymap,
  List,
  Scroll,
  signal,
  Storage,
  Text,
  untracked,
  View,
  type ListRef,
  type ScrollRef,
  type ReadonlyListSource,
} from 'nsh';
import type { RegisterRowDto } from '../../src/api/types';
import { formatIsoWeekday } from '../../src/lib/date';
import { getRowDate } from '../../src/lib/ledger/account';
import { ledger, t } from '../store';
import { Button, colors, compact, contentWidth, Empty, Icon } from '../ui';
import { blocked } from '../controls';
import { EntryDetail, EntryRow, type StatementAccount } from './Entry';

import { Button as Pressable } from 'nsh/base';
import { readPreference } from '../../src/lib/preferences';
import type { DayColumnDensity } from '../../src/features/register/registerLayout';
import { Shelf } from './Shelf';
import { afterLast, ensureRows, first, selectedIndex } from './shelfLayout';

interface IndexedRow {
  index: number;
  row?: RegisterRowDto;
  date: string;
  firstOfDay: boolean;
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
              <If when={item().firstOfDay && narrow() && item().date}>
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

const densityKey = 'ledger-register-col-density';
const densities = ['compact', 'standard', 'wide'] as const;
function savedDensity(value: string | null): DayColumnDensity {
  return value === 'compact' || value === 'wide' ? value : 'standard';
}

function SwitchButton(props: {
  testID: string;
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      class="h-[22px] justify-center focus-visible:ring-2 focus-visible:ring-accent"
      style={{ paddingHorizontal: compact() ? 4 : 6 }}
      classList={{ 'bg-ink': props.selected, 'bg-slip hover:bg-hover': !props.selected }}
      testID={props.testID}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onPress()}
    >
      <Text
        style={{ fontSize: compact() ? 12 : 13 }}
        classList={{ 'font-bold text-slip': props.selected, 'text-secondary': !props.selected }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function TradingToggle(props: { account: boolean; showAuto: boolean; toggleAuto: () => void }) {
  const trading = () => [t('Show auto'), 'Equity:Trading:*', t('legs')].join(' ');
  return (
    <Pressable
      testID="show-trading"
      role="checkbox"
      accessibilityState={{ checked: props.showAuto }}
      accessibilityLabel={trading()}
      class="h-[22px] flex-row items-center gap-1 hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent"
      onPress={() => props.toggleAuto()}
    >
      <View
        class="size-[11px] rounded-[1px] border border-strong items-center justify-center"
        classList={{ 'bg-accent': props.showAuto, 'bg-slip': !props.showAuto }}
      >
        <If when={props.showAuto}>
          <Icon name="check" size={10} color={colors().slip} />
        </If>
      </View>
      <Text class="text-[13px] text-muted">
        {compact() || props.account ? t('Auto trading') : trading()}
      </Text>
    </Pressable>
  );
}

function RegisterInfo(props: {
  account: boolean;
  showAuto: boolean;
  toggleAuto: () => void;
  density: DayColumnDensity;
  setDensity: (value: DayColumnDensity) => void;
}) {
  const books = () => ledger.isBookshelfActive;
  const count = () =>
    books() ? (ledger.archiveIndex?.totalCount ?? 0) : ledger.registerTotalCount;
  const months = () => ledger.activeArchiveYearMonths.length;

  return (
    <View
      class="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1"
      classList={{ 'px-3 py-[5px] bg-paper border-b border-line': !props.account }}
    >
      <View class="max-w-full flex-row items-center flex-wrap gap-x-2 gap-y-1">
        <Text class="text-[13px] font-bold text-ink">
          {count() === 1 ? t('1 entry') : t('{0} entries', count())}
        </Text>
        <If when={books() && months() > 0 && contentWidth() >= 420}>
          <Text class="text-[12px] uppercase text-muted">
            {'· ' + months() + ' ' + t(months() === 1 ? 'book' : 'books')}
          </Text>
        </If>
        <If when={!props.account && ledger.filter.accountPrefix}>
          <Button
            small
            label={t('Statement view')}
            onPress={() => void ledger.openAccountView(ledger.filter.accountPrefix!)}
          />
        </If>
        <If when={books() && ledger.archiveYearsForPager.length}>
          <View
            testID="archive-year"
            class="max-w-full flex-row flex-wrap items-center rounded-[1.5px] border border-line bg-subtle"
            accessibilityLabel={t('Archive year')}
          >
            <Text class="px-[5px] text-[12px] uppercase font-bold text-muted">{t('Year')}</Text>
            <Each of={ledger.archiveYearsForPager}>
              {(year) => (
                <SwitchButton
                  label={String(year())}
                  testID={'archive-year-' + year()}
                  selected={year() === ledger.activeArchiveYear}
                  onPress={() => ledger.setArchiveYear(year())}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={!books() && ledger.registerTotalPages > 1}>
          <Pager />
        </If>
        <If when={!props.account && ledger.isArchiveAutoFlattened}>
          <Pressable
            testID="auto-flatten-pill"
            class="h-[23px] justify-center rounded-[1.5px] border border-accent bg-selected px-2"
            style={{ borderStyle: 'dashed' }}
            onPress={() => void ledger.overrideAutoFlattenToBooks()}
          >
            <Text class="text-[12px] font-bold text-accent">
              {t('Auto-expanded') + ' · ' + t('View books')}
            </Text>
          </Pressable>
        </If>
        <If when={compact() && !props.account}>
          <TradingToggle account={false} showAuto={props.showAuto} toggleAuto={props.toggleAuto} />
        </If>
        <If when={!props.account && contentWidth() > 1200}>
          <Each of={Object.entries(ledger.ownerEmojis)} key={(owner) => owner[0]}>
            {(owner) => (
              <Text class="text-[13px] text-secondary">{owner()[1] + ' ' + owner()[0]}</Text>
            )}
          </Each>
        </If>
      </View>
      <View
        class="max-w-full flex-row flex-wrap items-center gap-y-1"
        style={{ columnGap: compact() ? 5 : 8 }}
      >
        <If when={!props.account}>
          <View
            class="flex-row items-center rounded-[1.5px] border border-line"
            accessibilityLabel={t('Register view mode')}
          >
            <SwitchButton
              label={t('Books')}
              testID="view-books"
              selected={books()}
              onPress={() => void ledger.setRegisterViewPref('books')}
            />
            <SwitchButton
              label={t('Days')}
              testID="view-days"
              selected={!books()}
              onPress={() => void ledger.setRegisterViewPref('days')}
            />
          </View>
        </If>
        <Pressable
          class="h-[24px] flex-row items-center gap-1 rounded-[1.5px] border border-line bg-slip px-[6px] hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
          testID="register-sort"
          accessibilityLabel={t('Toggle chronological sort order')}
          onPress={() => void ledger.toggleSortDirection()}
        >
          <Icon
            name={ledger.sortDirection === 'desc' ? 'arrow-down' : 'arrow-up'}
            size={12}
            color={colors().secondary}
          />
          <Text class="text-[13px] font-bold text-secondary">
            {t(ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest')}
          </Text>
        </Pressable>
        <If when={!props.account}>
          <View
            class="flex-row items-center rounded-[1.5px] border border-line bg-subtle"
            accessibilityLabel={t('Day column width')}
          >
            <If when={!compact()}>
              <Text class="px-[5px] text-[12px] uppercase font-bold text-muted">{t('Folio')}</Text>
            </If>
            <Each of={densities}>
              {(density) => (
                <SwitchButton
                  label={t(
                    density() === 'compact'
                      ? 'Compact'
                      : density() === 'wide'
                        ? 'Wide'
                        : 'Standard',
                  )}
                  testID={'folio-' + density()}
                  selected={props.density === density()}
                  onPress={() => props.setDensity(density())}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={!compact() || props.account}>
          <TradingToggle
            account={props.account}
            showAuto={props.showAuto}
            toggleAuto={props.toggleAuto}
          />
        </If>
      </View>
    </View>
  );
}

export function Register(props: { account?: StatementAccount }) {
  const showAuto = signal(false);
  const initial = readPreference(densityKey);
  const density = signal<DayColumnDensity>(savedDensity(initial));
  let changed = false;
  if (!props.account && !initial)
    void Storage.getItem(densityKey)
      .then((value) => {
        if (!changed) density.set(savedDensity(value));
      })
      .catch(() => {});
  function setDensity(value: DayColumnDensity) {
    changed = true;
    density.set(value);
    writePreference(densityKey, value);
  }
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

  return (
    <View
      class="min-h-0 flex-1"
      classList={{ 'gap-2': !!props.account, 'bg-canvas': !props.account }}
      testID="transaction-register"
    >
      <RegisterInfo
        account={!!props.account}
        showAuto={showAuto()}
        toggleAuto={() => showAuto.update((v) => !v)}
        density={density()}
        setDensity={setDensity}
      />
      <If when={props.account} else={<Shelf density={density()} showAuto={showAuto()} />}>
        {(account) => (
          <>
            <If when={ledger.loading}>
              <Empty text={t('Loading...')} />
            </If>
            <If when={!ledger.loading && ledger.registerTotalCount === 0}>
              <View class="items-center">
                <Empty text={t('No matching register entries')} />
                <If when={ledger.hasActiveFilter}>
                  <Button
                    label={t('Clear all filters')}
                    onPress={() => void ledger.resetFilter()}
                  />
                </If>
              </View>
            </If>
            <If when={!ledger.loading && ledger.registerTotalCount > 0}>
              <RowList account={account()} showAuto={showAuto()} />
            </If>
          </>
        )}
      </If>
    </View>
  );
}
