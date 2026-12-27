import { Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { formatMonthShort, formatMonthFull } from '../features/register/registerLayout';
import { ledger, t } from '../store';
import { Icon, colors, Hint } from '../ui';
import type { Spine } from './shelfLayout';

export function VerticalLabel(props: { text: string; color: string; strong?: boolean }) {
  return (
    <View class="min-h-0 flex-1 items-center justify-center overflow-hidden">
      <Text
        class="w-[180px] text-center text-[12px] truncate"
        classList={{ 'font-bold': props.strong }}
        style={{ color: props.color, rotate: '90deg' }}
      >
        {props.text}
      </Text>
    </View>
  );
}

export function BookSpine(props: { item: Spine }) {
  const bucket = () => props.item.bucket;
  const open = () => props.item.kind === 'opened-book-cover';
  const draft = () => props.item.kind === 'closed-spine' && !!props.item.isDraftVolume;
  const target = () => !open() && ledger.activeDraftDate?.slice(0, 7) === props.item.yearMonth;
  const title = () =>
    open()
      ? t('FOLD BOOK')
      : draft()
        ? t('DRAFT LEDGER')
        : t('{0} FOLIO', formatMonthFull(bucket().month).toUpperCase());
  const ink = () => (open() ? colors().bookOpenInk : draft() ? colors().accent : colors().ink);
  const secondary = () =>
    open() ? colors().bookOpenInk : target() ? colors().accent : colors().secondary;
  const band = () => (open() ? colors().bookOpenInk : draft() ? colors().accent : colors().strong);
  const landed = () => ledger.lastPastedTx?.date.slice(0, 7) === props.item.yearMonth && !open();
  return (
    <Pressable
      class="flex-1 rounded-[3px] border py-[9px] focus-visible:ring-2 focus-visible:ring-accent"
      classList={{
        'hover:-translate-y-[6px] transition-transform duration-150': !open(),
        'bg-book-open-cover border-book-open-cover px-[6px]': open(),
        'border-strong bg-book-cloth hover:border-secondary hover:bg-book-cloth-hover pl-[8px] pr-[11px]':
          !open() && !target(),
        'border-accent bg-paper pl-[8px] pr-[11px]': target(),
      }}
      style={{
        borderStyle: draft() ? 'dashed' : 'solid',
        boxShadow: '2px 4px 10px rgba(24,19,12,0.13)',
      }}
      testID={'month-' + props.item.yearMonth}
      accessibilityLabel={
        open()
          ? t('Fold book')
          : t(
              'Open {0} {1} ledger ({2} {3}, {4} {5})',
              formatMonthFull(bucket().month),
              bucket().year,
              bucket().txCount,
              t('Transactions'),
              bucket().dayCount,
              t('Days'),
            )
      }
      accessibilityState={{ expanded: open() }}
      onPress={() => void ledger.toggleArchiveMonth(props.item.yearMonth)}
    >
      <If when={!open() && !draft()}>
        <View class="absolute inset-y-0 left-0 w-[5px] bg-ink/5" />
        <View class="absolute inset-y-0 right-0 w-[5px] rounded-r-[2px] border-l border-strong bg-paper" />
      </If>
      <View class="h-[5px] border-y opacity-80" style={{ borderColor: band() }} />
      <View
        class="mt-[6px] items-center justify-center gap-[4px] rounded-[1.5px] border py-[7px]"
        classList={{
          'border-strong bg-slip': !open() && !target(),
          'border-accent bg-selected': target(),
          'border-transparent py-0 gap-[2px]': open(),
        }}
        style={{ borderStyle: draft() ? 'dashed' : 'solid' }}
      >
        <If when={!open()}>
          <View class="absolute inset-x-0 top-0 h-[2px] bg-ink/10" />
          <View class="absolute inset-y-0 left-0 w-px bg-ink/10" />
        </If>
        <Text class="text-[11px]" style={{ color: secondary(), opacity: open() ? 0.7 : 1 }}>
          {bucket().year}
        </Text>
        <Text class="font-display text-[26px]" style={{ color: open() ? ink() : colors().ink }}>
          {String(bucket().month).padStart(2, '0')}
        </Text>
        <Text
          class="text-[12px] font-bold truncate"
          style={{ color: secondary(), opacity: open() ? 0.85 : 1 }}
        >
          {formatMonthShort(bucket().month)}
        </Text>
      </View>
      <If when={target()}>
        <Text
          class="mt-1 rounded-[1.5px] border border-accent bg-selected py-px text-center text-[11px] font-bold text-accent"
          style={{ borderStyle: 'dashed' }}
        >
          {draft() ? t('NEW VOL') : t('TARGET')}
        </Text>
      </If>
      <If
        when={open()}
        else={<VerticalLabel text={title()} color={secondary()} strong={draft()} />}
      >
        <View class="min-h-0 flex-1 items-center justify-center gap-[6px] opacity-80">
          <View class="h-[65px] items-center justify-center">
            <Text
              class="w-[112px] text-center text-[11px] font-bold text-book-open-ink"
              style={{ rotate: '90deg' }}
            >
              {title()}
            </Text>
          </View>
          <Icon name="chevron-left" size={12} color={ink()} />
        </View>
      </If>
      <View class="items-center gap-[6px] pb-[7px]">
        <If when={!open() && (bucket().pendingCount || bucket().failedAssertionCount)}>
          <View class="flex-row gap-1">
            <If when={bucket().pendingCount}>
              <View
                class="size-[6px] rounded-[1px] bg-warning"
                tooltip={<Hint text={t('{0} pending', bucket().pendingCount)} />}
              />
            </If>
            <If when={bucket().failedAssertionCount}>
              <View
                class="size-[6px] rounded-[1px] bg-negative"
                tooltip={
                  <Hint text={t('{0} EOD balance mismatch', bucket().failedAssertionCount)} />
                }
              />
            </If>
          </View>
        </If>
        <Text class="text-[13px] font-bold" style={{ color: ink() }}>
          {draft() ? '0 tx' : String(bucket().txCount + bucket().balanceCount)}
        </Text>
        <Text class="text-[11px] uppercase" style={{ color: open() ? ink() : colors().muted }}>
          {draft() ? t('empty') : t('{0}d', bucket().dayCount)}
        </Text>
      </View>
      <View class="h-[5px] border-y opacity-80" style={{ borderColor: band() }} />
      <If when={landed()}>
        <Text class="absolute -top-1 right-1 rounded-[2px] bg-positive px-1 text-[12px] font-bold text-slip">
          {ledger.lastPastedTx?.mutationKind === 'update' ? '✓' : '+1'}
        </Text>
      </If>
    </Pressable>
  );
}
