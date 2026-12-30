// Run from the repository root against isolated Journey exports built by design.preview.
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(resolve('packages/clients/po-web/package.json'));
const { chromium } = require('@playwright/test');
const dir = resolve('.tmp/design/outback/candidate');
const source = await readFile(
  'layers/ui/po-template-3d/src/extensions/(frontend)/template/_views/Journey.stories.tsx',
  'utf8',
);
const names = Array.from(source.matchAll(/^export const ([A-Z]\w+) =/gm), (m) => m[1]);
assert(names.length >= 25);
const browser = await chromium.launch();
const errors = [];
let checks = 0;
try {
  const page = await browser.newPage({
    deviceScaleFactor: 1,
    locale: 'en-AU',
    timezoneId: 'Australia/Sydney',
    colorScheme: 'dark',
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.route('**/*', (route) => {
    const { hostname, pathname } = new URL(route.request().url());
    if (hostname !== 'outback.invalid') return route.abort();
    if (/^\/po-avatars\/(po|mira|tuck|moth|pip)-face\.svg$/.test(pathname))
      return route.fulfill({ path: resolve('packages/clients/po-web/src/web/public' + pathname) });
    if (names.some((name) => pathname === '/' + name + '.html')) return route.fulfill({ path: dir + pathname });
    return route.abort();
  });
  for (const name of names) {
    await page.goto('https://outback.invalid/' + name + '.html');
    await page.locator('[data-outback-journey]').waitFor();
    for (const width of [390, 700, 767, 1440, 1585, 1586]) {
      const height = width === 390 ? 844 : width < 1000 ? 800 : width === 1440 ? 900 : 992;
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((i) => i.decode()));
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      const issues = await page.evaluate(() => {
        const root =
          [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.querySelector('[data-outback-journey]');
        const faults = [];
        if (root.scrollWidth > root.clientWidth + 1) faults.push('horizontal overflow');
        for (const button of root.querySelectorAll('button,input')) {
          const r = button.getBoundingClientRect();
          if (r.width > 0 && (r.left < -1 || r.right > innerWidth + 1)) faults.push(button.outerHTML.slice(0, 100));
        }
        if (document.querySelectorAll('nav[aria-label="Camp"] button').length !== 5) faults.push('dock');
        return faults;
      });
      if (issues.length) errors.push([name, width, issues]);
      if (width === 390 || width === 1440 || width === 1585 || width === 1586)
        await page.screenshot({ path: resolve(dir, width + '-' + name + '.png') });
      checks++;
    }
    if (name === 'OwnerChange') {
      const owner = page.getByLabel('Preview owner');
      const field = page.getByRole('textbox');
      assert.equal(await field.inputValue(), 'Private notes');
      await field.fill('Updated notes');
      await owner.selectOption('Lee');
      assert.equal(await field.inputValue(), '');
      await field.fill('Lee only');
      await owner.selectOption('Ari');
      assert.equal(await field.inputValue(), 'Updated notes');
    }
    console.log(name, checks);
  }
} finally {
  await browser.close();
}
assert.deepEqual(errors, []);
console.log(names.length, 'stories;', checks, 'viewport checks');
