import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  try {
    const page = await browser.newPage({
      viewport: { width: 1024, height: 640 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.goto(server.resolvedUrls.local[0]);
    const trigger = page.getByTestId('workspace-menu-trigger');
    const picker = page.getByTestId('language-select');
    const nav = page.getByTestId('nav-dashboard');
    await nav.waitFor();
    assert.equal(await nav.innerText(), '概览');
    await trigger.click();
    assert.equal(await picker.inputValue(), 'system');
    await picker.selectOption('en-US');
    assert.equal(await nav.innerText(), 'Dashboard');
    await page.reload();
    await trigger.click();
    assert.equal(await picker.inputValue(), 'en-US');
    assert.equal(await nav.innerText(), 'Dashboard');
    await picker.selectOption('zh-CN');
    assert.equal(await nav.innerText(), '概览');
    await trigger.click();
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    await page.getByTestId('dashboard-range-ALL').waitFor();
    assert.equal(await page.getByTestId('dashboard-range-ALL').innerText(), '全部');
    for (const id of ['top-nav', 'register-filter-bar']) {
      assert.ok(
        await page.getByTestId(id).evaluate((node) => node.scrollWidth <= node.clientWidth),
      );
    }

    await page.getByTestId('nav-transactions').click();
    const search = page.locator('[data-global-filter-search]');
    await search.fill('Assets:Bank');
    await trigger.click();
    await picker.selectOption('en-US');
    await trigger.click();
    assert.equal(await search.inputValue(), 'Assets:Bank');
    assert.equal(await page.getByTestId('nav-transactions').getAttribute('aria-current'), 'page');
    await search.fill('');
    await trigger.click();
    await picker.selectOption('system');
    await trigger.click();
    assert.equal(await nav.innerText(), '概览');

    await page.getByTestId('nav-accounts').click();
    await page.getByTestId('accounts-page').getByText('资产', { exact: true }).first().waitFor();
    await page.getByTestId('nav-budgets').click();
    await page.getByTestId('budgets-page').getByText('新建信封', { exact: true }).waitFor();
    await page.getByTestId('nav-analytics').click();
    for (const tab of ['cashflow', 'networth', 'activity', 'breakdown']) {
      await page.getByTestId('analytics-tab-' + tab).click();
      await page.getByTestId('analytics-' + tab + '-tab').waitFor();
    }
    await page.getByTestId('command-palette-trigger').click();
    const palette = page.getByRole('dialog', { name: '命令面板' });
    await palette.getByRole('textbox').fill('新增交易');
    await palette.getByRole('button', { name: /新增交易/ }).click();
    await page.getByLabel('交易备注', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
