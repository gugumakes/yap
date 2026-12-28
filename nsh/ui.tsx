import { Scroll, Text, View, token, windowSize, type Signal, type JSX } from 'nsh';
import { Row, Caption, ConditionalText, Note, whenVisible } from './primitives';
import { Button as Pressable, Dialog, Input, Tooltip } from 'nsh/base';
import { Icon } from './icons';
import { t } from './store';

import type { AccountRootType } from './api/types';

export { Icon };

export function contentWidth() {
  return windowSize().width;
}

export function compact() {
  return contentWidth() < 700;
}

const accountInk = {
  assets: 'accent',
  liabilities: 'negative',
  equity: 'muted',
  income: 'positive',
  expenses: 'warning',
} as const;

export function rootColor(type: AccountRootType | null | undefined) {
  return token(type ? accountInk[type] : 'strong');
}

export function Swatch(props: { color: string; fixed?: boolean }) {
  return (
    <View
      class="size-[5px] rounded-[1px]"
      classList={{ 'shrink-0': !!props.fixed }}
      style={{ backgroundColor: props.color }}
    />
  );
}

export function Hint(props: { text: string }) {
  return (
    <Tooltip class="px-2.5 py-1.5 max-w-[340px] rounded-[3px] bg-ink shadow-lg">
      <Text class="text-xs text-paper">{props.text}</Text>
    </Tooltip>
  );
}

/** The page and budget tabs share a paper edge. Top-level tabs also
 * identify the current page and advertise their keyboard chord. */
export function PaperTab(props: {
  testID: string;
  label: string;
  active: boolean;
  chord?: string;
  onPress: () => void;
}) {
  const page = 'chord' in props;
  const narrow = () => contentWidth() < 400;
  return (
    <Pressable
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={
        page ? { current: props.active ? 'page' : false } : { selected: props.active }
      }
      tooltip={
        props.chord ? (
          <Hint text={props.label + ' (G ' + props.chord.toUpperCase() + ')'} />
        ) : undefined
      }
      onPress={props.onPress}
      class="rounded-t-[3px] border items-center justify-center focus-visible:ring-2 focus-visible:ring-accent"
      classList={{
        'shrink-0': page,
        '-mb-px border-line border-t-2 border-t-ink border-b-paper bg-paper': props.active,
        'border-transparent hover:bg-hover': !props.active,
      }}
      style={{
        height: page ? (props.active ? 34 : 31) : 30,
        paddingHorizontal: page ? Math.min(9, contentWidth() * 0.01) : narrow() ? 3 : 8,
      }}
    >
      <Text
        class={props.active ? 'font-bold text-ink' : 'text-secondary'}
        style={{
          fontSize: page ? Math.max(11, Math.min(15, contentWidth() * 0.03)) : narrow() ? 11 : 12,
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const buttonClasses = {
  default: 'border border-line bg-slip hover:bg-hover',
  primary: 'bg-ink hover:opacity-90',
  ghost: 'hover:bg-subtle',
  danger: 'bg-negative hover:opacity-90',
  selected: 'bg-selected',
  stamp: 'border border-dashed border-ink/55 bg-subtle hover:bg-hover',
};

type ButtonProps = {
  onPress: () => void;
  tone?: keyof typeof buttonClasses;
  disabled?: boolean;
  class?: string;
  testID?: string;
  icon?: string;
} & (
  | { label: string; accessibilityLabel?: string }
  | { label?: string; icon: string; accessibilityLabel: string }
);

export const Button = whenVisible((props: ButtonProps) => button(props, false));
export const ToolButton = whenVisible((props: ButtonProps) => button(props, true));

function button(props: ButtonProps, small: boolean) {
  const foreground = () =>
    props.tone === 'danger' || props.tone === 'primary'
      ? 'slip'
      : props.tone === 'selected'
        ? 'accent'
        : 'ink';
  return (
    <Pressable
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      tooltip={
        !props.label && props.accessibilityLabel ? (
          <Hint text={props.accessibilityLabel} />
        ) : undefined
      }
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={`flex-row items-center justify-center gap-2 rounded-[3px] active:opacity-70 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent ${buttonClasses[props.tone ?? 'default']} ${small ? 'h-6 px-2' : 'h-8 px-3'} ${props.label ? '' : small ? 'w-6 px-0' : 'w-8 px-0'} ${props.class ?? ''}`}
    >
      <If when={props.icon}>
        {(name) => <Icon name={name()} size={small ? 12 : 16} tone={foreground()} />}
      </If>
      <ConditionalText
        when={props.label}
        class="font-semibold min-w-0 shrink truncate line-clamp-1"
        style={{ color: token(foreground()), fontSize: small ? 12 : 14 }}
      >
        {props.label}
      </ConditionalText>
    </Pressable>
  );
}

// A field can edit one signal or delegate to a form that validates and
// transforms input. Read both paths lazily to keep parent updates live.
export type FieldOptions = {
  label?: string;
  accessibilityLabel?: string;
  placeholder?: string;
  class?: string;
  inputClass?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  testID?: string;
} & ({ model: Signal<string> } | { value: string; onChange: (text: string) => void });

export function textBinding(props: FieldOptions) {
  return {
    get label() {
      return props.accessibilityLabel ?? props.label ?? props.placeholder ?? '';
    },
    get value() {
      return 'model' in props ? props.model() : props.value;
    },
    set(value: string) {
      if ('model' in props) props.model.set(value);
      else props.onChange(value);
    },
  };
}

export const Field = whenVisible(function Field(
  props: FieldOptions & { amount?: boolean; onSubmit?: () => void },
) {
  const field = textBinding(props);
  return (
    <View class={`min-w-0 ${props.amount ? 'gap-1' : 'gap-1.5'} ${props.class ?? ''}`}>
      <Caption when={props.label} class="font-medium">
        {props.label}
      </Caption>
      <Input
        testID={props.testID}
        class={
          props.amount
            ? 'h-8 rounded-[2px] border border-strong bg-slip px-2 text-right text-[13px] font-bold tabular-nums text-ink placeholder:text-muted focus:border-accent'
            : `h-8 rounded-[2px] border border-line bg-slip px-3 text-sm text-ink placeholder:text-muted focus:border-accent ${props.inputClass ?? ''}`
        }
        accessibilityLabel={field.label}
        autoFocus={props.autoFocus}
        value={field.value}
        onChange={({ value }) => field.set(value)}
        onSubmit={props.onSubmit}
        readonly={props.disabled}
        autoCorrect={false}
        autoCapitalize="none"
        placeholder={props.placeholder}
      />
    </View>
  );
});

export function Panel(props: { children?: JSX.Element }) {
  return (
    <View class="rounded-[3px] bg-paper border border-line p-4 gap-3 shadow-sm">
      {props.children}
    </View>
  );
}

type Title = { title: string; children?: JSX.Element };

export function Section(props: Title) {
  return (
    <Row class="gap-2 flex-wrap">
      <Text class="grow text-[16px] text-ink font-bold" role="header">
        {props.title}
      </Text>
      {props.children}
    </Row>
  );
}

export const Empty = whenVisible((props: { text: string }) => (
  <Note class="py-6 text-center">{props.text}</Note>
));

export function Modal(
  props: Title & { width?: number; onClose: () => void; footer?: JSX.Element },
) {
  return (
    <Dialog
      accessibilityLabel={props.title}
      animation="fade"
      backdropClass="bg-scrim/40"
      class="m-auto bg-slip rounded-[3px] border border-strong border-t-2 border-t-ink shadow-xl"
      style={{
        width: Math.min(props.width ?? 520, windowSize().width - 24),
        maxHeight: windowSize().height - 40,
      }}
      closeOnEscape={false}
      closeOnBackdropPress={false}
      closeOnSwipe={false}
      onCancel={() => props.onClose()}
    >
      <Row class="pl-[12px] pr-[6px] py-[4px] border-b border-dashed border-line shrink-0">
        <Text role="header" class="flex-1 text-[17px] font-display text-ink">
          {props.title}
        </Text>
        <Button accessibilityLabel={t('Close')} icon="x" tone="ghost" onPress={props.onClose} />
      </Row>
      <Scroll class="shrink" contentClass="gap-[10px] p-[12px]" keyboardShouldPersistTaps="handled">
        {props.children}
      </Scroll>
      <Row
        when={'footer' in props}
        class="shrink-0 flex-wrap justify-end gap-2 px-[12px] py-[8px] border-t border-line"
      >
        {props.footer}
      </Row>
    </Dialog>
  );
}
