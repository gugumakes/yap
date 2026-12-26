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

export function RegisterSearch(props: { class?: string }) {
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
      class={`h-9 min-w-0 flex-row items-center gap-2 rounded-lg border border-line bg-canvas px-3 focus-within:border-accent ${props.class ?? 'flex-1'}`}
    >
      <Icon name="search" color={colors().muted} size={16} />
      <Input
        ref={(node: InputRef) => {
          input = node;
        }}
        testID="global-filter-search"
        class="min-w-0 flex-1 text-sm text-ink placeholder:text-muted"
        accessibilityLabel={t('Search memo, account, payee, tag, amount...')}
        placeholder={compact() ? t('Search') : t('Search transactions')}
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
      <If when={text()} else={<Text class="text-xs text-muted">/</Text>}>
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

export function FilterBar(props: { includeSearch?: boolean }) {
  const accounts = computed(() => choices(ledger.filterCatalog.accounts));
  const projects = computed(() => choices(ledger.filterCatalog.projects));
  const payees = computed(() => choices(ledger.filterCatalog.payees, '@'));
  const tags = computed(() => choices(ledger.filterCatalog.tags, '#'));
  const width = () => contentWidth() - (compact() ? 28 : 48);
  const columns = () => (width() < 424 ? 2 : width() < 570 ? 3 : width() < 1096 ? 4 : 8);
  const cell = () => Math.floor((width() + 8) / columns()) - 8;
  return (
    <View
      testID="register-filter-bar"
      accessibilityLabel={t('Global filter bar')}
      class="gap-2 border-b border-line bg-paper pb-3 pt-1"
      style={{ paddingHorizontal: compact() ? 14 : 24 }}
    >
      <If when={props.includeSearch}>
        <RegisterSearch class="self-stretch" />
      </If>
      <View class="flex-row flex-wrap items-center gap-2">
        <View style={{ width: cell() }}>
          <DayInput
            filter
            class="self-stretch"
            accessibilityLabel={t('Date from')}
            testID="filter-from"
            value={ledger.filter.dateFrom ?? ''}
            max={ledger.registerCutoff}
            placeholder={t('Date from')}
            onChange={(v) => void ledger.setFilter({ dateFrom: v || null })}
          />
        </View>
        <View style={{ width: cell() }}>
          <DayInput
            filter
            class="self-stretch"
            accessibilityLabel={t('Date to')}
            testID="filter-to"
            value={ledger.filter.dateTo ?? ''}
            max={ledger.registerCutoff}
            placeholder={t('Date to')}
            onChange={(v) => void ledger.setFilter({ dateTo: v || null })}
          />
        </View>
        <View style={{ width: cell() }}>
          <Suggest
            filter
            class="self-stretch"
            testID="filter-account"
            items={accounts()}
            placeholder={t('All Accounts')}
            accessibilityLabel={t('Filter by Account')}
            value={ledger.filter.accountPrefix ?? ''}
            onChange={(v) => void ledger.setFilter({ accountPrefix: v || null })}
          />
        </View>
        <View style={{ width: cell() }}>
          <Suggest
            filter
            class="self-stretch"
            testID="filter-project"
            items={projects()}
            placeholder={t('All Projects')}
            accessibilityLabel={t('Filter by Project')}
            value={ledger.filter.project ?? ''}
            onChange={(v) => void ledger.setFilter({ project: v || null })}
          />
        </View>
        <View style={{ width: cell() }}>
          <Suggest
            filter
            class="self-stretch"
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
        <View style={{ width: cell() }}>
          <Suggest
            filter
            class="self-stretch"
            testID="filter-payee"
            items={payees()}
            placeholder={t('All Payees')}
            accessibilityLabel={t('Filter by Payee')}
            value={ledger.filter.payee ?? ''}
            onChange={(v) => void ledger.setFilter({ payee: v || null })}
          />
        </View>
        <View style={{ width: cell() }}>
          <Choice
            class="self-stretch"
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
        <View style={{ width: cell() }}>
          <Choice
            class="self-stretch"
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
