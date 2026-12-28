import { token, Canvas, Path2D, resource, signal, Text, View } from 'nsh';
import { Block, Row, ConditionalText, FinePrint, Meta, Secondary } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import type { OverviewDto, UpcomingExpenseItemDto, ValuedTotalDto } from '../api/types';
import { autoAllocationNotice, fmt } from '../../src/features/budgets/budgetSeries';
import { valuation } from '../reports/parts';
import { formatValuedFull } from '../../src/lib/charts/format';
import * as dates from '../../src/lib/date';
import { currencySymbol, defaultDisplayDecimals, formatAmountDisplay } from '../../src/lib/decimal';
import { formatCompactCurrencyList } from '../../src/lib/ledger/currency';
import { ledger, t } from '../store';
import { Swatch, Hint } from '../ui';
import { Link, Stamp } from './Paper';
import { Quotes } from './Quotes';

type Data = { data: OverviewDto };
const visible = 5;
const runway = () => void ledger.openAnalytics('activity');

function amount(total: ValuedTotalDto) {
  if (total.nativeBreakdown.length !== 1) return formatValuedFull(total);
  const leg = total.nativeBreakdown[0]!;
  return (
    currencySymbol(leg.currency) +
    formatAmountDisplay(leg.amount, { minDecimals: defaultDisplayDecimals(leg.currency) })
  );
}

function Expense(props: { item: UpcomingExpenseItemDto; asOfDate: string; first: boolean }) {
  const date = () => props.item.date;
  const days = () => dates.daysBetweenIso(props.asOfDate, date());
  const kind = () => props.item.kind;
  return (
    <Pressable
      testID={'upcoming-expense-row-' + props.item.id}
      tooltip={
        <Hint
          text={[
            date(),
            props.item.account,
            formatCompactCurrencyList(props.item.total.nativeBreakdown),
          ].join(' · ')}
        />
      }
      class="gap-[2px] py-[5px] px-[3px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
      classList={{ 'border-t border-line/75 border-dashed': !props.first }}
      onPress={() => void ledger.drillToFutureDate(date())}
    >
      <Row class="gap-[6px]">
        <Swatch
          color={token(
            kind() === 'recurring' ? 'warning' : kind() === 'installment' ? 'accent' : 'muted',
          )}
        />
        <Text class="flex-1 text-[14px] text-ink font-bold truncate leading-[20px]">
          {props.item.label}
        </Text>
        <Text class="text-[14px] text-ink font-bold">{amount(props.item.total)}</Text>
      </Row>
      <Row class="pl-[11px] gap-[5px]">
        <FinePrint class="leading-[17px]">
          {dates.isValidIsoDate(date())
            ? dates.formatCalendarDate(new Date(date() + 'T00:00:00Z'), 'shortDate')
            : date()}
        </FinePrint>
        <View class="flex-1 items-start">
          <If
            when={kind() === 'scheduled'}
            else={
              <Text class="text-[12px] text-secondary uppercase border border-line border-dashed rounded-[1.5px] px-[3px]">
                {kind() === 'installment' ? t('inst') : t('rep')}
              </Text>
            }
          >
            <FinePrint class="truncate">{props.item.account.replace(/^[^:]*:/, '')}</FinePrint>
          </If>
        </View>
        <Text
          class="text-[12px]"
          classList={{ 'text-warning font-bold': days() <= 7, 'text-muted': days() > 7 }}
        >
          {days() <= 0 ? t('Today') : days() === 1 ? t('Tomorrow') : t('in {0}d', days())}
        </Text>
      </Row>
    </Pressable>
  );
}

function Upcoming(props: Data) {
  const expanded = signal(false);
  const total = () => props.data.upcomingExpensesTotal;
  const count = () => props.data.upcomingExpensesCount;
  const items = () => props.data.upcomingExpenses;
  const extra = () => items().length > visible;
  const incomplete = () => count() > items().length;
  const stamp = () => (count() ? valuation(total()) : null);
  return (
    <View testID="upcoming-expenses-board">
      <View
        testID="upcoming-expenses-note"
        class="bg-slip border border-line rounded-[2px] px-[11px] pt-[11px] pb-[9px] shadow-sm"
      >
        <Canvas
          class="absolute inset-0 pointer-events-none"
          accessibilityElementsHidden
          draw={(cx, size) => {
            cx.fillStyle = token('ruled');
            for (let y = 23; y < size.height; y += 24) cx.fillRect(0, y, size.width, 1);
          }}
        />
        <Canvas
          testID="upcoming-paperclip"
          class="absolute -top-[10px] right-[14px] w-4 h-[26px] pointer-events-none"
          accessibilityElementsHidden
          draw={(cx, size) => {
            cx.scale(size.width / 18, size.height / 30);
            cx.lineCap = 'round';
            cx.lineJoin = 'round';
            cx.lineWidth = 1.65;
            cx.strokeStyle = token('clip');
            cx.globalAlpha = 0.82;
            cx.stroke(new Path2D('M4.5 10.5V5.8A4.5 4.5 0 0 1 13.5 5.8V10.5'));
            cx.globalAlpha = 1;
            cx.stroke(
              new Path2D('M13.5 10.2V22.2A3.4 3.4 0 0 1 6.7 22.2V8.8A2.15 2.15 0 0 1 11 8.8V18.8'),
            );
            cx.lineWidth = 0.55;
            cx.strokeStyle = token('clip-shine');
            cx.globalAlpha = 0.65;
            cx.stroke(
              new Path2D('M13.1 10.6V22A3.1 3.1 0 0 1 7.1 22V9A1.85 1.85 0 0 1 10.6 9V18.4'),
            );
          }}
        />
        <Row class="justify-between gap-[6px] pr-[19px]">
          <Stamp>{t('UPCOMING EXPENSES')}</Stamp>
          <Link testID="upcoming-runway-link" label={t('Runway →')} onPress={runway} />
        </Row>
        <View class="mt-[5px] pb-[6px] mb-[6px] border-b border-dashed border-line">
          <View class="flex-row items-baseline justify-between gap-[6px] flex-wrap">
            <FinePrint class="leading-[17px]">
              {t('6M · {0}', count() === 0 ? t('No payments due') : t('{0} due', count()))}
            </FinePrint>
            <View class="flex-row items-baseline gap-[5px]">
              <If when={stamp()}>
                {(mark) => (
                  <Text
                    testID="upcoming-valuation-stamp"
                    accessibilityLabel={mark().detail ?? undefined}
                    class="px-[3px] py-px border border-dashed rounded-[1.5px] font-bold text-[11px]"
                    classList={{
                      'border-negative/60 bg-negative-soft text-negative':
                        mark().tone === 'negative',
                      'border-warning/60 bg-warning-soft text-warning': mark().tone === 'warning',
                    }}
                  >
                    {mark().label}
                  </Text>
                )}
              </If>
              <Text
                testID="upcoming-expenses-total"
                class="font-display text-[19px] tabular-nums leading-[18px]"
                style={{ color: token(total().status === 'unvalued' ? 'muted' : 'ink') }}
                accessibilityLabel={formatCompactCurrencyList(total().nativeBreakdown)}
              >
                {count() ? formatValuedFull(total()) : '--'}
              </Text>
            </View>
          </View>
          <ConditionalText
            when={count() > 0 && total().missingCurrencies.length > 0}
            testID="upcoming-missing-fx"
            class="text-[12px] font-bold text-negative mt-[3px]"
          >
            {t('Excluding unpriced: {0}', total().missingCurrencies.join(', '))}
          </ConditionalText>
        </View>
        <If
          when={items().length === 0}
          else={
            <View testID="upcoming-expenses-list">
              <Each of={expanded() ? items() : items().slice(0, visible)} key={(entry) => entry.id}>
                {(item, index) => (
                  <Expense item={item()} first={!index()} asOfDate={props.data.asOfDate} />
                )}
              </Each>
              <Row
                when={extra() || incomplete()}
                class="mt-[5px] pt-[5px] flex-wrap gap-[5px] justify-between border-t border-line border-dashed"
              >
                <If when={extra()}>
                  <Link
                    testID="upcoming-toggle-more"
                    label={expanded() ? t('Show fewer') : t('+{0} more', items().length - visible)}
                    onPress={() => expanded.update((value) => !value)}
                  />
                </If>
                <FinePrint
                  when={incomplete() && (expanded() || !extra())}
                  testID="upcoming-loaded-summary"
                >
                  {t('{0} of {1}', items().length, count())}
                </FinePrint>
                <If when={incomplete()}>
                  <Link
                    testID="upcoming-monthly-runway-link"
                    label={t('Monthly runway →')}
                    onPress={runway}
                  />
                </If>
              </Row>
            </View>
          }
        >
          <View testID="upcoming-expenses-empty" class="py-[6px] gap-[6px] items-start">
            <Secondary class="leading-[20px]">
              {t('No scheduled expenses after {0}.', props.data.asOfDate)}
            </Secondary>
            <Pressable
              testID="upcoming-schedule-btn"
              disabled={ledger.isMutationsLocked}
              class="rounded-[1.5px] border border-dashed border-line bg-paper px-[6px] py-[3px] hover:border-strong disabled:opacity-45 focus-visible:ring-1 focus-visible:ring-accent"
              onPress={() => ledger.openNewTransaction(dates.nudgeIsoDate(props.data.asOfDate, 1))}
            >
              <Secondary class="font-bold leading-[20px]">{t('+ Schedule expense')}</Secondary>
            </Pressable>
          </View>
        </If>
      </View>
    </View>
  );
}

function Audit(props: Data) {
  // Only the overview cutoff applies here. Do not move the budget view's own date.
  const budget = resource(
    () =>
      ledger.summary?.hasAutoAllocateRules
        ? { date: props.data.asOfDate, version: ledger.summary.snapshotVersion }
        : null,
    async ({ date, version }) => {
      const snapshot = await ledger.api.getBudgetOverview({ asOfDate: date });
      if (snapshot.snapshotVersion !== version || snapshot.asOfDate !== date) return [];
      return snapshot.envelopes.flatMap((env) => {
        if (env.archived && (!env.archivedAt || env.archivedAt <= date)) return [];
        const notice = autoAllocationNotice(env);
        return notice ? [{ env, ...notice }] : [];
      });
    },
  );
  const notices = () => (budget.state() === 'ready' ? (budget() ?? []) : []);
  const pending = () => props.data.pendingTxCount;
  const count = () =>
    Number(pending() > 0) +
    props.data.failedAssertions.length +
    notices().length +
    Number(!!budget.error());
  return (
    <Block
      when={count()}
      testID="dashboard-audit-stamps"
      class="mt-[3px] border border-line bg-slip rounded-[2px] px-[11px] pt-[9px] pb-[8px] shadow-sm"
    >
      <Canvas
        class="absolute -top-[9px] right-[14px] w-5 h-[18px] pointer-events-none"
        testID="audit-alert-badge"
        accessibilityElementsHidden
        draw={(cx) => {
          const marker = new Path2D(
            'M8.7 1.85a1.5 1.5 0 0 1 2.6 0l7.15 12.6A1.5 1.5 0 0 1 17.15 16.7H2.85a1.5 1.5 0 0 1-1.3-2.25L8.7 1.85Z',
          );
          cx.fillStyle = token('negative');
          cx.fill(marker);
          cx.strokeStyle = token('slip');
          cx.lineWidth = 1.35;
          cx.lineJoin = 'round';
          cx.stroke(marker);
          cx.lineCap = 'round';
          cx.lineWidth = 1.65;
          cx.stroke(new Path2D('M10 6.2v4.3M10 13.2v.01'));
        }}
      />
      <Row class="mb-[5px] pb-[5px] pr-[19px] justify-between border-b border-dashed border-line gap-[6px]">
        <Stamp>{t('Audit Stamps')}</Stamp>
        <FinePrint>
          {count()} {count() === 1 ? t('notice') : t('notices')}
        </FinePrint>
      </Row>
      <If when={pending()}>
        <Pressable
          testID="dashboard-pending-attention"
          class="flex-row gap-[6px] items-center px-[3px] py-[6px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
          onPress={() => void ledger.drillToTransactions({ status: 'pending' })}
        >
          <View class="size-[5px] rounded-[1px] bg-warning" />
          <Text class="flex-1 text-[14px] font-bold text-ink leading-[20px]">
            {t(
              '{0} pending {1}',
              pending(),
              pending() === 1 ? t('transaction') : t('transactions'),
            )}
          </Text>
          <Stamp muted>{t('Review →')}</Stamp>
        </Pressable>
      </If>
      <ConditionalText when={budget.error()} class="py-[6px] text-[13px] text-warning" role="alert">
        {t('Could not check automatic funding.')}
      </ConditionalText>
      <Each of={notices()} key={(notice) => notice.env.id}>
        {(notice, index) => (
          <Pressable
            testID={'dashboard-auto-allocate-' + notice().env.id}
            class="gap-[2px] px-[3px] py-[6px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
            classList={{ 'border-t border-line border-dashed': index() > 0 || pending() > 0 }}
            onPress={() => void ledger.reviewBudgetEnvelope(notice().env, props.data.asOfDate)}
          >
            <View class="flex-row flex-wrap justify-between gap-x-[6px]">
              <Text class="font-bold text-ink text-[13px]">{notice().label}</Text>
              <Text class="font-bold text-warning text-[13px]">
                {fmt(notice().amount, notice().env.currency)} {notice().env.currency}
              </Text>
            </View>
            <Meta class="truncate">
              {notice().env.project ?? t('General')} / {notice().env.name} · {props.data.asOfDate}
            </Meta>
          </Pressable>
        )}
      </Each>
      <Each of={props.data.failedAssertions} key={(a) => a.id}>
        {(item, index) => (
          <Pressable
            testID={'dashboard-assertion-' + item().id}
            class="gap-[2px] px-[3px] py-[6px] hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent"
            classList={{
              'border-t border-line border-dashed':
                index() > 0 || pending() > 0 || notices().length > 0,
            }}
            onPress={() => void ledger.openAccountView(item().account)}
          >
            <Row class="flex-wrap gap-[5px]">
              <View class="size-[5px] rounded-[1px] bg-negative/80" />
              <Secondary class="font-bold grow">{t('EOD MISMATCH')}</Secondary>
              <Text class="font-bold text-negative text-[13px]">
                Δ {formatAmountDisplay(item().difference, { showPlus: true })} {item().currency}
              </Text>
            </Row>
            <Meta class="pl-[11px] truncate">
              {item().account} ({item().date})
            </Meta>
          </Pressable>
        )}
      </Each>
    </Block>
  );
}

export function Notes(props: Data) {
  return (
    <>
      <Upcoming data={props.data} />
      <If when={props.data.fxQuotes.length > 0 || props.data.fxCoverageStatus !== 'complete'}>
        <Quotes data={props.data} />
      </If>
      <Audit data={props.data} />
    </>
  );
}
