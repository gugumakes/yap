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
  type JSX,
  type ListRef,
  type ReadonlyListSource,
} from 'nsh';
import { Block, Row, Caption, FinePrint, Meta, Note, Secondary } from '../primitives';
import type { RegisterRowDto } from '../api/types';
import { choices, ledger, resetOn, t } from '../store';
import { Choices, Button, ToolButton, compact, contentWidth, Empty, Icon } from '../ui';
import { bindKeys } from '../controls';
import type { StatementAccount } from './Entry';
import { isFlowAccount } from '../reports/accountAnalysis';
import { StatementHeader, StatementRow } from './StatementRow';

import { Checkbox } from 'nsh/base';
import { readPreference, writePreference, DENSITY_KEY } from '../lib/preferences';
import type { DayColumnDensity } from './registerLayout';
import { Shelf } from './Shelf';
import { afterLast, ensureRows, first, selectedIndex } from './shelfLayout';

interface IndexedRow {
  index: number;
  row?: RegisterRowDto;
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
  const expanded = resetOn(() => props.account.prefix, new Set<number>());
  function toggle(id: number) {
    const next = new Set(expanded());
    if (!next.delete(id)) next.add(id);
    expanded.set(next);
  }
  const rows = computed<ReadonlyListSource<IndexedRow>>(() => {
    const start = first();
    const items = ledger.registerRows;
    return {
      length: Math.max(0, afterLast() - start),
      at(local: number) {
        const index = start + local;
        return { index, row: items.get(index) };
      },
    };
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
    <Scroll horizontal testID="statement-table" class="flex-1 min-h-0" contentClass="grow">
      <View
        class="grow min-w-[864px] bg-paper"
        role="grid"
        accessibilityLabel={t('Account Statement')}
      >
        <StatementHeader account={props.account} />
        <List
          ref={(node: ListRef) => {
            list = node;
            position.ref(node);
          }}
          testID="register-list"
          onScroll={position.onScroll}
          class="flex-1"
          each={rows()}
          estimatedItemSize={44}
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
                  <StatementRow
                    row={row()}
                    index={item().index}
                    account={props.account}
                    showAuto={props.showAuto}
                    selected={selectedIndex() === item().index}
                    expanded={!!row().transaction && expanded().has(row().transaction!.id)}
                    toggle={toggle}
                  />
                )}
              </If>
            </View>
          )}
        </List>
      </View>
    </Scroll>
  );
}

function savedDensity(value: string | null): DayColumnDensity {
  return value === 'compact' || value === 'wide' ? value : 'standard';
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
    <Checkbox
      testID="show-trading"
      checked={props.showAuto()}
      accessibilityLabel={trading()}
      onChange={({ checked }) => props.showAuto.set(checked)}
      class="h-[22px] flex-row items-center gap-1 hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent"
      indicatorClass="size-[11px] rounded-[1px] border border-strong items-center justify-center bg-slip checked:bg-accent"
      indicator={
        <If when={props.showAuto()}>
          <Icon name="check" size={10} tone="slip" />
        </If>
      }
    >
      <Meta>{label()}</Meta>
    </Checkbox>
  );
}

function SortButton() {
  return (
    <ToolButton
      testID="register-sort"
      accessibilityLabel={t('Toggle chronological sort order')}
      icon={ledger.sortDirection === 'desc' ? 'arrow-down' : 'arrow-up'}
      label={!narrowFooter() ? t(ledger.sortDirection === 'desc' ? 'Newest' : 'Oldest') : ''}
      onPress={() => void ledger.toggleSortDirection()}
    />
  );
}

function RegisterInfo(props: { showAuto: Signal<boolean>; density: Signal<DayColumnDensity> }) {
  function setDensity(value: DayColumnDensity) {
    props.density.set(value);
    writePreference(DENSITY_KEY, value);
  }
  const books = () => ledger.isBookshelfActive;
  const count = () =>
    books() ? (ledger.archiveIndex?.totalCount ?? 0) : ledger.registerTotalCount;
  const months = () => ledger.activeArchiveYearMonths().length;
  const group = () => (compact() ? 'gap-x-[5px]' : 'gap-x-2');

  return (
    <Row class={contentWidth() < 375 ? 'flex-col gap-1' : 'justify-between ' + group()}>
      <Row class={group()}>
        <Text class="text-[13px] font-bold text-ink">
          {count() === 1 ? t('1 entry') : t('{0} entries', count())}
        </Text>
        <FinePrint when={books() && months() > 0 && !compact()} class="uppercase">
          {'· ' + months() + ' ' + t(months() === 1 ? 'book' : 'books')}
        </FinePrint>
        <ToolButton
          when={ledger.filter.accountPrefix}
          label={t('Statement view')}
          onPress={() => void ledger.openAccountView(ledger.filter.accountPrefix!)}
        />
        <If when={books() && ledger.archiveYearsForPager().length}>
          <Pager years={ledger.archiveYearsForPager()} />
        </If>
        <If when={!books() && ledger.registerTotalPages > 1}>
          <Pager />
        </If>
        <ToolButton
          when={ledger.isArchiveAutoFlattened}
          testID="auto-flatten-pill"
          tone="selected"
          class="border-dashed"
          label={t('Auto-expanded') + ' · ' + t('View books')}
          onPress={() => void ledger.setRegisterViewPref('books')}
        />
        <If when={contentWidth() > 1200}>
          <Each of={Object.entries(ledger.ownerEmojis)} key={(owner) => owner[0]}>
            {(owner) => <Secondary>{owner()[1] + ' ' + owner()[0]}</Secondary>}
          </Each>
        </If>
      </Row>
      <Row class={group()}>
        <Choices
          size="footer"
          label={t('Register view mode')}
          id="view"
          options={choices({ books: 'Books', days: 'Days' })}
          value={books() ? 'books' : 'days'}
          onChange={(mode) => void ledger.setRegisterViewPref(mode)}
        />
        <SortButton />
        <Row class="rounded-[1.5px] bg-subtle">
          <FinePrint when={!compact()} class="px-[5px] uppercase font-bold">
            {t('Folio')}
          </FinePrint>
          <Choices
            size="footer"
            label={t('Day column width')}
            id="folio"
            options={choices({ compact: 'Compact', standard: 'Standard', wide: 'Wide' })}
            shortLabels={narrowFooter() ? { compact: 'S', standard: 'M', wide: 'L' } : undefined}
            value={props.density()}
            onChange={setDensity}
          />
        </Row>
        <TradingToggle account={false} showAuto={props.showAuto} />
      </Row>
    </Row>
  );
}

function bindRegisterKeys() {
  bindKeys({ when: 'notEditing' }, () => {
    if (ledger.activeModal.kind !== 'none' || ledger.switchingWorkspace) return;
    return {
      home: () => ledger.moveSelection(first() - selectedIndex()),
      end: () => ledger.moveSelection(afterLast() - 1 - selectedIndex()),
    };
  });
}

export function Register() {
  bindRegisterKeys();
  const showAuto = signal(false);
  const initial = readPreference(DENSITY_KEY);
  const density = signal<DayColumnDensity>(savedDensity(initial));

  return (
    <View class="min-h-0 flex-1" testID="transaction-register">
      <Shelf density={density()} showAuto={showAuto()} />
      <Scroll
        horizontal
        scrollbar={false}
        testID="register-footer"
        class="shrink-0 border-t border-line bg-paper"
        style={{ height: contentWidth() < 375 ? 60 : 35 }}
        contentClass={compact() ? 'grow px-1.5 justify-center' : 'grow px-3 justify-center'}
      >
        <RegisterInfo showAuto={showAuto} density={density} />
      </Scroll>
    </View>
  );
}

export function StatementRegister(props: {
  account: StatementAccount;
  exact: boolean;
  lifetime: Signal<boolean>;
  children: JSX.Element;
}) {
  bindRegisterKeys();
  const showAuto = signal(false);
  const flow = () => isFlowAccount(props.account.rootType);
  const count = () => ledger.registerTotalCount;
  const hint = () => {
    if (!props.exact) return t('Filtered activity cumulative (from 0)');
    if (!flow()) return t('Exact running balance · Click split/M:N rows to inspect full journal');
    return props.lifetime()
      ? t('All-time cumulative · Exact native')
      : t('Period cumulative from 0 · Click M:N or split rows to inspect pool');
  };
  return (
    <View class="min-h-0 flex-1" testID="transaction-register">
      <Row testID="statement-toolbar" class="flex-wrap px-4 py-1.5 gap-2">
        <Text class="text-[13px] font-bold text-ink">
          {count() === 1 ? t('1 entry') : t('{0} entries', count())}
        </Text>
        <View class="flex-1 min-w-0">
          <Caption when={contentWidth() > 900} class="truncate">
            {hint()}
          </Caption>
        </View>
        <If when={flow() && props.exact}>
          <Choices
            size="footer"
            id="statement-cumulative"
            label={t('Running balance')}
            value={props.lifetime() ? 'all' : 'period'}
            options={choices({ period: 'Period Cumul', all: 'All-Time' })}
            onChange={(key) => props.lifetime.set(key === 'all')}
          />
        </If>
        <SortButton />
        <TradingToggle account showAuto={showAuto} />
        <Choices
          size="footer"
          id="statement"
          label={t('Account view mode')}
          options={choices({ statement: 'Statement', days: 'Day Cards' })}
          value="statement"
          onChange={(key) => {
            if (key === 'days')
              void ledger.drillToTransactions({ accountPrefix: props.account.prefix });
          }}
        />
      </Row>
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
        <RowList account={props.account} showAuto={showAuto()} />
      </If>

      <Row
        when={!ledger.loading && count() > 0}
        testID="statement-footer"
        class="h-8 border-t border-line bg-subtle/50 px-4 gap-2"
      >
        <Scroll horizontal scrollbar={false} class="flex-1 min-w-0 h-7">
          <Row class="gap-2">{props.children}</Row>
        </Scroll>
        <If
          when={ledger.registerTotalPages > 1}
          else={<FinePrint when={!compact()}>{t('Exact BigInt · Zero Rounding')}</FinePrint>}
        >
          <Pager />
        </If>
      </Row>
    </View>
  );
}
