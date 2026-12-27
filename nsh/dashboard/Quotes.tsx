import { Canvas, computed, effect, resource, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import type { FxHistoryDto, OverviewDto } from '../api/types';
import { formatSignedPct } from '../lib/charts/format';
import { daysBetweenIso } from '../lib/date';
import { ledger, t } from '../store';
import { colors, Hint, Icon } from '../ui';
import { axisFont, ChartTooltip, Stamp } from './Paper';

function historyLayout(history: FxHistoryDto, width: number) {
  const pts = history.points;
  const left = 44;
  const right = Math.max(54, width - 10);
  const values = pts.map((pt) => Number(pt.rate));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const decimals = max < 0.1 ? 4 : max < 2 ? 3 : 2;
  const margin = Math.max(max - min, Math.abs(max) * 0.02, 0.0001) * 0.22;
  const lo = Math.max(0, min - margin);
  const hi = max + margin;
  const y = (value: number) => 10 + (82 * (hi - value)) / (hi - lo);
  const first = pts[0]?.date ?? '';
  const last = pts.at(-1)?.date ?? '';
  const days = pts.length > 1 ? Math.max(1, daysBetweenIso(first, last)) : 1;
  const points = pts.map((pt, i) => ({
    ...pt,
    x:
      pts.length === 1
        ? (left + right) / 2
        : left + ((right - left) * daysBetweenIso(first, pt.date)) / days,
    y: y(values[i]!),
  }));
  const ticks = [...new Set([min, max])].map((v) => ({ y: y(v), label: v.toFixed(decimals) }));
  return { left, right, points, ticks, first, last };
}

function HistoryChart(props: { history: FxHistoryDto }) {
  const width = signal(268);
  const active = signal<number | null>(null);
  const graph = computed(() => historyLayout(props.history, width()));
  const base = () => props.history.baseCurrency;
  const counter = () => props.history.displayCurrency;
  return (
    <View
      testID={'fx-history-chart-' + base()}
      accessibilityLabel={t('12-month history')}
      class="rounded-[3px] border border-dashed border-line bg-paper px-[8px] py-[6px] gap-[3px]"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-[5px]">
        <Stamp>
          1 {base()} → {counter()}
        </Stamp>
        <View class="flex-row gap-[5px]">
          <If when={props.history.minRate && props.history.maxRate}>
            <Text class="text-muted text-[12px]">
              {props.history.minRate}–{props.history.maxRate}
            </Text>
          </If>
          <If when={props.history.changePct !== null}>
            <Text
              class="text-[12px] font-bold"
              style={{
                color:
                  props.history.changePct! > 0
                    ? colors().positive
                    : props.history.changePct! < 0
                      ? colors().negative
                      : colors().secondary,
              }}
            >
              {formatSignedPct(props.history.changePct!, 2)}
            </Text>
          </If>
        </View>
      </View>
      <If
        when={props.history.points.length}
        else={
          <Text class="py-[13px] text-center text-muted text-[13px]">
            {t('No local FX quotes on or before {0}.', props.history.asOfDate)}
          </Text>
        }
      >
        <View
          role="group"
          accessibilityLabel={t('{0} to {1} FX rate history', base(), counter())}
          class="h-[112px]"
          onLayout={({ bounds }) => width.set(bounds.size.width)}
        >
          <Canvas
            class="absolute inset-0 pointer-events-none"
            accessibilityElementsHidden
            draw={(cx) => {
              const { left, right, points, ticks, first, last } = graph();
              const c = colors();
              cx.textAlign = 'right';
              cx.font = axisFont;
              cx.fillStyle = c.muted;
              cx.strokeStyle = c.line;
              cx.setLineDash([2, 3]);
              for (const tick of ticks) {
                cx.beginPath();
                cx.moveTo(left, tick.y);
                cx.lineTo(right, tick.y);
                cx.stroke();
                cx.fillText(tick.label, left - 5, tick.y + 3, left - 3);
              }
              if (first !== last) cx.fillText(last, right, 108);
              cx.textAlign = 'left';
              cx.fillText(first, left, 108);
              cx.strokeStyle = c.accent;
              cx.lineWidth = 1.75;
              points.forEach((point, i) => {
                if (!i) return;
                const prev = points[i - 1]!;
                cx.setLineDash(i === points.length - 1 && point.isStale ? [3, 2] : []);
                cx.beginPath();
                cx.moveTo(prev.x, prev.y);
                cx.lineTo(point.x, point.y);
                cx.stroke();
              });
              cx.setLineDash([]);
              cx.lineWidth = 1.4;
              points.forEach((point, i) => {
                cx.fillStyle = active() === i ? c.accent : point.isStale ? c.warningSoft : c.paper;
                cx.strokeStyle = point.isStale ? c.warning : c.accent;
                cx.fillRect(point.x - 2.5, point.y - 2.5, 5, 5);
                cx.strokeRect(point.x - 2.5, point.y - 2.5, 5, 5);
              });
            }}
          />
          <Each of={graph().points} key={(point) => point.date}>
            {(point, i) => (
              <Pressable
                class="absolute size-[18px] focus-visible:ring-1 focus-visible:ring-accent"
                style={{ left: point().x - 9, top: point().y - 9 }}
                accessibilityLabel={point().date + ': ' + point().rate}
                tooltip={
                  <ChartTooltip title={point().date}>
                    <Text class="text-[14px] text-ink font-bold tabular-nums">
                      1 {base()} = {point().rate} {counter()}
                    </Text>
                    <Text
                      class={
                        point().isStale ? 'text-[12px] text-warning' : 'text-[12px] text-muted'
                      }
                    >
                      {point().isStale
                        ? t('STALE QUOTE (exceeds workspace threshold)')
                        : t('Local prices/*.toml')}
                    </Text>
                  </ChartTooltip>
                }
                onFocusIn={() => active.set(i())}
                onFocusOut={() => active.set(null)}
                onMouseEnter={() => active.set(i())}
                onMouseLeave={() => active.set(null)}
                onPress={() => active.set(i())}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function History(props: { currency: string; asOfDate: string }) {
  const history = resource(
    () => ({
      currency: props.currency,
      asOfDate: props.asOfDate,
      version: ledger.summary?.snapshotVersion,
    }),
    async ({ currency, asOfDate, version }) => {
      const req = { currency, asOfDate, rangeMonths: 12 };
      const res = await ledger.api.readFxHistoryVersioned?.(req);
      if (!res) return ledger.api.getFxHistory(req);
      if (res.snapshotVersion !== version) throw Error('STALE_SNAPSHOT Refresh FX history');
      return res.data;
    },
  );
  const error = () => history.error();
  return (
    <View testID={'fx-history-drawer-' + props.currency} class="pt-[3px] pb-[8px]">
      <If
        when={history.state() === 'ready' ? history() : null}
        else={
          <Text
            class="text-[12px] text-center py-[8px] rounded-[2px] border border-dashed"
            classList={{
              'text-negative border-negative/60 bg-negative-soft': !!error(),
              'text-muted border-line bg-paper': !error(),
            }}
          >
            {error() ? String(error()) : t('Loading {0} history…', props.currency)}
          </Text>
        }
      >
        {(value) => <HistoryChart history={value()} />}
      </If>
    </View>
  );
}

export function Quotes(props: { data: OverviewDto; showRates?: () => void }) {
  const selected = signal<string | null>(null);
  effect(() => {
    if (selected() !== null && !props.data.fxQuotes.some((quote) => quote.currency === selected()))
      selected.set(null);
  });
  return (
    <View
      testID="dashboard-fx-quotes"
      class="rounded-[2px] border border-line bg-slip px-[11px] py-[9px] shadow-sm"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-[6px] mb-[6px] pb-[5px] border-b border-line border-dashed">
        <Pressable
          onPress={() => props.showRates?.()}
          accessibilityLabel={t('Exchange rates')}
          class="hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
        >
          <Stamp>{t('FX QUOTE TAPE · {0}', props.data.displayCurrency)}</Stamp>
        </Pressable>
        <Pressable
          testID="fx-sync-btn"
          busy={ledger.fxSyncing}
          disabled={ledger.fxSyncing || ledger.isMutationsLocked || ledger.busy}
          class="flex-row items-center gap-[3px] border rounded-[1.5px] border-line bg-paper px-[5px] py-[1.5px] hover:border-strong disabled:opacity-40 focus-visible:ring-1 focus-visible:ring-accent"
          onPress={() => void ledger.syncLatestFxRates()}
        >
          <Icon
            name="refresh"
            size={12}
            color={ledger.fxSyncing ? colors().accent : colors().secondary}
          />
          <Text class="text-[12px] font-bold text-secondary" style={{ lineHeight: 17 }}>
            {ledger.fxSyncing ? t('Syncing…') : t('Sync rates')}
          </Text>
        </Pressable>
      </View>
      <If when={ledger.lastFxSync}>
        {(sync) => (
          <View
            testID="fx-sync-status"
            class="mb-[6px] rounded-[1.5px] border border-dashed px-[6px] py-[5px]"
            accessibilityLiveRegion="polite"
            classList={{
              'border-warning/60 bg-warning-soft': !!sync().missingCurrencies.length,
              'border-positive/60 bg-positive-soft': !sync().missingCurrencies.length,
            }}
          >
            <View class="flex-row flex-wrap justify-between gap-x-[6px]">
              <Text class="text-secondary text-[13px]">
                {sync().syncedCount > 0
                  ? t('Synced {0} → {1}', sync().syncedCount, sync().priceFile)
                  : t('No rates written ({0})', sync().date)}
              </Text>
              <If when={sync().provider}>
                <Text class="text-muted text-[13px]">{sync().provider}</Text>
              </If>
            </View>
            <If when={sync().missingCurrencies.length}>
              <Text class="text-warning text-[13px] mt-[2px] font-bold">
                {t('Unmatched: {0}', sync().missingCurrencies.join(', '))}
              </Text>
            </If>
          </View>
        )}
      </If>
      <If when={props.data.fxQuotes.length}>
        <View testID="fx-quotes-table">
          <View class="flex-row items-center pb-[5px] border-b border-dashed border-line">
            <View class="w-[78px]">
              <Stamp muted>{t('CCY')}</Stamp>
            </View>
            <View class="flex-1 items-end">
              <Stamp muted>{t('Rate')}</Stamp>
            </View>
            <View class="w-[92px] items-end">
              <Stamp muted>{t('Quote Date')}</Stamp>
            </View>
          </View>
          <Each of={props.data.fxQuotes} key={(quote) => quote.currency}>
            {(quote, index) => {
              const currency = () => quote().currency;
              const stale = () => quote().isStale;
              const active = () => selected() === currency();
              return (
                <View classList={{ 'border-t border-dashed border-line/75': index() > 0 }}>
                  <Pressable
                    testID={'fx-quote-row-' + currency()}
                    accessibilityLabel={t('Toggle {0} FX quote history', currency())}
                    accessibilityState={{ expanded: active() }}
                    tooltip={stale() ? <Hint text={t('Stale FX quote')} /> : undefined}
                    class="flex-row items-center py-[5px] focus-visible:ring-1 focus-visible:ring-accent"
                    classList={{ 'bg-selected': active(), 'hover:bg-hover': !active() }}
                    onPress={() => selected.set(active() ? null : currency())}
                  >
                    <View class="w-[78px] flex-row items-center">
                      <Text class="font-bold text-ink text-[13px] shrink truncate">
                        {currency()}
                      </Text>
                      <If when={stale()}>
                        <Text
                          class="ml-[3px] border border-dashed border-warning/60 rounded-[1.5px] px-[3px] text-[11px] text-warning font-bold bg-warning-soft"
                          style={{ lineHeight: 17 }}
                        >
                          {t('STALE')}
                        </Text>
                      </If>
                    </View>
                    <Text
                      class="flex-1 text-right tabular-nums text-[16px] font-display text-ink"
                      style={{ lineHeight: 23, numberOfLines: 1 }}
                      adjustsFontSizeToFit
                      accessibilityLabel={
                        quote().rate === null ? t('No rate for {0}', currency()) : undefined
                      }
                    >
                      {quote().rate ?? ''}
                    </Text>
                    <Text
                      class="w-[92px] text-right text-[13px]"
                      classList={{ 'text-warning font-bold': stale(), 'text-muted': !stale() }}
                    >
                      {quote().quoteDate ?? ''}
                    </Text>
                  </Pressable>
                  <If when={active()}>
                    <History currency={currency()} asOfDate={props.data.asOfDate} />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
      <If when={props.data.missingFxCurrencies.length}>
        <Text class="mt-[6px] pt-[5px] border-t border-dashed border-line text-[13px] font-bold text-negative">
          {t(
            'Unpriced currencies excluded from totals: {0}',
            props.data.missingFxCurrencies.join(', '),
          )}
        </Text>
      </If>
    </View>
  );
}
