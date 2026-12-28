// Browser timings use the same demo ledger. NSH normally ships QuickJS
// bytecode. If a web build is present, also compare it in the same browser.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const runs = Number(process.env.BENCH_RUNS ?? 30);
assert(Number.isInteger(runs) && runs > 0, 'BENCH_RUNS must be a positive integer');
const viewport = { width: 1360, height: 860 };
const date = '2026-12-20T12:00:00Z';
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Serve each site at its own root. Compress once outside of all timed samples.
async function serve(dir) {
  const files = new Map();
  for (const name of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!name.isFile()) continue;
    const path = name.parentPath + '/' + name.name;
    const ext = extname(name.name);
    const bytes = await readFile(path);
    const gzip = !['.png', '.ico', '.woff2'].includes(ext);
    const body = gzip ? gzipSync(bytes, { level: 6 }) : bytes;
    files.set(path.slice(dir.length).split(sep).join('/'), {
      headers: {
        'Content-Type': mime[ext] ?? 'application/octet-stream',
        'Content-Length': body.byteLength,
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
        ...(gzip && { 'Content-Encoding': 'gzip' }),
      },
      body,
    });
  }
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = files.get(path === '/' ? '/index.html' : path);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, file.headers).end(file.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port + '/' };
}

// Sample inside the page. Exclude Playwright's own waiting and locator resolution.
// Once the result has laid out, allow one more animation frame for a paint opportunity.
function observe(date) {
  // Only align the ledger day. Keep native Performance, Resource Timing and frame clocks.
  const RealDate = Date;
  const offset = RealDate.parse(date) - RealDate.now();
  window.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [RealDate.now() + offset]));
    }
    static now() {
      return RealDate.now() + offset;
    }
  };
  const visible = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return (
      box.width &&
      box.height &&
      box.bottom > 0 &&
      box.top < innerHeight &&
      box.right > 0 &&
      box.left < innerWidth &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    );
  };
  const ready = {
    dashboard: () =>
      visible('[data-testid="dashboard-pending-attention"]') &&
      document.fonts.status === 'loaded' &&
      document
        .querySelector('[data-testid="dashboard-overview"]')
        .textContent.replace(/\s/g, '')
        .includes('611,661.34'),
    register: () => visible('[data-month-spine="2026-11"],[data-testid="month-2026-11"]'),
    book: () => visible('[data-row-index="0"],[data-testid="register-row-0"]'),
    editor: () =>
      visible('input[aria-label="Posting 1 account"]') &&
      visible('input[aria-label="Posting 2 amount"]'),
  };
  function measure(step, start) {
    function frame() {
      if (!ready[step]()) return requestAnimationFrame(frame);
      requestAnimationFrame(() => {
        if (ready[step]()) window.timings[step] = performance.now() - start;
        else requestAnimationFrame(frame);
      });
    }
    requestAnimationFrame(frame);
  }
  window.timings = {};
  measure('dashboard', 0);
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (window.nextStep) {
        measure(window.nextStep, event.timeStamp);
        window.nextStep = null;
      }
    },
    true,
  );
}

async function sample(browser, url) {
  const context = await browser.newContext({
    viewport,
    timezoneId: 'UTC',
    locale: 'en-US',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (response) => {
      if (!response.ok()) errors.push(response.status() + ' ' + response.url());
    });
    await page.addInitScript(observe, date);
    async function waitForStep(step) {
      const timing = await page.waitForFunction((name) => window.timings[name], step);
      return timing.jsonValue();
    }
    await page.goto(url);
    const cold = await waitForStep('dashboard');
    const { bytes, wasmBytes } = await page.evaluate(() => {
      const fetched = [
        ...performance.getEntriesByType('navigation'),
        ...performance.getEntriesByType('resource'),
      ].filter((entry) => entry.name.startsWith(location.origin + '/'));
      const size = (resources) => resources.reduce((sum, entry) => sum + entry.encodedBodySize, 0);
      return {
        bytes: size(fetched),
        wasmBytes: size(fetched.filter((entry) => entry.name.endsWith('.wasm'))),
      };
    });

    assert(bytes > 0, 'Missing resource timings');
    // Revisit the same URL in the same context, with the static resources cached.
    await page.goto(url);
    const warm = await waitForStep('dashboard');
    const cached = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .some((entry) => entry.encodedBodySize > 0 && entry.transferSize === 0),
    );
    assert(cached, 'No cached resources on repeat visit');
    async function press(step, selector) {
      await page.evaluate((name) => {
        window.nextStep = name;
      }, step);
      await page.locator(selector).click();
      return waitForStep(step);
    }
    const register = await press('register', '[data-testid="nav-transactions"]');
    const text = await page.locator('body').innerText();
    assert.match(text, /21 entries/);
    const book = await press('book', '[data-month-spine="2026-11"],[data-testid="month-2026-11"]');
    const november = await page.locator('body').innerText();
    assert.match(november, /2026-11-28/);
    assert.match(november, /Money market savings/);
    const editor = await press(
      'editor',
      '[data-testid="new-transaction-btn"],[data-testid="new-transaction"]',
    );
    assert.deepEqual(errors, []);
    return { cold, warm, register, book, editor, bytes, wasmBytes };
  } finally {
    await context.close();
  }
}

const results = {};
function summarize() {
  const summary = {};
  for (const [label, data] of Object.entries(results)) {
    for (const key of Object.keys(data[0])) {
      const v = data.map((entry) => entry[key]).sort((a, b) => a - b);
      const median = (v[Math.floor((runs - 1) / 2)] + v[Math.floor(runs / 2)]) / 2;
      const p95 = v[Math.ceil(runs * 0.95) - 1];
      summary[key] ??= {};
      summary[key][label + ' median'] = +median.toFixed(1);
      summary[key][label + ' p95'] = +p95.toFixed(1);
    }
  }
  return summary;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
const sites = {};
try {
  sites.Svelte = await serve('dist/svelte');
  if (existsSync('dist/YAP/index.html')) sites.NSH = await serve('dist/YAP');
  const labels = Object.keys(sites);
  for (const label of labels) results[label] = [];
  // Discard two warm-up pairs and alternate order to distribute machine drift.
  for (let pair = -2; pair < runs; pair++) {
    for (const label of pair % 2 ? labels.toReversed() : labels) {
      console.log(label, pair < 0 ? 'warm-up' : pair + 1);
      const data = await sample(browser, sites[label].url);
      if (pair >= 0) results[label].push(data);
    }
  }
  const report = {
    chromium: browser.version(),
    platform: process.platform,
    viewport,
    date,
    runs,
    summary: summarize(),
    results,
  };
  console.table(report.summary);
  await writeFile('dist/frontend-benchmark.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  for (const { server } of Object.values(sites)) server.close();
  await browser.close();
}
