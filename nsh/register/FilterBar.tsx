import { cleanup, computed, effect, linkedSignal, View, type InputRef } from 'nsh';
import { Row, Caption } from '../primitives';
import { Input } from 'nsh/base';
import { formatPostingLinkLabel } from '../../src/lib/ledger/links';
import type { Message } from '../i18n';
import { ledger, t } from '../store';
import { ToolButton, compact, contentWidth, Icon } from '../ui';
import { Choice, DayInput, Suggest } from '../controls';

let focus: (() => void) | undefined;
export function focusSearch() {
  focus?.();
}

const barPadding = 11;
const dateWidth = 274;
const gap = 5;
const singleLine = () => contentWidth() > 1150;
const barWidth = () => contentWidth() - 2 * barPadding;

function RegisterSearch(props: { visible: boolean }) {
  let input: InputRef | undefined;
  const committed = computed(() => ledger.filter.search ?? '');
  const text = linkedSignal(() => {
    void props.visible;
    void ledger.filterResetSeq;
    return committed();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function commit(value: string) {
    cancel();
    text.set(value);
    const trimmed = value.trim();
    if (trimmed !== committed()) {
      void ledger.setFilter({ search: trimmed || null });
    }
  }
  function activate() {
    input?.focus();
    input?.setSelection(0, text().length);
  }
  focus = activate;
  cleanup(() => {
    if (focus === activate) focus = undefined;
    cancel();
  });
  effect(() => {
    void committed();
    void props.visible;
    void ledger.filterResetSeq;
    return cancel;
  });

  return (
    <Row
      class="h-[26px] min-w-0 gap-1 rounded-[1.5px] border px-[5px] focus-within:border-accent"
      classList={{
        'border-line bg-slip': !committed(),
        'bg-accent-soft border-accent': !!committed(),
        'w-full': compact(),
        'flex-1 min-w-[116px]': singleLine(),
      }}
      style={{ width: !compact() && !singleLine() ? barWidth() - dateWidth - gap : undefined }}
    >
      <Icon name="search" tone="muted" size={12} />
      <Input
        ref={(node: InputRef) => {
          input = node;
        }}
        testID="global-filter-search"
        class="min-w-0 flex-1 text-[14px] placeholder:text-muted"
        classList={{ 'font-bold text-accent': !!committed(), 'text-ink': !committed() }}
        accessibilityLabel={t('Search memo, account, payee, tag, amount...')}
        placeholder={compact() ? t('Search') : t('Search memo, account, payee, tag, amount...')}
        value={text()}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        onSubmit={() => commit(text())}
        onChange={({ value }) => {
          cancel();
          text.set(value);
          if (value) timer = setTimeout(() => commit(value), 140);
          else commit('');
        }}
      />
      <ToolButton
        when={text()}
        icon="x"
        tone="ghost"
        accessibilityLabel={t('Clear search')}
        testID="clear-search"
        onPress={() => commit('')}
      />
    </Row>
  );
}

const filterBox = (active?: string | null) =>
  'h-[26px] flex-row items-center rounded-[1.5px] border px-1 focus-within:border-accent ' +
  (active ? 'border-accent bg-accent-soft' : 'border-line bg-slip');
const filterInput = (active?: string | null) =>
  'flex-1 min-w-0 text-[13px] placeholder:text-secondary truncate ' +
  (active ? 'text-accent font-bold' : 'text-secondary');
const dateInput = (active?: string | null) =>
  'min-w-0 flex-1 text-[13px] tabular-nums placeholder:text-muted ' +
  (active ? 'font-bold text-accent' : 'text-ink');

function filterSpec(
  catalog: keyof typeof ledger.filterCatalog,
  id: string,
  placeholder: Message,
  label: Message,
  prefix = '',
) {
  return { catalog, id, placeholder, label, prefix };
}
const filters = {
  accountPrefix: filterSpec('accounts', 'account', 'All Accounts', 'Filter by Account'),
  project: filterSpec('projects', 'project', 'All Projects', 'Filter by Project'),
  payee: filterSpec('payees', 'payee', 'All Payees', 'Filter by Payee', '@'),
  tag: filterSpec('tags', 'tag', 'All Tags', 'Filter by Tag', '#'),
};

function CatalogFilter(props: { field: keyof typeof filters }) {
  const config = () => filters[props.field];
  const value = () => ledger.filter[props.field] ?? '';
  const items = computed(() => {
    const { catalog, prefix } = config();
    return ledger.filterCatalog[catalog].map((item) => ({
      ...item,
      value: item.name,
      label: prefix + item.name,
    }));
  });
  function change(text: string) {
    const next = text || null;
    if (props.field === 'tag' && !next) void ledger.setFilter({ tag: null, tagScope: 'effective' });
    else void ledger.setFilter({ [props.field]: next });
  }
  return (
    <Suggest
      filter
      class={props.field === 'tag' ? 'flex-1' : 'self-stretch'}
      boxClass={filterBox(value())}
      inputClass={filterInput(value())}
      testID={'filter-' + config().id}
      items={items()}
      placeholder={t(config().placeholder)}
      accessibilityLabel={t(config().label)}
      value={value()}
      onChange={change}
    />
  );
}

const filterLabels = {
  tagScope: { effective: 'Tx ∪ Post', transaction: 'Tx only', posting: 'Post only' },
  status: { all: 'All Status', cleared: 'Cleared', pending: 'Pending' },
  kind: { all: 'All Kinds', standard: 'Standard', exchange: 'Exchange' },
} as const;

function FilterChoice(props: { field: keyof typeof filterLabels; label: string }) {
  const scope = () => props.field === 'tagScope';
  const active = () => (scope() ? ledger.filter.tag : ledger.filter[props.field]);
  const options = () =>
    Object.entries(filterLabels[props.field]).map(([value, label]) => ({ value, title: t(label) }));
  function change(value: string) {
    const key =
      Object.hasOwn(filterLabels[props.field], value) && value !== 'all'
        ? value
        : scope()
          ? 'effective'
          : null;
    void ledger.setFilter({ [props.field]: key });
  }
  return (
    <Choice
      class={scope() ? 'w-[102px]' : 'self-stretch'}
      boxClass={filterBox(active())}
      inputClass={filterInput(active())}
      accessibilityLabel={props.label}
      testID={scope() ? 'tag-scope' : 'filter-' + props.field}
      value={ledger.filter[props.field] ?? 'all'}
      items={options()}
      onChange={change}
    />
  );
}

function DateFilter(props: { field: 'dateFrom' | 'dateTo' }) {
  const from = () => props.field === 'dateFrom';
  const value = () => ledger.filter[props.field] ?? '';
  return (
    <DayInput
      filter
      boxClass="flex-row items-center"
      inputClass={dateInput(value())}
      accessibilityLabel={from() ? t('Date from') : t('Date to')}
      testID={from() ? 'filter-from' : 'filter-to'}
      value={value()}
      max={ledger.registerCutoff}
      placeholder={from() ? 'YYYY-MM-DD' : (ledger.registerCutoff ?? 'YYYY-MM-DD')}
      onChange={(v) => void ledger.setFilter({ [props.field]: v || null })}
    />
  );
}

export function FilterBar(props: { visible: boolean }) {
  const sliceSize = () => ledger.filter.txIds?.length ?? 0;
  const cell = (wide: number, narrow: number) => {
    if (singleLine()) return contentWidth() >= 1280 ? wide : narrow;
    const columns = barWidth() >= 800 ? 6 : barWidth() >= 420 ? 3 : 2;
    return Math.floor((barWidth() + gap) / columns) - gap;
  };
  return (
    <View
      testID="register-filter-bar"
      accessibilityLabel={t('Global filter bar')}
      class="border-b border-line bg-paper py-[5px]"
      style={{ paddingHorizontal: barPadding }}
    >
      <Row class="flex-wrap" style={{ gap }}>
        <RegisterSearch visible={props.visible} />
        <View
          class={filterBox(ledger.filter.dateFrom || ledger.filter.dateTo)}
          style={{ width: compact() ? barWidth() : dateWidth }}
        >
          <DateFilter field="dateFrom" />
          <Caption class="mx-1">→</Caption>
          <DateFilter field="dateTo" />
        </View>
        <View style={{ width: cell(144, 128) }}>
          <CatalogFilter field="accountPrefix" />
        </View>
        <View style={{ width: cell(144, 120) }}>
          <CatalogFilter field="project" />
        </View>
        <Row
          class="gap-[2px]"
          style={{
            width:
              cell(112, 100) +
              (ledger.filter.tag ? (singleLine() ? 104 : cell(112, 100) + gap) : 0),
          }}
        >
          <CatalogFilter field="tag" />
          <If when={ledger.filter.tag}>
            <FilterChoice field="tagScope" label={t('Tag filter scope')} />
          </If>
        </Row>
        <View style={{ width: cell(124, 112) }}>
          <CatalogFilter field="payee" />
        </View>
        <View style={{ width: cell(112, 104) }}>
          <FilterChoice field="status" label={t('Filter by Status')} />
        </View>
        <View style={{ width: cell(108, 100) }}>
          <FilterChoice field="kind" label={t('Filter by Kind')} />
        </View>
        <ToolButton
          when={ledger.filter.link}
          label={formatPostingLinkLabel(ledger.filter.link ?? '')}
          icon="x"
          tone="selected"
          class="border border-dashed border-accent rounded-[1.5px] bg-slip"
          accessibilityLabel={t('Clear link filter: ^{0}', ledger.filter.link)}
          testID="active-link-filter-chip"
          onPress={() => void ledger.filterByLink(ledger.filter.link ?? null)}
        />
        <ToolButton
          when={ledger.filter.txIds}
          label={t('Budget slice ({0} {1})', sliceSize(), t(sliceSize() === 1 ? 'tx' : 'txs'))}
          icon="x"
          tone="selected"
          class="border border-accent rounded-[1.5px] bg-accent-soft"
          testID="active-txids-filter-chip"
          accessibilityLabel={t('Clear budget activity transaction slice')}
          onPress={() => void ledger.setFilter({ txIds: null })}
        />
        <ToolButton
          when={ledger.hasActiveFilter}
          label={t('Clear').toUpperCase()}
          accessibilityLabel={t('Clear all filters')}
          tone="stamp"
          class="rounded-[1.5px]"
          testID="reset-filters"
          onPress={() => void ledger.resetFilter()}
        />
      </Row>
    </View>
  );
}
