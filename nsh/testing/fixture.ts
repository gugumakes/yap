import type { ValuedTotalDto } from '../api/types';
import { mkdir, readdir, readFile, writeFile } from 'fs/promises';

// The launcher owns and removes the entire temporary files tree.
export async function copyFixture(source: string, target: string) {
  await mkdir(target, { recursive: true });
  for (const file of await readdir(source, { withFileTypes: true })) {
    const from = source + '/' + file.name;
    const to = target + '/' + file.name;
    if (file.isDirectory()) await copyFixture(from, to);
    else await writeFile(to, await readFile(from));
  }
}

export function counted<Args extends unknown[], Result>(call: (...args: Args) => Result) {
  function invoke(...args: Args) {
    invoke.calls++;
    return call(...args);
  }
  invoke.calls = 0;
  return invoke;
}

export function gate<T = void>() {
  let release!: (value: T) => void;
  const pending = new Promise<T>((resolve) => {
    release = resolve;
  });
  // Start the read now and delay only delivery of its result.
  async function hold<R>(read: Promise<R>) {
    const value = await read;
    await pending;
    return value;
  }
  return { pending, release, hold };
}

export async function until(done: () => boolean, timeout = 5000, interval = 20) {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > timeout) throw Error('Expected native update was not published');
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }
}

export function valued(amount: string | null, displayCurrency = 'CNY'): ValuedTotalDto {
  return {
    displayCurrency,
    amount,
    status: amount === null ? 'unvalued' : 'complete',
    nativeBreakdown: [],
    oldestQuoteDate: null,
    staleCurrencies: [],
    missingCurrencies: [],
  };
}

export function transaction(
  date: string,
  memo: string,
  ...entries: [account: string, amount: string, currency?: string][]
) {
  return {
    id: null,
    date,
    memo,
    kind: 'standard' as const,
    status: 'cleared' as const,
    project: null,
    tags: [],
    postings: entries.map(([account, amount, currency = 'CNY']) => ({
      account,
      amount,
      currency,
      tags: [],
      payee: null,
      memo: null,
    })),
  };
}
