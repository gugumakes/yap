import {
  Canvas,
  createMotion,
  effect,
  Keyboard,
  keyboardFrame,
  keymap,
  safeArea,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
  type JSX,
  type ViewRef,
} from 'nsh';
import { Button } from 'nsh/base';
import type { TxKind, TxStatus } from '../api/types';
import type { ActiveModal } from '../ledgerStore';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { DOUBLE_ESC_WINDOW_MS } from '../lib/shortcuts';
import { blocked } from '../controls';
import { ledger, t } from '../store';
import { colors, Hint, Icon } from '../ui';

type Mode = Extract<ActiveModal, { kind: 'transaction' }>['mode'];

export function ReceiptHeader(props: {
  mode: Mode;
  link?: string | null;
  kind: TxKind;
  status: TxStatus;
  disabled: boolean;
  setKind: (value: TxKind) => void;
  toggleStatus: () => void;
}) {
  const cleared = () => props.status === 'cleared';
  const exchange = () => props.kind === 'exchange';
  return (
    <View class="min-h-[33px] flex-row flex-wrap items-center justify-between gap-[5px] border-b border-dashed border-line bg-paper px-[9px] py-1">
      <View class="flex-row items-center gap-[5px]">
        <View
          class={`h-[22px] justify-center rounded-[2px] border border-dashed px-[5px] ${props.mode === 'edit' || props.mode === 'refund' ? 'border-accent/55 bg-selected' : 'border-ink/45 bg-subtle'}`}
        >
          <Text
            class={`text-[12px] font-bold ${props.mode === 'edit' || props.mode === 'refund' ? 'text-accent' : 'text-ink'}`}
          >
            {t(
              props.mode === 'edit'
                ? 'EDIT'
                : props.mode === 'duplicate'
                  ? 'DUP'
                  : props.mode === 'refund'
                    ? 'REFUND'
                    : 'NEW',
            )}
          </Text>
        </View>
        <If when={props.mode === 'refund' ? props.link : null}>
          {(link) => <Text class="text-xs text-accent">{formatPostingLinkLabel(link())}</Text>}
        </If>
      </View>
      <View class="flex-row items-center gap-[5px]">
        <View
          role="group"
          accessibilityLabel={t('Kind')}
          class="h-[22px] flex-row rounded-[2px] border border-line bg-slip"
        >
          <Button
            class={`justify-center px-[6px] border-r border-line focus-visible:ring-1 focus-visible:ring-accent ${exchange() ? 'hover:bg-hover' : 'bg-ink'}`}
            testID={exchange() ? undefined : 'transaction-kind'}
            accessibilityLabel={t('Standard')}
            selected={!exchange()}
            disabled={props.disabled}
            onPress={() => props.setKind('standard')}
          >
            <Text class={`font-bold text-[12px] ${exchange() ? 'text-muted' : 'text-slip'}`}>
              {t('Standard')}
            </Text>
          </Button>
          <Button
            class={`flex-row items-center gap-[3px] px-[6px] focus-visible:ring-1 focus-visible:ring-accent ${exchange() ? 'bg-selected' : 'hover:bg-hover'}`}
            testID={exchange() ? 'transaction-kind' : undefined}
            accessibilityLabel={t('Exchange')}
            selected={exchange()}
            disabled={props.disabled}
            onPress={() => props.setKind('exchange')}
          >
            <Icon
              name="arrow-left-right"
              color={exchange() ? colors().accent : colors().muted}
              size={10}
            />
            <Text class={`font-bold text-[12px] ${exchange() ? 'text-accent' : 'text-muted'}`}>
              {t('Exchange')}
            </Text>
          </Button>
        </View>
        <Button
          testID="transaction-status"
          class={`h-[22px] flex-row items-center gap-[5px] rounded-[2px] border border-dashed px-[6px] hover:opacity-80 focus-visible:ring-1 focus-visible:ring-accent ${cleared() ? 'border-positive/55 bg-positive-soft' : 'border-warning/55 bg-warning-soft'}`}
          accessibilityLabel={t('Status') + ' · ' + t(cleared() ? 'Cleared' : 'Pending')}
          accessibilityState={{ pressed: cleared() }}
          disabled={props.disabled}
          onPress={() => props.toggleStatus()}
        >
          <View class={`size-[5px] rounded-[1px] ${cleared() ? 'bg-positive' : 'bg-warning'}`} />
          <Text
            class={`text-[12px] font-bold uppercase ${cleared() ? 'text-positive' : 'text-warning'}`}
          >
            {t(cleared() ? 'Cleared' : 'Pending')}
          </Text>
        </Button>
      </View>
    </View>
  );
}

// An identifying mark, stable across edits and unrelated to the user's memo.
export function Barcode(props: { seed: string }) {
  return (
    <Canvas
      accessibilityElementsHidden
      class="h-[14px] w-[52px] opacity-55"
      draw={(cx, size) => {
        let hash = 2166136261;
        for (let i = 0; i < props.seed.length; i++) {
          hash ^= props.seed.charCodeAt(i);
          hash = Math.imul(hash, 16777619);
        }
        const bars = [];
        let x = 0;
        for (let i = 0; i < 18; i++) {
          const bit = (hash >>> i) & 3;
          const width = bit === 0 ? 1 : bit === 3 ? 2.5 : 1.5;
          bars.push({ x, width });
          x += width + (i % 3 === 0 ? 2 : 1.25);
        }
        cx.scale(size.width / x, 1);
        cx.fillStyle = colors().ink;
        for (const bar of bars) cx.fillRect(bar.x, 1, bar.width, 12);
      }}
    />
  );
}

function TearEdge() {
  return (
    <Canvas
      accessibilityElementsHidden
      class="h-[5px] shrink-0"
      draw={(cx, size) => {
        cx.fillStyle = colors().paper;
        cx.beginPath();
        cx.moveTo(0, size.height);
        for (let x = 0; x < size.width; x += 8) {
          cx.lineTo(x, 0);
          cx.lineTo(x + 4, 4);
          cx.lineTo(x + 8, 0);
        }
        cx.lineTo(size.width, size.height);
        cx.closePath();
        cx.fill();
      }}
    />
  );
}

interface PrinterProps {
  mode: Mode;
  saving: boolean;
  close: () => void;
  submit: (again: boolean) => void;
}

function PrinterBase(props: PrinterProps) {
  const busy = () => props.saving || ledger.isMutationsLocked || ledger.busy;
  const action = () =>
    props.saving
      ? t('Saving...')
      : props.mode === 'refund'
        ? t('Save Refund')
        : props.mode === 'edit'
          ? t('Save Changes')
          : windowSize().width < 390
            ? t('Save')
            : t('Save Transaction');
  return (
    <View
      testID="pos-printer-base"
      class="shrink-0 gap-[6px] rounded-t-[8px] border border-b-0 border-bezel-line bg-bezel px-[9px] pt-[5px] pb-2"
      style={{ boxShadow: '0 -6px 24px rgba(0,0,0,0.28)' }}
    >
      <View class="h-[6px] rounded-[2px] border border-bezel-line bg-black/80" />
      <View class="h-[18px] flex-row items-center gap-[6px]">
        <View
          class="size-[6px] rounded-[1px] bg-[#4ec493]"
          style={{ boxShadow: '0 0 5px rgba(78,196,147,0.65)' }}
        />
        <Text class="text-[12px] font-bold text-[#efe9dc]">NO.80 PRESS</Text>
        <Text class="min-w-0 flex-1 truncate text-[12px] text-[#8f8679]">
          {t('· DOUBLE-ENTRY TICKET')}
        </Text>
        <Button
          class="size-[18px] items-center justify-center rounded-[2px] hover:bg-[#35322e] focus-visible:ring-1 focus-visible:ring-[#efe9dc]"
          disabled={props.saving}
          accessibilityLabel={t('Close modal')}
          tooltip={<Hint text={t('Close printer (Esc×2)')} />}
          onPress={() => props.close()}
        >
          <Icon name="x" color="#b8b0a1" size={13} />
        </Button>
      </View>
      <View class="flex-row flex-wrap items-center gap-[5px]">
        <Button
          class="h-[27px] justify-center rounded-[2px] border border-bezel-line bg-[#292724] px-[8px] hover:border-[#524c44] focus-visible:ring-1 focus-visible:ring-[#efe9dc]"
          disabled={props.saving}
          onPress={() => props.close()}
        >
          <Text class="text-[13px] font-bold text-[#cfc7b8]">{t('Cancel')}</Text>
        </Button>
        <View class="ml-auto flex-row gap-[5px]">
          <If when={props.mode !== 'refund'}>
            <Button
              testID="tx-save-next"
              class="h-[27px] justify-center rounded-[2px] border border-[#595249] bg-[#312e29] px-[8px] hover:border-[#787064] hover:bg-[#3b3731] disabled:opacity-50 focus-visible:ring-1 focus-visible:ring-[#efe9dc]"
              disabled={busy()}
              onPress={() => props.submit(true)}
            >
              <Text class="text-[13px] font-bold text-[#f4efe4]">{t('Save & New')}</Text>
            </Button>
          </If>
          <Button
            testID="entry-submit"
            busy={props.saving}
            class="h-[27px] flex-row items-center justify-center gap-[5px] rounded-[3px] border border-slip bg-slip px-[9px] hover:bg-paper disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent"
            disabled={busy()}
            onPress={() => props.submit(false)}
          >
            <Icon name="scissors" size={12} />
            <Text class="text-[13px] font-bold text-ink">{action()}</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

export function Receipt(
  props: PrinterProps & {
    title: string;
    feed: number;
    header: JSX.Element;
    focusedPosting: () => ViewRef | undefined;
    children: JSX.Element;
    footer: JSX.Element;
  },
) {
  const bottom = () => Math.max(safeArea().bottom, keyboardFrame().height);
  const available = () => windowSize().height - safeArea().top - bottom() - 8;
  const paperHeight = () =>
    Math.max(0, Math.min(available() - 100, Math.max(320, available() - 184)));
  const headerHeight = signal(0);
  const footerHeight = signal(0);
  const postingSpace = () => paperHeight() - headerHeight() - footerHeight();
  // Keep both regions mounted when the keyboard moves. Only one owns scrolling.
  const scrollTicket = () => postingSpace() < 120;
  effect(() => {
    // Keyboard and measured header/footer changes can also switch the scroll owner.
    void postingSpace();
    if (!props.focusedPosting()) return;
    const frame = requestAnimationFrame(() =>
      props.focusedPosting()?.reveal({ vertical: 'nearest', animated: false }),
    );
    return () => cancelAnimationFrame(frame);
  });
  const width = () => Math.min(windowSize().width >= 1200 ? 424 : 396, windowSize().width - 16);
  const left = () =>
    Math.floor(
      (windowSize().width - width()) / 2 +
        (ledger.activePage === 'transactions' ? ledger.printerHorizontalShiftPx : 0),
    );
  const dock = createMotion({
    enter: { keyframes: { translateY: [78, 0], opacity: [0.7, 1] }, duration: 180 },
  });
  const feed = createMotion();
  let lastEscape = 0;
  effect(() => {
    lastEscape = 0;
    if (blocked()) return;
    return keymap.bind(
      'escape',
      () => {
        const now = Date.now();
        if (lastEscape && now - lastEscape <= DOUBLE_ESC_WINDOW_MS) {
          lastEscape = 0;
          props.close();
        } else {
          lastEscape = now;
          Keyboard.dismiss();
        }
      },
      { when: 'always' },
    );
  });
  let height = 360;
  effect(() => {
    void props.feed;
    void feed.play({ keyframes: { translateY: [height, 0] }, duration: 280, easing: 'easeOut' });
  });
  return (
    <View class="absolute inset-0" style={{ pointerEvents: 'box-none' }}>
      <If when={ledger.activePage !== 'transactions'}>
        <View
          class="absolute inset-0 bg-black/15"
          focusable={false}
          onPress={() => props.close()}
        />
      </If>
      <View
        role="dialog"
        accessibilityLabel={props.title}
        testID="transaction-form"
        class="absolute"
        onKeyDown={({ key }) => {
          if (key !== 'Escape') lastEscape = 0;
        }}
        onFocusIn={() => {
          lastEscape = 0;
        }}
        style={{
          ...dock.style,
          left: left(),
          width: width(),
          bottom: bottom(),
          maxHeight: available(),
        }}
      >
        <View class="shrink overflow-hidden px-2 pt-2">
          <View
            testID="pos-rising-receipt"
            class="shrink"
            style={feed.style}
            onLayout={({ bounds }) => {
              height = bounds.size.height;
            }}
          >
            <TearEdge />
            <Scroll
              testID="tx-receipt-scroll"
              class="shrink border-x border-strong bg-slip"
              keyboardShouldPersistTaps="handled"
              scrollable={scrollTicket()}
              style={{
                boxShadow: '0 -4px 18px rgba(28,25,22,0.14)',
                maxHeight: paperHeight(),
              }}
            >
              <View
                class="shrink-0"
                onLayout={({ bounds }) => headerHeight.set(bounds.size.height)}
              >
                {props.header}
              </View>
              <Scroll
                testID="tx-postings"
                keyboardShouldPersistTaps="handled"
                scrollable={!scrollTicket()}
                style={{ maxHeight: scrollTicket() ? undefined : postingSpace() }}
              >
                {props.children}
              </Scroll>
              <View
                class="shrink-0"
                onLayout={({ bounds }) => footerHeight.set(bounds.size.height)}
              >
                {props.footer}
              </View>
            </Scroll>
          </View>
        </View>
        <PrinterBase
          mode={props.mode}
          saving={props.saving}
          close={props.close}
          submit={props.submit}
        />
      </View>
    </View>
  );
}
