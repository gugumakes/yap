import {
  cleanup,
  computed,
  effect,
  linkedSignal,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ScrollRef,
  type WheelEvent,
} from 'nsh';
import {
  findHorizontalItemIndexForRow,
  type DayColumnDensity,
  type BookshelfLedgerItem,
} from '../features/register/registerLayout';
import { trackScroll } from '../runtime';
import { ledger, t } from '../store';
import { Button, contentWidth, colors, Icon } from '../ui';
import { BookSpine, VerticalLabel } from './Spine';
import { Folio } from './Folio';
import {
  afterLast,
  ensureRows,
  first,
  registerItems,
  selectedIndex,
  shelfLayout,
  sidePad,
} from './shelfLayout';

// A store write can start another render. Skip stale work if the effect
// reruns or the shelf is disposed before this turn finishes.
function afterCommit(run: () => void) {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) run();
  });
  return () => {
    cancelled = true;
  };
}

function EmptyShelf() {
  return (
    <View class="flex-1 items-center justify-center gap-2">
      <View
        class="rounded-[3px] border border-strong bg-paper p-3"
        style={{ borderStyle: 'dashed' }}
      >
        <Icon name="filter" size={20} color={colors().muted} />
      </View>
      <Text class="font-display text-[19px] text-ink">{t('No matching register entries')}</Text>
      <Text class="max-w-[330px] text-[15px] text-muted text-center">
        {t('Adjust your active filters or press New to type a transaction slip.')}
      </Text>
      <If when={ledger.hasActiveFilter}>
        <Button label={t('Clear all filters')} onPress={() => void ledger.resetFilter()} />
      </If>
    </View>
  );
}

function Column(props: {
  item: BookshelfLedgerItem;
  width: number;
  showAuto: boolean;
  pan: (delta: number) => void;
}) {
  const spine = () => {
    const item = props.item;
    return item.kind === 'closed-spine' || item.kind === 'opened-book-cover' ? item : null;
  };
  const day = () => {
    const item = props.item;
    return item.kind === 'day' || item.kind === 'draft-day' ? item : null;
  };
  return (
    <>
      <If when={spine()}>{(item) => <BookSpine item={item()} />}</If>
      <If when={day()}>
        {(item) => (
          <Folio width={props.width} item={item()} showAuto={props.showAuto} pan={props.pan} />
        )}
      </If>
      <If when={props.item.kind === 'month-divider'}>
        <View class="flex-1 rounded-[2px] bg-subtle border border-line">
          <VerticalLabel
            strong
            color={colors().muted}
            text={props.item.kind === 'month-divider' ? props.item.label : ''}
          />
        </View>
      </If>
      <If when={props.item.kind === 'opened-book-endcap'}>
        <View
          class="flex-1 rounded-r-[3px] border border-strong border-l-0 bg-book-cloth"
          style={{ boxShadow: '2px 2px 6px rgba(28,25,22,0.1)' }}
        />
      </If>
      <If when={props.item.kind === 'opened-book-error'}>
        <View
          class="flex-1 items-center justify-center rounded-[3px] border border-negative bg-paper gap-3 p-4"
          style={{ borderStyle: 'dashed' }}
        >
          <Text class="text-[13px] text-negative">
            {props.item.kind === 'opened-book-error' ? props.item.message : ''}
          </Text>
          <Button label={t('Retry')} onPress={() => void ledger.reloadOpenArchiveMonth()} />
          <Button label={t('Fold book')} onPress={() => ledger.closeArchiveMonth()} />
        </View>
      </If>
      <If when={props.item.kind === 'skeleton'}>
        <View class="flex-1 bg-paper rounded-[3px] border border-line p-3 gap-2">
          <Text class="text-[13px] text-muted">{t('Loading...')}</Text>
          <If when={ledger.refreshError}>
            <Button
              small
              label={t('Retry')}
              onPress={() => {
                const item = props.item;
                if (item.kind === 'skeleton') ensureRows(item.startIndex, item.startIndex);
              }}
            />
          </If>
          <View class="bg-slip rounded-[2px] border border-line h-[88px]" />
          <View class="bg-slip rounded-[2px] border border-line h-[88px]" />
        </View>
      </If>
    </>
  );
}

export function Shelf(props: { density: DayColumnDensity; showAuto: boolean }) {
  const position = trackScroll('register');
  let scroller: ScrollRef | undefined;
  const viewport = signal(contentWidth());
  const height = signal(0);
  const items = computed(registerItems);
  const layout = computed(() => shelfLayout(items(), props.density, viewport()));
  function clamp(x: number) {
    return Math.round(Math.max(0, Math.min(layout().width - viewport(), x)));
  }
  // Manual scrolling overrides the navigation target until the selection or
  // layout changes. Derive the window before mounting any new day columns.
  let scrollX = 0;
  const offset = linkedSignal(() => {
    void ledger.selectionNavSeq;
    void ledger.archiveMonthOpenSeq;
    void ledger.sortDirection;
    void ledger.activeArchiveYear;
    void ledger.registerPage;
    const { columns, dock, target, cover, reserve } = layout();
    const focus = ledger.activeModal.kind === 'transaction' && columns[target];
    if (focus) return clamp(focus.x - dock.targetLeftPx);
    const column = columns[findHorizontalItemIndexForRow(items(), selectedIndex())];
    if (!column) return clamp(cover ? cover.x - sidePad : 0);
    const left = column.x - sidePad - (cover ? reserve : 0);
    const right = column.x + column.width + sidePad - viewport();
    return clamp(left < scrollX || right > scrollX ? left : scrollX);
  });
  effect(() => {
    if (!height()) return;
    const x = offset();
    if (x === scrollX) return;
    scrollX = x;
    scroller?.scrollTo({ x, animated: false });
  });
  // Buffer one day on each side, independent of screen width. Keep the
  // spines mounted for month navigation and the sticky cover.
  const visible = computed(
    () => {
      const buffer = layout().dayWidth;
      const left = offset() - buffer,
        right = offset() + viewport() + buffer;
      return layout().columns.filter(
        (c) =>
          c.item.kind === 'closed-spine' ||
          c.item.kind === 'opened-book-cover' ||
          (c.x + c.width >= left && c.x <= right),
      );
    },
    {
      // Keep keyed children untouched while the same columns remain in range.
      equals: (a, b) => a.length === b.length && a.every((column, i) => column === b[i]),
    },
  );
  function pan(delta: number) {
    offset.set(clamp(offset() + delta));
  }
  function wheel(event: WheelEvent) {
    const scale = event.deltaMode === 'lines' ? 36 : 1;
    pan(
      (Math.abs(event.delta.x) > Math.abs(event.delta.y) ? event.delta.x : event.delta.y) * scale,
    );
  }
  function coverX(x: number) {
    const { end, reserve, cover } = layout();
    if (!reserve || !cover || !end) return x;
    return Math.max(x, Math.min(end.x - reserve, offset() + sidePad));
  }
  const shift = computed(() => layout().dock.printerShiftFromCenterPx);
  effect(() => {
    const x = shift();
    if (untracked(() => ledger.printerHorizontalShiftPx) === x) return;
    return afterCommit(() => {
      ledger.printerHorizontalShiftPx = x;
    });
  });
  cleanup(() => {
    ledger.printerHorizontalShiftPx = 0;
  });
  effect(() => {
    if (
      ledger.loading ||
      ledger.refreshError ||
      ledger.archiveMonthLoading ||
      ledger.archiveMonthError
    )
      return;
    const gaps = visible()
      .map((c) => c.item)
      .filter((item) => item.kind === 'skeleton');
    if (gaps.length)
      return afterCommit(() => {
        for (const gap of gaps)
          ensureRows(gap.startIndex, Math.min(gap.endIndex, gap.startIndex + 199));
      });
  });
  effect(() => {
    const selected = selectedIndex();
    if (
      height() &&
      selected >= first() &&
      selected < afterLast() &&
      !ledger.getSelectedRow() &&
      !ledger.archiveMonthLoading &&
      !ledger.refreshError
    )
      return afterCommit(() => ensureRows(selected, selected));
  });
  return (
    <View
      class="min-h-0 flex-1 overflow-hidden bg-canvas"
      onLayout={({ bounds }) => {
        viewport.set(bounds.size.width);
        height.set(bounds.size.height);
      }}
    >
      <Scroll
        horizontal
        testID="register-list"
        class="flex-1"
        scrollbar={false}
        ref={(node: ScrollRef) => {
          scroller = node;
          position.ref(node);
        }}
        onScroll={(event) => {
          position.onScroll(event);
          scrollX = event.offset.x;
          if (offset() !== scrollX) offset.set(scrollX);
        }}
      >
        <View
          class="relative"
          style={{ width: layout().width, height: height() }}
          onWheel={wheel}
          accessibilityLabel={t('Transaction Register')}
        >
          <If when={!items().length && !ledger.loading}>
            <EmptyShelf />
          </If>
          <If when={ledger.loading}>
            <Text class="p-4 text-[13px] text-muted">{t('Loading...')}</Text>
          </If>
          <Each of={visible()} key={(c) => c.item.key}>
            {(c) => (
              <View
                class="absolute top-2 bottom-2"
                style={{
                  left: c().item.kind === 'opened-book-cover' ? coverX(c().x) : c().x,
                  width: c().width,
                  zIndex: c().item.kind === 'opened-book-cover' ? 2 : 0,
                }}
              >
                <Column item={c().item} width={c().width} showAuto={props.showAuto} pan={pan} />
              </View>
            )}
          </Each>
        </View>
      </Scroll>
      <If when={layout().preview}>
        {(date) => (
          <View
            class="absolute top-2 bottom-2"
            style={{ width: layout().dayWidth, left: layout().dock.targetLeftPx }}
          >
            <Folio
              width={layout().dayWidth}
              preview
              item={{ kind: 'draft-day', date: date(), key: 'preview' }}
              showAuto={props.showAuto}
              pan={pan}
            />
          </View>
        )}
      </If>
    </View>
  );
}
