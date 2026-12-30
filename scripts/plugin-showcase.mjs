import assert from 'node:assert/strict';
// Run from the repository root. --render [ids...] writes review candidates only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { pluginShowcase } from '../packages/core/po-web-dashboard/src/web/features/plugins/showcase/index.ts';

const { chromium } = createRequire(resolve('packages/clients/po-web/package.json'))('@playwright/test');

const sources = JSON.parse(readFileSync('scripts/plugin-showcase.json', 'utf8'));
const catalog = JSON.parse(readFileSync('scripts/po-plugin-catalog.json', 'utf8')).layers;
const destination = 'packages/core/po-web-dashboard/src/web/features/plugins/showcase';
const candidates = '.tmp/plugin-media';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const [mode, ...ids] = process.argv.slice(2);
const extras = ['template-desktop', 'template-elegant'];
assert.deepEqual(Object.keys(pluginShowcase).sort(), catalog.map((card) => card.id).sort());
assert(!mode || mode === '--render');
assert.deepEqual(Object.keys(sources).sort(), [...Object.keys(pluginShowcase), ...extras].sort());
for (const id of ids) assert(Object.hasOwn(sources, id));
mkdirSync(candidates, { recursive: true });
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
  for (const { id, packages } of [...catalog, ...extras.map((id) => ({ id }))]) {
    if (ids.length && !ids.includes(id) && !(extras.includes(id) && ids.includes('template'))) continue;
    const {
      path,
      example,
      width,
      height,
      x = 0,
      y = 0,
      viewportWidth = width,
      viewportHeight = height,
      resize,
      sourceHash,
      imageHash,
    } = sources[id];
    const source = readFileSync(path, 'utf8');
    assert(source.includes('export const ' + example + ' ='), id + ' export');
    const page = await browser.newPage({
      viewport: { width: viewportWidth, height: viewportHeight },
      serviceWorkers: 'block',
    });
    await page.route(/^https?:/, (route) => route.abort());
    try {
      if (!mode) {
        if (packages) {
          const item = pluginShowcase[id];
          assert.equal(item.id, id);
          assert.equal(item.src, pathToFileURL(resolve(destination, id + '.webp')).href);
          assert.deepEqual(
            item.packages,
            packages.map((pkg) => pkg.name),
          );
          assert(item.alt.trim() && item.caption.trim(), id + ' description');
        }
        const bytes = readFileSync(destination + '/' + id + '.webp');
        assert.equal(hash(source), sourceHash, id + ' stale story');
        assert.equal(hash(bytes), imageHash, id + ' image mismatch');
        assert(bytes.length < 150000 && bytes.toString('ascii', 8, 12) === 'WEBP', id + ' size or type');
        const size = await decode(page, bytes);
        if (packages)
          for (const name of id === catalog[0].id ? [id, 'po-feature'] : [id]) {
            const art = readFileSync(resolve(destination, '../artwork', name + '.webp'));
            assert(art.length < 150000 && art.toString('ascii', 8, 12) === 'WEBP', name + ' artwork size or type');
            await decode(page, art);
          }
        assert.deepEqual(size, [width, height], id + ' dimensions');
        continue;
      }
      const output = candidates + '/' + id + '.html';
      execFileSync('node_modules/.bin/po-design', [
        'preview',
        '--app-path',
        path.split('/src/')[0],
        '--story-path',
        path,
        '--story-export',
        example,
        '--output',
        output,
      ]);
      await page.goto(pathToFileURL(resolve(output)).href);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(750);
      const text = await page.locator('body').innerText();
      console.log(id, text.slice(0, 150).replaceAll(String.fromCharCode(10), ' '));
      if (resize) {
        const icon = readFileSync('packages/clients/po-web/src/web/public/favicon.svg').toString('base64');
        await page.evaluate(async (src) => {
          for (const img of document.images) {
            if (img.src === 'file:///favicon.svg') img.src = src;
            await img.decode();
          }
        }, 'data:image/svg+xml;base64,' + icon);
      }
      const png = await page.screenshot({ clip: resize ? undefined : { x, y, width, height }, animations: 'disabled' });
      const webp = await page.evaluate(
        async ({ src, width, height, resize }) => {
          const img = new Image();
          img.src = src;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          canvas.getContext('2d').drawImage(img, 0, 0, width, height);
          return canvas.toDataURL('image/webp', resize ? 0.82 : 0.91).split(',')[1];
        },
        { src: 'data:image/png;base64,' + png.toString('base64'), width, height, resize },
      );
      const bytes = Buffer.from(webp, 'base64');
      writeFileSync(candidates + '/' + id + '.webp', bytes);
      writeFileSync(
        candidates + '/' + id + '.json',
        JSON.stringify({ ...sources[id], sourceHash: hash(source), imageHash: hash(bytes) }),
      );
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}

function decode(page, bytes) {
  return page.evaluate(
    async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return [img.width, img.height];
    },
    'data:image/webp;base64,' + bytes.toString('base64'),
  );
}
