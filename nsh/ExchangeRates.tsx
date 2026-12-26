import { computed, effect, signal, Text, View } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { Grid, Line, Plot } from 'nsh/base/plot';
import type { FxHistoryDto } from '../src/api/types';
import { formatSignedPct } from '../src/lib/charts/format';
import { daysBetweenIso } from '../src/lib/date';
import { ledger, t } from './store';
import { Button, colors, Empty, Icon, Modal } from './ui';

function HistoryPlot(props: { history: FxHistoryDto }) {
  const points = () => props.history.points;
  const hovered = signal<number | null>(null);
  const point = () => points()[hovered() ?? points().length - 1];
  const domain = computed<[number, number]>(() => {
    const min = Number(props.history.minRate);
    const max = Number(props.history.maxRate);
    const margin = Math.max(max - min, max * 0.02, 0.0001) * 0.22;
    return [Math.max(0, min - margin), max + margin];
  });
  const data = computed(() =>
    points().map((p) => ({
      rate: Number(p.rate),
      day: daysBetweenIso(points()[0]!.date, p.date),
    })),
  );
  return (
    <View class="gap-2 p-4 rounded-[3px] bg-subtle">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-muted text-xs grow">{t('12-month history')}</Text>
        <If when={props.history.changePct !== null}>
          <Text class="text-sm font-semibold text-ink">
            {formatSignedPct(props.history.changePct!, 2)}
          </Text>
        </If>
      </View>
      <If
        when={points().length}
        else={<Empty text={t('No rate for {0}', props.history.baseCurrency)} />}
      >
        <Text class="text-sm text-ink tabular-nums">
          {point()?.date} · {point()?.rate} {props.history.displayCurrency}
        </Text>
        <If when={points().length > 1}>
          <Plot
            class="h-28"
            data={data()}
            accessibilityLabel={t('12-month history')}
            xScale={{ type: 'linear' }}
            yScale={{ type: 'linear', domain: domain() }}
            onHoverChange={({ index }) => hovered.set(index)}
            crossLineClass="bg-muted/40 w-px h-full"
            dotClass="size-3 rounded-full border-2 border-paper bg-accent"
          >
            <Grid ticks={3} class="stroke-line" />
            <Line
              x="day"
              y="rate"
              curve="linear"
              class="stroke-accent stroke-2"
              dot={data().length < 24}
              dotClass="bg-accent size-1.5 rounded-full"
            />
          </Plot>
          <View class="flex-row justify-between gap-1">
            <Text class="text-xs text-muted">{points()[0]?.date}</Text>
            <Text class="text-xs text-muted">{points().at(-1)?.date}</Text>
          </View>
        </If>
      </If>
    </View>
  );
}

function History(props: { currency: string }) {
  const history = signal<FxHistoryDto | null>(null);
  const error = signal('');
  effect(() => {
    const version = ledger.summary?.snapshotVersion;
    let current = true;
    error.set('');
    history.set(null);
    void ledger.api
      .getFxHistory({
        currency: props.currency,
        asOfDate: ledger.effectiveAsOfDate,
        rangeMonths: 12,
      })
      .then((result) => {
        if (current && version === ledger.summary?.snapshotVersion) history.set(result);
      })
      .catch((err) => {
        if (current) error.set(err instanceof Error ? err.message : String(err));
      });
    return () => {
      current = false;
    };
  });
  return (
    <If
      when={history()}
      else={
        <Text class={error() ? 'text-negative text-sm' : 'text-muted text-sm'}>
          {error() || t('Loading…')}
        </Text>
      }
    >
      {(value) => <HistoryPlot history={value()} />}
    </If>
  );
}

export function ExchangeRates(props: { onClose: () => void }) {
  const selected = signal<string | null>(null);
  const display = () => ledger.overview?.displayCurrency ?? ledger.summary?.displayCurrency;
  return (
    <Modal
      title={t('Exchange rates')}
      onClose={props.onClose}
      width={540}
      footer={
        <>
          <Text class="text-muted text-xs grow">
            {t('As of')} · {ledger.effectiveAsOfDate}
          </Text>
          <Button
            testID="fx-sync-btn"
            icon="refresh"
            tone="primary"
            disabled={ledger.fxSyncing || ledger.isMutationsLocked || ledger.busy}
            label={ledger.fxSyncing ? t('Syncing…') : t('Sync rates')}
            onPress={() => ledger.syncLatestFxRates()}
          />
        </>
      }
    >
      <Text class="text-muted text-sm">{t('Value of one unit in {0}', display())}</Text>
      <If when={!ledger.overview?.fxQuotes.length}>
        <Empty text={t('No foreign currencies to sync (base {0})', display())} />
      </If>
      <Each of={ledger.overview?.fxQuotes ?? []} key={(q) => q.currency}>
        {(quote) => {
          const open = () => selected() === quote().currency;
          return (
            <View class="gap-2">
              <Pressable
                accessibilityLabel={t('Toggle {0} FX quote history', quote().currency)}
                accessibilityState={{ expanded: open() }}
                class="flex-row items-center gap-3 p-2 rounded-[3px] hover:bg-subtle"
                onPress={() => selected.set(open() ? null : quote().currency)}
              >
                <View class="flex-1 gap-1">
                  <Text class="text-base font-semibold text-ink">{quote().currency}</Text>
                  <Text class="text-xs text-muted">{quote().quoteDate ?? t('No quote')}</Text>
                </View>
                <If when={quote().isStale}>
                  <Text class="text-xs text-warning">{t('STALE')}</Text>
                </If>
                <Text class="text-base tabular-nums text-ink">{quote().rate ?? '—'}</Text>
                <Icon
                  name={open() ? 'chevron-up' : 'chevron-down'}
                  color={colors().muted}
                  size={16}
                />
              </Pressable>
              <If when={open()}>
                <History currency={quote().currency} />
              </If>
            </View>
          );
        }}
      </Each>
      <If when={ledger.overview?.missingFxCurrencies.length}>
        <Text class="text-warning text-sm">
          {t('Missing rates')} · {ledger.overview?.missingFxCurrencies.join(', ')}
        </Text>
      </If>
      <If when={ledger.lastFxSync}>
        {(result) => (
          <Text class="text-sm text-muted">
            {result().date} · {result().priceFile} · {t('{0} rates', result().syncedCount)}
          </Text>
        )}
      </If>
    </Modal>
  );
}
