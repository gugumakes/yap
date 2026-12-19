import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  try {
    const page = await browser.newPage({
      viewport: { width: 1360, height: 860 },
      reducedMotion: 'reduce',
    });
    await page.goto(server.resolvedUrls.local[0]);
    const bar = page.getByTestId('register-filter-bar');
    await bar.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const height = async () => (await bar.boundingBox()).height;
    const originalHeight = await height();
    const payee = bar.getByRole('combobox', { name: 'Filter by Payee' });
    await payee.click();
    const options = page.getByRole('listbox', { name: 'Filter by Payee' }).getByRole('option');
    await options.nth(2).hover();
    const active = () => page.getByRole('option', { selected: true });
    assert.equal(await active().getAttribute('id'), await options.nth(2).getAttribute('id'));
    // Keep the pointer still while the keyboard scrolls the list underneath it.
    for (let i = 0; i < 7; i++) await payee.press('ArrowDown');
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(await active().getAttribute('id'), await options.nth(9).getAttribute('id'));
    await payee.press('Escape');
    const pick = async (label, query, match) => {
      const control = bar.getByRole('combobox', { name: label, exact: true });
      await control.click();
      await control.fill(query);
      await page.getByRole('option', { name: match }).first().click();
    };
    await pick('Filter by Tag', 'daily', /daily/i);
    await pick('Tag filter scope', 'pStOn', /post only/i);
    await bar.getByRole('button', { name: 'Clear', exact: true }).waitFor();
    const selectedHeight = await height();
    assert.ok(
      selectedHeight <= originalHeight + 1,
      'A single scoped tag wrapped the toolbar at 1360px from ' +
        originalHeight +
        ' to ' +
        selectedHeight,
    );
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
