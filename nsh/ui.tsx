import { computed, Scroll, Text, View, token, windowSize, type JSX } from 'nsh';
import { Button as Pressable, Dialog, Input, Tooltip } from 'nsh/base';
import { Icon } from './icons';
import { t } from './store';

export { Icon };

export function contentWidth() {
  return windowSize().width;
}

export function compact() {
  return contentWidth() < 700;
}

const palette = computed(() => ({
  slip: token('slip'),
  hover: token('hover'),
  bezel: token('bezel'),
  bezelLine: token('bezel-line'),
  bookCloth: token('book-cloth'),
  bookClothHover: token('book-cloth-hover'),
  bookOpenCover: token('book-open-cover'),
  bookOpenInk: token('book-open-ink'),
  strong: token('strong'),
  ruled: token('ruled'),
  margin: token('margin'),
  ink: token('ink'),
  secondary: token('secondary'),
  positiveSoft: token('positive-soft'),
  negativeSoft: token('negative-soft'),
  warningSoft: token('warning-soft'),
  muted: token('muted'),
  canvas: token('canvas'),
  paper: token('paper'),
  line: token('line'),
  subtle: token('subtle'),
  selected: token('selected'),
  accent: token('accent'),
  barSpent: token('bar-spent'),
  barAssigned: token('bar-assigned'),
  barOpen: token('bar-open'),
  barMarker: token('bar-marker'),
  spentInk: token('spent-ink'),
  positive: token('positive'),
  negative: token('negative'),
  warning: token('warning'),
}));

export function colors() {
  return palette();
}

export function Hint(props: { text: string }) {
  return (
    <Tooltip class="px-2.5 py-1.5 max-w-[340px] rounded-[3px] bg-ink shadow-lg">
      <Text class="text-xs text-paper">{props.text}</Text>
    </Tooltip>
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
      ? token('slip')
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
      class={`flex-row items-center justify-center gap-2 rounded-[3px] active:opacity-70 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent ${buttonClasses[props.tone ?? 'default']} ${props.small ? 'h-6 px-2' : 'h-8 px-3'} ${props.label ? '' : props.small ? 'w-6 px-0' : 'w-8 px-0'} ${props.class ?? ''}`}
    >
      <If when={props.icon}>
        {(name) => <Icon name={name()} size={props.small ? 12 : 16} color={foreground()} />}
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
  inputClass?: string;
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
        class={`h-8 rounded-[2px] border border-line bg-slip px-3 text-sm text-ink placeholder:text-muted focus:border-accent ${props.inputClass ?? ''}`}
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
    <View
      class={`rounded-[3px] bg-paper border border-line p-4 gap-3 shadow-sm ${props.class ?? ''}`}
    >
      {props.children}
    </View>
  );
}

type Title = { title: string; children?: JSX.Element };

export function Heading(props: Title & { subtitle?: string }) {
  return (
    <View class={compact() ? 'gap-3' : 'flex-row items-center gap-4'}>
      <View class={compact() ? 'gap-1' : 'flex-1 gap-1'}>
        <Text class="text-[23px] font-display text-ink" role="header">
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
      <Text class="grow text-[16px] text-ink font-bold" role="header">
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
      <View class="flex-row items-center pl-[12px] pr-[6px] py-[4px] border-b border-dashed border-line shrink-0">
        <Text role="header" class="flex-1 text-[17px] font-display text-ink">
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
      <Scroll class="shrink" contentClass="gap-[10px] p-[12px]" keyboardShouldPersistTaps="handled">
        {props.children}
      </Scroll>
      <If when={'footer' in props}>
        <View class="shrink-0 flex-row flex-wrap items-center justify-end gap-2 px-[12px] py-[8px] border-t border-line">
          {props.footer}
        </View>
      </If>
    </Dialog>
  );
}
