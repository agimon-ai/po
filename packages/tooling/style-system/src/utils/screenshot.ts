/**
 * Screenshot utility using Playwright
 *
 * DESIGN PATTERNS:
 * - Utility function for browser automation
 * - Factory pattern for browser selection
 * - Options pattern for configuration
 *
 * CODING STANDARDS:
 * - Use async/await for browser operations
 * - Clean up resources (close browser) in finally block
 * - Support multiple browsers (chromium, firefox, webkit)
 *
 * AVOID:
 * - Leaving browser instances open
 * - Hardcoding viewport sizes
 */

import type { Browser, BrowserContext } from 'playwright';
import { requireStyleSystemHost, type StyleSystemHost } from '../services/host';
import { captureInteractions, type CaptureMetadata, type CaptureOptions } from './interactionCapture';
import { log } from './log';
import { decodeBase64, encodeBase64 } from './portable';

export interface BrowserLease {
  browser: Browser;
  release(): void;
}

/** Renders a page outside Playwright, such as Po Desktop's Electron; returns the PNG as base64. */
export type PageCapture = (request: {
  url: string;
  width: number;
  height: number;
  fullPage: boolean;
  darkMode: boolean;
  mobile: boolean;
  waitTime: number;
}) => Promise<{ png: string }>;

export interface ScreenshotOptions {
  /** Explicit host filesystem/path/os adapter supplied by the composition root. */
  host?: StyleSystemHost;
  /** A borrowed browser; release runs only after this render's context cleanup settles. */
  sharedBrowser?: () => Promise<Browser | BrowserLease>;
  /** Used instead of a browser when set, except for thumbnails, which still need one. */
  capturePage?: PageCapture;
  capture?: CaptureOptions;
  selector?: string;
  url: string;
  output: string;
  width?: number;
  height?: number;
  fullPage?: boolean;
  browser?: 'chromium' | 'firefox' | 'webkit';
  waitTime?: number;
  darkMode?: boolean;
  mobile?: boolean;
  generateThumbnail?: boolean;
  thumbnailWidth?: number;
  thumbnailQuality?: number;
  base64?: boolean;
}

export interface ScreenshotResult {
  capture?: CaptureMetadata;
  imagePath: string;
  width: number;
  height: number;
  thumbnailPath?: string;
  base64?: string;
}

/**
 * Browser launch configurations to try in order of preference.
 * Prefer Playwright's headless Chromium to avoid slow system Chrome shutdown.
 */
const browserLaunchConfigs = [
  { browserType: 'chromium', channel: undefined, name: 'Playwright Chromium' },
  { browserType: 'chromium', channel: 'chrome', name: 'System Chrome' },
  { browserType: 'firefox', channel: undefined, name: 'Playwright Firefox' },
] as const;
const STORY_ROOT_SELECTOR = '#root';
const VITE_ERROR_OVERLAY_SELECTOR = 'vite-error-overlay';
const STORY_MOUNT_TIMEOUT_MS = 10_000;
/**
 * Runs in the page: resolves once every box of 64 px or more on the page (sheets can portal
 * outside the story root) has kept its rounded position and size for five frames, or after 3 s.
 * Opening sheets and other JS-driven animations move for longer than the capture's fixed wait.
 * ponytail: smaller boxes are ignored so spinners do not hold every capture to the cap; a large
 * endless animation still costs the full 3 s.
 */
const LAYOUT_STILL = `new Promise((resolve) => {
  const started = performance.now();
  let last = '';
  let still = 0;
  const frame = () => {
    let boxes = '';
    for (const element of document.querySelectorAll('body *')) {
      const box = element.getBoundingClientRect();
      if (box.width >= 64 && box.height >= 64) boxes += Math.round(box.x) + ',' + Math.round(box.y) + ',' + Math.round(box.width) + ',' + Math.round(box.height) + ';';
    }
    still = boxes === last ? still + 1 : 0;
    last = boxes;
    if (still >= 5 || performance.now() - started > 3000) resolve();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})`;
/**
 * Runs in the page (this package has no DOM types): resolves once web fonts and every image the
 * story rendered have loaded (or failed), two frames have painted, and the layout stopped moving.
 */
const FONTS_IMAGES_AND_STILL_LAYOUT = `Promise.all([
  document.fonts.ready,
  ...Array.from(document.images, (image) =>
    image.complete ? null : new Promise((resolve) => { image.addEventListener('load', resolve, { once: true }); image.addEventListener('error', resolve, { once: true }); }),
  ),
]).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))).then(() => ${LAYOUT_STILL})`;

/**
 * Attempts to launch a browser, trying multiple configurations in order of preference.
 * @returns Launched browser instance
 * @throws Error if no browser can be launched
 */
export async function launchBrowserWithFallback(): Promise<Browser> {
  const browsers = await import('playwright');
  const errors: string[] = [];

  for (const config of browserLaunchConfigs) {
    try {
      const browser = await browsers[config.browserType].launch({
        headless: true,
        channel: config.channel,
      });
      log.debug(`[screenshot] Using ${config.name}`);
      return browser;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${config.name}: ${message}`);
    }
  }

  throw new Error(
    `No browser available. Tried:\n${errors.join('\n')}\n\nPlease install Chrome, or run 'npx playwright install chromium'`,
  );
}

/** Probe actual launchability, not just whether a binary is installed. */
export async function probeInteractionCoverage(): Promise<'supported' | 'unsupported'> {
  for (const config of browserLaunchConfigs) {
    if (config.browserType !== 'chromium') continue;
    try {
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, channel: config.channel, timeout: 5000 });
      await browser.close();
      return 'supported';
    } catch {
      /* Try the next Chromium distribution used by the shared browser. */
    }
  }
  return 'unsupported';
}

export async function takeScreenshot(options: ScreenshotOptions): Promise<ScreenshotResult> {
  const {
    url,
    output,
    width = 1280,
    height = 800,
    fullPage = false,
    browser: browserName = 'chromium',
    waitTime = 1000,
    darkMode = false,
    mobile = false,
    generateThumbnail = false,
    thumbnailWidth = 400,
    thumbnailQuality = 80,
    base64 = false,
    sharedBrowser,
    capturePage,
  } = options;

  const host = requireStyleSystemHost(options.host, 'takeScreenshot');

  if (!options.capture && capturePage && !generateThumbnail && !options.selector) {
    const pngBase64 = (await capturePage({ url, width, height, fullPage, darkMode, mobile, waitTime })).png;
    const png = decodeBase64(pngBase64);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    await host.fs.writeFile(output, png);
    return {
      imagePath: output,
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
      ...(base64 && { base64: pngBase64 }),
    };
  }

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let release: (() => void) | undefined;

  try {
    if (sharedBrowser) {
      const borrowed = await sharedBrowser();
      if ('browser' in borrowed) {
        browser = borrowed.browser;
        release = () => borrowed.release();
      } else browser = borrowed;
    } else if (browserName === 'chromium') {
      // Use fallback browser detection for chromium (default)
      browser = await launchBrowserWithFallback();
    } else {
      const browserType = (await import('playwright'))[browserName];
      if (!browserType) {
        throw new Error(`Unsupported browser: ${browserName}`);
      }
      browser = await browserType.launch({ headless: true });
    }

    context = await browser.newContext({
      viewport: { width, height },
      colorScheme: darkMode ? 'dark' : 'light',
      isMobile: mobile,
      ...(options.capture && { serviceWorkers: 'block' as const }),
    });

    if (options.capture) {
      if (browser.browserType().name() !== 'chromium')
        throw new Error('interactionCoverage: unsupported; Playwright Chromium required');
      const capture = await captureInteractions(
        context,
        url,
        output,
        options.capture,
        FONTS_IMAGES_AND_STILL_LAYOUT,
        waitTime,
        options.selector,
        host,
      );
      return { imagePath: output, ...capture.frameManifest[0]!.viewport, capture };
    }
    const page = await context.newPage();
    const runtimeErrors: string[] = [];
    // Chrome leaves some errors (failed dynamic imports) with an empty stack, so fall back on '' too.
    page.on('pageerror', (error) => runtimeErrors.push(error.stack || error.message || String(error)));
    // A document Vite replaced (its cold dependency reload) failed for Vite's reasons, not the story's.
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) runtimeErrors.length = 0;
    });
    await page.goto(url, { waitUntil: 'load' });
    // Ready means the story mounted (or Vite reported an error), web fonts and images loaded, and
    // two frames painted. This replaces networkidle, which always costs 500 ms of silence. A story that never mounts falls through to the empty-root check below.
    const mounted = await page
      .waitForSelector(`${STORY_ROOT_SELECTOR} > *, ${VITE_ERROR_OVERLAY_SELECTOR}`, {
        state: 'attached',
        timeout: STORY_MOUNT_TIMEOUT_MS,
      })
      .then(() => true)
      .catch(() => false);
    if (mounted) {
      await page.evaluate(FONTS_IMAGES_AND_STILL_LAYOUT);
    }

    if (waitTime > 0) {
      await page.waitForTimeout(waitTime);
    }

    const hasViteErrorOverlay = await page.locator(VITE_ERROR_OVERLAY_SELECTOR).count();
    const renderedChildCount = await page.locator(`${STORY_ROOT_SELECTOR} > *`).count();
    if (runtimeErrors.length > 0 || hasViteErrorOverlay > 0 || renderedChildCount === 0) {
      const details = runtimeErrors.length > 0 ? runtimeErrors.join('\n') : 'The story root rendered no content.';
      throw new Error(`Story failed in the browser: ${details}`);
    }

    const screenshotBuffer = options.selector
      ? await page.locator(options.selector).screenshot({ path: output })
      : await page.screenshot({
          path: output,
          fullPage,
        });
    // Decode and resize in the browser, never load a second native libvips into the host.
    const screenshotMetadata = await page.evaluate<{
      width: number;
      height: number;
      thumbnail?: string;
    }>(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(encodeBase64(screenshotBuffer))}), (char) => char.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes]));
      try {
        const result = { width: image.width, height: image.height };
        if (${generateThumbnail}) {
          const width = ${JSON.stringify(thumbnailWidth)};
          const quality = ${JSON.stringify(thumbnailQuality)};
          if (!Number.isSafeInteger(width) || width <= 0 || !Number.isInteger(quality) || quality < 1 || quality > 100)
            throw new Error('Invalid thumbnail width or quality.');
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = Math.max(1, Math.round(image.height * width / image.width));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          result.thumbnail = canvas.toDataURL('image/jpeg', quality / 100).split(',')[1];
        }
        return result;
      } finally {
        image.close();
      }
    })()`);

    const result: ScreenshotResult = {
      imagePath: output,
      width: screenshotMetadata.width ?? width,
      height: screenshotMetadata.height ?? height,
    };

    // Generate thumbnail if requested
    if (generateThumbnail) {
      const ext = host.path.extname(output);
      const thumbnailPath = output.replace(ext, `-thumb${ext}`);

      await host.fs.writeFile(thumbnailPath.replace(ext, '.jpg'), decodeBase64(screenshotMetadata.thumbnail!));

      result.thumbnailPath = thumbnailPath.replace(ext, '.jpg');
    }

    // Generate base64 if requested
    if (base64) {
      result.base64 = encodeBase64(screenshotBuffer);
    }

    return result;
  } finally {
    // A shared browser outlives the render; only its context is ours to close.
    try {
      if (sharedBrowser) await context?.close();
      else if (browser) await browser.close();
    } finally {
      release?.();
    }
  }
}
