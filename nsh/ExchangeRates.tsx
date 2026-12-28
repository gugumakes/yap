import { computed, signal, Text, View } from 'nsh';
import { Row, Body, Caption, ConditionalText, Figure, Note, Warning } from './primitives';
import { Button as Pressable } from 'nsh/base';
import { Grid, Line, Plot } from 'nsh/base/plot';
import type { FxHistoryDto } from './api/types';
import { formatSignedPct } from '../src/lib/charts/format';
import { daysBetweenIso } from '../src/lib/date';
import { fxHistory } from './fxHistory';
import { ledger, t } from './store';
import { Button, Empty, Icon, Modal } from './ui';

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
      <Row class="flex-wrap gap-2">
        <Caption class="grow">{t('12-month history')}</Caption>
        <Body when={props.history.changePct !== null} class="font-semibold">
          {formatSignedPct(props.history.changePct!, 2)}
        </Body>
      </Row>
      <If
        when={points().length}
        else={<Empty text={t('No rate for {0}', props.history.baseCurrency)} />}
      >
        <Figure>
          {point()?.date} · {point()?.rate} {props.history.displayCurrency}
        </Figure>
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
            <Caption>{points()[0]?.date}</Caption>
            <Caption>{points().at(-1)?.date}</Caption>
          </View>
        </If>
      </If>
    </View>
  );
}

function History(props: { currency: string }) {
  const history = fxHistory(props);
  const error = () => {
    const err = history.error();
    return err instanceof Error ? err.message : String(err ?? '');
  };
  return (
    <If
      when={history.state() === 'ready' ? history() : null}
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
          <Caption class="grow">
            {t('As of')} · {ledger.effectiveAsOfDate}
          </Caption>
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
      <Note>{t('Value of one unit in {0}', display())}</Note>
      <Empty
        when={!ledger.overview?.fxQuotes.length}
        text={t('No foreign currencies to sync (base {0})', display())}
      />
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
                  <Caption>{quote().quoteDate ?? t('No quote')}</Caption>
                </View>
                <ConditionalText when={quote().isStale} class="text-xs text-warning">
                  {t('STALE')}
                </ConditionalText>
                <Text class="text-base tabular-nums text-ink">{quote().rate ?? '—'}</Text>
                <Icon name={open() ? 'chevron-up' : 'chevron-down'} tone="muted" size={16} />
              </Pressable>
              <If when={open()}>
                <History currency={quote().currency} />
              </If>
            </View>
          );
        }}
      </Each>
      <Warning when={ledger.overview?.missingFxCurrencies.length}>
        {t('Missing rates')} · {ledger.overview?.missingFxCurrencies.join(', ')}
      </Warning>
      <If when={ledger.lastFxSync}>
        {(result) => (
          <Note>
            {result().date} · {result().priceFile} · {t('{0} rates', result().syncedCount)}
          </Note>
        )}
      </If>
    </Modal>
  );
}
