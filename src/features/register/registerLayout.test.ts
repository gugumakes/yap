import { describe, expect, test } from 'bun:test';
import {
  EMPTY_REGISTER_FILTER,
  type RegisterMonthBucketDto,
  type RegisterRowDto,
} from '../../api/types';
import {
  buildBookshelfLedgerItems,
  buildHorizontalLedgerItems,
  buildRegisterDayBlocks,
  clampFilterToMonth,
  computeOpenedBookStickySpan,
  computePrinterAndTargetLayout,
  createWheelArbitrationState,
  DAY_COLUMN_GAP_PX,
  detectKnownOwners,
  estimateHorizontalItemStride,
  findBlockIndexForDate,
  findBlockIndexForRow,
  findBookshelfItemIndexForMonth,
  findHorizontalItemIndexForRow,
  formatHeroAmount,
  monthDateBounds,
  OPENED_BOOK_COVER_WIDTH_PX,
  OPENED_BOOK_ENDCAP_WIDTH_PX,
  parsePostingAccountDisplay,
  resolveBookSpineWidth,
  resolveDayColumnWidth,
  resolveHorizontalWheelAction,
  resolveHorizontalWheelGesture,
  WHEEL_BOUNDARY_BREAKOUT_PX,
} from './registerLayout';

function txRow(id: number, date: string, memo = ''): RegisterRowDto {
  return {
    kind: 'transaction',
    transaction: {
      id,
      date,
      kind: 'standard',
      status: 'cleared',
      project: null,
      tags: [],
      memo,
      postings: [
        {
          account: 'Assets:Bohan:Bank:Commonwealth',
          amount: '-67.92',
          currency: 'AUD',
          payee: null,
          tags: [],
          memo: null,
          autoTrading: false,
        },
        {
          account: 'Expenses:Family:Food:Raw',
          amount: '67.92',
          currency: 'AUD',
          payee: 'Coles',
          tags: [],
          memo: null,
          autoTrading: false,
        },
      ],
    },
    balanceAssertion: null,
  };
}

function balRow(id: number, date: string): RegisterRowDto {
  return {
    kind: 'balance',
    transaction: null,
    balanceAssertion: {
      id,
      date,
      account: 'Assets:Bohan:Bank:Commonwealth',
      currency: 'AUD',
      expected: '12450.00',
      actual: '12450.00',
      difference: '0.00',
      passed: true,
    },
  };
}

describe('registerLayout helpers', () => {
  test('detectKnownOwners extracts 2nd-level multi-root owners and configured emojis while ignoring Trading and demo categories', () => {
    const realAccounts = [
      { name: 'Assets:Bohan:Bank:Commonwealth' },
      { name: 'Expenses:Bohan:Food:Coffee' },
      { name: 'Assets:Family:Bank:3985' },
      { name: 'Expenses:Family:Food:Raw' },
      { name: 'Assets:Gugucool:Bank:Wechat' },
      { name: 'Expenses:Gugucool:Travel:Souvenir' },
      { name: 'Equity:Trading:USD' },
      { name: 'Expenses:Trading:FX' },
    ];
    const detected = detectKnownOwners(realAccounts, { ExtraOwner: '✨' });
    expect([...detected].sort()).toEqual(['Bohan', 'ExtraOwner', 'Family', 'Gugucool']);

    const demoAccounts = [
      { name: 'Assets:Bank:CMB' },
      { name: 'Assets:Cash:JPY' },
      { name: 'Liabilities:Card:Chase' },
      { name: 'Expenses:Food:Groceries' },
      { name: 'Income:Salary' },
      { name: 'Equity:OpeningBalances' },
    ];
    expect(detectKnownOwners(demoAccounts, {}).size).toBe(0);
  });

  test('parsePostingAccountDisplay extracts per-posting owner emoji, fallback initial, and compact readable names', () => {
    const owners = new Set(['Bohan', 'Family', 'Gugucool']);
    const emojis = { Bohan: '🧑‍💻', Family: '🏠' };

    const coles = parsePostingAccountDisplay('Expenses:Family:Food:Raw', owners, emojis);
    expect(coles.rootType).toBe('expenses');
    expect(coles.owner).toBe('Family');
    expect(coles.ownerEmoji).toBe('🏠');
    expect(coles.ownerFallback).toBeNull();
    expect(coles.shortName).toBe('Food:Raw');

    const bank = parsePostingAccountDisplay('Assets:Bohan:Bank:Commonwealth', owners, emojis);
    expect(bank.rootType).toBe('assets');
    expect(bank.owner).toBe('Bohan');
    expect(bank.ownerEmoji).toBe('🧑‍💻');
    expect(bank.shortName).toBe('Commonwealth');

    const unconfigured = parsePostingAccountDisplay('Assets:Gugucool:Bank:Wechat', owners, emojis);
    expect(unconfigured.owner).toBe('Gugucool');
    expect(unconfigured.ownerEmoji).toBeNull();
    expect(unconfigured.ownerFallback).toBe('G');
    expect(unconfigured.shortName).toBe('Bank:Wechat');

    const cjk = parsePostingAccountDisplay('Expenses:Family:Food:早中晚餐及夜宵', owners, emojis);
    expect(cjk.shortName).toBe('早中晚餐及夜宵');

    const credit = parsePostingAccountDisplay(
      'Liabilities:Bohan:CreditCard:蚂蚁花呗',
      owners,
      emojis,
    );
    expect(credit.rootType).toBe('liabilities');
    expect(credit.shortName).toBe('蚂蚁花呗');

    const trading = parsePostingAccountDisplay('Equity:Trading:USD', owners, emojis);
    expect(trading.isTrading).toBe(true);
    expect(trading.owner).toBeNull();
    expect(trading.ownerEmoji).toBeNull();
    expect(trading.shortName).toBe('Trading:USD');
  });

  test('formatHeroAmount preserves exact decimals, flags zero fractions, and exposes raw expressions', () => {
    const pos = formatHeroAmount('67.92', 'AUD');
    expect(pos).toMatchObject({
      sign: '+',
      intPart: '67',
      fracPart: '.92',
      fracIsZero: false,
      exprText: null,
      tone: 'positive',
      plainText: '+67.92',
    });

    const whole = formatHeroAmount('-15', 'CNY');
    expect(whole).toMatchObject({
      sign: '-',
      intPart: '15',
      fracPart: '.00',
      fracIsZero: true,
      tone: 'negative',
      plainText: '-15.00',
    });

    const jpy = formatHeroAmount('-52000', 'JPY');
    expect(jpy).toMatchObject({
      sign: '-',
      intPart: '52,000',
      fracPart: '',
      fracIsZero: false,
      tone: 'negative',
    });

    const expr = formatHeroAmount('22.3 + 22.4', 'USD');
    expect(expr).toMatchObject({
      sign: '+',
      intPart: '44',
      fracPart: '.70',
      fracIsZero: false,
      exprText: '22.3 + 22.4',
      tone: 'positive',
    });
  });

  test('buildRegisterDayBlocks groups same-day rows, separates balance/tx sections, chunks skeletons, and supports binary search', () => {
    const rows = new Map<number, RegisterRowDto>([
      [0, balRow(10, '2026-11-22')],
      [1, txRow(11, '2026-11-22')],
      [2, txRow(12, '2026-11-22')],
      [3, txRow(13, '2026-11-18')],
    ]);

    const blocks = buildRegisterDayBlocks(10, rows, 4);
    expect(blocks).toHaveLength(4);

    const day1 = blocks[0]!;
    expect(day1.kind).toBe('day');
    if (day1.kind === 'day') {
      expect(day1.date).toBe('2026-11-22');
      expect(day1.startIndex).toBe(0);
      expect(day1.endIndex).toBe(2);
      expect(day1.balanceCount).toBe(1);
      expect(day1.txCount).toBe(2);
      expect(day1.sections.map((s) => s.kind)).toEqual(['balances', 'transactions']);
    }

    const day2 = blocks[1]!;
    expect(day2.kind).toBe('day');
    if (day2.kind === 'day') {
      expect(day2.date).toBe('2026-11-18');
      expect(day2.startIndex).toBe(3);
      expect(day2.endIndex).toBe(3);
    }

    expect(blocks[2]).toMatchObject({ kind: 'skeleton', startIndex: 4, endIndex: 7, count: 4 });
    expect(blocks[3]).toMatchObject({ kind: 'skeleton', startIndex: 8, endIndex: 9, count: 2 });

    expect(findBlockIndexForRow(blocks, 0)).toBe(0);
    expect(findBlockIndexForRow(blocks, 2)).toBe(0);
    expect(findBlockIndexForRow(blocks, 3)).toBe(1);
    expect(findBlockIndexForRow(blocks, 6)).toBe(2);
    expect(findBlockIndexForRow(blocks, 9)).toBe(3);
    expect(findBlockIndexForRow(blocks, 10)).toBe(-1);
  });

  test('resolveDayColumnWidth and estimateHorizontalItemStride return exact folio column and month-divider widths', () => {
    expect(resolveDayColumnWidth('compact')).toBe(292);
    expect(resolveDayColumnWidth('standard')).toBe(324);
    expect(resolveDayColumnWidth('wide')).toBe(368);

    expect(
      estimateHorizontalItemStride(
        { kind: 'month-divider', key: 'm', yearMonth: '2026-10', label: '2026 · 10' },
        'standard',
      ),
    ).toBe(40); // 28px divider + 12px desk gap
    expect(
      estimateHorizontalItemStride({ kind: 'draft-day', key: 'd', date: '2026-11-20' }, 'standard'),
    ).toBe(336); // 324px folio + 12px desk gap
  });

  test('buildHorizontalLedgerItems inserts cross-month dividers, slots in-range draft-day columns by sortDirection, and locates dates', () => {
    const rows = new Map<number, RegisterRowDto>([
      [0, txRow(1, '2026-11-22')],
      [1, txRow(2, '2026-11-18')],
      [2, txRow(3, '2026-10-30')],
    ]);
    const blocks = buildRegisterDayBlocks(3, rows, 4);

    // Without draftDate: 2026-11-22, 2026-11-18, month-divider(2026 · 10), 2026-10-30
    const baseItems = buildHorizontalLedgerItems(blocks, null, 'desc');
    expect(baseItems.map((i) => i.kind)).toEqual(['day', 'day', 'month-divider', 'day']);
    const divider = baseItems[2]!;
    expect(divider.kind).toBe('month-divider');
    if (divider.kind === 'month-divider') {
      expect(divider.label).toBe('2026 · 10');
    }
    expect(findBlockIndexForDate(baseItems, '2026-11-18')).toBe(1);
    expect(findBlockIndexForDate(baseItems, '2026-10-30')).toBe(3);
    expect(findHorizontalItemIndexForRow(baseItems, 2)).toBe(3);

    // Existing date does NOT duplicate as draft-day
    const existingItems = buildHorizontalLedgerItems(blocks, '2026-11-18', 'desc');
    expect(existingItems.filter((i) => i.kind === 'draft-day')).toHaveLength(0);

    // In-span empty date (2026-11-20) slots cleanly between 2026-11-22 and 2026-11-18 in desc order
    const withDraftDesc = buildHorizontalLedgerItems(blocks, '2026-11-20', 'desc');
    expect(
      withDraftDesc.map((i) =>
        i.kind === 'month-divider' ? i.label : `${i.kind}:${'date' in i ? i.date : ''}`,
      ),
    ).toEqual([
      'day:2026-11-22',
      'draft-day:2026-11-20',
      'day:2026-11-18',
      '2026 · 10',
      'day:2026-10-30',
    ]);
    expect(findBlockIndexForDate(withDraftDesc, '2026-11-20')).toBe(1);

    // Ascending order slots draft-day (2026-11-05) after month-divider into November before 2026-11-18
    const ascRows = new Map<number, RegisterRowDto>([
      [0, txRow(3, '2026-10-30')],
      [1, txRow(2, '2026-11-18')],
      [2, txRow(1, '2026-11-22')],
    ]);
    const ascBlocks = buildRegisterDayBlocks(3, ascRows, 4);
    const withDraftAsc = buildHorizontalLedgerItems(ascBlocks, '2026-11-05', 'asc');
    expect(
      withDraftAsc.map((i) =>
        i.kind === 'month-divider' ? i.label : `${i.kind}:${'date' in i ? i.date : ''}`,
      ),
    ).toEqual([
      'day:2026-10-30',
      '2026 · 11',
      'draft-day:2026-11-05',
      'day:2026-11-18',
      'day:2026-11-22',
    ]);

    // Out-of-span date (2026-12-15) is NOT inserted without expanded bounds
    const outOfSpan = buildHorizontalLedgerItems(blocks, '2026-12-15', 'desc');
    expect(findBlockIndexForDate(outOfSpan, '2026-12-15')).toBe(-1);

    // Date falling into unloaded older rows on the current page does NOT insert a false empty draft-day
    const unloadedOlder = buildHorizontalLedgerItems(blocks, '2026-09-15', 'desc', {
      minDate: null,
      maxDate: '2026-12-31',
      hasUnloadedOlderRows: true,
    });
    expect(findBlockIndexForDate(unloadedOlder, '2026-09-15')).toBe(-1);
  });

  test('resolveHorizontalWheelAction and Option-B resolveHorizontalWheelGesture absorb inertial tails with stretch hints and break out on intentional push', () => {
    // 1. Trackpad horizontal swipe passes through natively
    expect(
      resolveHorizontalWheelAction(48, 12, false, {
        scrollTop: 50,
        clientHeight: 400,
        scrollHeight: 900,
      }),
    ).toBe('native-horizontal');

    // 2. Short day column without vertical overflow maps vertical wheel directly to horizontal panning
    expect(
      resolveHorizontalWheelAction(0, 60, false, {
        scrollTop: 0,
        clientHeight: 500,
        scrollHeight: 320,
      }),
    ).toBe('pan-horizontal');

    // 3. Overflowing day column with downward headroom scrolls vertically inside the column first
    expect(
      resolveHorizontalWheelAction(0, 60, false, {
        scrollTop: 120,
        clientHeight: 400,
        scrollHeight: 900,
      }),
    ).toBe('native-vertical');

    // 4. Single event at overflowing bottom boundary absorbs instead of instantly jumping sideways
    expect(
      resolveHorizontalWheelAction(0, 60, false, {
        scrollTop: 500,
        clientHeight: 400,
        scrollHeight: 900,
      }),
    ).toBe('absorb-boundary');

    // 5. Overflowing day column at bottom still scrolls vertically when wheeling UP
    expect(
      resolveHorizontalWheelAction(0, -60, false, {
        scrollTop: 500,
        clientHeight: 400,
        scrollHeight: 900,
      }),
    ).toBe('native-vertical');

    // 6. Shift + Wheel and pointer outside column body always pan horizontally immediately
    expect(
      resolveHorizontalWheelAction(0, 60, true, {
        scrollTop: 120,
        clientHeight: 400,
        scrollHeight: 900,
      }),
    ).toBe('pan-horizontal');
    expect(resolveHorizontalWheelAction(0, 60, false, null)).toBe('pan-horizontal');

    // 7. Stateful Option-B gesture: fast vertical flick hits bottom and decays -> 100% absorbed with negative rubber-band stretch, 0 horizontal leak
    const state = createWheelArbitrationState();
    expect(
      resolveHorizontalWheelGesture(state, {
        deltaX: 0,
        deltaY: 70,
        shiftKey: false,
        colKey: '2026-11-22',
        columnMetrics: { scrollTop: 460, clientHeight: 400, scrollHeight: 900 },
        nowMs: 1000,
      }),
    ).toEqual({ action: 'native-vertical', stretchPx: 0 });

    // Decaying momentum stream slamming into bottom (scrollTop = 500) over 200px+ total delta
    for (const [dt, dy] of [
      [16, 58],
      [32, 46],
      [48, 35],
      [64, 24],
      [80, 14],
    ] as const) {
      const dec = resolveHorizontalWheelGesture(state, {
        deltaX: 0,
        deltaY: dy,
        shiftKey: false,
        colKey: '2026-11-22',
        columnMetrics: { scrollTop: 500, clientHeight: 400, scrollHeight: 900 },
        nowMs: 1000 + dt,
      });
      expect(dec.action).toBe('absorb-boundary');
      expect(dec.stretchPx).toBeLessThan(0);
    }

    // 8. After gesture pause (>160ms), intentional push past WHEEL_BOUNDARY_BREAKOUT_PX stretches then breaks out to horizontal pan
    const push1 = resolveHorizontalWheelGesture(state, {
      deltaX: 0,
      deltaY: 60,
      shiftKey: false,
      colKey: '2026-11-22',
      columnMetrics: { scrollTop: 500, clientHeight: 400, scrollHeight: 900 },
      nowMs: 1400,
    });
    expect(push1.action).toBe('absorb-boundary');
    expect(push1.stretchPx).toBeLessThan(0);

    const push2 = resolveHorizontalWheelGesture(state, {
      deltaX: 0,
      deltaY: WHEEL_BOUNDARY_BREAKOUT_PX - 40,
      shiftKey: false,
      colKey: '2026-11-22',
      columnMetrics: { scrollTop: 500, clientHeight: 400, scrollHeight: 900 },
      nowMs: 1440,
    });
    expect(push2).toEqual({ action: 'pan-horizontal', stretchPx: 0 });

    // Top boundary upward push gives positive downward stretch before breaking out leftward
    const topPush = resolveHorizontalWheelGesture(state, {
      deltaX: 0,
      deltaY: -50,
      shiftKey: false,
      colKey: '2026-11-22',
      columnMetrics: { scrollTop: 0, clientHeight: 400, scrollHeight: 900 },
      nowMs: 1800,
    });
    expect(topPush.action).toBe('absorb-boundary');
    expect(topPush.stretchPx).toBeGreaterThan(0);

    // 9. Gradually decaying OS inertial tail (~3-4% per 16ms frame: 52 -> 50 -> 48 -> 46 -> 44 -> 42) never breaks out horizontally
    const gradualState = createWheelArbitrationState();
    expect(
      resolveHorizontalWheelGesture(gradualState, {
        deltaX: 0,
        deltaY: 52,
        shiftKey: false,
        colKey: '2026-11-22',
        columnMetrics: { scrollTop: 460, clientHeight: 400, scrollHeight: 900 },
        nowMs: 3000,
      }),
    ).toEqual({ action: 'native-vertical', stretchPx: 0 });

    for (const [step, dy] of [50, 48, 46, 44, 42, 40, 38, 36].entries()) {
      const dec = resolveHorizontalWheelGesture(gradualState, {
        deltaX: 0,
        deltaY: dy,
        shiftKey: false,
        colKey: '2026-11-22',
        columnMetrics: { scrollTop: 500, clientHeight: 400, scrollHeight: 900 },
        nowMs: 3000 + (step + 1) * 16,
      });
      expect(dec.action).toBe('absorb-boundary');
      expect(dec.stretchPx).toBeLessThan(0);
    }
  });

  test('bookshelf layout helpers: spine widths, leap-year month bounds, filter clamping, and inline single-month book expansion', () => {
    expect(resolveBookSpineWidth(5)).toBe(68);
    expect(resolveBookSpineWidth(24)).toBe(68);
    expect(resolveBookSpineWidth(25)).toBe(78);
    expect(resolveBookSpineWidth(59)).toBe(78);
    expect(resolveBookSpineWidth(60)).toBe(88);

    expect(monthDateBounds('2024-02')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(monthDateBounds('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
    expect(monthDateBounds('invalid')).toBeNull();

    expect(
      clampFilterToMonth(
        { ...EMPTY_REGISTER_FILTER, dateFrom: '2026-10-10', dateTo: '2026-11-15' },
        '2026-10',
      ),
    ).toMatchObject({ dateFrom: '2026-10-10', dateTo: '2026-10-31' });
    expect(
      clampFilterToMonth(
        { ...EMPTY_REGISTER_FILTER, dateFrom: '2026-10-10', dateTo: '2026-11-15' },
        '2026-11',
      ),
    ).toMatchObject({ dateFrom: '2026-11-01', dateTo: '2026-11-15' });

    const buckets: RegisterMonthBucketDto[] = [
      {
        year: 2026,
        month: 11,
        yearMonth: '2026-11',
        txCount: 10,
        balanceCount: 2,
        dayCount: 6,
        pendingCount: 1,
        failedAssertionCount: 0,
      },
      {
        year: 2026,
        month: 10,
        yearMonth: '2026-10',
        txCount: 30,
        balanceCount: 0,
        dayCount: 12,
        pendingCount: 0,
        failedAssertionCount: 0,
      },
    ];

    const closedShelf = buildBookshelfLedgerItems({
      yearMonths: buckets,
      openMonth: null,
      openMonthDayBlocks: [],
      openMonthLoading: false,
      draftDate: '2026-12-05',
      sortDirection: 'desc',
      activeYear: 2026,
    });
    expect(closedShelf.map((i) => `${i.kind}:${'yearMonth' in i ? i.yearMonth : ''}`)).toEqual([
      'closed-spine:2026-12',
      'closed-spine:2026-11',
      'closed-spine:2026-10',
    ]);
    expect(closedShelf[0]?.kind === 'closed-spine' && closedShelf[0].isDraftVolume).toBe(true);
    expect(estimateHorizontalItemStride(closedShelf[1], 'standard')).toBe(68 + DAY_COLUMN_GAP_PX);
    expect(estimateHorizontalItemStride(closedShelf[2], 'standard')).toBe(78 + DAY_COLUMN_GAP_PX);

    const openRows = new Map<number, RegisterRowDto>([
      [0, txRow(1, '2026-11-28')],
      [1, txRow(2, '2026-11-12')],
    ]);
    const openBlocks = buildRegisterDayBlocks(2, openRows, 4);
    const expandedShelf = buildBookshelfLedgerItems({
      yearMonths: buckets,
      openMonth: '2026-11',
      openMonthDayBlocks: openBlocks,
      openMonthLoading: false,
      draftDate: '2026-11-20',
      sortDirection: 'desc',
      activeYear: 2026,
      openMonthBounds: { minDate: '2026-11-01', maxDate: '2026-11-30' },
    });
    expect(
      expandedShelf.map((i) =>
        i.kind === 'day' || i.kind === 'draft-day'
          ? `${i.kind}:${i.date}`
          : `${i.kind}:${'yearMonth' in i ? i.yearMonth : ''}`,
      ),
    ).toEqual([
      'opened-book-cover:2026-11',
      'day:2026-11-28',
      'draft-day:2026-11-20',
      'day:2026-11-12',
      'opened-book-endcap:2026-11',
      'closed-spine:2026-10',
    ]);
    expect(estimateHorizontalItemStride(expandedShelf[0], 'standard')).toBe(
      OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX,
    );
    expect(estimateHorizontalItemStride(expandedShelf[4], 'standard')).toBe(
      OPENED_BOOK_ENDCAP_WIDTH_PX + DAY_COLUMN_GAP_PX,
    );
    expect(findBookshelfItemIndexForMonth(expandedShelf, '2026-11')).toBe(0);
    expect(findBookshelfItemIndexForMonth(expandedShelf, '2026-10')).toBe(5);

    const stickySpan = computeOpenedBookStickySpan(expandedShelf, 'standard', 0);
    expect(stickySpan).not.toBeNull();
    expect(stickySpan?.yearMonth).toBe('2026-11');
    expect(stickySpan?.startPx).toBe(0);
    expect(stickySpan?.widthPx).toBe(
      OPENED_BOOK_COVER_WIDTH_PX +
        DAY_COLUMN_GAP_PX +
        3 * (resolveDayColumnWidth('standard') + DAY_COLUMN_GAP_PX) -
        DAY_COLUMN_GAP_PX,
    );
    expect(computeOpenedBookStickySpan(closedShelf, 'standard', 0)).toBeNull();

    // Opened book error state renders opened-book-error between cover and endcap
    const errShelf = buildBookshelfLedgerItems({
      yearMonths: buckets,
      openMonth: '2026-11',
      openMonthDayBlocks: [],
      openMonthLoading: false,
      openMonthError: 'Disk read failed',
      draftDate: null,
      sortDirection: 'desc',
      activeYear: 2026,
    });
    expect(errShelf.map((i) => i.kind)).toEqual([
      'opened-book-cover',
      'opened-book-error',
      'opened-book-endcap',
      'closed-spine',
    ]);
  });

  test('P1 #1: buildRegisterDayBlocks bounds horizontal skeletons for busy single days and 100k-row months', () => {
    // 1. 1,200 rows all on one day with 200 rows loaded and maxSkeletonBlocks=0 emits 1 day block & 0 skeletons
    const singleDayRows = new Map<number, RegisterRowDto>();
    for (let i = 0; i < 200; i++) {
      singleDayRows.set(i, txRow(i + 1, '2026-11-15'));
    }
    const singleDayBlocks = buildRegisterDayBlocks(1200, singleDayRows, 4, 0, 1200, 0);
    expect(singleDayBlocks).toHaveLength(1);
    expect(singleDayBlocks[0]?.kind).toBe('day');

    // 2. 100,000-row month across 28 days with 201 rows loaded across 2 days emits <= 28 blocks (NOT 24,954!)
    const hugeMonthRows = new Map<number, RegisterRowDto>();
    for (let i = 0; i < 200; i++) {
      hugeMonthRows.set(i, txRow(i + 1, '2026-02-28'));
    }
    hugeMonthRows.set(200, txRow(201, '2026-02-27'));
    const hugeBlocks = buildRegisterDayBlocks(100_000, hugeMonthRows, 4, 0, 100_000, 26);
    expect(hugeBlocks.length).toBeLessThanOrEqual(28);
    expect(hugeBlocks.filter((b) => b.kind === 'day')).toHaveLength(2);
    const skeletons = hugeBlocks.filter((b) => b.kind === 'skeleton');
    expect(skeletons.length).toBeLessThanOrEqual(26);
    expect(skeletons[0]?.startIndex).toBe(201);
    expect(skeletons.at(-1)?.endIndex).toBe(99_999);

    // 3. Default budget caps even an unbounded 100,000-row flat gap to <= 32 skeletons
    const defaultCapped = buildRegisterDayBlocks(100_000, hugeMonthRows, 4);
    expect(defaultCapped.filter((b) => b.kind === 'skeleton').length).toBeLessThanOrEqual(32);
  });

  test('computePrinterAndTargetLayout centers NO.80 PRESS, aligns day flush left without overlap on wide/medium screens, and centers full day on narrow screens', () => {
    // 1. Wide desktop (1440px, Standard 356px): printer dead-center (508..932), day flush left (136..492), 0px overlap
    const wide = computePrinterAndTargetLayout({
      viewportWidth: 1440,
      targetItemWidth: 356,
    });
    expect(wide.mode).toBe('left-of-center-printer');
    expect(wide.printerWidthPx).toBe(424);
    expect(wide.printerShiftFromCenterPx).toBe(0);
    expect(wide.printerLeftPx).toBe(508);
    expect(wide.targetLeftPx).toBe(136);
    expect(wide.targetLeftPx + 356 + 16).toBe(wide.printerLeftPx);
    expect(wide.leadingSlackPx).toBe(124);
    expect(wide.trailingSlackPx).toBe(936);

    // 2. Main design size (1360px) with open-book sticky spine (56 + 12 = 68px reserve): still fits dead-center!
    const designSizeOpenBook = computePrinterAndTargetLayout({
      viewportWidth: 1360,
      targetItemWidth: 356,
      stickyLeftReserve: OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX,
    });
    expect(designSizeOpenBook.mode).toBe('left-of-center-printer');
    expect(designSizeOpenBook.printerShiftFromCenterPx).toBe(0);
    expect(designSizeOpenBook.targetLeftPx).toBe(96);
    expect(designSizeOpenBook.targetLeftPx).toBeGreaterThanOrEqual(
      12 + OPENED_BOOK_COVER_WIDTH_PX + DAY_COLUMN_GAP_PX,
    );

    // 3. Minimum desktop window (1024px, Standard 356px): minimal right nudge keeps full day unobstructed on left (12..368) & printer near center (384..780)
    const medium = computePrinterAndTargetLayout({
      viewportWidth: 1024,
      targetItemWidth: 356,
    });
    expect(medium.mode).toBe('paired-center');
    expect(medium.printerWidthPx).toBe(396);
    expect(medium.targetLeftPx).toBe(12);
    expect(medium.printerLeftPx).toBe(384);
    expect(medium.printerShiftFromCenterPx).toBe(70);
    expect(medium.printerLeftPx + medium.printerWidthPx).toBeLessThanOrEqual(1024 - 12);

    // 4. Half-screen narrow viewport (760px, Standard 356px): side-by-side cannot fit -> both printer and day center horizontally with zero edge clipping
    const narrow = computePrinterAndTargetLayout({
      viewportWidth: 760,
      targetItemWidth: 356,
    });
    expect(narrow.mode).toBe('center-overlap');
    expect(narrow.printerShiftFromCenterPx).toBe(0);
    expect(narrow.targetLeftPx).toBe(202);
    expect(narrow.targetLeftPx + 356).toBeLessThanOrEqual(760 - 12);

    // 5. Zero-width unmeasured fallback stays finite and non-negative
    const zero = computePrinterAndTargetLayout({ viewportWidth: 0, targetItemWidth: 356 });
    expect(zero.printerShiftFromCenterPx).toBe(0);
    expect(zero.targetLeftPx).toBe(12);
  });
});
