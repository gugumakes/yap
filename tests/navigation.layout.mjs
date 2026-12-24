import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  try {
    const page = await browser.newPage({
      viewport: { width: 1180, height: 760 },
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByTestId('nav-transactions').click();
    await page.locator('[data-view-mode="days"]').click();
    const scroller = page.getByTestId('register-horizontal-scroller');
    const selected = scroller.locator('[aria-selected="true"][data-row-index]');
    const originalRow = await selected.getAttribute('data-row-index');
    const payee = scroller.locator('button[title="Filter by payee: ChinaAMC"]').first();
    await payee.evaluate((el) => el.scrollIntoView({ inline: 'center', block: 'nearest' }));
    const left = await scroller.evaluate((el) => el.scrollLeft);
    assert.ok(left > 0);
    await payee.click();
    const filter = page.getByRole('combobox', { name: 'Filter by Payee' });
    assert.ok(await filter.inputValue());
    await page.keyboard.press('Meta+ArrowLeft');
    await page.waitForFunction(
      (x) =>
        document.querySelector('[data-testid="register-horizontal-scroller"]').scrollLeft === x,
      left,
    );
    assert.equal(await filter.inputValue(), '');
    assert.equal(await selected.getAttribute('data-row-index'), originalRow);

    // Returning to an already loaded register must not replay the last j/k scroll.
    const account = page.getByRole('combobox', { name: 'Filter by Account' });
    await account.fill('Assets:Bank:CMB');
    await account.press('Enter');
    const statement = page.getByRole('button', { name: 'Statement view' });
    await statement.focus();
    await page.keyboard.press('j');
    await scroller.locator('[aria-selected="true"][data-row-index="1"]').waitFor();
    const offset = await scroller.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft;
    });
    assert.ok(offset > 0);
    await statement.click();
    await page.getByTestId('single-account-view').waitFor();
    await page.keyboard.press('Control+ArrowLeft');
    await scroller.waitFor();
    assert.equal(await scroller.evaluate((el) => el.scrollLeft), offset);
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
