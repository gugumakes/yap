import { token, Canvas, computed, signal, Text, View, type CanvasRenderingContext2D } from 'nsh';
import { Block, Row, FinePrint, Meta, Secondary } from '../primitives';
import { Button as Pressable } from 'nsh/base';
import type { DashboardMonthPointDto, OverviewDto, ValuedTotalDto } from '../api/types';
import { formatAxisTick, formatValuedFull as money } from '../../src/lib/charts/format';
import { formatShortMonthTick } from '../../src/lib/date';
import { formatCompactCurrencyList } from '../../src/lib/ledger/currency';
import { Choices, Gauge, monthOptions, toggleMonth, Valuation } from '../reports/parts';
import { choices, ledger, resetOn, t } from '../store';
import { contentWidth } from '../ui';
import {
  breakdownRows,
  chartLayout,
  savingsRate,
  type BreakdownMode,
  type ChartMode,
} from './model';
import { axisFont, ChartTooltip, Link } from './Paper';

// Preserve chart choices across drill-downs but reset them with the workspace.
function chartPreference<T>(initial: T) {
  return resetOn(() => ledger.workspaceEpoch, initial);
}
const chartMode = chartPreference<ChartMode>('cashflow');
const showRate = chartPreference(false);
const breakdownMode = chartPreference<BreakdownMode>('expenses');
type Geometry = ReturnType<typeof chartLayout>;
type Context = CanvasRenderingContext2D;

function hatch(cx: Context, x: number, y: number, w: number, h: number) {
  cx.save();
  cx.beginPath();
  cx.rect(x, y, w, h);
  cx.clip();
  cx.strokeStyle = token('ink');
  cx.lineWidth = 1.2;
  cx.beginPath();
  // Five points perpendicular to a 45-degree line.
  for (let offset = 0; offset < w + h; offset += 5 * Math.SQRT2) {
    cx.moveTo(x + offset, y);
    cx.lineTo(x + offset - h, y + h);
  }
  cx.stroke();
  cx.restore();
}

function bar(
  cx: Context,
  x: number,
  width: number,
  bar: Geometry['columns'][number]['income'],
  expense: boolean,
  dim: boolean,
) {
  if (!bar.height) return;

  cx.save();
  cx.globalAlpha = dim ? 0.35 : expense ? 1 : 0.92;
  const { top, height, missing, stale } = bar;
  if (!missing) {
    if (expense) hatch(cx, x, top, width, height);
    else {
      cx.fillStyle = token('positive');
      cx.fillRect(x, top, width, height);
    }
  }
  if (missing || stale || expense) {
    cx.strokeStyle = token(missing ? 'negative' : expense ? 'ink' : 'warning');
    cx.setLineDash(missing ? [2, 2] : stale ? [3, 2] : []);
    cx.strokeRect(x, top, width, height);
  }
  cx.restore();
}

function draw(cx: Context, geo: Geometry, active: number | null) {
  const { width, left, right, ticks, rateTicks, columns, worth, gap, barWidth } = geo;
  cx.font = axisFont;
  cx.textBaseline = 'middle';
  cx.textAlign = 'right';
  for (const tick of ticks) {
    const baseline = !worth && tick.value === 0;
    cx.strokeStyle = token(baseline ? 'strong' : 'line');
    cx.setLineDash(baseline ? [] : [2, 3]);
    cx.beginPath();
    cx.moveTo(left, tick.y);
    cx.lineTo(width - right, tick.y);
    cx.stroke();
    cx.fillStyle = token('muted');
    cx.fillText(formatAxisTick(tick.value), left - 8, tick.y, left - 9);
  }
  cx.setLineDash([]);
  cx.textAlign = 'left';
  cx.fillStyle = token('accent');
  for (const tick of rateTicks)
    cx.fillText(Math.round(tick.value) + '%', width - right + 6, tick.y, right - 6);
  cx.textAlign = 'center';
  columns.forEach((col, i) => {
    if (!worth) {
      if (i === active) {
        cx.fillStyle = token('hover');
        cx.globalAlpha = 0.45;
        cx.fillRect(col.left, 14, col.right - col.left, 152);
        cx.globalAlpha = 1;
      }
      const dim = active !== null && i !== active;
      bar(cx, col.x - barWidth - gap, barWidth, col.income, false, dim);
      bar(cx, col.x + gap, barWidth, col.expenses, true, dim);
    }
    if (col.label) {
      cx.fillStyle = token(i === active ? 'ink' : 'muted');
      cx.fillText(formatShortMonthTick(col.point.month), col.x, 155);
    }
    if (worth && col.worthY === null) {
      cx.fillStyle = token('negative');
      cx.fillText('?', col.x, 83);
    }
  });
  if (!worth && !rateTicks.length) return;
  const line = token(worth ? 'ink' : 'accent');
  cx.strokeStyle = line;
  cx.lineWidth = 1.75;
  cx.setLineDash(worth ? [] : [4, 2]);
  cx.beginPath();
  let continuous = false;
  for (const col of columns) {
    const y = worth ? col.worthY : col.rateY;
    if (y !== null) {
      if (continuous) cx.lineTo(col.x, y);
      else cx.moveTo(col.x, y);
    }
    continuous = y !== null;
  }
  cx.stroke();
  cx.setLineDash([]);
  cx.lineWidth = 1.5;
  columns.forEach((col, i) => {
    const y = worth ? col.worthY : col.rateY;
    if (y === null) return;
    cx.fillStyle = i === active ? line : token('paper');
    cx.fillRect(col.x - 3, y - 3, 6, 6);
    cx.strokeRect(col.x - 3, y - 3, 6, 6);
  });
}

function ValuationLine(props: { label: string; total: ValuedTotalDto; plus?: boolean }) {
  return (
    <View class="gap-[2px]">
      <Row class="justify-between gap-[14px]">
        <Secondary>{props.label}</Secondary>
        <Text class="text-[13px] tabular-nums text-right font-bold text-ink">
          {money(props.total, { showPlus: props.plus })}
        </Text>
      </Row>
      <Valuation plain total={props.total} />
    </View>
  );
}

function MonthTooltip(props: { point: DashboardMonthPointDto; cash: boolean }) {
  const rate = () => savingsRate(props.point.savingsRatePctExact);
  return (
    <ChartTooltip title={props.point.month}>
      <If
        when={props.cash}
        else={<ValuationLine label={t('Net Worth')} total={props.point.netWorth} />}
      >
        <ValuationLine label={t('Income')} total={props.point.income} plus />
        <ValuationLine label={t('Expenses')} total={props.point.expenses} />
        <View class="h-[3px] border-y border-line" />
        <ValuationLine label={t('Net Savings')} total={props.point.netSavings} plus />
        <Block when={rate()} class="flex-row justify-between gap-[14px]">
          <Secondary>{t('Savings Rate')}</Secondary>
          <Text class="text-[13px] text-accent font-bold tabular-nums">{rate()}</Text>
        </Block>
      </If>
    </ChartTooltip>
  );
}

function legendText(point: DashboardMonthPointDto, worth: boolean) {
  if (worth) return point.month + ' · ' + money(point.netWorth);
  const rate = savingsRate(point.savingsRatePctExact);
  return [
    point.month,
    t('Income') + ' ' + money(point.income, { showPlus: true }),
    t('Expenses') + ' ' + money(point.expenses),
    t('Net Savings') + ' ' + money(point.netSavings, { showPlus: true }),
    rate && t('Savings Rate') + ' ' + rate,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function Trends(props: { data: OverviewDto }) {
  const mode = () => (props.data.isFiltered ? 'cashflow' : chartMode());
  const cash = () => mode() === 'cashflow';
  const width = signal(0);
  const active = resetOn<number | null>(() => props.data.monthlySeries, null);
  const hovered = () => props.data.monthlySeries[active() ?? -1];
  const graph = computed(() => chartLayout(props.data.monthlySeries, mode(), width(), showRate()));
  return (
    <View class="border-b border-dashed border-line py-[12.5px] gap-[8px]">
      <Row class="flex-wrap justify-between gap-[8px]">
        <Row class="flex-wrap gap-[6px] max-w-full">
          <Choices
            size="small"
            id="dashboard-mode"
            label={t('Dashboard')}
            value={mode()}
            onChange={chartMode.set}
            options={choices({
              cashflow: 'Monthly Cashflow',
              networth: !props.data.isFiltered && 'Net Worth',
            })}
          />
          <If when={!ledger.filter.dateFrom}>
            <Choices
              size="dense"
              id="dashboard-range"
              label={t('Dashboard chart range')}
              value={ledger.dashboardRangeMonths}
              onChange={(m) => void ledger.setDashboardRangeMonths(m)}
              options={monthOptions(6, 12, 60)}
            />
          </If>
          <If when={cash()}>
            <Pressable
              class="border rounded-[1.5px] px-[6px] h-[22px] justify-center focus-visible:ring-1 focus-visible:ring-accent"
              classList={{
                'border-accent bg-selected': showRate(),
                'bg-slip border-line hover:bg-hover': !showRate(),
              }}
              testID="dashboard-rate-toggle"
              accessibilityState={{ pressed: showRate() }}
              onPress={() => showRate.update((v) => !v)}
            >
              <Text
                class={
                  showRate() ? 'text-[12px] font-bold text-accent' : 'text-[12px] text-secondary'
                }
              >
                {t('+ Rate')}
              </Text>
            </Pressable>
          </If>
        </Row>
        <Row class="flex-wrap gap-[9px] max-w-full">
          <If
            when={cash()}
            else={
              <FinePrint class="uppercase">
                {hovered()
                  ? legendText(hovered()!, true)
                  : t('Month-end ({0})', props.data.displayCurrency)}
              </FinePrint>
            }
          >
            <Row class="gap-[5px]">
              <View class="size-2 bg-positive" />
              <FinePrint>{t('Income')}</FinePrint>
            </Row>
            <Row class="gap-[5px]">
              <Canvas
                class="size-[10px]"
                draw={(cx) => {
                  hatch(cx, 0, 0, 10, 10);
                  cx.strokeStyle = token('ink');
                  cx.strokeRect(0.5, 0.5, 9, 9);
                }}
              />
              <FinePrint>{t('Expenses (45° hatch)')}</FinePrint>
            </Row>
            <Row when={showRate()} class="gap-1">
              <View class="size-[5px] border border-accent" />
              <Text class="text-[12px] text-accent">{t('Save %')}</Text>
            </Row>
          </If>
          <Link
            label={t('Analytics →')}
            testID="dashboard-analytics-link"
            onPress={() => void ledger.openAnalytics(mode())}
          />
        </Row>
      </Row>
      <View
        class="h-[166px]"
        testID="dashboard-trend"
        role="group"
        onLayout={({ bounds }) => width.set(bounds.size.width)}
        accessibilityLabel={
          cash() ? t('Monthly cashflow and savings rate combo chart') : t('Net worth trajectory')
        }
      >
        <Canvas
          class="absolute inset-0 pointer-events-none"
          accessibilityElementsHidden
          draw={(cx) => draw(cx, graph(), active())}
        />
        <Each of={graph().columns} key={(item) => item.point.month}>
          {(col, i) => (
            <Pressable
              testID={'dashboard-month-' + col().point.month}
              class="absolute top-0 bottom-0 focus-visible:outline-1 focus-visible:outline-accent"
              style={{ left: col().left, width: Math.max(0, col().right - col().left) }}
              tooltip={<MonthTooltip point={col().point} cash={cash()} />}
              accessibilityLabel={
                cash()
                  ? t('Filter cashflow month {0}', col().point.month)
                  : t('Net worth for {0}', col().point.month)
              }
              accessibilityValue={{ text: legendText(col().point, !cash()) }}
              onMouseEnter={() => active.set(i())}
              onMouseLeave={() => active.set(null)}
              onFocusIn={() => active.set(i())}
              onFocusOut={() => active.set(null)}
              onPress={() => {
                active.set(null);
                toggleMonth(col().point.month);
              }}
            />
          )}
        </Each>
      </View>
    </View>
  );
}

export function Breakdown(props: { data: OverviewDto; title: string }) {
  const assets = () => !props.data.isFiltered || !!props.data.assetAllocation.length;
  const mode = () => (assets() ? breakdownMode() : 'expenses');
  const expenses = () => mode() === 'expenses';
  const rows = computed(() =>
    breakdownRows(expenses() ? props.data.topExpenses : props.data.assetAllocation),
  );
  const small = () => contentWidth() < 620;
  return (
    <View class="pt-[12px] gap-[9px]">
      <Row class="flex-wrap justify-between gap-[6px]">
        <Choices
          size="small"
          id="dashboard-breakdown"
          label={t('Breakdown')}
          value={mode()}
          onChange={breakdownMode.set}
          options={choices({ expenses: 'Top Expenses', assets: assets() && 'Assets' })}
        />
        <Row class="flex-wrap gap-[9px]">
          <FinePrint class="uppercase shrink">
            {expenses() ? props.title : t('as of {0}', props.data.asOfDate)}
          </FinePrint>
          <Link
            label={t('Treemap →')}
            testID="dashboard-treemap-link"
            onPress={() => {
              void ledger.setAnalyticsBreakdownRoot(mode());
              void ledger.openAnalytics('breakdown');
            }}
          />
        </Row>
      </Row>
      <If
        when={rows().length}
        else={
          <Text class="text-[15px] text-muted py-[18.75px] leading-[22px]">
            {expenses()
              ? t('No expenses in this period.')
              : t('No positive asset balances in this scope.')}
          </Text>
        }
      >
        <View class="gap-[5px]">
          <Each of={rows()} key={(item) => item.account}>
            {(row) => (
              <Pressable
                class="group flex-row items-center gap-[9px] rounded-[1.5px] pt-[3px] hover:bg-hover/50 focus-visible:ring-1 focus-visible:ring-accent"
                classList={{ 'pb-[18px]': small(), 'pb-[3px]': !small() }}
                testID={'dashboard-category-' + row().account}
                tooltip={
                  <ChartTooltip title={row().account}>
                    <ValuationLine label={t('Total')} total={row().total} />
                    <FinePrint class="tabular-nums">
                      {formatCompactCurrencyList(row().total.nativeBreakdown)}
                    </FinePrint>
                  </ChartTooltip>
                }
                onPress={() =>
                  expenses()
                    ? void ledger.drillToTransactions({ accountPrefix: row().account })
                    : void ledger.openAccountView(row().account)
                }
              >
                <Text
                  class="text-[15px] text-ink leading-[22px] line-clamp-2"
                  classList={{ 'flex-1': small() }}
                  style={{
                    minWidth: small() ? undefined : 140,
                    maxWidth: small() ? undefined : '38%',
                  }}
                >
                  {row().label}
                </Text>
                <Gauge below={small()} filled={row().filled} />
                <Text
                  class="text-[15px] font-bold text-ink text-right shrink max-w-[42%] line-clamp-1"
                  adjustsFontSizeToFit
                >
                  {money(row().total)}
                </Text>
                <Meta class="text-right" style={{ width: small() ? 30 : 40 }}>
                  {row().pct === null ? '--' : row().pct + '%'}
                </Meta>
              </Pressable>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
