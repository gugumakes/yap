import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import config from '../src-tauri/tauri.conf.json' with { type: 'json' };

const [desktop] = config.app.windows;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  try {
    for (const [width, height, receiptWidth] of [
      [desktop.minWidth, desktop.minHeight, 396],
      [desktop.width, desktop.height, 424],
    ]) {
      const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
      await page.goto(server.resolvedUrls.local[0]);
      const header = page.getByTestId('top-nav');
      const filters = page.getByTestId('register-filter-bar');
      await filters.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const nav = await header.boundingBox();
      const bar = await filters.boundingBox();
      assert.ok(nav.y + nav.height <= bar.y, 'Navigation overlaps the filter bar');
      for (const section of [header, filters]) {
        const overflow = await section.evaluate((el) => el.scrollWidth - el.clientWidth);
        assert.ok(overflow <= 0, 'Toolbar overflows by ' + overflow + 'px at ' + width);
      }

      await page.getByTestId('new-transaction-btn').click();
      const dock = page.getByTestId('pos-printer-dock');
      await dock.waitFor();
      await dock.evaluate(async (el) => {
        await Promise.all(el.getAnimations().map((animation) => animation.finished));
      });
      const receipt = await dock.boundingBox();
      assert.equal(receipt.width, receiptWidth);
      assert.ok(receipt.y >= 0 && Math.abs(receipt.y + receipt.height - height) < 1);
      await page.close();
    }
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
