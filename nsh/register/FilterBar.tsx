import { cleanup, computed, effect, linkedSignal, Text, View, type InputRef } from 'nsh';
import { Input } from 'nsh/base';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { ledger, t } from '../store';
import { Button, compact, colors, contentWidth, Icon } from '../ui';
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
    <View
      class="h-[26px] min-w-0 flex-row items-center gap-1 rounded-[1.5px] border px-[5px] focus-within:border-accent"
      classList={{
        'border-line bg-slip': !committed(),
        'bg-accent-soft border-accent': !!committed(),
        'w-full': compact(),
        'flex-1 min-w-[116px]': singleLine(),
      }}
      style={{ width: !compact() && !singleLine() ? barWidth() - dateWidth - gap : undefined }}
    >
      <Icon name="search" color={colors().muted} size={12} />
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
      <If when={text()}>
        <Button
          label=""
          icon="x"
          tone="ghost"
          small
          accessibilityLabel={t('Clear search')}
          testID="clear-search"
          onPress={() => commit('')}
        />
      </If>
    </View>
  );
}

function choices(
  list: readonly { name: string; usageCount: number; lastUsedDate?: string | null }[],
  prefix = '',
) {
  return list.map((item) => ({ ...item, value: item.name, label: prefix + item.name }));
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

export function FilterBar(props: { visible: boolean }) {
  const accounts = computed(() => choices(ledger.filterCatalog.accounts));
  const projects = computed(() => choices(ledger.filterCatalog.projects));
  const payees = computed(() => choices(ledger.filterCatalog.payees, '@'));
  const tags = computed(() => choices(ledger.filterCatalog.tags, '#'));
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
      <View class="flex-row flex-wrap items-center" style={{ gap }}>
        <RegisterSearch visible={props.visible} />
        <View
          class={filterBox(ledger.filter.dateFrom || ledger.filter.dateTo)}
          style={{ width: compact() ? barWidth() : dateWidth }}
        >
          <DayInput
            filter
            boxClass="flex-row items-center"
            inputClass={dateInput(ledger.filter.dateFrom)}
            accessibilityLabel={t('Date from')}
            testID="filter-from"
            value={ledger.filter.dateFrom ?? ''}
            max={ledger.registerCutoff}
            placeholder="YYYY-MM-DD"
            onChange={(v) => void ledger.setFilter({ dateFrom: v || null })}
          />
          <Text class="text-muted text-xs mx-1">→</Text>
          <DayInput
            filter
            boxClass="flex-row items-center"
            inputClass={dateInput(ledger.filter.dateTo)}
            accessibilityLabel={t('Date to')}
            testID="filter-to"
            value={ledger.filter.dateTo ?? ''}
            max={ledger.registerCutoff}
            placeholder={ledger.registerCutoff ?? 'YYYY-MM-DD'}
            onChange={(v) => void ledger.setFilter({ dateTo: v || null })}
          />
        </View>
        <View style={{ width: cell(144, 128) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox(ledger.filter.accountPrefix)}
            inputClass={filterInput(ledger.filter.accountPrefix)}
            testID="filter-account"
            items={accounts()}
            placeholder={t('All Accounts')}
            accessibilityLabel={t('Filter by Account')}
            value={ledger.filter.accountPrefix ?? ''}
            onChange={(v) => void ledger.setFilter({ accountPrefix: v || null })}
          />
        </View>
        <View style={{ width: cell(144, 120) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox(ledger.filter.project)}
            inputClass={filterInput(ledger.filter.project)}
            testID="filter-project"
            items={projects()}
            placeholder={t('All Projects')}
            accessibilityLabel={t('Filter by Project')}
            value={ledger.filter.project ?? ''}
            onChange={(v) => void ledger.setFilter({ project: v || null })}
          />
        </View>
        <View
          class="flex-row items-center gap-[2px]"
          style={{
            width:
              cell(112, 100) +
              (ledger.filter.tag ? (singleLine() ? 104 : cell(112, 100) + gap) : 0),
          }}
        >
          <Suggest
            filter
            class="flex-1"
            boxClass={filterBox(ledger.filter.tag)}
            inputClass={filterInput(ledger.filter.tag)}
            testID="filter-tag"
            items={tags()}
            placeholder={t('All Tags')}
            accessibilityLabel={t('Filter by Tag')}
            value={ledger.filter.tag ?? ''}
            onChange={(v) =>
              void ledger.setFilter({
                tag: v || null,
                tagScope: v ? ledger.filter.tagScope : 'effective',
              })
            }
          />
          <If when={ledger.filter.tag}>
            <Choice
              class="w-[102px]"
              boxClass={filterBox(ledger.filter.tag)}
              inputClass={filterInput(ledger.filter.tag)}
              accessibilityLabel={t('Tag filter scope')}
              testID="tag-scope"
              value={ledger.filter.tagScope}
              items={[
                { value: 'effective', title: t('Tx ∪ Post') },
                { value: 'transaction', title: t('Tx only') },
                { value: 'posting', title: t('Post only') },
              ]}
              onChange={(v) =>
                void ledger.setFilter({
                  tagScope: v === 'posting' || v === 'transaction' ? v : 'effective',
                })
              }
            />
          </If>
        </View>
        <View style={{ width: cell(124, 112) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox(ledger.filter.payee)}
            inputClass={filterInput(ledger.filter.payee)}
            testID="filter-payee"
            items={payees()}
            placeholder={t('All Payees')}
            accessibilityLabel={t('Filter by Payee')}
            value={ledger.filter.payee ?? ''}
            onChange={(v) => void ledger.setFilter({ payee: v || null })}
          />
        </View>
        <View style={{ width: cell(112, 104) }}>
          <Choice
            class="self-stretch"
            boxClass={filterBox(ledger.filter.status)}
            inputClass={filterInput(ledger.filter.status)}
            accessibilityLabel={t('Filter by Status')}
            testID="filter-status"
            value={ledger.filter.status ?? 'all'}
            items={[
              { value: 'all', title: t('All Status') },
              { value: 'cleared', title: t('Cleared') },
              { value: 'pending', title: t('Pending') },
            ]}
            onChange={(v) =>
              void ledger.setFilter({ status: v === 'pending' || v === 'cleared' ? v : null })
            }
          />
        </View>
        <View style={{ width: cell(108, 100) }}>
          <Choice
            class="self-stretch"
            boxClass={filterBox(ledger.filter.kind)}
            inputClass={filterInput(ledger.filter.kind)}
            accessibilityLabel={t('Filter by Kind')}
            testID="filter-kind"
            value={ledger.filter.kind ?? 'all'}
            items={[
              { value: 'all', title: t('All Kinds') },
              { value: 'standard', title: t('Standard') },
              { value: 'exchange', title: t('Exchange') },
            ]}
            onChange={(v) =>
              void ledger.setFilter({ kind: v === 'standard' || v === 'exchange' ? v : null })
            }
          />
        </View>
        <If when={ledger.filter.link}>
          <Button
            label={formatPostingLinkLabel(ledger.filter.link ?? '')}
            icon="x"
            tone="selected"
            class="border border-dashed border-accent rounded-[1.5px] bg-slip"
            small
            accessibilityLabel={t('Clear link filter: ^{0}', ledger.filter.link)}
            testID="active-link-filter-chip"
            onPress={() => void ledger.filterByLink(ledger.filter.link ?? null)}
          />
        </If>
        <If when={ledger.filter.txIds}>
          {(ids) => (
            <Button
              label={t(
                'Budget slice ({0} {1})',
                ids().length,
                t(ids().length === 1 ? 'tx' : 'txs'),
              )}
              icon="x"
              tone="selected"
              class="border border-accent rounded-[1.5px] bg-accent-soft"
              small
              testID="active-txids-filter-chip"
              accessibilityLabel={t('Clear budget activity transaction slice')}
              onPress={() => void ledger.setFilter({ txIds: null })}
            />
          )}
        </If>
        <If when={ledger.hasActiveFilter}>
          <Button
            label={t('Clear').toUpperCase()}
            accessibilityLabel={t('Clear all filters')}
            small
            tone="stamp"
            class="rounded-[1.5px]"
            testID="reset-filters"
            onPress={() => void ledger.resetFilter()}
          />
        </If>
      </View>
    </View>
  );
}
