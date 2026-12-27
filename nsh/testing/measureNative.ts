// "bun run nsh bench" copies this to a .test.ts only in the isolated test app.
import { mkdir, readFile, writeFile } from 'fs/promises';
import { expect, open, test, type App } from 'nsh/test';
import process from 'process';
import { LedgerBridge } from 'yap-native';
import { createNativeLedgerClient } from '../api/nativeClient';

const warmups = 5;
const samples = 30;
const api = createNativeLedgerClient(LedgerBridge);

async function seed(dir: string, size: number) {
  const root = dir + '/' + size;
  await mkdir(root + '/journals', { recursive: true });
  for (const file of ['workspace.toml', 'accounts.toml']) {
    await writeFile(root + '/' + file, await readFile(dir + '-fixture/' + file));
  }
  let state = 673;
  let id = 0;
  // Keep the visible date density constant. Dense days cause the horizontal
  // virtualizer to fetch page two before the selection has crossed into it.
  const perMonth = 200;
  for (let back = size / perMonth - 1; back >= 0; back--) {
    const period = new Date(Date.UTC(2026, 4 - back, 1)).toISOString().slice(0, 7);
    const lines = ['schema_version = 1'];
    for (let i = 0; i < perMonth; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const amount = (state % 97) + 1;
      const day = String(1 + (i % 19)).padStart(2, '0');
      const payee = i % 2 ? 'Cafe' : 'Bakery';
      lines.push(
        '[[tx]]',
        'id = ' + ++id,
        'date = ' + period + '-' + day,
        'status = "cleared"',
        'memo = "Receipt ' + id + '"',
        'postings = [',
        '  { account = "Expenses:Food", amount = "' +
          amount +
          '", currency = "CNY", payee = "' +
          payee +
          '" },',
        '  { account = "Assets:Cash", amount = "-' + amount + '", currency = "CNY" },',
        ']',
      );
    }
    await writeFile(root + '/journals/' + period + '.toml', lines.join('\n'));
  }
  return root;
}

interface Sample {
  legacy: boolean;
  ms: number;
  sync: number;
  calls: number;
  retries: number;
  bytes: number;
  writes: number;
}

function summarize([cold, ...rest]: Sample[]) {
  const hot = rest.slice(warmups);
  expect(hot).toHaveLength(samples);
  function stats(field: Exclude<keyof Sample, 'legacy'>) {
    const values = hot.map((s) => s[field]).sort((a, b) => a - b);
    const middle = values.length / 2;
    return {
      median: (values[middle - 1] + values[middle]) / 2,
      p95: values[Math.ceil(0.95 * values.length) - 1],
      min: values[0],
      max: values[values.length - 1],
    };
  }
  return {
    cold,
    ms: stats('ms'),
    sync: stats('sync'),
    calls: stats('calls'),
    retries: stats('retries'),
    bytes: stats('bytes'),
  };
}

async function measure(size: number, data: string) {
  const results = new Map<string, Sample[]>();
  function driver(app: App, path: string) {
    let step = 0;
    return async (action: string, record = true) => {
      const start = performance.now();
      await app.press('id:' + action);
      const done = 'done-' + ++step;
      // The dashboard can be usable while the initial async Git read is pending.
      await app.waitFor(action === 'dashboard' ? 'id:dashboard-total' : done);
      const ms = performance.now() - start;
      if (action === 'dashboard') await app.waitFor(done);
      if (!record) return;
      await app.press('id:collect');
      const sample: Sample = { ...JSON.parse(app.texts('id:result')[0]), ms };
      expect(sample.writes).toBe(action === 'write' ? 1 : 0);
      expect(sample.calls).toBeGreaterThan(0);
      expect(sample.sync).toBeGreaterThan(0);
      expect(sample.legacy).toBe(path === 'legacy');
      const key = path + '/' + action;
      if (!results.has(key)) results.set(key, []);
      results.get(key)?.push(sample);
    };
  }
  const startApp = (path: string) =>
    open('./NativeBench.tsx', {
      width: 1360,
      height: 860,
      platform: 'linux',
      reducedMotion: true,
      modules: { process: { default: { dataDir: data, env: { YAP_BENCH_PATH: path } } } },
    });
  // Counterbalance order between pairs. The writes use fresh views of the same
  // transaction so the second arm never submits a stale version.
  for (const write of [false, true]) {
    for (let i = 0; i <= warmups + samples; i++) {
      for (const path of i % 2 ? ['typed', 'legacy'] : ['legacy', 'typed']) {
        const app = await startApp(path);
        try {
          const run = driver(app, path);
          await run('dashboard', !write);
          await run('register', !write);
          if (write) {
            await run('write');
          } else {
            await run('selection');
            await run('books', false);
            await run('archive');
            await run('filter');
            await run('analytics');
          }
        } finally {
          app.dispose();
        }
      }
    }
  }
  expect((await api.getWorkspaceSummary()).txCount).toBe(size);
  expect(results.size).toBe(14);
  return Object.fromEntries([...results].map(([name, rows]) => [name, summarize(rows)]));
}

for (const size of [1000, 10000]) {
  test(
    'native baseline ' + size,
    async () => {
      const dir = process.env.YAP_TEST_DIR;
      if (!dir) throw Error('Run bun run nsh bench');
      const root = await seed(dir, size);
      const data = dir + '/prefs-' + size;
      await mkdir(data);
      try {
        const start = performance.now();
        LedgerBridge.openAt(root, 'CNY', data + '/workspace.json');
        const openMs = performance.now() - start;
        const results = await measure(size, data);
        await writeFile(
          dir + '/' + size + '.json',
          JSON.stringify({ size, warmups, samples, openMs, results }),
        );
      } finally {
        LedgerBridge.reset();
      }
    },
    600000,
  );
}
