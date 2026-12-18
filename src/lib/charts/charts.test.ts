import { afterEach, describe, expect, test } from 'bun:test';
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import type {
  CashflowMonthPointDto,
  DailyActivityCellDto,
  DimensionBreakdownItemDto,
  FxHistoryDto,
  HierarchyBreakdownNodeDto,
  NetWorthAnalyticsDto,
  ProjectDetailSeriesDto,
  SankeyLinkDto,
  SankeyNodeDto,
  UpcomingCommitmentMonthDto,
  ValuedTotalDto,
} from '../../api/types';
import CalendarHeatmapChart from './CalendarHeatmapChart.svelte';
import CashflowComboChart from './CashflowComboChart.svelte';
import ChartFrame from './ChartFrame.svelte';
import ChartTooltip from './ChartTooltip.svelte';
import DimensionBarChart from './DimensionBarChart.svelte';
import {
  formatNativeBreakdownLines,
  formatPct,
  formatSignedPct,
  formatValuedCompact,
  formatValuedFull,
  parseWireNumber,
  valuationStampInfo,
} from './format';
import FxHistoryChart from './FxHistoryChart.svelte';
import NetWorthStackedChart from './NetWorthStackedChart.svelte';
import {
  getAssetSeriesStyle,
  getInkPatterns,
  getLiabilitySeriesStyle,
  nextChartUid,
} from './patterns';
import SankeyChart from './SankeyChart.svelte';
import TreemapChart from './TreemapChart.svelte';
import UpcomingRunwayChart from './UpcomingRunwayChart.svelte';

const mountedInstances: Record<string, unknown>[] = [];

function mountBox(): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

function valued(
  amount: string | null,
  status: ValuedTotalDto['status'] = 'complete',
  displayCurrency = 'CNY',
  extras?: Partial<ValuedTotalDto>,
): ValuedTotalDto {
  return {
    amount,
    displayCurrency,
    oldestQuoteDate: null,
    status,
    nativeBreakdown:
      extras?.nativeBreakdown ??
      (amount !== null
        ? [{ currency: displayCurrency, amount }]
        : [{ currency: 'XYZ', amount: '50.00' }]),
    missingCurrencies: extras?.missingCurrencies ?? (status === 'unvalued' ? ['XYZ'] : []),
    staleCurrencies: extras?.staleCurrencies ?? (status === 'stale' ? ['USD'] : []),
  };
}

afterEach(async () => {
  for (const inst of mountedInstances.splice(0)) {
    try {
      await unmount(inst);
    } catch {
      // ignore already unmounted
    }
  }
  document.body.innerHTML = '';
});

describe('Paper-and-ink chart pure utilities (patterns & format)', () => {
  test('generates unique per-instance SVG pattern IDs and distinct asset/liability ink styles', () => {
    const uidA = nextChartUid('test');
    const uidB = nextChartUid('test');
    expect(uidA).not.toBe(uidB);

    const setA = getInkPatterns(uidA);
    const setB = getInkPatterns(uidB);
    expect(setA.hatch45.id).not.toBe(setB.hatch45.id);
    expect(setA.all).toHaveLength(5);

    const assetStyle0 = getAssetSeriesStyle(0, setA);
    const assetStyle2 = getAssetSeriesStyle(2, setA);
    expect(assetStyle0.stroke).toBe('var(--accent-primary)');
    expect(assetStyle2.fill).toContain(setA.hatchNeg45Accent.id);

    const liabStyle0 = getLiabilitySeriesStyle(0, setA);
    expect(liabStyle0.fill).toContain(setA.crosshatchNegative.id);
    expect(liabStyle0.stroke).toBe('var(--semantic-negative)');
  });

  test('formats valued amounts, percentages, and STALE/PARTIAL/UNVALUED audit stamps cleanly', () => {
    expect(parseWireNumber('1234.56')).toBeCloseTo(1234.56);
    expect(parseWireNumber(null)).toBe(0);

    expect(formatValuedFull(valued('1250.50'))).toBe('¥1,250.50');
    expect(formatValuedFull(valued('1250.50'), { showPlus: true })).toBe('+¥1,250.50');
    expect(formatValuedFull(valued('-42.00'))).toBe('-¥42.00');
    expect(formatValuedFull(valued(null, 'unvalued'))).toBe('Unvalued');
    expect(formatValuedFull(null)).toBe('--');

    expect(formatValuedCompact(valued('2500000'))).toBe('¥2.5M');
    expect(formatValuedCompact(valued('48000'))).toBe('¥48k');
    expect(formatValuedCompact(valued('1500'))).toBe('¥1.5k');
    expect(formatValuedCompact(valued('88.50'))).toBe('¥88.50');
    expect(formatValuedCompact(valued(null, 'unvalued'))).toBe('Unvalued');

    const lines = formatNativeBreakdownLines(
      valued('1000.00', 'complete', 'CNY', {
        nativeBreakdown: [
          { currency: 'CNY', amount: '280.00' },
          { currency: 'USD', amount: '100.00' },
        ],
      }),
    );
    expect(lines).toEqual([
      { currency: 'CNY', formatted: '280.00' },
      { currency: 'USD', formatted: '100.00' },
    ]);

    expect(valuationStampInfo('complete')).toBeNull();
    expect(valuationStampInfo('stale', [], ['USD'])).toEqual({
      label: 'STALE',
      detail: 'STALE FX: USD',
      tone: 'warning',
    });
    expect(valuationStampInfo('partial', ['ARS'], [])).toEqual({
      label: 'PARTIAL',
      detail: 'EXCLUDING: ARS',
      tone: 'warning',
    });
    expect(valuationStampInfo('unvalued', ['XYZ'], [])).toEqual({
      label: 'UNVALUED',
      detail: 'MISSING FX: XYZ',
      tone: 'negative',
    });

    expect(formatPct(34.56)).toBe('34.6%');
    expect(formatPct(null)).toBe('--');
    expect(formatSignedPct(12.34)).toBe('+12.3%');
    expect(formatSignedPct(-4.2)).toBe('-4.2%');
  });
});

describe('Paper-and-ink SVG chart components (Svelte 5 + happy-dom)', () => {
  test('CashflowComboChart renders sharp 0px bars, savings rate overlay, and fires onSelectMonth', async () => {
    const selected: string[] = [];
    const series: CashflowMonthPointDto[] = [
      {
        month: '2026-10',
        income: valued('20000.00'),
        expenses: valued('8000.00'),
        netSavings: valued('12000.00'),
        savingsRatePct: 60,
      },
      {
        month: '2026-11',
        income: valued('22000.00'),
        expenses: valued('88000.00'),
        netSavings: valued('-66000.00'),
        savingsRatePct: -300,
      },
    ];

    const target = mountBox();
    mountedInstances.push(
      mount(CashflowComboChart, {
        target,
        props: {
          series,
          showSavingsRate: true,
          onSelectMonth: (ym) => selected.push(ym),
        },
      }),
    );
    flushSync();
    await tick();

    const svg = target.querySelector('[data-testid="cashflow-combo-svg"]')!;
    expect(svg).toBeTruthy();
    const rects = [...svg.querySelectorAll('rect[rx="0"]')];
    expect(rects.length).toBeGreaterThanOrEqual(4);
    expect(svg.textContent).toContain('-300%');

    const buttons = svg.querySelectorAll<SVGGElement>('g[role="button"]');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.getAttribute('tabindex')).toBe('0');
      expect(button.getAttribute('aria-label')).toContain(button.dataset.monthBar);
      expect(button.querySelector('rect[fill="var(--semantic-positive)"]')).toBeTruthy();
      const texture = button.querySelector('rect[fill^="url(#"]')!.getAttribute('fill')!;
      expect(svg.querySelector(`pattern[id="${texture.slice(5, -1)}"]`)).toBeTruthy();
    }
    for (const key of ['Enter', ' ', 'Escape']) {
      buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
    buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(selected).toEqual(['2026-10', '2026-10', '2026-11']);
  });

  test('SankeyChart lays out conservation DAG and drills into clicked account node', async () => {
    const drilled: string[] = [];
    const nodes: SankeyNodeDto[] = [
      {
        id: 'in:Income:Salary',
        label: 'Salary',
        accountPrefix: 'Income:Salary',
        column: 'income',
        depth: 1,
        total: valued('30000.00'),
      },
      {
        id: 'hub:inflow',
        label: 'Total Inflow',
        accountPrefix: null,
        column: 'hub',
        depth: 0,
        total: valued('30000.00'),
      },
      {
        id: 'exp:Expenses:Food',
        label: 'Food',
        accountPrefix: 'Expenses:Food',
        column: 'expense',
        depth: 1,
        total: valued('6000.00'),
      },
      {
        id: 'sav:net',
        label: 'Net Savings',
        accountPrefix: null,
        column: 'savings',
        depth: 0,
        total: valued('24000.00'),
      },
    ];
    const links: SankeyLinkDto[] = [
      {
        source: 'in:Income:Salary',
        target: 'hub:inflow',
        value: '30000.00',
        total: valued('30000.00'),
      },
      {
        source: 'hub:inflow',
        target: 'exp:Expenses:Food',
        value: '6000.00',
        total: valued('6000.00'),
      },
      {
        source: 'hub:inflow',
        target: 'sav:net',
        value: '24000.00',
        total: valued('24000.00'),
      },
    ];

    const target = mountBox();
    mountedInstances.push(
      mount(SankeyChart, {
        target,
        props: {
          nodes,
          links,
          onDrillAccount: (prefix) => drilled.push(prefix),
        },
      }),
    );
    flushSync();
    await tick();

    const svg = target.querySelector('[data-testid="sankey-chart-svg"]')!;
    expect(svg).toBeTruthy();
    expect(svg.querySelectorAll('[data-sankey-link]').length).toBe(3);

    const foodNode = svg.querySelector<SVGGElement>('[data-sankey-node="exp:Expenses:Food"]')!;
    expect(foodNode).toBeTruthy();
    foodNode.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(drilled).toEqual(['Expenses:Food']);
  });

  test('TreemapChart zooms into branch tile, navigates back via breadcrumb, and drills on leaf click', async () => {
    const drilled: Array<{ account: string; isLeaf: boolean }> = [];
    const root: HierarchyBreakdownNodeDto = {
      account: 'Expenses',
      segment: 'Expenses',
      label: 'Expenses',
      depth: 0,
      total: valued('5000.00'),
      sharePct: 100,
      isLeaf: false,
      children: [
        {
          account: 'Expenses:Food',
          segment: 'Food',
          label: 'Food',
          depth: 1,
          total: valued('3000.00'),
          sharePct: 60,
          isLeaf: false,
          children: [
            {
              account: 'Expenses:Food',
              segment: '(Direct)',
              label: 'Food (Direct)',
              depth: 2,
              total: valued('500.00'),
              sharePct: 16.7,
              isLeaf: true,
              children: [],
            },
            {
              account: 'Expenses:Food:Dining',
              segment: 'Dining',
              label: 'Dining',
              depth: 2,
              total: valued('2500.00'),
              sharePct: 83.3,
              isLeaf: true,
              children: [],
            },
          ],
        },
        {
          account: 'Expenses:Transit',
          segment: 'Transit',
          label: 'Transit',
          depth: 1,
          total: valued('2000.00'),
          sharePct: 40,
          isLeaf: true,
          children: [],
        },
      ],
    };

    const target = mountBox();
    mountedInstances.push(
      mount(TreemapChart, {
        target,
        props: {
          root,
          rootType: 'expenses',
          onDrillAccount: (account, isLeaf) => drilled.push({ account, isLeaf }),
        },
      }),
    );
    flushSync();
    await tick();

    // Root renders Food (branch) and Transit (leaf)
    const foodTile = target.querySelector<SVGGElement>('[data-treemap-tile="Food"]')!;
    expect(foodTile).toBeTruthy();
    foodTile.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    await tick();

    // Zoomed into Food: renders (Direct) and Dining tiles + Food breadcrumb
    const directRect = target.querySelector('[data-treemap-tile="(Direct)"] rect')!;
    expect(Number(directRect.getAttribute('width'))).toBeGreaterThan(5);
    expect(Number(directRect.getAttribute('height'))).toBeGreaterThan(5);
    const diningTile = target.querySelector<SVGGElement>('[data-treemap-tile="Dining"]')!;
    expect(diningTile).toBeTruthy();
    diningTile.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(drilled).toEqual([{ account: 'Expenses:Food:Dining', isLeaf: true }]);

    // Click root breadcrumb to zoom back out
    const rootCrumb = target.querySelector<HTMLButtonElement>(
      '[data-testid="treemap-crumb-Expenses"]',
    )!;
    rootCrumb.click();
    flushSync();
    await tick();
    expect(target.querySelector('[data-treemap-tile="Transit"]')).toBeTruthy();
  });

  test('NetWorthStackedChart renders positive/negative areas, trajectory line, and fires onSelectMonth', async () => {
    const selected: string[] = [];
    const data: NetWorthAnalyticsDto = {
      asOfDate: '2026-11-29',
      displayCurrency: 'CNY',
      groupBy: 'category',
      ownerModeEnabled: false,
      isFiltered: false,
      assetSeriesKeys: [{ key: 'Bank', label: 'Bank', accountPrefix: 'Assets:Bank' }],
      liabilitySeriesKeys: [
        { key: 'CreditCard', label: 'CreditCard', accountPrefix: 'Liabilities:CreditCard' },
      ],
      points: [
        {
          month: '2026-10',
          date: '2026-10-31',
          netWorth: valued('80000.00'),
          assetsTotal: valued('90000.00'),
          liabilitiesTotal: valued('10000.00'),
          assetSlices: [{ key: 'Bank', total: valued('90000.00') }],
          liabilitySlices: [{ key: 'CreditCard', total: valued('10000.00') }],
        },
        {
          month: '2026-11',
          date: '2026-11-29',
          netWorth: valued('95000.00'),
          assetsTotal: valued('103000.00'),
          liabilitiesTotal: valued('8000.00'),
          assetSlices: [{ key: 'Bank', total: valued('103000.00') }],
          liabilitySlices: [{ key: 'CreditCard', total: valued('8000.00') }],
        },
      ],
    };

    data.points[0]!.month = '2026-08';
    data.points[0]!.date = '2026-08-31';
    data.points.splice(1, 0, {
      ...data.points[0]!,
      month: '2026-09',
      date: '2026-09-30',
      netWorth: valued(null, 'unvalued'),
      assetsTotal: valued(null, 'unvalued'),
      assetSlices: [{ key: 'Bank', total: valued(null, 'unvalued') }],
    });

    const target = mountBox();
    mountedInstances.push(
      mount(NetWorthStackedChart, {
        target,
        props: {
          data,
          onSelectMonth: (ym) => selected.push(ym),
        },
      }),
    );
    flushSync();
    await tick();

    const svg = target.querySelector('[data-testid="networth-stacked-svg"]')!;
    expect(svg).toBeTruthy();
    expect(svg.querySelectorAll('path').length).toBeGreaterThanOrEqual(3);

    expect(
      svg.querySelector('[data-networth-month="2026-09"] [aria-label="Unvalued"]'),
    ).toBeTruthy();
    expect(
      svg.querySelector('path[stroke-width="2"]')!.getAttribute('d')!.match(/M/g),
    ).toHaveLength(2);
    const novPoint = svg.querySelector<SVGGElement>('[data-networth-month="2026-11"]')!;
    novPoint.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(selected).toEqual(['2026-11']);
  });

  test('CalendarHeatmapChart renders full-year 0px grid and fires onSelectDate only for non-future dates', async () => {
    const picked: string[] = [];
    const cells: DailyActivityCellDto[] = [
      {
        date: '2026-11-15',
        expenses: valued('360.00'),
        income: valued('0.00'),
        net: valued('-360.00'),
        txCount: 3,
      },
    ];

    const target = mountBox();
    mountedInstances.push(
      mount(CalendarHeatmapChart, {
        target,
        props: {
          year: 2026,
          asOfDate: '2026-11-29',
          cells,
          onSelectDate: (iso) => picked.push(iso),
        },
      }),
    );
    flushSync();
    await tick();

    const svg = target.querySelector('[data-testid="calendar-heatmap-svg"]')!;
    expect(svg).toBeTruthy();
    expect(svg.querySelectorAll('[data-calendar-date]').length).toBe(365);

    const activeDay = svg.querySelector<SVGRectElement>('[data-calendar-date="2026-11-15"]')!;
    expect(Number(activeDay.dataset.calendarLevel)).toBeGreaterThan(0);
    activeDay.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const futureDay = svg.querySelector<SVGRectElement>('[data-calendar-date="2026-12-20"]')!;
    futureDay.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(picked).toEqual(['2026-11-15']);
  });

  test('DimensionBarChart highlights refund gross-vs-net offset and renders inline project cumulative curve', async () => {
    const selectedProj: Array<string | null> = [];
    const items: DimensionBreakdownItemDto[] = [
      {
        key: 'Tokyo Autumn Trip',
        label: 'Tokyo Autumn Trip',
        status: 'active',
        startDate: '2026-10-10',
        endDate: '2026-10-18',
        grossExpenses: valued('12000.00'),
        netExpenses: valued('9500.00'),
        income: valued('0.00'),
        txCount: 8,
      },
    ];
    const detail: ProjectDetailSeriesDto = {
      project: 'Tokyo Autumn Trip',
      status: 'active',
      startDate: '2026-10-10',
      endDate: '2026-10-18',
      txCount: 8,
      grossExpenses: valued('12000.00'),
      netExpenses: valued('9500.00'),
      cumulativeSeries: [
        {
          date: '2026-10-10',
          dailyExpenses: valued('4000.00'),
          cumulativeExpenses: valued('4000.00'),
        },
        {
          date: '2026-10-18',
          dailyExpenses: valued('5500.00'),
          cumulativeExpenses: valued('9500.00'),
        },
      ],
      categoryBreakdown: [
        {
          account: 'Expenses:Travel',
          label: 'Travel',
          total: valued('9500.00'),
        },
      ],
    };

    const target = mountBox();
    mountedInstances.push(
      mount(DimensionBarChart, {
        target,
        props: {
          dimension: 'project',
          items,
          selectedProject: 'Tokyo Autumn Trip',
          projectDetail: detail,
          onSelectProject: (p) => selectedProj.push(p),
        },
      }),
    );
    flushSync();
    await tick();

    expect(target.textContent).toContain('Gross ¥12k');
    expect(target.querySelector('[data-testid="project-detail-panel"]')).toBeTruthy();

    target
      .querySelector<HTMLButtonElement>('[data-testid="dimension-row-Tokyo Autumn Trip"]')!
      .click();
    expect(selectedProj).toEqual([null]);
  });

  test('FxHistoryChart and UpcomingRunwayChart render plotter geometry and fire future-month drill', async () => {
    const futureMonths: string[] = [];
    const history: FxHistoryDto = {
      baseCurrency: 'USD',
      displayCurrency: 'CNY',
      asOfDate: '2026-11-29',
      points: [
        { date: '2026-09-01', rate: '7.1200', isStale: false },
        { date: '2026-11-20', rate: '7.2400', isStale: true },
      ],
      latestRate: '7.2400',
      latestDate: '2026-11-20',
      minRate: '7.1200',
      maxRate: '7.2400',
      changePct: 1.69,
    };

    const upcoming: UpcomingCommitmentMonthDto[] = [
      {
        month: '2026-12',
        installment: valued('1500.00'),
        recurring: valued('800.00'),
        other: valued('200.00'),
        total: valued('2500.00'),
        txCount: 4,
      },
    ];

    const target = mountBox();
    mountedInstances.push(mount(FxHistoryChart, { target, props: { history } }));
    mountedInstances.push(
      mount(UpcomingRunwayChart, {
        target,
        props: {
          months: upcoming,
          onSelectFutureMonth: (ym) => futureMonths.push(ym),
        },
      }),
    );
    flushSync();
    await tick();

    const fxBox = target.querySelector('[data-testid="fx-history-chart-USD"]')!;
    expect(fxBox).toBeTruthy();
    expect(fxBox.textContent).toContain('+1.69%');

    const runwaySvg = target.querySelector('[data-testid="upcoming-runway-svg"]')!;
    expect(runwaySvg).toBeTruthy();
    const decCol = runwaySvg.querySelector<SVGGElement>('[data-upcoming-month="2026-12"]')!;
    decCol.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(futureMonths).toEqual(['2026-12']);
  });

  test('SankeyChart depth 2/3 aligns savings:net to rightmost column, places intermediate labels above bar, and truncates long labels cleanly', async () => {
    const longIncomeName = 'VeryLongInternationalConsultingRevenueStreamAccount';
    const nodes: SankeyNodeDto[] = [
      {
        id: 'income:Salary',
        label: longIncomeName,
        accountPrefix: `Income:${longIncomeName}`,
        column: 'income',
        depth: 1,
        total: valued('30000.00'),
      },
      {
        id: 'hub:total-inflow',
        label: 'Total Cashflow',
        accountPrefix: null,
        column: 'hub',
        depth: 0,
        total: valued('30000.00'),
      },
      {
        id: 'expense:1:Expenses:Food',
        label: 'Food',
        accountPrefix: 'Expenses:Food',
        column: 'expense',
        depth: 1,
        total: valued('6000.00'),
      },
      {
        id: 'expense:2:Expenses:Food:Dining',
        label: 'Dining',
        accountPrefix: 'Expenses:Food:Dining',
        column: 'expense',
        depth: 2,
        total: valued('4500.00'),
      },
      {
        id: 'expense:3:Expenses:Food:Dining:Fine',
        label: 'Fine',
        accountPrefix: 'Expenses:Food:Dining:Fine',
        column: 'expense',
        depth: 3,
        total: valued('1500.00'),
      },
      {
        id: 'savings:net',
        label: 'Net Savings',
        accountPrefix: null,
        column: 'savings',
        depth: 1,
        total: valued('24000.00'),
      },
    ];
    const links: SankeyLinkDto[] = [
      {
        source: 'income:Salary',
        target: 'hub:total-inflow',
        value: '30000.00',
        total: valued('30000.00'),
      },
      {
        source: 'hub:total-inflow',
        target: 'expense:1:Expenses:Food',
        value: '6000.00',
        total: valued('6000.00'),
      },
      {
        source: 'expense:1:Expenses:Food',
        target: 'expense:2:Expenses:Food:Dining',
        value: '4500.00',
        total: valued('4500.00'),
      },
      {
        source: 'expense:2:Expenses:Food:Dining',
        target: 'expense:3:Expenses:Food:Dining:Fine',
        value: '1500.00',
        total: valued('1500.00'),
      },
      {
        source: 'hub:total-inflow',
        target: 'savings:net',
        value: '24000.00',
        total: valued('24000.00'),
      },
    ];

    const target = mountBox();
    mountedInstances.push(mount(SankeyChart, { target, props: { nodes, links, width: 760 } }));
    flushSync();
    await tick();

    const svg = target.querySelector('[data-testid="sankey-chart-svg"]')!;
    const savingsRect = svg.querySelector('[data-sankey-node="savings:net"] rect')!;
    const leafRect = svg.querySelector(
      '[data-sankey-node="expense:3:Expenses:Food:Dining:Fine"] rect',
    )!;
    // sankeyJustify aligns sink nodes (savings:net and deepest leaf) to the rightmost column
    expect(Number(savingsRect.getAttribute('x'))).toBeCloseTo(
      Number(leafRect.getAttribute('x')),
      1,
    );

    // Intermediate node renders label cleanly above its node bar with paper halo
    const foodGroup = svg.querySelector('[data-sankey-node="expense:1:Expenses:Food"]')!;
    const foodRect = foodGroup.querySelector('rect')!;
    const foodText = foodGroup.querySelector('text')!;
    expect(foodText.getAttribute('text-anchor')).toBe('middle');
    expect(foodText.getAttribute('paint-order')).toBe('stroke');
    expect(Number(foodText.getAttribute('y'))).toBeLessThan(Number(foodRect.getAttribute('y')));

    // Long node label truncates with ellipsis while full label stays in aria-label
    const incomeGroup = svg.querySelector('[data-sankey-node="income:Salary"]')!;
    expect(incomeGroup.querySelector('text')!.textContent).toContain('…');
    expect(incomeGroup.getAttribute('aria-label')).toContain(longIncomeName);
  });

  test('ChartFrame renders empty state, valuation stamps, and ResizeObserver fallback width', async () => {
    const target = mountBox();
    const emptyInst = mount(ChartFrame, {
      target,
      props: {
        title: 'Empty Plot',
        empty: true,
        emptyMessage: 'Nothing recorded here.',
        valuationStatus: 'partial',
        missingCurrencies: ['USD'],
      },
    });
    mountedInstances.push(emptyInst);
    flushSync();
    await tick();

    expect(target.textContent).toContain('Nothing recorded here.');
    expect(target.textContent).toContain('EXCLUDING: USD');

    const widths: number[] = [];
    const childTarget = mountBox();
    const childSnippet = createRawSnippet<[number]>((getWidth) => ({
      render: () => {
        widths.push(getWidth());
        return '<div data-testid="frame-measured">ok</div>';
      },
      setup: () => {},
    }));
    mountedInstances.push(
      mount(ChartFrame, {
        target: childTarget,
        props: {
          title: 'Measured Plot',
          width: 0,
          fallbackWidth: 640,
          valuationStatus: 'stale',
          staleCurrencies: ['EUR'],
          children: childSnippet,
        },
      }),
    );
    flushSync();
    await tick();

    expect(childTarget.querySelector('[data-testid="frame-measured"]')).toBeTruthy();
    expect(childTarget.textContent).toContain('STALE FX: EUR');
    expect(widths).toEqual([640]);
  });

  test('ChartTooltip portals to body, renders native currency breakdown & stamps, and updates without edge flicker', async () => {
    const target = mountBox();
    const multiCurrency = valued('1720.00', 'partial', 'CNY', {
      nativeBreakdown: [
        { currency: 'CNY', amount: '1000.00' },
        { currency: 'USD', amount: '100.00' },
      ],
      missingCurrencies: ['XYZ'],
    });

    const inst = mount(ChartTooltip, {
      target,
      props: {
        open: true,
        x: 500,
        y: 300,
        title: '2026-11',
        subtitle: 'Net Worth',
        primaryLabel: 'Total',
        total: multiCurrency,
        rows: [{ label: 'Assets', value: '¥2,000.00', tone: 'accent', dotClass: 'bg-accent' }],
        footerNote: 'Click point',
      },
    });
    mountedInstances.push(inst);
    flushSync();

    // Initially hidden until first computePosition resolves
    const tip = document.body.querySelector<HTMLDivElement>('[data-testid="chart-tooltip"]')!;
    expect(tip).toBeTruthy();
    expect(tip.style.visibility).toBe('hidden');

    await new Promise((r) => setTimeout(r, 10));
    await tick();

    expect(tip.style.visibility).toBe('visible');
    expect(tip.textContent).toContain('2026-11');
    expect(tip.textContent).toContain('¥1,720.00');
    expect(tip.querySelectorAll('.slip-dots').length).toBeGreaterThanOrEqual(2);
    expect(tip.textContent).toContain('USD');
    expect(tip.querySelector('[data-testid="chart-tooltip-stamp"]')?.textContent).toContain(
      'EXCLUDING: XYZ',
    );
  });

  test('All-zero charts emit distinct Y-axis ticks without duplicate 0, 1, 1 labels', async () => {
    const target = mountBox();
    const zeroCashflow: CashflowMonthPointDto[] = [
      {
        month: '2026-10',
        income: valued('0.00'),
        expenses: valued('0.00'),
        netSavings: valued('0.00'),
        savingsRatePct: null,
      },
    ];
    const zeroNw: NetWorthAnalyticsDto = {
      asOfDate: '2026-10-31',
      displayCurrency: 'CNY',
      groupBy: 'category',
      ownerModeEnabled: false,
      isFiltered: false,
      assetSeriesKeys: [{ key: 'Bank', label: 'Bank', accountPrefix: 'Assets:Bank' }],
      liabilitySeriesKeys: [],
      points: [
        {
          month: '2026-10',
          date: '2026-10-31',
          netWorth: valued('0.00'),
          assetsTotal: valued('0.00'),
          liabilitiesTotal: valued('0.00'),
          assetSlices: [{ key: 'Bank', total: valued('0.00') }],
          liabilitySlices: [],
        },
      ],
    };
    const zeroProj: DimensionBreakdownItemDto[] = [
      {
        key: 'ZeroProj',
        label: 'ZeroProj',
        status: 'active',
        startDate: '2026-10-01',
        endDate: null,
        grossExpenses: valued('0.00'),
        netExpenses: valued('0.00'),
        income: valued('0.00'),
        txCount: 1,
      },
    ];
    const zeroDetail: ProjectDetailSeriesDto = {
      project: 'ZeroProj',
      status: 'active',
      startDate: '2026-10-01',
      endDate: null,
      txCount: 1,
      grossExpenses: valued('0.00'),
      netExpenses: valued('0.00'),
      cumulativeSeries: [
        {
          date: '2026-10-01',
          dailyExpenses: valued('0.00'),
          cumulativeExpenses: valued('0.00'),
        },
      ],
      categoryBreakdown: [],
    };

    mountedInstances.push(
      mount(CashflowComboChart, {
        target,
        props: { series: zeroCashflow, showSavingsRate: false },
      }),
      mount(NetWorthStackedChart, { target, props: { data: zeroNw } }),
      mount(DimensionBarChart, {
        target,
        props: {
          dimension: 'project',
          items: zeroProj,
          selectedProject: 'ZeroProj',
          projectDetail: zeroDetail,
        },
      }),
    );
    flushSync();
    await tick();

    for (const selector of [
      '[data-testid="cashflow-combo-svg"]',
      '[data-testid="networth-stacked-svg"]',
      '[data-testid="project-detail-panel"] svg',
    ]) {
      const svg = target.querySelector(selector)!;
      const yTicks = [...svg.querySelectorAll('text[text-anchor="end"]')].map((el) =>
        el.textContent?.trim(),
      );
      expect(yTicks.length).toBeGreaterThanOrEqual(3);
      expect(new Set(yTicks).size).toBe(yTicks.length);
    }
  });

  test('TreemapChart renders unvalued tiles with negative dashed stroke and supports Drill branch', async () => {
    const drilled: Array<{ account: string; isLeaf: boolean }> = [];
    const root: HierarchyBreakdownNodeDto = {
      account: 'Expenses',
      segment: 'Expenses',
      label: 'Expenses',
      depth: 0,
      total: valued('1000.00', 'partial'),
      sharePct: 100,
      isLeaf: false,
      children: [
        {
          account: 'Expenses:Travel',
          segment: 'Travel',
          label: 'Travel',
          depth: 1,
          total: valued('1000.00'),
          sharePct: 100,
          isLeaf: false,
          children: [
            {
              account: 'Expenses:Travel:Flight',
              segment: 'Flight',
              label: 'Flight',
              depth: 2,
              total: valued(null, 'unvalued'),
              sharePct: null,
              isLeaf: true,
              children: [],
            },
          ],
        },
      ],
    };

    const target = mountBox();
    mountedInstances.push(
      mount(TreemapChart, {
        target,
        props: {
          root,
          rootType: 'expenses',
          onDrillAccount: (account, isLeaf) => drilled.push({ account, isLeaf }),
        },
      }),
    );
    flushSync();
    await tick();

    target
      .querySelector<SVGGElement>('[data-treemap-tile="Travel"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    await tick();

    const unvaluedRect = target.querySelector('[data-treemap-tile="Flight"] rect')!;
    expect(unvaluedRect.getAttribute('stroke')).toBe('var(--semantic-negative)');
    expect(unvaluedRect.getAttribute('stroke-dasharray')).toBe('3 2');

    const drillBranchBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Drill branch'),
    )!;
    expect(drillBranchBtn).toBeTruthy();
    drillBranchBtn.click();
    expect(drilled).toEqual([{ account: 'Expenses:Travel', isLeaf: false }]);
  });
});
