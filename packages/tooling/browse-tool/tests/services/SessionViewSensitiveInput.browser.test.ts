import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry.js';
import {
  getRuntimeSuppressionId,
  isCaptureSuppressed,
  suppressCapture,
} from '../../src/services/SensitiveInputPolicy.js';
import { createSessionView, type SessionView } from '../../src/services/SessionView.js';
import type { ITelemetryService } from '../../src/services/TelemetryService.js';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const OWNER = 'owner-1';

function htmlPage(body: string, script = ''): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
#box { width: 100%; height: 100%; }
</style></head>
<body>${body}<script>${script}</script></body>
</html>`;
}

function pulsingColorScript(baseR: number, baseG: number, baseB: number): string {
  return `
let tick = 0;
function paint() {
  tick = (tick + 1) % 30;
  const d = Math.floor(tick / 3);
  document.body.style.backgroundColor = 'rgb(' + (${baseR} + d) + ',' + (${baseG} + d) + ',' + (${baseB} + d) + ')';
  requestAnimationFrame(paint);
}
paint();
`;
}

function isRed(rgb: Rgb): boolean {
  return rgb.r > 160 && rgb.g < 90 && rgb.b < 90;
}

function isGreen(rgb: Rgb): boolean {
  return rgb.g > 140 && rgb.r < 90 && rgb.b < 90;
}

function isBlue(rgb: Rgb): boolean {
  return rgb.b > 140 && rgb.r < 90 && rgb.g < 130;
}

async function averageRgb(decoderPage: Page, bytes: Uint8Array, contentType: string): Promise<Rgb> {
  return decoderPage.evaluate(
    async ({ encoded, mime }) => {
      const binary = atob(encoded);
      const data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
      const bitmap = await createImageBitmap(new Blob([data], { type: mime }));
      const canvas = new OffscreenCanvas(Math.max(1, bitmap.width), Math.max(1, bitmap.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2d context unavailable');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let r = 0;
      let g = 0;
      let b = 0;
      const count = pixels.length / 4;
      for (let i = 0; i < pixels.length; i += 4) {
        r += pixels[i]!;
        g += pixels[i + 1]!;
        b += pixels[i + 2]!;
      }
      return { r: r / count, g: g / count, b: b / count };
    },
    { encoded: Buffer.from(bytes).toString('base64'), mime: contentType },
  );
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function createHarness(entry: PageEntry) {
  const pages = new Map<string, PageEntry>([[entry.id, entry]]);
  const pageRegistry = {
    get: (id: string) => pages.get(id),
    findByOwner: (owner: string) => [...pages.values()].filter((p) => p.ownerId === owner),
    updateMetadata: vi.fn(async () => undefined),
  } as unknown as Pick<IPageRegistry, 'get' | 'findByOwner' | 'updateMetadata'>;
  const browserService = {
    getBrowser: () => undefined,
    listRecentCrashes: () => [],
  } as unknown as Pick<IBrowserService, 'getBrowser' | 'listRecentCrashes'>;
  const telemetry: Pick<ITelemetryService, 'log'> = { log: vi.fn() };
  const lifetime = new AbortController();
  const view: SessionView = createSessionView({ pageRegistry, browserService, telemetry }, lifetime.signal);
  const runtimeId = getRuntimeSuppressionId(pageRegistry);
  return { view, runtimeId, lifetime, telemetry };
}

describe('SessionView sensitive-input suppression (real Chromium/CDP)', () => {
  let server: Server;
  let baseUrl: string;
  let browser: Browser | undefined;
  let launchError: unknown;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let decoderPage: Page | undefined;
  let lifetime: AbortController | undefined;
  let pageCounter = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (path === '/start') {
        res.end(htmlPage('<div id="box">start</div>', pulsingColorScript(0, 70, 210)));
        return;
      }
      if (path === '/sensitive') {
        res.end(
          htmlPage(
            '<input id="pw" type="password" autocomplete="current-password" /><iframe id="sub" src="/subframe-a" style="width:1px;height:1px;border:0"></iframe>',
            pulsingColorScript(210, 15, 15),
          ),
        );
        return;
      }
      if (path === '/subframe-a' || path === '/subframe-b') {
        res.end(htmlPage(`<span>${path}</span>`));
        return;
      }
      if (path === '/clean') {
        res.end(htmlPage('<div id="box">clean</div>', pulsingColorScript(15, 190, 35)));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Disposable headless Chromium instance with no user profile or external services.
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      launchError = error;
    }
  });

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    lifetime?.abort();
    lifetime = undefined;
    await context?.close().catch(() => undefined);
    context = undefined;
    page = undefined;
    decoderPage = undefined;
  });

  async function openDisposablePage(initialPath: string): Promise<{
    entry: PageEntry;
    view: SessionView;
    runtimeId: string;
    page: Page;
    decoderPage: Page;
  }> {
    context = await browser!.newContext({ viewport: { width: 160, height: 120 } });
    page = await context.newPage();
    decoderPage = await context.newPage();
    await decoderPage.goto('about:blank');
    await page.goto(`${baseUrl}${initialPath}`);
    pageCounter += 1;
    const entry: PageEntry = {
      id: `page-real-${pageCounter}`,
      browserId: 'browser-real-1',
      mode: 'playwright',
      ownerId: OWNER,
      page,
      url: page.url(),
      title: 'test',
      lastAccessedAt: new Date(),
    } as unknown as PageEntry;
    const harness = createHarness(entry);
    lifetime = harness.lifetime;
    return { entry, view: harness.view, runtimeId: harness.runtimeId, page, decoderPage };
  }

  it('revokes buffered CDP frames synchronously on suppressCapture and blocks all reads while suppressed', async (ctx) => {
    if (!browser) return ctx.skip(String(launchError));
    const { entry, view, runtimeId, page: target, decoderPage: decoder } = await openDisposablePage('/start');

    const startFrame = await view.fetchFrame(OWNER, entry.id, 'jpeg');
    expect(startFrame.state).toBe('ok');
    if (startFrame.state !== 'ok') return;
    expect(isBlue(await averageRgb(decoder, startFrame.bytes, startFrame.contentType))).toBe(true);

    const subAbort = new AbortController();
    const offers: Array<{ seq: number; read: () => Uint8Array | undefined }> = [];
    const subDone = view.subscribeFrames(OWNER, entry.id, subAbort.signal, (seq, read) => {
      offers.push({ seq, read });
    });

    try {
      await target.goto(`${baseUrl}/sensitive`);
      let sawRed = false;
      await waitForCondition(async () => {
        const latest = offers.at(-1);
        const bytes = latest?.read();
        if (!bytes) return false;
        sawRed = isRed(await averageRgb(decoder, bytes, 'image/jpeg'));
        return sawRed;
      });
      expect(sawRed).toBe(true);
      expect(offers.length).toBeGreaterThan(0);

      // Synchronously suppress capture and immediately assert no previously offered frame can be read.
      suppressCapture(entry.id, target, { runtimeId, pageToken: target });
      expect(isCaptureSuppressed(entry.id, { runtimeId, pageToken: target })).toBe(true);
      for (const offer of offers) {
        expect(offer.read()).toBeUndefined();
      }

      const offerCountAtSuppression = offers.length;

      // Both polling formats must fail closed while suppressed.
      expect(await view.fetchFrame(OWNER, entry.id, 'jpeg')).toEqual({ state: 'error' });
      expect(await view.fetchFrame(OWNER, entry.id, 'png')).toEqual({ state: 'error' });

      // A new subscriber started while suppressed must receive zero offers.
      const extraOffers: number[] = [];
      const extraAbort = new AbortController();
      await view.subscribeFrames(OWNER, entry.id, extraAbort.signal, (seq) => extraOffers.push(seq));
      extraAbort.abort();
      expect(extraOffers).toEqual([]);

      // Let the pulsing sensitive page paint additional frames while suppressed.
      await new Promise((resolve) => setTimeout(resolve, 150));
      for (let i = offerCountAtSuppression; i < offers.length; i++) {
        expect(offers[i]!.read()).toBeUndefined();
      }
      for (const offer of offers) {
        expect(offer.read()).toBeUndefined();
      }
    } finally {
      subAbort.abort();
      await subDone.catch(() => undefined);
    }
  });

  it('locks and revokes live CDP frames when interact targets a focused password field without typing the secret', async (ctx) => {
    if (!browser) return ctx.skip(String(launchError));
    const { entry, view, page: target, decoderPage: decoder } = await openDisposablePage('/sensitive');

    const subAbort = new AbortController();
    const offers: Array<{ seq: number; read: () => Uint8Array | undefined }> = [];
    const subDone = view.subscribeFrames(OWNER, entry.id, subAbort.signal, (seq, read) => {
      offers.push({ seq, read });
    });

    try {
      await waitForCondition(async () => {
        const latest = offers.at(-1);
        const bytes = latest?.read();
        if (!bytes) return false;
        return isRed(await averageRgb(decoder, bytes, 'image/jpeg'));
      });

      await target.focus('#pw');
      const result = await view.interact(OWNER, entry.id, { kind: 'type', text: 'do-not-type-secret' });
      expect(result).toEqual({ state: 'locked' });
      expect(await target.inputValue('#pw')).toBe('');

      for (const offer of offers) {
        expect(offer.read()).toBeUndefined();
      }
      expect(await view.fetchFrame(OWNER, entry.id, 'jpeg')).toEqual({ state: 'error' });
      expect(await view.fetchFrame(OWNER, entry.id, 'png')).toEqual({ state: 'error' });
      expect(await view.interact(OWNER, entry.id, { kind: 'click', x: 0.5, y: 0.5 })).toEqual({ state: 'locked' });
    } finally {
      subAbort.abort();
      await subDone.catch(() => undefined);
    }
  });

  it('resumes clean green CDP frames after main-frame navigation and never emits a buffered sensitive red frame', async (ctx) => {
    if (!browser) return ctx.skip(String(launchError));
    const { entry, view, runtimeId, page: target, decoderPage: decoder } = await openDisposablePage('/sensitive');

    const oldAbort = new AbortController();
    const oldOffers: Array<{ seq: number; read: () => Uint8Array | undefined }> = [];
    const oldSubDone = view.subscribeFrames(OWNER, entry.id, oldAbort.signal, (seq, read) => {
      oldOffers.push({ seq, read });
    });

    try {
      await waitForCondition(async () => {
        const latest = oldOffers.at(-1);
        const bytes = latest?.read();
        if (!bytes) return false;
        return isRed(await averageRgb(decoder, bytes, 'image/jpeg'));
      });
      const sensitiveSeq = oldOffers.at(-1)!.seq;

      suppressCapture(entry.id, target, { runtimeId, pageToken: target });
      for (const offer of oldOffers) {
        expect(offer.read()).toBeUndefined();
      }
      expect(await view.fetchFrame(OWNER, entry.id, 'jpeg')).toEqual({ state: 'error' });

      // Subframe navigation must NOT lift capture suppression.
      await target.evaluate(() => {
        const iframe = document.getElementById('sub') as HTMLIFrameElement;
        iframe.src = '/subframe-b';
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(isCaptureSuppressed(entry.id, { runtimeId, pageToken: target })).toBe(true);
      expect(await view.fetchFrame(OWNER, entry.id, 'jpeg')).toEqual({ state: 'error' });

      // Main-frame navigation to a clean green page releases suppression.
      await target.goto(`${baseUrl}/clean`);
      await waitForCondition(() => !isCaptureSuppressed(entry.id, { runtimeId, pageToken: target }));

      // Wait briefly for the clean page's first paint, then resume polling.
      await target.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );

      // Old subscriber's buffered sensitive offers MUST remain unreadable even after suppression lifts.
      for (const offer of oldOffers) {
        expect(offer.read()).toBeUndefined();
      }

      const resumed = await view.fetchFrame(OWNER, entry.id, 'jpeg');
      expect(resumed.state).toBe('ok');
      if (resumed.state !== 'ok') return;
      expect(resumed.seq).toBeGreaterThan(sensitiveSeq);
      const resumedRgb = await averageRgb(decoder, resumed.bytes, resumed.contentType);
      expect(isRed(resumedRgb)).toBe(false);
      expect(isGreen(resumedRgb)).toBe(true);

      // Resumed live CDP subscription must deliver only clean green frames.
      const cleanAbort = new AbortController();
      const cleanOffers: Array<{ seq: number; bytes: Uint8Array }> = [];
      const cleanDone = view.subscribeFrames(OWNER, entry.id, cleanAbort.signal, (seq, read) => {
        const bytes = read();
        if (bytes) cleanOffers.push({ seq, bytes });
      });

      try {
        await waitForCondition(() => cleanOffers.length >= 2);
        for (const frame of cleanOffers) {
          expect(frame.seq).toBeGreaterThan(sensitiveSeq);
          const rgb = await averageRgb(decoder, frame.bytes, 'image/jpeg');
          expect(isRed(rgb)).toBe(false);
          expect(isGreen(rgb)).toBe(true);
        }
      } finally {
        cleanAbort.abort();
        await cleanDone.catch(() => undefined);
      }
    } finally {
      oldAbort.abort();
      await oldSubDone.catch(() => undefined);
    }
  });

  it('aborts an in-flight PNG screenshot when suppressCapture fires before it resolves', async (ctx) => {
    if (!browser) return ctx.skip(String(launchError));
    const { entry, view, runtimeId, page: target } = await openDisposablePage('/sensitive');

    const pendingPng = view.fetchFrame(OWNER, entry.id, 'png');
    suppressCapture(entry.id, target, { runtimeId, pageToken: target });

    expect(await pendingPng).toEqual({ state: 'error' });
  });
});
