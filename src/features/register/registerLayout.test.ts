import { describe, expect, test } from 'bun:test';
import type { RegisterRowDto } from '../../api/types';
import {
  buildRegisterDayBlocks,
  computeEffectiveColumns,
  detectKnownOwners,
  findBlockIndexForRow,
  formatHeroAmount,
  parsePostingAccountDisplay,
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

    // Demo accounts have distinct 2nd-level categories per root type (Bank vs Food vs Card) -> zero false positives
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
      // indices 4..9 unloaded (6 rows -> chunks of 4 + 2)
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

  test('computeEffectiveColumns responds cleanly to container width while obeying maxCols cap', () => {
    expect(computeEffectiveColumns(0, 4)).toBe(4);
    expect(computeEffectiveColumns(1450, 5)).toBe(5);
    expect(computeEffectiveColumns(1450, 4)).toBe(4);
    expect(computeEffectiveColumns(1450, 3)).toBe(3);
    expect(computeEffectiveColumns(1450, 2)).toBe(2);
    expect(computeEffectiveColumns(1000, 4)).toBe(3);
    expect(computeEffectiveColumns(720, 4)).toBe(2);
    expect(computeEffectiveColumns(400, 4)).toBe(1);
  });
});
