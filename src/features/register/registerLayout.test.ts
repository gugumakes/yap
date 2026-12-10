import { describe, expect, test } from 'bun:test';
import type { RegisterRowDto } from '../../api/types';
import {
  buildHorizontalLedgerItems,
  buildRegisterDayBlocks,
  createWheelArbitrationState,
  detectKnownOwners,
  estimateHorizontalItemStride,
  findBlockIndexForDate,
  findBlockIndexForRow,
  findHorizontalItemIndexForRow,
  formatHeroAmount,
  parsePostingAccountDisplay,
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
});
