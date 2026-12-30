import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installFilePickerGuard } from '../../src/utils/filePickerGuard.js';

// Served over https so the File System Access pickers exist (secure context only).
const URL = 'https://po.test/';
const HTML = `<!doctype html><body>
  <input id="direct" type="file" style="display:block;width:200px;height:40px">
  <label id="label" for="labelled" style="display:block;width:200px;height:40px">Upload</label>
  <input id="labelled" type="file" style="display:none">
  <div id="host" style="display:block;width:200px;height:40px"></div>
  <script>
    const root = document.getElementById('host').attachShadow({ mode: 'closed' });
    root.innerHTML = '<input type="file" style="display:block;width:200px;height:40px">';
  </script>
</body>`;

let browser: Browser | undefined;
let launchError: unknown;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    launchError = error;
  }
});

afterAll(async () => {
  await browser?.close();
});

async function openPage(guarded: boolean | 'onlyWhenMarked'): Promise<{ page: Page; choosers: () => number }> {
  if (!browser) throw new Error('no browser');
  const context = await browser.newContext();
  if (guarded === 'onlyWhenMarked') await context.addInitScript(installFilePickerGuard, true);
  else if (guarded) await context.addInitScript(installFilePickerGuard);
  await context.route(URL, (route) => route.fulfill({ contentType: 'text/html', body: HTML }));
  const page = await context.newPage();
  let count = 0;
  page.on('filechooser', () => {
    count += 1;
  });
  await page.goto(URL);
  return { page, choosers: () => count };
}

async function clickCenter(page: Page, selector: string): Promise<void> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} has no box`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

describe('installFilePickerGuard in a real page', () => {
  it('lets the control page open a picker, so the counts below mean something', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const { page, choosers } = await openPage(false);
    await clickCenter(page, '#direct');
    await page.waitForTimeout(200);
    expect(choosers()).toBe(1);
  });

  it('blocks every way a page opens a file input picker', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const { page, choosers } = await openPage(true);

    await clickCenter(page, '#direct');
    await clickCenter(page, '#label');
    await clickCenter(page, '#host');
    await page.evaluate(() => {
      const detached = document.createElement('input');
      detached.type = 'file';
      detached.click();
      (document.getElementById('direct') as HTMLInputElement).showPicker();
    });
    await page.waitForTimeout(200);

    expect(choosers()).toBe(0);
  });

  it('rejects the File System Access pickers with AbortError', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const { page } = await openPage(true);
    const names = await page.evaluate(async () => {
      const scope = window as unknown as Record<string, () => Promise<unknown>>;
      return Promise.all(
        ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker'].map((name) =>
          scope[name]().then(
            () => 'resolved',
            (error: DOMException) => error.name,
          ),
        ),
      );
    });
    expect(names).toEqual(['AbortError', 'AbortError', 'AbortError']);
  });

  it('still uploads through setInputFiles and keeps other clicks working', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const { page } = await openPage(true);
    await page.locator('#direct').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
    expect(await page.locator('#direct').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe('a.txt');

    const clicked = await page.evaluate(() => {
      const button = document.createElement('button');
      let hit = false;
      button.addEventListener('click', () => {
        hit = true;
      });
      button.click();
      return hit;
    });
    expect(clicked).toBe(true);
  });

  it('leaves the person’s own tabs alone in the extension until the page is marked as driven', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const { page, choosers } = await openPage('onlyWhenMarked');
    await clickCenter(page, '#direct');
    await page.waitForTimeout(200);
    expect(choosers()).toBe(1);

    await page.evaluate(() => document.documentElement.setAttribute('data-po-picker-guard', ''));
    await clickCenter(page, '#direct');
    await page.evaluate(() => {
      const detached = document.createElement('input');
      detached.type = 'file';
      detached.click();
    });
    await page.waitForTimeout(200);
    expect(choosers()).toBe(1);
  });
});
