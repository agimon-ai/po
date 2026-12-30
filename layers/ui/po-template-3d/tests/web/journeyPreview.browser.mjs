import { strict as assert } from 'node:assert';
// Run from the repository root after rendering the Journey stories with design.preview.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(resolve('packages/clients/po-web/package.json'));
const { chromium } = require('@playwright/test');
const folder = resolve('.tmp/design/outback/candidate');
const browser = await chromium.launch();
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 900 },
      hasTouch: true,
      recordVideo: { dir: folder, size: { width, height: width === 390 ? 844 : 900 } },
    });
    await page.route('https://outback.invalid/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (/^\/po-avatars\/(po|mira|tuck|moth|pip)-face\.svg$/.test(path))
        return route.fulfill({ path: resolve('packages/clients/po-web/src/web/public' + path) });
      if (path === '/InterruptedTravel.html' || path === '/Overflow.html')
        return route.fulfill({ path: resolve(folder, path.slice(1)) });
      return route.abort();
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(7000);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const dock = (name) => page.getByRole('navigation').getByRole('button', { name });
    await page.goto('https://outback.invalid/InterruptedTravel.html');
    const canvas = await page.locator('canvas').first().elementHandle();
    const field = page.getByRole('textbox');
    const recipient = page.locator('strong[aria-live]');
    const check = async (name) => {
      await page.waitForFunction((s) => document.querySelector('strong[aria-live]')?.textContent === s, name);
      assert(await canvas.evaluate((el) => el.isConnected));
    };
    await button('Mira · Design review').tap();
    assert.equal(await recipient.textContent(), 'Opening Mira · Design review…');
    assert(await field.isDisabled());
    assert.equal(await page.getByRole('log').textContent(), '');
    await button('Tuck · Build').tap();
    await check('Tuck · Build');
    assert.equal(await field.inputValue(), '');
    await field.fill('Only Tuck');
    await page.screenshot({ path: resolve(folder, width + '-travel.png') });
    await page.goBack();
    await check('Mira · Design review');
    await page.goForward();
    await check('Tuck · Build');
    assert.equal(await field.inputValue(), 'Only Tuck');
    await button('Po · Camp notes').tap();
    await check('Po · Camp notes');
    assert.equal(await field.inputValue(), 'Keep this with Po');
    for (const label of ['Sessions', 'Settings', 'Activity', 'New session', 'Home']) {
      await dock(label).tap();
      await page.getByRole('dialog').first().waitFor();
      await page.locator('dialog img').evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').first().waitFor({ state: 'hidden' });
      await check('Po · Camp notes');
    }
    await button('Actions').tap();
    await page.screenshot({ path: resolve(folder, width + '-actions.png') });
    await page.keyboard.press('Escape');
    await check('Po · Camp notes');
    await page.goto('https://outback.invalid/Overflow.html');
    const original = await page.locator('canvas').first().elementHandle();
    let firstVisit = true;
    for (const [id, label] of [
      ['visitor-8', 'Tuck · Build'],
      ['visitor-9', 'Moth · Release checks'],
      ['visitor-10', 'Pip · Research'],
      ['visitor-9', 'Moth · Release checks'],
    ]) {
      await dock('Sessions').tap();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: new RegExp(id + '\\b') })
        .tap();
      await page.waitForFunction(
        (expected) => document.querySelector('strong[aria-live]')?.textContent === expected,
        label + ' · ' + id,
      );
      assert(await original.evaluate((el) => el.isConnected));
      if (id === 'visitor-9' && firstVisit) {
        await field.fill('Moth only');
        firstVisit = false;
      }
      assert.equal(await field.inputValue(), id === 'visitor-9' ? 'Moth only' : '');
    }
    assert.deepEqual(errors, []);
    console.log(width, 'passed');
    await page.close();
    await page.video().saveAs(resolve(folder, width + '-journey.webm'));
  }
} finally {
  await browser.close();
}
