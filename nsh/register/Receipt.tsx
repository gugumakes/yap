import { Block, Row } from '../primitives';
import {
  token,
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
  type Signal,
  type ViewRef,
} from 'nsh';
import { Button } from 'nsh/base';
import type { TxKind, TxStatus } from '../api/types';
import type { ActiveModal } from '../ledgerStore';
import { formatPostingLinkLabel } from '../lib/ledger/links';
import { escapeSequence } from '../lib/shortcuts';
import { blocked } from '../controls';
import { ledger, t } from '../store';
import { contentWidth, Hint, Icon } from '../ui';
import { pageCenterOffset } from '../WorkspacePaper';
import { printerWidth } from './registerLayout';

type Mode = Extract<ActiveModal, { kind: 'transaction' }>['mode'];

export function ReceiptHeader(props: {
  mode: Mode;
  link?: string | null;
  kind: Signal<TxKind>;
  status: TxStatus;
  disabled: boolean;
  toggleStatus: () => void;
}) {
  const cleared = () => props.status === 'cleared';
  const exchange = () => props.kind() === 'exchange';
  return (
    <Row class="min-h-[33px] flex-wrap justify-between gap-[5px] border-b border-dashed border-line bg-paper px-[9px] py-1">
      <Row class="gap-[5px]">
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
      </Row>
      <Row class="gap-[5px]">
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
            onPress={() => props.kind.set('standard')}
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
            onPress={() => props.kind.set('exchange')}
          >
            <Icon name="arrow-left-right" tone={exchange() ? 'accent' : 'muted'} size={10} />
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
      </Row>
    </Row>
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
        cx.fillStyle = token('ink');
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
        cx.fillStyle = token('paper');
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
      class="shrink-0 gap-[6px] rounded-t-[8px] border border-b-0 border-bezel-line bg-bezel px-[9px] pt-[5px] pb-2 shadow-[0_-6px_24px] shadow-scrim/28"
    >
      <View class="h-[6px] rounded-[2px] border border-bezel-line bg-press-slot/80" />
      <Row class="h-[18px] gap-[6px]">
        <View class="size-[6px] rounded-[1px] bg-press-lamp shadow-[0_0_5px] shadow-press-lamp/65" />
        <Text class="text-[12px] font-bold text-press-title">NO.80 PRESS</Text>
        <Text class="min-w-0 flex-1 truncate text-[12px] text-press-caption">
          {t('· DOUBLE-ENTRY TICKET')}
        </Text>
        <Button
          class="size-[18px] items-center justify-center rounded-[2px] hover:bg-press-hover focus-visible:ring-1 focus-visible:ring-press-title"
          disabled={props.saving}
          accessibilityLabel={t('Close modal')}
          tooltip={<Hint text={t('Close printer (Esc×2)')} />}
          onPress={() => props.close()}
        >
          <Icon name="x" tone="press-icon" size={13} />
        </Button>
      </Row>
      <Row class="flex-wrap gap-[5px]">
        <Button
          class="h-[27px] justify-center rounded-[2px] border border-bezel-line bg-press-cancel px-[8px] hover:border-press-cancel-edge focus-visible:ring-1 focus-visible:ring-press-title"
          disabled={props.saving}
          onPress={() => props.close()}
        >
          <Text class="text-[13px] font-bold text-press-cancel-ink">{t('Cancel')}</Text>
        </Button>
        <View class="ml-auto flex-row gap-[5px]">
          <If when={props.mode !== 'refund'}>
            <Button
              testID="tx-save-next"
              class="h-[27px] justify-center rounded-[2px] border border-press-next-edge bg-press-next px-[8px] hover:border-press-next-hover-edge hover:bg-press-next-hover disabled:opacity-50 focus-visible:ring-1 focus-visible:ring-press-title"
              disabled={busy()}
              onPress={() => props.submit(true)}
            >
              <Text class="text-[13px] font-bold text-press-next-ink">{t('Save & New')}</Text>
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
      </Row>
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
  const width = () => Math.min(printerWidth(windowSize().width), windowSize().width - 16);
  const left = () => {
    // The shelf positions its selected day relative to the page, not the window.
    const centered = (windowSize().width - width()) / 2;
    if (ledger.activePage !== 'transactions' || contentWidth() < width() + 24)
      return Math.floor(centered);
    return Math.floor(
      centered + pageCenterOffset(windowSize().width) + ledger.printerHorizontalShiftPx,
    );
  };
  const dock = createMotion({
    enter: { keyframes: { translateY: [78, 0], opacity: [0.7, 1] }, duration: 180 },
  });
  const feed = createMotion();
  const escape = escapeSequence();
  effect(() => {
    escape.reset();
    if (blocked()) return;
    return keymap.bind('escape', () => (escape.press() ? props.close() : Keyboard.dismiss()), {
      when: 'always',
    });
  });
  let height = 360;
  effect(() => {
    void props.feed;
    void feed.play({ keyframes: { translateY: [height, 0] }, duration: 280, easing: 'easeOut' });
  });
  return (
    <View class="absolute inset-0" style={{ pointerEvents: 'box-none' }}>
      <Block
        when={ledger.activePage !== 'transactions'}
        class="absolute inset-0 bg-scrim/15"
        focusable={false}
        onPress={() => props.close()}
      />
      <View
        role="dialog"
        accessibilityLabel={props.title}
        testID="transaction-form"
        class="absolute"
        onKeyDown={({ key }) => {
          if (key !== 'Escape') escape.reset();
        }}
        onFocusIn={escape.reset}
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
              class="shrink border-x border-strong bg-slip shadow-[0_-4px_18px] shadow-paper-shade/14"
              keyboardShouldPersistTaps="handled"
              scrollable={scrollTicket()}
              style={{ maxHeight: paperHeight() }}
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
