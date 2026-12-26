import { Scroll, Text, View, token, windowSize, type JSX } from 'nsh';
import { Button as Pressable, Dialog, Input, Tooltip } from 'nsh/base';
import { Icon } from './icons';
import { t } from './store';

export { Icon };

export function sidebarWidth() {
  const w = windowSize().width;
  return w >= 1100 ? 212 : w >= 760 ? 68 : 0;
}

export function contentWidth() {
  return windowSize().width - sidebarWidth();
}

export function compact() {
  return contentWidth() < 700;
}

export function colors() {
  return {
    ink: token('ink'),
    muted: token('muted'),
    canvas: token('canvas'),
    paper: token('paper'),
    line: token('line'),
    subtle: token('subtle'),
    selected: token('selected'),
    accent: token('accent'),
    positive: token('positive'),
    negative: token('negative'),
    warning: token('warning'),
  };
}

export function Hint(props: { text: string }) {
  return (
    <Tooltip class="px-2.5 py-1.5 max-w-[340px] rounded-md bg-ink shadow-lg">
      <Text class="text-xs text-paper">{props.text}</Text>
    </Tooltip>
  );
}

const buttonClasses = {
  default: 'border border-line bg-paper hover:bg-subtle',
  primary: 'bg-[#116b54] hover:bg-[#0d5946]',
  ghost: 'hover:bg-subtle',
  danger: 'bg-[#b53d27] hover:bg-[#932f20]',
  selected: 'bg-selected',
};

export function Button(props: {
  label: string;
  onPress: () => void;
  tone?: keyof typeof buttonClasses;
  disabled?: boolean;
  small?: boolean;
  class?: string;
  testID?: string;
  icon?: string;
  accessibilityLabel?: string;
}) {
  const foreground = () =>
    props.tone === 'danger' || props.tone === 'primary'
      ? '#ffffff'
      : props.tone === 'selected'
        ? token('accent')
        : token('ink');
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
      class={`flex-row items-center justify-center gap-2 rounded-lg active:opacity-70 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent ${buttonClasses[props.tone ?? 'default']} ${props.small ? 'h-7 px-2' : 'h-9 px-3.5'} ${props.label ? '' : props.small ? 'w-7 px-0' : 'w-9 px-0'} ${props.class ?? ''}`}
    >
      <If when={props.icon}>
        {(name) => <Icon name={name()} size={props.small ? 15 : 17} color={foreground()} />}
      </If>
      <If when={props.label}>
        <Text
          class="font-semibold min-w-0 shrink truncate"
          style={{ color: foreground(), fontSize: props.small ? 12 : 14, numberOfLines: 1 }}
        >
          {props.label}
        </Text>
      </If>
    </Pressable>
  );
}

export function Field(props: {
  value: string;
  onChange: (text: string) => void;
  label?: string;
  placeholder?: string;
  class?: string;
  onSubmit?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  testID?: string;
  accessibilityLabel?: string;
}) {
  return (
    <View class={`gap-1.5 min-w-0 ${props.class ?? ''}`}>
      <If when={props.label}>
        <Text class="text-xs text-muted font-medium">{props.label}</Text>
      </If>
      <Input
        testID={props.testID}
        class="h-10 rounded-lg border border-line bg-paper px-3 text-sm text-ink placeholder:text-muted focus:border-accent"
        accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.placeholder}
        autoFocus={props.autoFocus}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
        readonly={props.disabled}
        autoCorrect={false}
        autoCapitalize="none"
        placeholder={props.placeholder}
      />
    </View>
  );
}

export function Panel(props: { class?: string; children?: JSX.Element }) {
  return (
    <View class={`rounded-[14px] bg-paper border border-line p-5 gap-3 ${props.class ?? ''}`}>
      {props.children}
    </View>
  );
}

type Title = { title: string; children?: JSX.Element };

export function Heading(props: Title & { subtitle?: string }) {
  return (
    <View class={compact() ? 'gap-3' : 'flex-row items-center gap-4'}>
      <View class={compact() ? 'gap-1' : 'flex-1 gap-1'}>
        <Text class="text-[26px] font-semibold text-ink" role="header">
          {props.title}
        </Text>
        <If when={props.subtitle}>
          <Text class="text-muted text-sm">{props.subtitle}</Text>
        </If>
      </View>
      <If when={'children' in props}>
        <View class="flex-row flex-wrap items-center gap-2">{props.children}</View>
      </If>
    </View>
  );
}

export function Section(props: Title) {
  return (
    <View class="flex-row items-center gap-2 flex-wrap">
      <Text class="grow text-[17px] text-ink font-semibold" role="header">
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

export function Empty(props: { text: string }) {
  return <Text class="py-6 text-sm text-muted text-center">{props.text}</Text>;
}

export function Modal(
  props: Title & { width?: number; onClose: () => void; footer?: JSX.Element },
) {
  return (
    <Dialog
      accessibilityLabel={props.title}
      animation="fade"
      backdropClass="bg-black/40"
      class="m-auto bg-paper rounded-2xl shadow-xl"
      style={{
        width: Math.min(props.width ?? 520, windowSize().width - 24),
        maxHeight: windowSize().height - 40,
      }}
      closeOnEscape={false}
      closeOnBackdropPress={false}
      closeOnSwipe={false}
      onCancel={() => props.onClose()}
    >
      <View class="flex-row items-center pl-5 pr-3 py-3 border-b border-line shrink-0">
        <Text role="header" class="flex-1 text-lg font-semibold text-ink">
          {props.title}
        </Text>
        <Button
          label=""
          accessibilityLabel={t('Close')}
          icon="x"
          tone="ghost"
          onPress={props.onClose}
        />
      </View>
      <Scroll class="shrink" contentClass="gap-4 p-5" keyboardShouldPersistTaps="handled">
        {props.children}
      </Scroll>
      <If when={'footer' in props}>
        <View class="shrink-0 flex-row flex-wrap items-center justify-end gap-2 px-5 py-4 border-t border-line">
          {props.footer}
        </View>
      </If>
    </Dialog>
  );
}
