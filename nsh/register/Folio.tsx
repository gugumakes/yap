import {
  Canvas,
  computed,
  effect,
  Scroll,
  signal,
  Text,
  View,
  type ScrollRef,
  type ViewRef,
  type WheelEvent,
} from 'nsh';
import { Button as Pressable } from 'nsh/base';
import {
  createWheelArbitrationState,
  resolveHorizontalWheelGesture,
  type IndexedRegisterRow,
} from '../features/register/registerLayout';
import { formatIsoWeekday } from '../lib/date';
import { ledger, t } from '../store';
import { Button, colors } from '../ui';
import { afterLast, ensureRows, selectedIndex, type Day } from './shelfLayout';
import { Slip } from './Slip';

function PasteSlot() {
  return (
    <View
      testID="pending-paste-slot"
      class="flex-row items-center justify-between gap-1 rounded-[2px] border border-accent/70 bg-selected px-2 py-[8px]"
      style={{ borderStyle: 'dashed' }}
    >
      <Text class="text-[13px] font-bold text-accent min-w-0 shrink truncate">
        {t('⇢ Pending paste slot')}
      </Text>
      <Text class="text-[12px] font-bold text-accent">NO.80 PRESS</Text>
    </View>
  );
}

function Paper() {
  return (
    <Canvas
      accessibilityElementsHidden
      class="absolute inset-0"
      draw={(ctx, size) => {
        ctx.fillStyle = colors().ruled;
        for (let y = 23; y < size.height; y += 24) ctx.fillRect(0, y, size.width, 1);
        ctx.fillStyle = colors().margin;
        ctx.fillRect(14, 0, 1, size.height);
      }}
    />
  );
}

const step = 60;

export function Folio(props: {
  item: Day;
  showAuto: boolean;
  width: number;
  preview?: boolean;
  pan: (delta: number) => void;
}) {
  const date = () => props.item.date;
  const day = () => {
    const item = props.item;
    return item.kind === 'day' ? item : null;
  };
  const preview = () =>
    props.preview && ledger.draftDatePreview?.date === date() ? ledger.draftDatePreview : null;
  const draft = () => ledger.activeDraftDate === date();
  const rows = computed<IndexedRegisterRow[]>(() =>
    props.preview
      ? (preview()?.rows ?? []).map((row, rowIndex) => ({ row, rowIndex }))
      : (day()?.sections.flatMap((s) => s.items) ?? []),
  );
  const selected = computed(() => {
    const block = day();
    if (!block || props.preview) return -1;
    const index = selectedIndex();
    if (index < block.startIndex || index > block.endIndex) return -1;
    return rows().findIndex((i) => i.rowIndex === index);
  });
  const rowRefs = new Map<number, ViewRef>();
  effect(() => {
    if (selected() < 0 || !ledger.selectionNavSeq || ledger.activeDraftDate) return;
    const key = selectedIndex();
    const frame = requestAnimationFrame(() =>
      rowRefs.get(key)?.reveal({ horizontal: 'nearest', vertical: 'nearest', animated: false }),
    );
    return () => cancelAnimationFrame(frame);
  });
  const limitKey = () =>
    (ledger.isBookshelfActive
      ? (ledger.openArchiveMonth ?? 'books')
      : 'days:' + ledger.registerPage) +
    ':' +
    date();
  const limit = computed(() => Math.max(ledger.dayRowLimits[limitKey()] ?? step, selected() + 1));
  const clipped = computed(() => rows().slice(0, limit()));
  const continuation = () => {
    const block = day();
    if (!block || block.endIndex + 1 >= afterLast()) return false;
    const scope = ledger.isBookshelfActive ? ledger.archiveMonthRows : ledger.registerRows;
    return !scope.has(block.endIndex + 1);
  };
  const more = () => rows().length > limit() || continuation();
  const editingHere = () =>
    !!ledger.editingTxId && rows().some((i) => i.row.transaction?.id === ledger.editingTxId);
  function expand() {
    const next = limit() + step;
    ledger.dayRowLimits = { ...ledger.dayRowLimits, [limitKey()]: next };
    const start = (day()?.endIndex ?? -1) + 1;
    if (next >= rows().length && continuation())
      ensureRows(start, Math.min(afterLast() - 1, start + 199));
  }
  const count = () => {
    if (props.preview)
      return preview()?.loading ? t('Loading...') : String(preview()?.totalCount ?? 0);
    const block = day();
    if (!block) return t('NEW');
    const { txCount, balanceCount } = block;
    const tx = txCount
      ? txCount +
        (continuation() ? '+' : '') +
        ' ' +
        t(txCount === 1 && !continuation() ? 'tx' : 'txs')
      : '';
    const bal = balanceCount ? balanceCount + ' ' + t(balanceCount === 1 ? 'bal' : 'bals') : '';
    return [tx, bal].filter(Boolean).join(' · ');
  };
  // Keep a vertical gesture inside a busy day through a momentum tail. A
  // fresh wheel stroke on the edge resumes horizontal paging across days.
  let scroll: ScrollRef | undefined;
  const wheelState = createWheelArbitrationState();
  const metrics = { scrollTop: 0, clientHeight: 0, scrollHeight: 0 };
  function wheel(event: WheelEvent) {
    const scale = event.deltaMode === 'lines' ? 36 : 1;
    const deltaX = event.delta.x * scale;
    const deltaY = event.delta.y * scale;
    const result = resolveHorizontalWheelGesture(wheelState, {
      deltaX,
      deltaY,
      shiftKey: event.modifiers.shift,
      colKey: date(),
      columnMetrics: metrics,
      nowMs: Date.now(),
    });
    if (result.action === 'native-vertical') {
      metrics.scrollTop = Math.max(
        0,
        Math.min(metrics.scrollHeight - metrics.clientHeight, metrics.scrollTop + deltaY),
      );
      scroll?.scrollTo({ y: metrics.scrollTop, animated: false });
    } else if (result.action === 'pan-horizontal') props.pan(deltaY);
    else if (result.action === 'native-horizontal') props.pan(deltaX);
  }
  const hover = signal(false);
  return (
    <View
      class="flex-1 overflow-hidden rounded-[3px] border bg-paper"
      classList={{
        'border-line': !draft(),
        'border-accent': draft() && !props.preview,
        'border-warning': props.preview,
      }}
      style={{
        boxShadow: props.preview
          ? '0 6px 22px rgba(28,25,22,0.18)'
          : '0 2px 6px rgba(28,25,22,0.10)',
        borderStyle: props.item.kind === 'draft-day' ? 'dashed' : 'solid',
      }}
      testID={props.preview ? 'out-of-filter-folio-preview' : 'day-' + date()}
    >
      <If when={props.preview}>
        <Text class="text-[12px] text-warning font-bold uppercase bg-warning-soft p-1">
          {t('Out of current filter/page · Read-only preview {0}', date())}
        </Text>
      </If>
      <View class="min-h-0 flex-1" testID={selected() >= 0 ? 'entry-detail' : undefined}>
        <Pressable
          class="flex-row items-center gap-[5px] px-[9px] min-h-[36px] border-b border-strong hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
          classList={{ 'bg-selected': draft() }}
          style={{ paddingVertical: count().length > 10 ? 10 : 5 }}
          testID={'day-header-' + date()}
          accessibilityLabel={t('New Transaction') + ' ' + date()}
          disabled={props.preview || ledger.isMutationsLocked || ledger.busy}
          onMouseEnter={() => hover.set(true)}
          onMouseLeave={() => hover.set(false)}
          onPress={() => ledger.openNewTransaction(date(), ledger.filter.accountPrefix)}
        >
          <Text class="font-display text-[22px] text-ink">{date()}</Text>
          <Text
            class="text-[12px] font-bold uppercase"
            style={{ color: draft() ? colors().accent : colors().secondary }}
          >
            {formatIsoWeekday(date())}
          </Text>
          <View class="min-w-0 flex-1 flex-row flex-wrap justify-end gap-x-[5px] gap-y-px">
            <Text class="text-[12px] text-muted uppercase">{count()}</Text>
            <If when={day()}>
              {(block) => (
                <Text class="text-[12px] text-secondary font-bold">
                  {hover() ? '+ ' + t('New') : '№ ' + String(block().folioNumber).padStart(4, '0')}
                </Text>
              )}
            </If>
          </View>
        </Pressable>
        <View class="h-[3px] border-b border-strong" />
        <Scroll
          class="min-h-0 flex-1"
          contentClass="grow"
          scrollbar={false}
          ref={(node: ScrollRef) => {
            scroll = node;
          }}
          testID={'day-scroll-' + date()}
          onLayout={({ bounds }) => {
            metrics.clientHeight = bounds.size.height;
          }}
          onScroll={({ offset, size, contentSize }) => {
            metrics.scrollTop = offset.y;
            metrics.clientHeight = size.height;
            metrics.scrollHeight = contentSize.height;
            if (offset.y > 0 && offset.y + size.height >= contentSize.height - 60 && more())
              expand();
          }}
        >
          <View
            class="grow"
            onWheel={wheel}
            onLayout={({ bounds }) => {
              metrics.scrollHeight = bounds.size.height;
            }}
          >
            <Paper />
            <View
              class="gap-2 pl-[18px] py-2 pr-2"
              style={{ pointerEvents: props.preview ? 'none' : 'auto' }}
            >
              <If when={preview()?.error}>
                {(msg) => <Text class="text-[13px] text-negative">{msg()}</Text>}
              </If>
              <Each of={clipped()} key={(r) => r.rowIndex}>
                {(r, i) => (
                  <View
                    ref={(node: ViewRef) => {
                      rowRefs.set(r().rowIndex, node);
                    }}
                    classList={{ '-mt-[4px]': i() > 0 && !!r().row.balanceAssertion }}
                  >
                    <Slip
                      row={r().row}
                      index={r().rowIndex}
                      selected={i() === selected()}
                      showAuto={props.showAuto}
                      width={props.width}
                      preview={props.preview}
                    />
                  </View>
                )}
              </Each>
              <If when={draft() && !editingHere()}>
                <PasteSlot />
              </If>
              <If when={more()}>
                <Button
                  small
                  label={t(
                    'Show more ({0} / {1} loaded{2})',
                    clipped().length,
                    rows().length,
                    continuation() ? '+' : '',
                  )}
                  onPress={expand}
                />
              </If>
            </View>
          </View>
        </Scroll>
      </View>
    </View>
  );
}
