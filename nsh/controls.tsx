import {
  computed,
  effect,
  keyboardFrame,
  keymap,
  linkedSignal,
  safeArea,
  signal,
  Text,
  View,
  windowSize,
  type InputRef,
  type KeyBindingOptions,
  type ViewRef,
} from 'nsh';
import { Row, Caption, Note, Problem, whenVisible } from './primitives';
import { Combobox, DatePicker, Input, Select, type CalendarEntry, type SelectItem } from 'nsh/base';
import * as dates from './lib/date';
import { rankFuzzyItems, type FuzzyItem } from './lib/fuzzy';
import { PageScope } from './runtime';
import type { Label as FieldLabel } from './i18n';
import { ledger, t } from './store';
import { Button, ToolButton, Icon, type FieldOptions, textBinding } from './ui';

// Editing a query does not change the route until the user submits it.
export function searchInput(value: () => string, apply: (query: string) => void) {
  const model = linkedSignal(() => {
    void ledger.activePage;
    void ledger.filterResetSeq;
    return value();
  });
  function submit(query = model().trim()) {
    model.set(query);
    if (query !== value()) apply(query);
  }
  return { model, onSubmit: () => submit(), clear: () => submit('') };
}

// Keep the localized label and the form's lock live when forwarding input props.
export function formFields(prefix: string, disabled?: () => boolean) {
  return (name: string, label: FieldLabel) => ({
    testID: prefix + '-' + name,
    get label() {
      return t(label);
    },
    get disabled() {
      return disabled?.();
    },
  });
}

export interface FocusTarget {
  focus(): void;
}

type InputOptions = FieldOptions &
  (
    | { label: string; accessibilityLabel?: string }
    | { label?: string; accessibilityLabel: string }
  ) & {
    boxClass?: string;
    onRef?: (target: FocusTarget) => void;
  };

const popup = { offset: 4, margin: 8, backdropClass: 'bg-scrim/30' };
const optionsPopup = {
  ...popup,
  popupClass:
    'min-w-[110px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-1 shadow-md transition-opacity duration-150',
  popupStartingClass: 'opacity-0',
  popupEndingClass: 'opacity-0',
  itemClass: 'rounded-[2px] px-2 py-1 text-sm text-ink focus:bg-selected selected:text-accent',
};

function Label(props: { value?: string }) {
  return (
    <Caption when={props.value} class="font-medium">
      {props.value}
    </Caption>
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
    suggestOnInput?: boolean;
    onNavigate?: (delta: number) => void;
    onFocus?: () => void;
    onPick?: (value: string) => void;
  },
) {
  const field = textBinding(props);
  const query = signal('');
  const isOpen = signal(false);
  const focused = signal(false);
  let anchor: ViewRef;
  const listHeight = signal(120);
  // Combobox flips above the input if the list and its padded border don't fit.
  effect(() => {
    if (!props.suggestOnInput || !focused()) return;
    const height = windowSize().height - Math.max(safeArea().bottom, keyboardFrame().height);
    void anchor.measure().then((box) => {
      if (!box) return;
      const below = height - box.pagePosition.y - box.bounds.size.height;
      listHeight.set(Math.max(0, Math.floor(below) - popup.offset - popup.margin - 12));
    });
  });
  // A closed native combobox normally uses the arrows to open its list.
  // In a transaction they move between rows until there are suggestions.
  bindKeys({ when: 'always', overFocused: true }, () => {
    if (!focused() || isOpen() || props.disabled || !props.onNavigate) return;
    return {
      up: () => props.onNavigate?.(-1),
      down: () => props.onNavigate?.(1),
    };
  });
  const matches = computed(() => {
    const value = field.value;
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
        {...optionsPopup}
        class={
          props.boxClass ??
          `${props.label ? 'h-9' : 'h-8'} flex-row items-center rounded-[2px] border bg-slip px-2.5 focus-within:border-accent disabled:opacity-50 ${props.filter && field.value ? 'border-accent' : 'border-line'}`
        }
        inputClass={props.inputClass ?? 'min-w-0 flex-1 text-sm text-ink placeholder:text-muted'}
        inputTestID={props.testID}
        accessibilityLabel={field.label}
        placeholder={props.placeholder ?? props.label}
        items={matches()}
        value={field.value ? [field.value] : []}
        // Keep the editable account's query in sync with the picked title.
        // Switching to an empty query on the first edit resets the native caret.
        query={props.suggestOnInput ? field.value : query()}
        open={props.suggestOnInput ? isOpen() : undefined}
        presentation={props.suggestOnInput ? 'popover' : 'auto'}
        autoFocus={props.autoFocus}
        cleanable={props.filter}
        disabled={props.disabled}
        filterable={false}
        clearButtonAccessibilityLabel={t('Clear filter')}
        clearButton={<Icon name="x" size={12} tone="muted" />}
        clearButtonClass="p-1"
        triggerButton={
          props.hideChevron ? undefined : <Icon name="chevron-down" size={12} tone="muted" />
        }
        listClass="max-h-72"
        listStyle={props.suggestOnInput ? { maxHeight: Math.min(288, listHeight()) } : undefined}
        empty={<Note class="p-3">{t('{0} (no matches)', query())}</Note>}
        ref={(node) => {
          anchor = node.node;
          props.onRef?.(node);
        }}
        onFocusIn={() => {
          focused.set(true);
          props.onFocus?.();
        }}
        onFocusOut={() => focused.set(false)}
        onOpenChange={({ open }) => {
          if (!open || !props.suggestOnInput) isOpen.set(open);
        }}
        onConfirm={() => query.set('')}
        onQueryChange={({ query: value }) => {
          query.set(value);
          if (props.suggestOnInput) isOpen.set(Boolean(value.trim()));
          if (!props.filter) field.set(value);
        }}
        onChange={({ value }) => {
          const next = value[0] ?? '';
          field.set(next);
          props.onPick?.(next);
        }}
      />
    </View>
  );
}

const budgetPopup = {
  ...popup,
  listClass: 'max-h-72',
  searchClass: 'rounded-[3px] bg-subtle p-2 text-sm text-ink',
  popupClass:
    'max-w-[380px] rounded-[2px] border border-strong border-t-2 border-t-ink bg-slip p-1 text-ink shadow-md',
  itemClass: 'rounded-[3px] px-3 py-2 text-sm text-ink focus:bg-selected disabled:opacity-40',
};

// Budget fields require a selection and keep its raw value visible until
// the options arrive. Filters also support clearing the current selection.
function selectField(mode: 'default' | 'budget') {
  const budget = mode === 'budget';
  const options = budget ? budgetPopup : optionsPopup;
  const display = budget
    ? 'text-sm text-ink flex-1 line-clamp-1'
    : 'min-w-0 flex-1 truncate text-sm text-ink';
  return (props: InputOptions & { items: SelectItem[] }) => {
    const field = textBinding(props);
    const title = () =>
      props.items.find((item) => item.value === field.value)?.title ??
      props.placeholder ??
      (budget ? field.value : undefined);
    const box = () =>
      budget
        ? 'h-8 flex-row items-center gap-1 rounded-[2px] border border-strong bg-slip px-2 hover:bg-subtle focus-visible:border-accent'
        : (props.boxClass ??
          `${props.label ? 'h-9' : 'h-8'} flex-row items-center gap-1.5 rounded-[2px] border border-line bg-slip px-2.5 hover:bg-subtle focus-visible:border-accent`);
    return (
      <View
        class={budget ? 'min-w-[132px] flex-1 gap-1' : `min-w-0 gap-1.5 ${props.class ?? 'flex-1'}`}
      >
        <Label value={props.label} />
        <Select
          {...options}
          class="self-stretch"
          testID={props.testID}
          disabled={props.disabled}
          accessibilityLabel={field.label}
          cover={false}
          value={field.value}
          items={props.items}
          searchable={budget && props.items.length > 8}
          searchPlaceholder={budget ? t('Search') : undefined}
          onChange={({ value }) => {
            if (!budget || value != null) field.set(value ?? '');
          }}
          trigger={
            <View class={box()}>
              <Text class={props.inputClass ?? display}>{title()}</Text>
              <Icon name="chevron-down" size={budget ? 14 : 12} tone="muted" />
            </View>
          }
        />
      </View>
    );
  };
}
export const Choice = whenVisible(selectField('default'));
export const BudgetChoice = whenVisible(selectField('budget'));

function calendarItem(item: CalendarEntry) {
  if (item.kind === 'previous' || item.kind === 'next') {
    return (
      <Icon
        name={item.kind === 'previous' ? 'chevron-left' : 'chevron-right'}
        tone="muted"
        size={16}
      />
    );
  }
  if (item.kind === 'weekday') {
    // CalendarEntry uses Sunday = 0. 1 January 2023 was a Sunday.
    const date = new Date(Date.UTC(2023, 0, item.value + 1));
    return <Caption class="font-medium">{dates.formatCalendarDate(date, 'weekday')}</Caption>;
  }
  if (item.kind === 'monthToggle' || item.kind === 'month') {
    return (
      <Text class="font-medium">
        {dates.monthName(item.month || item.value, item.kind === 'monthToggle')}
      </Text>
    );
  }
  return (
    <Text classList={{ 'opacity-40': item.outside, 'font-semibold': item.today }}>
      {String(item.value)}
    </Text>
  );
}

export const DayInput = whenVisible(function DayInput(
  props: InputOptions & { filter?: boolean; max?: string | null },
) {
  const field = textBinding(props);
  const text = linkedSignal(() => {
    if (props.filter) void ledger.filterResetSeq;
    return field.value;
  });
  const focused = signal(false);
  const valid = (value: string) =>
    dates.isValidIsoDate(value) && (!props.max || value <= props.max);
  function edit(raw: string) {
    const value = raw.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    text.set(value);
    if (!props.filter || !value || valid(value)) field.set(value);
  }
  bindKeys({ when: 'always', forFocus: true }, () => {
    if (!focused() || props.disabled) return;
    const move = (n: number) => edit(dates.nudgeIsoDate(text(), n));
    return {
      t: () => edit(dates.todayIso()),
      '[': () => move(-1),
      ']': () => move(1),
      w: () => move(7),
      b: () => move(-7),
      ',': () => edit(dates.nudgeIsoDateMonths(text(), -1)),
      '.': () => edit(dates.nudgeIsoDateMonths(text(), 1)),
    };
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
          accessibilityLabel={field.label}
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
            if (props.filter) text.set(field.value);
          }}
        />
        <ToolButton
          when={props.filter && field.value}
          tone="ghost"
          icon="x"
          class="w-[16px] h-[20px]"
          accessibilityLabel={t('Clear {0}', field.label)}
          onPress={() => edit('')}
        />
        <DatePicker
          testID={props.testID ? props.testID + '-picker' : undefined}
          value={valid(text()) ? text() : null}
          disabled={props.disabled}
          disabledMatcher={props.max ? { after: props.max } : null}
          renderItem={calendarItem}
          previousAccessibilityLabel={t('Previous')}
          nextAccessibilityLabel={t('Next')}
          accessibilityLabel={field.label}
          {...popup}
          popupClass="min-w-[110px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip p-3 text-ink shadow-md"
          headerClass="flex-row items-center justify-between text-ink"
          rowClass="flex-row justify-between"
          itemClass="h-9 min-w-9 items-center justify-center rounded-[2px] text-sm text-ink hover:bg-subtle focus-visible:border-accent selected:bg-accent selected:text-paper disabled:opacity-40"
          onChange={({ value }) => {
            if (typeof value === 'string') edit(value);
          }}
          trigger={
            <View class="size-5 items-center justify-center rounded-[1.5px] hover:bg-subtle focus-visible:bg-selected">
              <Icon name="calendar" size={12} tone="muted" />
            </View>
          }
        />
      </View>
    </View>
  );
});

export function blocked() {
  // Native visibility excludes focus and hits, but keymap bindings are global.
  const page = PageScope();
  return (
    (page !== null && page !== ledger.activePage) ||
    !!ledger.overlay ||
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

// Shortcut bindings outlive native visibility. Unbind the whole map while
// its page is hidden or a dialog owns the keyboard, and on unmount.
export function bindKeys(
  options: KeyBindingOptions,
  bindings: () => Record<string, () => void> | undefined,
) {
  effect(() => {
    if (blocked()) return;
    const keys = bindings();
    if (keys) return keymap.bind(keys, options);
  });
}

export function bindSubmit(submit: (again: boolean) => void) {
  bindKeys({ when: 'always', overFocused: true }, () => ({
    'mod+enter': () => submit(false),
    'mod+shift+enter': () => submit(true),
  }));
}

// Keep submission state local to the mounted dialog. Only a successful
// write can dismiss it. Validation and backend errors stay with the draft.
export function submission(save: () => Promise<boolean>, done: () => void) {
  const saving = signal(false);
  const error = signal('');
  async function submit() {
    if (saving()) return;
    error.set('');
    saving.set(true);
    try {
      if (await saveWithFeedback(save, error.set)) done();
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      saving.set(false);
    }
  }
  return { saving, error, submit };
}

export function entryForm(seq: number, save: () => Promise<boolean>) {
  const finish = () => ledger.closeModal(seq);
  const form = submission(save, finish);
  const submit = () => {
    if (!ledger.isMutationsLocked && !ledger.busy && !blocked()) void form.submit();
  };
  const close = () => {
    if (!form.saving() && !blocked()) finish();
  };
  bindSubmit(submit);
  return { ...form, submit, close };
}

export function FormActions(props: ReturnType<typeof entryForm> & { action: string }) {
  return (
    <View class="flex-1 gap-2">
      <Problem when={props.error()} accessibilityLiveRegion="polite">
        {props.error()}
      </Problem>
      <Row class="flex-wrap justify-end gap-2">
        <Button
          class="px-2"
          label={t('Cancel')}
          tone="ghost"
          onPress={props.close}
          disabled={props.saving()}
        />
        <Button
          testID="entry-submit"
          label={props.saving() ? t('Recording...') : props.action}
          tone="primary"
          disabled={props.saving() || ledger.isMutationsLocked || ledger.busy}
          onPress={props.submit}
        />
      </Row>
    </View>
  );
}
