import { execFileSync } from 'node:child_process';

import { chromium } from '@playwright/test';
import { expect, it } from 'vitest';

// Only use PIDs supplied by our disposable browser. No process arguments, paths or window titles.
function processGroup(pids: number[]) {
  const ids = pids.join(',');
  const options = { encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024 } as const;
  const rss = execFileSync('ps', ['-o', 'rss=', '-p', ids], options);
  const descriptors = execFileSync('lsof', ['-nP', '-p', ids, '-Ff'], options);
  return {
    summedRssBytes: rss
      .trim()
      .split(/\s+/)
      .reduce((sum, value) => sum + Number(value) * 1024, 0),
    fileDescriptors: descriptors.match(/^f[0-9]+$/gm)?.length ?? 0,
  };
}

it.runIf(process.env.PO_WEB_REAL_BROWSER === '1')(
  'attributes concurrent page capture to Chromium and renderer heaps',
  async () => {
    const browser = await chromium.launch({ headless: true, timeout: 10000 });
    try {
      const system = await browser.newBrowserCDPSession();
      const group = async () => {
        const { processInfo } = await system.send('SystemInfo.getProcessInfo');
        return processGroup(processInfo.map((info) => info.id).filter((id) => Number.isSafeInteger(id) && id > 0));
      };
      const idle = await group();
      const samples = await Promise.all(
        [1, 2].map(async (index) => {
          const context = await browser.newContext();
          const page = await context.newPage();
          await page.setContent('<main>Local fixture ' + index + '</main>');
          const session = await context.newCDPSession(page);
          let frameBytes = 0;
          for (let i = 0; i < 5; i++) {
            await page.evaluate((n) => {
              document.body.dataset.frame = String(n);
            }, i);
            frameBytes += (await page.screenshot({ type: 'jpeg' })).byteLength;
          }
          await session.send('HeapProfiler.collectGarbage');
          const heap = await session.send('Runtime.getHeapUsage');
          return { postGcHeapBytes: heap.usedSize, frameBytes };
        }),
      );
      const contexts = browser.contexts();
      const active = await group();
      const pages = contexts.reduce((n, context) => n + context.pages().length, 0);
      expect(pages).toBe(2);
      expect(active.summedRssBytes).toBeGreaterThan(0);
      expect(active.fileDescriptors).toBeGreaterThan(0);
      await Promise.all(contexts.map((context) => context.close()));
      expect(browser.contexts()).toHaveLength(0);
      console.info(
        JSON.stringify({
          event: 'browser_group',
          idle,
          active,
          contexts: contexts.length,
          pages,
          rendererSamples: samples,
          afterClose: await group(),
        }),
      );
    } finally {
      await browser.close();
    }
  },
);
