import { expect, test } from 'nsh/test';
import base from '../src/lib/i18n/zh-CN.json';
import native from './zh-CN.json';

test('Chinese catalogs have unique messages and preserve all placeholder tokens', () => {
  const tokens = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(native)) {
    if (Object.hasOwn(base, key)) throw Error('Duplicate Chinese message: ' + key);
  }
  for (const [key, value] of Object.entries({ ...base, ...native })) {
    expect(value.trim().length).toBeGreaterThan(0);
    expect(tokens(value)).toEqual(tokens(key));
  }
});
