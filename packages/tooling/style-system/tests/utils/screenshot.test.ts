import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { launchBrowserWithFallback, takeScreenshot } from '../../src/utils/screenshot';

const host = createNodeStyleSystemHost();

vi.mock('sharp', () => {
  throw new Error('Screenshots must not load native libvips into the host.');
});

const url = `data:text/html,${encodeURIComponent('<style>body{margin:0}#root{height:600px;background:red}</style><div id="root"><span>Story</span></div>')}`;

describe('browser image processing', () => {
  let browser: Browser;
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'po-screenshot-'));
    browser = await launchBrowserWithFallback();
  });
  afterAll(async () => {
    await browser?.close();
    await rm(directory, { recursive: true, force: true });
  }, 35_000);

  it('closes a failed shared capture context before releasing its browser lease', async () => {
    const release = vi.fn(() => {
      expect(browser.contexts()).toHaveLength(0);
    });
    await expect(
      takeScreenshot({
        host,
        url: `data:text/html,${encodeURIComponent('<div id="root"><span>Story</span></div><script>throw new Error("broken story")</script>')}`,
        output: path.join(directory, 'failed.png'),
        waitTime: 0,
        sharedBrowser: async () => ({ browser, release }),
      }),
    ).rejects.toThrow('broken story');
    expect(release).toHaveBeenCalledTimes(1);
    expect(browser.contexts()).toHaveLength(0);
    expect(browser.isConnected()).toBe(true);
    await takeScreenshot({
      host,
      url,
      output: path.join(directory, 'recovered.png'),
      waitTime: 0,
      sharedBrowser: async () => browser,
    });
    expect(browser.contexts()).toHaveLength(0);
  });

  it('ignores errors from a document Vite replaced with a reload', async () => {
    // Vite's cold start: the first document fails, Vite reloads it, and the reload renders.
    const page = path.join(directory, 'reload.html');
    await writeFile(
      page,
      `<div id="root"></div><script>
        if (!sessionStorage.getItem('reloaded')) {
          sessionStorage.setItem('reloaded', '1');
          setTimeout(() => location.reload(), 100);
          throw new Error('replaced document');
        }
        document.getElementById('root').innerHTML = '<span>Story</span>';
      </script>`,
    );
    await expect(
      takeScreenshot({
        host,
        url: `file://${page}`,
        output: path.join(directory, 'reloaded.png'),
        waitTime: 0,
        sharedBrowser: async () => browser,
      }),
    ).resolves.toMatchObject({ width: 1280, height: 800 });
  });

  it('waits for an opening sheet to stop moving before it captures', async () => {
    // A JS-driven sheet slides up for 600 ms after mount, longer than the fixed wait.
    const sheet = `data:text/html,${encodeURIComponent(`<style>body{margin:0;background:#fff}</style><div id="root"><span>Story</span></div><div id="sheet" style="position:fixed;left:0;width:100px;height:100px;top:100px;background:#00f"></div><script>
      const start = performance.now();
      const step = () => { const t = Math.min(1, (performance.now() - start) / 600); document.getElementById('sheet').style.top = (100 - 100 * t) + 'px'; if (t < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    </script>`)}`;
    const result = await takeScreenshot({
      host,
      url: sheet,
      output: path.join(directory, 'sheet.png'),
      width: 100,
      height: 200,
      waitTime: 0,
      base64: true,
      sharedBrowser: async () => browser,
    });
    const page = await browser.newPage();
    try {
      await page.goto(`data:image/png;base64,${result.base64}`);
      const topPixel = await page.evaluate(
        `(() => { const image = document.querySelector('img'); const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return [...context.getImageData(50, 2, 1, 1).data.slice(0, 3)]; })()`,
      );
      expect(topPixel).toEqual([0, 0, 255]);
    } finally {
      await page.close();
    }
  });
  it.each(['png', 'jpg'])('measures full-page %s images and creates JPEG thumbnails without sharp', async (ext) => {
    const result = await takeScreenshot({
      host,
      url,
      output: path.join(directory, `story.${ext}`),
      width: 200,
      height: 100,
      fullPage: true,
      waitTime: 0,
      base64: true,
      generateThumbnail: true,
      thumbnailWidth: 50,
      sharedBrowser: async () => browser,
    });
    expect(result).toMatchObject({ width: 200, height: 600 });
    expect(result.base64).toBe((await readFile(result.imagePath)).toString('base64'));
    expect(result.thumbnailPath).toBe(path.join(directory, 'story-thumb.jpg'));
    const thumbnail = await readFile(result.thumbnailPath!);
    expect([...thumbnail.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    const page = await browser.newPage();
    try {
      await page.goto(`data:image/jpeg;base64,${thumbnail.toString('base64')}`);
      expect(
        await page.evaluate(
          `(() => { const image = document.querySelector('img'); return [image.naturalWidth, image.naturalHeight]; })()`,
        ),
      ).toEqual([50, 150]);
    } finally {
      await page.close();
    }
  });
});

describe('host page capture', () => {
  it('writes the host PNG and reads its size without a browser', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'po-screenshot-host-'));
    try {
      // Only the IHDR words matter here: width 390 at byte 16, height 844 at byte 20.
      const png = Buffer.alloc(24);
      png.writeUInt32BE(390, 16);
      png.writeUInt32BE(844, 20);
      const capturePage = vi.fn(async () => ({ png: png.toString('base64') }));
      const sharedBrowser = vi.fn(async () => {
        throw new Error('The browser must not start when the host captures.');
      });
      const result = await takeScreenshot({
        host,
        url,
        output: path.join(directory, 'host.png'),
        width: 390,
        height: 844,
        mobile: true,
        darkMode: true,
        waitTime: 5,
        base64: true,
        capturePage,
        sharedBrowser,
      });
      expect(capturePage).toHaveBeenCalledWith({
        url,
        width: 390,
        height: 844,
        fullPage: false,
        darkMode: true,
        mobile: true,
        waitTime: 5,
      });
      expect(sharedBrowser).not.toHaveBeenCalled();
      expect(result).toMatchObject({ width: 390, height: 844, base64: png.toString('base64') });
      expect(await readFile(result.imagePath)).toEqual(png);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
