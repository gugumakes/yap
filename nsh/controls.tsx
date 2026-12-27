import { computed, effect, keymap, linkedSignal, signal, Text, View, type InputRef } from 'nsh';
import { Combobox, DatePicker, Input, Select, type CalendarEntry } from 'nsh/base';
import {
  formatCalendarDate,
  monthName,
  isValidIsoDate,
  nudgeIsoDate,
  nudgeIsoDateMonths,
  todayIso,
} from './lib/date';
import { rankFuzzyItems, type FuzzyItem } from './lib/fuzzy';
import { PageScope } from './runtime';
import { ledger, t } from './store';
import { Button, colors, Icon } from './ui';

export interface FocusTarget {
  focus(): void;
}

interface InputOptions {
  label?: string;
  accessibilityLabel: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  class?: string;
  boxClass?: string;
  inputClass?: string;
  testID?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  onRef?: (target: FocusTarget) => void;
}

function Label(props: { value?: string }) {
  return (
    <If when={props.value}>
      <Text class="text-xs font-medium text-muted">{props.value}</Text>
    </If>
  );
}

// Filters commit only picked items. Draft entries also allow new accounts, payees,
// currencies and labels. Keep an unlisted draft visible once the popup closes.
export function Suggest(
  props: InputOptions & {
    items: readonly FuzzyItem[];
    filter?: boolean;
    hideChevron?: boolean;
    tags?: boolean;
    onFocus?: () => void;
    onPick?: (value: string) => void;
  },
) {
  const query = signal('');
  const isOpen = signal(false);
  const matches = computed(() => {
    const value = props.value;
    const text = query();
    const start = props.tags ? Math.max(text.lastIndexOf(','), text.lastIndexOf(' ')) + 1 : 0;
    const prefix = text.slice(0, start);
    const term = text.slice(start);
    const suggestions = isOpen() ? rankFuzzyItems(props.items, term, 80) : [];
    const items = suggestions.map(({ item }) => ({
      value: prefix + item.value,
      title: props.filter ? item.label || item.value : prefix + item.value,
    }));
    if (value && !items.some((item) => item.value === value)) {
      const current = props.filter ? props.items.find((item) => item.value === value) : null;
      if (!isOpen() || !props.filter || !text) {
        items.push({ value, title: current?.label || value });
      }
    }
    return items;
  });
  return (
    <View class={`min-w-0 gap-1.5 ${props.class ?? 'flex-1'}`}>
      <Label value={props.label} />
      <Combobox
        class={
          props.boxClass ??
          `${props.label ? 'h-9' : 'h-8'} flex-row items-center rounded-[2px] border bg-slip px-2.5 focus-within:border-accent disabled:opacity-50 ${props.filter && props.value ? 'border-accent' : 'border-line'}`
        }
        inputClass={props.inputClass ?? 'min-w-0 flex-1 text-sm text-ink placeholder:text-muted'}
        inputTestID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        placeholder={props.placeholder ?? props.label}
        items={matches()}
        value={props.value ? [props.value] : []}
        query={query()}
        autoFocus={props.autoFocus}
        cleanable={props.filter}
        disabled={props.disabled}
        filterable={false}
        offset={4}
        margin={8}
        clearButtonAccessibilityLabel={t('Clear filter')}
        clearButton={<Icon name="x" size={12} color={colors().muted} />}
        clearButtonClass="p-1"
        triggerButton={
          props.hideChevron ? undefined : (
            <Icon name="chevron-down" size={12} color={colors().muted} />
          )
        }
        popupClass="min-w-[110px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-1 shadow-md transition-opacity duration-150"
        popupStartingClass="opacity-0"
        popupEndingClass="opacity-0"
        listClass="max-h-72"
        itemClass="rounded-[2px] px-2 py-1 text-sm text-ink focus:bg-selected selected:text-accent"
        backdropClass="bg-black/30"
        empty={<Text class="p-3 text-sm text-muted">{t('{0} (no matches)', query())}</Text>}
        ref={(node) => props.onRef?.(node)}
        onFocusIn={() => props.onFocus?.()}
        onOpenChange={({ open }) => isOpen.set(open)}
        onConfirm={() => query.set('')}
        onQueryChange={({ query: value }) => {
          query.set(value);
          if (!props.filter) props.onChange(value);
        }}
        onChange={({ value }) => {
          const next = value[0] ?? '';
          props.onChange(next);
          props.onPick?.(next);
        }}
      />
    </View>
  );
}

export function Choice(props: InputOptions & { items: { value: string; title: string }[] }) {
  return (
    <View class={`min-w-0 gap-1.5 ${props.class ?? 'flex-1'}`}>
      <Label value={props.label} />
      <Select
        class="self-stretch"
        testID={props.testID}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        cover={false}
        offset={4}
        margin={8}
        value={props.value}
        items={props.items}
        onChange={({ value }) => props.onChange(value ?? '')}
        popupClass="min-w-[110px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-1 shadow-md transition-opacity duration-150"
        popupStartingClass="opacity-0"
        popupEndingClass="opacity-0"
        backdropClass="bg-black/30"
        itemClass="rounded-[2px] px-2 py-1 text-sm text-ink focus:bg-selected selected:text-accent"
        trigger={
          <View
            class={
              props.boxClass ??
              `${props.label ? 'h-9' : 'h-8'} flex-row items-center gap-1.5 rounded-[2px] border border-line bg-slip px-2.5 hover:bg-subtle focus-visible:border-accent`
            }
          >
            <Text class={props.inputClass ?? 'min-w-0 flex-1 truncate text-sm text-ink'}>
              {props.items.find((item) => item.value === props.value)?.title ?? props.placeholder}
            </Text>
            <Icon name="chevron-down" size={12} color={colors().muted} />
          </View>
        }
      />
    </View>
  );
}

function calendarItem(item: CalendarEntry) {
  if (item.kind === 'previous' || item.kind === 'next') {
    return (
      <Icon
        name={item.kind === 'previous' ? 'chevron-left' : 'chevron-right'}
        color={colors().muted}
        size={16}
      />
    );
  }
  if (item.kind === 'weekday') {
    // CalendarEntry uses Sunday = 0. 1 January 2023 was a Sunday.
    const date = new Date(Date.UTC(2023, 0, item.value + 1));
    return (
      <Text class="text-xs font-medium text-muted">{formatCalendarDate(date, 'weekday')}</Text>
    );
  }
  if (item.kind === 'monthToggle' || item.kind === 'month') {
    return (
      <Text class="font-medium">
        {monthName(item.month || item.value, item.kind === 'monthToggle')}
      </Text>
    );
  }
  return (
    <Text classList={{ 'opacity-40': item.outside, 'font-semibold': item.today }}>
      {String(item.value)}
    </Text>
  );
}

export function DayInput(props: InputOptions & { filter?: boolean; max?: string | null }) {
  const text = linkedSignal(() => {
    if (props.filter) void ledger.filterResetSeq;
    return props.value;
  });
  const focused = signal(false);
  const valid = (value: string) => isValidIsoDate(value) && (!props.max || value <= props.max);
  function edit(raw: string) {
    const value = raw.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    text.set(value);
    if (!props.filter || !value || valid(value)) props.onChange(value);
  }
  effect(() => {
    if (!focused() || blocked() || props.disabled) return;
    const move = (n: number) => edit(nudgeIsoDate(text(), n));
    return keymap.bind(
      {
        t: () => edit(todayIso()),
        '[': () => move(-1),
        ']': () => move(1),
        w: () => move(7),
        b: () => move(-7),
        ',': () => edit(nudgeIsoDateMonths(text(), -1)),
        '.': () => edit(nudgeIsoDateMonths(text(), 1)),
      },
      { when: 'always', forFocus: true },
    );
  });
  return (
    <View class={`min-w-0 gap-1.5 ${props.class ?? 'flex-1'}`}>
      <Label value={props.label} />
      <View
        class={
          props.boxClass ??
          `${props.label ? 'h-9' : 'h-8'} flex-row items-center gap-1 rounded-[2px] border border-line bg-paper pl-2.5 pr-1 focus-within:border-accent`
        }
      >
        <Input
          ref={(node: InputRef) => props.onRef?.(node)}
          testID={props.testID}
          class={
            props.inputClass ??
            'min-w-0 flex-1 text-[13px] tabular-nums text-ink placeholder:text-muted'
          }
          accessibilityLabel={props.accessibilityLabel}
          value={text()}
          placeholder={props.placeholder ?? 'YYYY-MM-DD'}
          maxLength={10}
          readonly={props.disabled}
          autoFocus={props.autoFocus}
          autoCorrect={false}
          autoCapitalize="none"
          selectTextOnFocus
          onChange={({ value }) => edit(value)}
          onFocus={() => focused.set(true)}
          onBlur={() => {
            focused.set(false);
            if (props.filter) text.set(props.value);
          }}
        />
        <If when={props.filter && props.value}>
          <Button
            small
            tone="ghost"
            label=""
            icon="x"
            class="w-[16px] h-[20px]"
            accessibilityLabel={t('Clear {0}', props.accessibilityLabel)}
            onPress={() => edit('')}
          />
        </If>
        <DatePicker
          testID={props.testID ? props.testID + '-picker' : undefined}
          value={valid(text()) ? text() : null}
          disabled={props.disabled}
          disabledMatcher={props.max ? { after: props.max } : null}
          renderItem={calendarItem}
          previousAccessibilityLabel={t('Previous')}
          nextAccessibilityLabel={t('Next')}
          accessibilityLabel={props.accessibilityLabel}
          offset={4}
          margin={8}
          popupClass="min-w-[110px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-3 text-ink shadow-md"
          backdropClass="bg-black/30"
          headerClass="flex-row items-center justify-between text-ink"
          rowClass="flex-row justify-between"
          itemClass="h-9 min-w-9 items-center justify-center rounded-[2px] text-sm text-ink hover:bg-subtle focus-visible:border-accent selected:bg-accent selected:text-paper disabled:opacity-40"
          onChange={({ value }) => {
            if (typeof value === 'string') edit(value);
          }}
          trigger={
            <View class="size-5 items-center justify-center rounded-[1.5px] hover:bg-subtle focus-visible:bg-selected">
              <Icon name="calendar" size={12} color={colors().muted} />
            </View>
          }
        />
      </View>
    </View>
  );
}

export function blocked() {
  // Native visibility excludes focus and hits, but keymap bindings are global.
  const page = PageScope();
  return (
    (page !== null && page !== ledger.activePage) ||
    ledger.commandPaletteOpen ||
    ledger.shortcutsHelpOpen ||
    ledger.gitBackupModalOpen ||
    ledger.discardConfirmOpen ||
    Boolean(ledger.budgetImpact)
  );
}

// The backend reports validation failures through toasts. Surface the error
// inside the active dialog as well, where the user can correct the draft.
export async function saveWithFeedback(
  save: () => Promise<boolean>,
  report: (message: string) => void,
) {
  const previous = ledger.toasts.at(-1)?.id;
  const saved = await save();
  const latest = ledger.toasts.at(-1);
  if (!saved && latest && latest.id !== previous && latest.tone === 'error') report(latest.message);
  return saved;
}

export function bindSubmit(submit: (again: boolean) => void) {
  effect(() => {
    if (blocked()) return;
    return keymap.bind(
      {
        'mod+enter': () => submit(false),
        'mod+shift+enter': () => submit(true),
      },
      { when: 'always', overFocused: true },
    );
  });
}

export function FormActions(props: {
  error?: string | null;
  submitting: boolean;
  action: string;
  submit: (again: boolean) => void;
  close: () => void;
  continuous?: boolean;
}) {
  return (
    <View class="flex-1 gap-2">
      <If when={props.error}>
        <Text class="text-sm text-negative" accessibilityLiveRegion="polite">
          {props.error}
        </Text>
      </If>
      <View class="flex-row flex-wrap items-center justify-end gap-2">
        <Button
          class="px-2"
          label={t('Cancel')}
          tone="ghost"
          onPress={props.close}
          disabled={props.submitting}
        />
        <If when={props.continuous}>
          <Button
            testID="tx-save-next"
            label={t('Save & New')}
            disabled={props.submitting || ledger.isMutationsLocked || ledger.busy}
            onPress={() => props.submit(true)}
          />
        </If>
        <Button
          testID="entry-submit"
          label={props.submitting ? t('Recording...') : props.action}
          tone="primary"
          disabled={props.submitting || ledger.isMutationsLocked || ledger.busy}
          onPress={() => props.submit(false)}
        />
      </View>
    </View>
  );
}
