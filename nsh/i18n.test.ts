import { expect, test } from 'nsh/test';
import zhCN from './zh-CN.json';

test('Chinese translations preserve all placeholder tokens', () => {
  const tokens = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const [key, value] of Object.entries(zhCN)) {
    expect(value.trim().length).toBeGreaterThan(0);
    expect(tokens(value)).toEqual(tokens(key));
  }
});
