import { cleanup, computed, effect, signal, Text, View, type InputRef } from 'nsh';
import { Input } from 'nsh/base';
import { formatPostingLinkLabel } from '../../src/lib/ledger/links';
import { ledger, t } from '../store';
import { Button, compact, colors, contentWidth, Icon } from '../ui';
import { Choice, DayInput, Suggest } from '../controls';

let focus: (() => void) | undefined;
export function focusSearch() {
  focus?.();
}

const barPadding = 11;
const dateWidth = 265;
const gap = 5;
const singleLine = () => contentWidth() > 1150;
const barWidth = () => contentWidth() - 2 * barPadding;

function RegisterSearch() {
  let input: InputRef | undefined;
  let committed = ledger.filter.search ?? '';
  let reset = ledger.filterResetSeq;
  const text = signal(committed);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function commit(value: string) {
    cancel();
    text.set(value);
    const trimmed = value.trim();
    if (trimmed !== committed) {
      committed = trimmed;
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
    const value = ledger.filter.search ?? '';
    if (value !== committed || reset !== ledger.filterResetSeq) {
      reset = ledger.filterResetSeq;
      cancel();
      committed = value;
      text.set(value);
    }
  });

  return (
    <View
      class="h-[26px] min-w-0 flex-row items-center gap-1 rounded-[2px] border border-line bg-slip px-[5px] focus-within:border-accent"
      classList={{ 'w-full': compact(), 'flex-1 min-w-[116px]': singleLine() }}
      style={{ width: !compact() && !singleLine() ? barWidth() - dateWidth - gap : undefined }}
    >
      <Icon name="search" color={colors().muted} size={12} />
      <Input
        ref={(node: InputRef) => {
          input = node;
        }}
        testID="global-filter-search"
        class="min-w-0 flex-1 text-sm text-ink placeholder:text-muted"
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

const filterBox =
  'h-[26px] flex-row items-center rounded-[2px] border border-line bg-slip px-1 focus-within:border-accent';
const filterInput = 'flex-1 min-w-0 text-[14px] text-secondary placeholder:text-secondary truncate';
const dateBox = 'flex-row items-center';
const dateInput = 'min-w-0 flex-1 text-[13px] text-ink placeholder:text-muted';

export function FilterBar() {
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
        <RegisterSearch />
        <View
          class="h-[26px] flex-row items-center px-[4px] rounded-[2px] border border-line bg-slip focus-within:border-accent"
          style={{ width: compact() ? barWidth() : dateWidth }}
        >
          <DayInput
            filter
            boxClass={dateBox}
            inputClass={dateInput}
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
            boxClass={dateBox}
            inputClass={dateInput}
            accessibilityLabel={t('Date to')}
            testID="filter-to"
            value={ledger.filter.dateTo ?? ''}
            max={ledger.registerCutoff}
            placeholder={ledger.registerCutoff ?? 'YYYY-MM-DD'}
            onChange={(v) => void ledger.setFilter({ dateTo: v || null })}
          />
          <If when={ledger.filter.dateTo}>
            <Button
              small
              tone="ghost"
              label=""
              icon="x"
              accessibilityLabel={t('Clear {0}', t('Date to'))}
              onPress={() => void ledger.setFilter({ dateTo: null })}
            />
          </If>
        </View>
        <View style={{ width: cell(144, 128) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox}
            inputClass={filterInput}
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
            boxClass={filterBox}
            inputClass={filterInput}
            testID="filter-project"
            items={projects()}
            placeholder={t('All Projects')}
            accessibilityLabel={t('Filter by Project')}
            value={ledger.filter.project ?? ''}
            onChange={(v) => void ledger.setFilter({ project: v || null })}
          />
        </View>
        <View style={{ width: cell(112, 100) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox}
            inputClass={filterInput}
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
        </View>
        <View style={{ width: cell(124, 112) }}>
          <Suggest
            filter
            class="self-stretch"
            boxClass={filterBox}
            inputClass={filterInput}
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
            boxClass={filterBox}
            inputClass={filterInput}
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
            boxClass={filterBox}
            inputClass={filterInput}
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
        <If when={ledger.filter.tag}>
          <Choice
            class="w-32"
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
        <If when={ledger.filter.link}>
          <Button
            label={formatPostingLinkLabel(ledger.filter.link ?? '')}
            icon="x"
            tone="selected"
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
              small
              testID="active-txids-filter-chip"
              accessibilityLabel={t('Clear budget activity transaction slice')}
              onPress={() => void ledger.setFilter({ txIds: null })}
            />
          )}
        </If>
        <If when={ledger.hasActiveFilter}>
          <Button
            label={t('Clear all filters')}
            icon="x"
            small
            tone="ghost"
            testID="reset-filters"
            onPress={() => void ledger.resetFilter()}
          />
        </If>
      </View>
    </View>
  );
}
