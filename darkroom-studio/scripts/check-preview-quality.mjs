/**
 * Run after starting Vite. Uses a fresh browser context, never the photo catalog.
 * PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
 *   node scripts/check-preview-quality.mjs http://127.0.0.1:4174
 */
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true,
  args: process.env.QUALITY_CHROMIUM_ARGS ? JSON.parse(process.env.QUALITY_CHROMIUM_ARGS) : [] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(new URL('/tests/preview-quality.html', process.argv[2] || 'http://127.0.0.1:4174').href);
  await page.waitForFunction(() => window.previewQualityResults, { timeout: 60_000 });
  const results = await page.evaluate(() => window.previewQualityResults);
  if (process.env.E2E_SCREENSHOT) await page.screenshot({ path: process.env.E2E_SCREENSHOT, fullPage: true });
  console.log(JSON.stringify({ ...results, errors }, null, 2));
  assert.deepEqual(errors, [], 'Unexpected browser exceptions');
  assert.equal(results.status, 'Complete');
  assert.equal(results.passed, true, results.status);
} finally {
  await browser.close();
}
