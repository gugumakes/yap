import { signal, Text, View, type Accessor, type JSX, type Resource } from 'nsh';
import { Checkbox, Input, Select, type SelectItem } from 'nsh/base';
import { fmt } from '../features/budgets/budgetSeries';
import { isNegativeWire, isZeroWire } from '../lib/decimal';
import { bindSubmit, saveWithFeedback } from '../controls';
import { ledger, t } from '../store';
import { Button, colors, Icon, Modal } from '../ui';
import { budget, locked } from './session';

export function money(value: string | null, currency: string) {
  return value === null ? t('Pending') : fmt(value, currency) + ' ' + currency;
}

export function balanceColor(value: string | null) {
  if (value === null) return colors().warning;
  if (isZeroWire(value)) return colors().muted;
  return isNegativeWire(value) ? colors().negative : colors().positive;
}

export function AmountField(props: {
  class?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  testID?: string;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  return (
    <View class={`min-w-0 gap-1 ${props.class ?? ''}`}>
      <Text class="text-xs text-muted font-medium">{props.label}</Text>
      <Input
        class="h-8 rounded-[2px] border border-strong bg-slip px-2 text-right text-[13px] font-bold tabular-nums text-ink placeholder:text-muted focus:border-accent"
        testID={props.testID}
        accessibilityLabel={props.label}
        autoFocus={props.autoFocus}
        placeholder={props.placeholder}
        value={props.value}
        autoCorrect={false}
        autoCapitalize="none"
        onChange={({ value }) => props.onChange(value)}
      />
    </View>
  );
}

export function Value(props: {
  label: string;
  amount: string | null;
  currency: string;
  accent?: boolean;
}) {
  return (
    <View class="min-w-[126px] flex-1 gap-1">
      <Text class="text-xs text-muted">{props.label}</Text>
      <Text
        class="text-sm font-semibold tabular-nums"
        style={{
          color:
            props.amount && isNegativeWire(props.amount)
              ? colors().negative
              : props.accent
                ? colors().accent
                : colors().ink,
        }}
      >
        {money(props.amount, props.currency)}
      </Text>
    </View>
  );
}

export function Choice(props: {
  label: string;
  options: SelectItem[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  testID?: string;
}) {
  return (
    <View class="min-w-[132px] flex-1 gap-1">
      <Text class="text-xs font-medium text-muted">{props.label}</Text>
      <Select
        testID={props.testID}
        class="self-stretch"
        cover={false}
        margin={8}
        listClass="max-h-72"
        items={props.options}
        value={props.value}
        onChange={({ value }) => {
          if (value != null) props.onChange(value);
        }}
        accessibilityLabel={props.label}
        searchable={props.options.length > 8}
        searchPlaceholder={t('Search')}
        searchClass="rounded-[3px] bg-subtle p-2 text-sm text-ink"
        offset={4}
        popupClass="max-w-[380px] rounded-[2px] border border-strong border-t-2 border-t-ink bg-slip p-1 text-ink shadow-md"
        backdropClass="bg-black/30"
        itemClass="rounded-[3px] px-3 py-2 text-sm text-ink focus:bg-selected disabled:opacity-40"
        trigger={
          <View class="h-8 flex-row items-center gap-1 rounded-[2px] border border-strong bg-slip px-2 hover:bg-subtle focus-visible:border-accent">
            <Text class="flex-1 text-sm text-ink" style={{ numberOfLines: 1 }}>
              {props.options.find((o) => o.value === props.value)?.title ??
                props.placeholder ??
                props.value}
            </Text>
            <Icon name="chevron-down" size={14} color={colors().muted} />
          </View>
        }
      />
    </View>
  );
}

export function Tick(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  testID?: string;
  detail?: string;
}) {
  return (
    <Checkbox
      checked={props.checked}
      testID={props.testID}
      onChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.label}
      class="min-h-8 flex-row items-center gap-2 rounded-[3px] py-1.5 hover:bg-subtle focus-visible:bg-selected"
      indicatorClass="size-[18px] items-center justify-center rounded-[1.5px] border border-line bg-paper checked:border-accent checked:bg-accent"
      indicator={
        <If when={props.checked}>
          <Icon name="check" size={14} color={colors().paper} />
        </If>
      }
    >
      <View class="flex-row flex-wrap items-center justify-between gap-1 flex-1">
        <Text class="text-sm text-ink">{props.label}</Text>
        <If when={props.detail}>
          <Text class="ml-auto text-right text-xs tabular-nums text-muted">{props.detail}</Text>
        </If>
      </View>
    </Checkbox>
  );
}

export function Editor(props: {
  title: string;
  label?: string;
  submit: () => Promise<boolean>;
  disabled?: boolean;
  destructive?: boolean;
  children: JSX.Element;
}) {
  const session = budget();
  const { source } = session.dialog()!;
  const stale = () => ledger.budgets.sourceChanged(source);
  const saving = signal(false);
  const error = signal('');
  const disabled = () => locked() || stale() || saving() || !!props.disabled;
  const close = () => {
    if (!saving()) session.dismiss();
  };
  async function save() {
    if (disabled()) return;
    error.set('');
    saving.set(true);
    try {
      if (await saveWithFeedback(props.submit, error.set)) session.dismiss();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  }
  if (!props.destructive) bindSubmit(() => void save());
  return (
    <Modal
      title={props.title}
      onClose={close}
      width={612}
      footer={
        <View class="flex-1 gap-2">
          <If when={stale() || error()}>
            <Text accessibilityLiveRegion="polite" class="text-sm text-negative">
              {stale() ? ledger.budgets.conflictMessage() : error()}
            </Text>
          </If>
          <If when={ledger.budgetSnapshotStale && !ledger.budgetLoading}>
            <Button
              small
              label={t('Refresh payments')}
              onPress={() => void ledger.refreshBudgetOverview()}
            />
          </If>
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <Button label={t('Cancel')} onPress={close} disabled={saving()} />
            <Button
              testID="budget-submit"
              label={props.label ?? t('Save changes')}
              onPress={save}
              disabled={disabled()}
              tone={props.destructive ? 'danger' : 'primary'}
            />
          </View>
        </View>
      }
    >
      <View class="gap-3">{props.children}</View>
    </Modal>
  );
}

export function Data<T>(props: {
  value: Resource<T>;
  children: (data: Accessor<T>) => JSX.Element;
}) {
  return (
    <If
      when={props.value.loading()}
      else={
        <If
          when={props.value.error()}
          else={<If when={props.value()}>{(data) => props.children(data)}</If>}
        >
          <View class="gap-2">
            <Text class="text-sm text-negative">{String(props.value.error())}</Text>
            <Button small label={t('Retry')} onPress={() => props.value.refetch()} />
          </View>
        </If>
      }
    >
      <Text class="text-sm text-muted">{t('Loading…')}</Text>
    </If>
  );
}

export function Pager(props: {
  total: number;
  offset: number;
  size: number;
  change: (offset: number) => void;
}) {
  return (
    <If when={props.total > props.size}>
      <View class="flex-row flex-wrap justify-between items-center gap-2">
        <Button
          small
          icon="arrow-left"
          label={t('Previous')}
          onPress={() => props.change(Math.max(0, props.offset - props.size))}
          disabled={!props.offset}
        />
        <Text class="text-xs text-muted tabular-nums">
          {props.offset + 1}–{Math.min(props.total, props.offset + props.size)} / {props.total}
        </Text>
        <Button
          small
          label={t('Next')}
          icon="arrow-right"
          onPress={() => props.change(props.offset + props.size)}
          disabled={props.offset + props.size >= props.total}
        />
      </View>
    </If>
  );
}
