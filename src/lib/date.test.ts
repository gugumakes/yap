import { describe, expect, test } from 'bun:test';
import {
  daysInMonth,
  formatIsoWeekday,
  nudgeIsoDate,
  nudgeIsoDateMonths,
  parseCompleteNativeDate,
} from './date';

describe('parseCompleteNativeDate', () => {
  test('accepts valid complete YYYY-MM-DD dates in years 1000..=9999', () => {
    expect(parseCompleteNativeDate('2026-11-15')).toBe('2026-11-15');
    expect(parseCompleteNativeDate('1000-01-01')).toBe('1000-01-01');
    expect(parseCompleteNativeDate('9999-12-31')).toBe('9999-12-31');
    expect(parseCompleteNativeDate('2024-02-29')).toBe('2024-02-29');
    expect(parseCompleteNativeDate('  2026-11-20  ')).toBe('2026-11-20');
  });

  test('rejects partial 1-3 digit years emitted mid-typing and 5+ digit years', () => {
    expect(parseCompleteNativeDate('0002-11-30')).toBeNull();
    expect(parseCompleteNativeDate('0020-11-30')).toBeNull();
    expect(parseCompleteNativeDate('0202-11-30')).toBeNull();
    expect(parseCompleteNativeDate('0999-12-31')).toBeNull();
    expect(parseCompleteNativeDate('10000-01-01')).toBeNull();
  });

  test('rejects invalid calendar dates, incomplete strings, and empty/whitespace input', () => {
    expect(parseCompleteNativeDate('')).toBeNull();
    expect(parseCompleteNativeDate('   ')).toBeNull();
    expect(parseCompleteNativeDate('2025-02-29')).toBeNull();
    expect(parseCompleteNativeDate('2026-02-30')).toBeNull();
    expect(parseCompleteNativeDate('2026-04-31')).toBeNull();
    expect(parseCompleteNativeDate('2026-13-01')).toBeNull();
    expect(parseCompleteNativeDate('2026-00-10')).toBeNull();
    expect(parseCompleteNativeDate('2026-11-')).toBeNull();
    expect(parseCompleteNativeDate('2026/11/15')).toBeNull();
  });
});

describe('date nudging and weekday helpers', () => {
  test('daysInMonth handles leap years and century rules', () => {
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2000, 2)).toBe(29);
    expect(daysInMonth(1900, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
    expect(daysInMonth(2026, 12)).toBe(31);
  });

  test('nudgeIsoDate shifts days and weeks across month and year boundaries', () => {
    expect(nudgeIsoDate('2026-12-05', 1)).toBe('2026-12-06');
    expect(nudgeIsoDate('2026-12-05', -1)).toBe('2026-12-04');
    expect(nudgeIsoDate('2026-12-05', 7)).toBe('2026-12-12');
    expect(nudgeIsoDate('2026-12-05', -7)).toBe('2026-11-28');
    expect(nudgeIsoDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(nudgeIsoDate('2026-01-01', -1)).toBe('2025-12-31');
  });

  test('nudgeIsoDateMonths moves months preserving day or clamping to month end', () => {
    expect(nudgeIsoDateMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(nudgeIsoDateMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(nudgeIsoDateMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(nudgeIsoDateMonths('2024-03-31', -1)).toBe('2024-02-29');
    expect(nudgeIsoDateMonths('2026-05-31', 1)).toBe('2026-06-30');
    expect(nudgeIsoDateMonths('2026-05-31', -1)).toBe('2026-04-30');
    expect(nudgeIsoDateMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(nudgeIsoDateMonths('2026-01-15', -1)).toBe('2025-12-15');
  });

  test('formatIsoWeekday returns UTC-safe short weekday names', () => {
    expect(formatIsoWeekday('2026-12-05')).toBe('Sat');
    expect(formatIsoWeekday('2026-12-06')).toBe('Sun');
    expect(formatIsoWeekday('2026-12-07')).toBe('Mon');
    expect(formatIsoWeekday('2024-02-29')).toBe('Thu');
    expect(formatIsoWeekday('invalid')).toBe('');
  });
});
