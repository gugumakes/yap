import { afterEach, expect, test } from 'bun:test';
import { formatAxisTick } from '../chart';
import { formatIsoWeekday, formatShortMonth } from '../date';
import { formatAmountDisplay, parseExactDecimalResult } from '../decimal';
import { ROOT_LABEL, rootLabel } from '../ledger/account';
import {
  currentLocale,
  initLanguage,
  languagePreference,
  resolveLocale,
  setLanguage,
  systemLabel,
  t,
} from './index.svelte';
import { historyLabel } from './history';
import zhCN from './zh-CN.json';
import nshZhCN from '../../../nsh/zh-CN.json';

afterEach(() => {
  setLanguage('system');
  window.localStorage.removeItem('ledger-language');
});

test('a demo can start in the guide language without overwriting a saved preference', () => {
  setLanguage('en-US');
  const dispose = initLanguage('zh-CN');
  expect(currentLocale()).toBe('zh-CN');
  expect(window.localStorage.getItem('ledger-language')).toBe('en-US');
  dispose();
  const cleanup = initLanguage('unknown');
  expect(currentLocale()).toBe('en-US');
  cleanup();
});

test('Chinese families, unsupported languages and invalid stored preferences', () => {
  expect(resolveLocale(null, 'zh-Hans-CN')).toBe('zh-CN');
  expect(resolveLocale('system', 'zh-TW')).toBe('zh-CN');
  expect(resolveLocale('__proto__', 'zh_CN')).toBe('zh-CN');
  expect(resolveLocale('zh-CN', 'en-GB')).toBe('zh-CN');
  expect(resolveLocale('en-US', 'zh-HK')).toBe('en-US');
  expect(resolveLocale(null, 'fr-CA')).toBe('en-US');
  window.localStorage.setItem('ledger-language', 'invalid');
  const dispose = initLanguage();
  expect(languagePreference()).toBe('system');
  expect(document.documentElement.lang).toBe(currentLocale());
  dispose();
});

test('all Chinese messages preserve all placeholders, including literal memo tokens', () => {
  for (const key of Object.keys(nshZhCN)) expect(Object.hasOwn(zhCN, key), key).toBe(false);
  for (const [source, translation] of Object.entries({ ...zhCN, ...nshZhCN })) {
    const tokens = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
    expect(translation.trim().length, source).toBeGreaterThan(0);
    expect(tokens(translation), source).toEqual(tokens(source));
  }
});

test('translated messages can reorder values without reinterpreting user text', () => {
  setLanguage('zh-CN');
  expect(t('{0} from {1}', 'A {1} $&', '2026-03-01')).toBe('从 2026-03-01 起A {1} $&');
  expect(historyLabel('Create project Income')).toBe('新建项目 Income');
  expect(historyLabel('Custom {1}')).toBe('Custom {1}');
  expect(t('Memo ({i}/{n})')).toContain('{i}/{n}');
  expect(systemLabel('EIO /some/path')).toBe('EIO /some/path');
  setLanguage('en-US');
  expect(t('Save')).toBe('Save');
  expect(t('Edit {0}', '中文')).toBe('Edit 中文');
});

test('date, chart and validation messages follow the UI without changing ledger data', () => {
  setLanguage('zh-CN');
  expect(formatIsoWeekday('2026-01-01')).toBe('周四');
  expect(formatShortMonth('2026-01')).toBe('2026年1月');
  expect(formatAxisTick(120000)).toBe('12万');
  expect(rootLabel('assets')).toBe('资产');
  expect(ROOT_LABEL.assets).toBe('Assets');
  expect(parseExactDecimalResult('')).toMatchObject({ ok: false, message: '金额为空。' });
  const amount = formatAmountDisplay('123456.78');
  setLanguage('en-US');
  expect(formatIsoWeekday('2026-01-01')).toBe('Thu');
  expect(formatShortMonth('2026-01')).toBe('Jan 2026');
  expect(formatAxisTick(120000)).toBe('120k');
  expect(formatAmountDisplay('123456.78')).toBe(amount);
  expect(rootLabel('assets')).toBe('Assets');
});
