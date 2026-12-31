import { token, Text, View, type Accessor, type JSX, type Resource, type Signal } from 'nsh';
import { Row, Body, Caption, Note, Problem } from '../primitives';
import { Checkbox } from 'nsh/base';
import { fmt } from './budgetSeries';
import { isNegativeWire, isZeroWire } from '../lib/decimal';
import { bindSubmit, submission } from '../controls';
import { t } from '../store';
import { Button, ToolButton, Icon, Modal } from '../ui';
import { budget } from './session';

export { BudgetChoice as Choice } from '../controls';

// Keep edit actions locked together while the budget snapshot is stale.
function editControl(Control: typeof Button) {
  return (props: Parameters<typeof Button>[0]) => {
    const session = budget();
    return <Control {...props} disabled={session.locked() || props.disabled} />;
  };
}
export const EditTool = editControl(ToolButton);
export const EditButton = editControl(Button);

/** A single selected filter, with a stable native button per option. */
export function Filters<K extends string | number>(props: {
  id?: string;
  options: readonly (readonly [K, string])[];
  value: K | undefined;
  onChange: (key: K) => void;
  outlined?: boolean;
}) {
  return (
    <View class="flex-row flex-wrap max-w-full gap-1">
      <Each of={props.options} key={(option) => option[0]}>
        {(option) => (
          <ToolButton
            testID={props.id && props.id + '-' + option()[0]}
            label={option()[1]}
            tone={props.value === option()[0] ? 'selected' : props.outlined ? 'default' : 'ghost'}
            onPress={() => props.onChange(option()[0])}
          />
        )}
      </Each>
    </View>
  );
}

export function money(value: string | null, currency: string) {
  return value === null ? t('Pending') : fmt(value, currency) + ' ' + currency;
}

export function balanceColor(value: string | null) {
  if (value === null) return token('warning');
  if (isZeroWire(value)) return token('muted');
  return token(isNegativeWire(value) ? 'negative' : 'positive');
}

export type Metric = [label: string, amount: string | null, accent?: boolean];

export function Values(props: { currency: string; items: Metric[] }) {
  function color([, amount, accent]: Metric) {
    if (amount && isNegativeWire(amount)) return token('negative');
    return token(accent ? 'accent' : 'ink');
  }
  return (
    <Each of={props.items} key="index">
      {(item) => (
        <View class="min-w-[126px] flex-1 gap-1">
          <Caption>{item()[0]}</Caption>
          <Text class="text-sm font-semibold tabular-nums" style={{ color: color(item()) }}>
            {money(item()[1], props.currency)}
          </Text>
        </View>
      )}
    </Each>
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
          <Icon name="check" size={14} tone="paper" />
        </If>
      }
    >
      <Row class="flex-wrap justify-between gap-1 flex-1">
        <Body>{props.label}</Body>
        <Caption when={props.detail} class="ml-auto text-right tabular-nums">
          {props.detail}
        </Caption>
      </Row>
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
  const stale = () => session.sourceChanged(source);
  const { saving, error, submit } = submission(() => props.submit(), session.dismiss);
  const disabled = () => session.locked() || stale() || saving() || !!props.disabled;
  const close = () => {
    if (!saving()) session.dismiss();
  };
  function save() {
    if (!disabled()) void submit();
  }
  if (!props.destructive) bindSubmit(save);
  return (
    <Modal
      title={props.title}
      onClose={close}
      width={612}
      footer={
        <View class="flex-1 gap-2">
          <Problem when={stale() || error()} accessibilityLiveRegion="polite">
            {stale() ? session.conflictMessage() : error()}
          </Problem>
          <ToolButton
            when={session.isStale() && !session.loading()}
            label={t('Refresh payments')}
            onPress={() => void session.refreshOverview()}
          />
          <Row class="flex-wrap justify-end gap-2">
            <Button label={t('Cancel')} onPress={close} disabled={saving()} />
            <Button
              testID="budget-submit"
              label={props.label ?? t('Save changes')}
              onPress={save}
              disabled={disabled()}
              tone={props.destructive ? 'danger' : 'primary'}
            />
          </Row>
        </View>
      }
    >
      <View class="gap-3">{props.children}</View>
    </Modal>
  );
}

export function Data<T>(props: {
  value: Resource<T>;
  retain?: boolean;
  children: (data: Accessor<T>) => JSX.Element;
}) {
  return (
    <If
      when={props.value.loading() && !(props.retain && props.value())}
      else={
        <If
          when={props.value.error()}
          else={<If when={props.value()}>{(data) => props.children(data)}</If>}
        >
          <View class="gap-2">
            <Problem>{String(props.value.error())}</Problem>
            <ToolButton label={t('Retry')} onPress={() => props.value.refetch()} />
          </View>
        </If>
      }
    >
      <Note>{t('Loading…')}</Note>
    </If>
  );
}

export function Pager(
  props: { total: number; size: number } & (
    | { offset: Signal<number>; onChange?: never }
    | { offset: number; onChange: (offset: number) => void }
  ),
) {
  const offset = () => (typeof props.offset === 'number' ? props.offset : props.offset());
  const change = (value: number) =>
    props.onChange ? props.onChange(value) : props.offset.set(value);
  return (
    <Row when={props.total > props.size} class="flex-wrap justify-between gap-2">
      <ToolButton
        icon="arrow-left"
        label={t('Previous')}
        onPress={() => change(Math.max(0, offset() - props.size))}
        disabled={!offset()}
      />
      <Caption class="tabular-nums">
        {offset() + 1}–{Math.min(props.total, offset() + props.size)} / {props.total}
      </Caption>
      <ToolButton
        label={t('Next')}
        icon="arrow-right"
        onPress={() => change(offset() + props.size)}
        disabled={offset() + props.size >= props.total}
      />
    </Row>
  );
}
