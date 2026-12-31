// The session's remote browser: Cloudflare Browser Rendering behind PO_CLOUD_WEB, bound as `po/browser` and, for
// Infinite Canvas image export, as `po/page-capture`.
import {
  PO_PAGE_CAPTURE_SERVICE,
  type PoBrowserPageInfo,
  type PoBrowserService,
  type PoPageCaptureRequest,
  type PoPageCaptureService,
} from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import {
  outboundHostRefusal,
  OutboundRefusedError,
  type OutboundHostPolicy,
} from '@agimon-ai/po-web-security/outboundHost';
import { Effect } from 'effect';

import { mcpBlockedHosts } from './cloudRouting';
import { defaultEdgeLogger } from './edgeLogger';
import type { PoWorkerEnv } from './poSessionObject';
import { usageAccount } from './usageQuota';

/**
 * This session's `po/page-capture`. po-core's `PO_PAGE_CAPTURE_CONTRACT` declares the host scope, which a session
 * cannot provide; the browser is per session (its time is charged to the session's account), so this key keeps
 * the session scope, as the dev layer's story browser does.
 */
export const SESSION_PAGE_CAPTURE_CONTRACT = defineServiceContract<PoPageCaptureService>()(PO_PAGE_CAPTURE_SERVICE, {
  scope: 'session',
  description: 'Renders offline HTML to a PNG with the session remote browser.',
});

/** Navigation, scripts and capture of one page all finish within this, or the call rejects. */
export const PAGE_TIMEOUT_MS = 20_000;
/** Largest screenshot returned, in decoded bytes. */
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
/** A board render may take this long; boards up to 8192 px a side take longer than a web page. */
export const CAPTURE_TIMEOUT_MS = 60_000;
/** Largest board image returned, in decoded bytes. */
export const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
/** Idle milliseconds before Cloudflare closes the page renderer's browser. */
const KEEP_ALIVE_MS = 60_000;
export const VIEWPORT = { width: 1280, height: 800 };
export const MAX_FULL_PAGE_HEIGHT = 4000;
export const MAX_TEXT_CHARS = 100_000;
const MAX_HTML_CHARS = 200_000;
export const MAX_LINKS = 200;
export const LINKS_SCRIPT = `Array.from(document.links).slice(0, ${MAX_LINKS}).map((a) => ({ text: (a.innerText || '').trim().slice(0, 200), href: String(a.href).slice(0, 2048) }))`;
/** The few puppeteer members this service uses, so a test can fake the binding. */
export interface RenderRequest {
  url(): string;
  isNavigationRequest(): boolean;
  continue(): Promise<void>;
  abort(errorCode?: 'blockedbyclient'): Promise<void>;
}
export interface RenderPage {
  setRequestInterception(value: boolean): Promise<void>;
  on(event: 'request', handler: (request: RenderRequest) => void): unknown;
  setViewport(viewport: { width: number; height: number }): Promise<void>;
  setJavaScriptEnabled(enabled: boolean): Promise<void>;
  emulateMediaFeatures(features: { name: 'prefers-color-scheme'; value: 'dark' | 'light' }[]): Promise<void>;
  setContent(html: string, options: { timeout: number; waitUntil: 'load' }): Promise<void>;
  goto(url: string, options: { timeout: number; waitUntil: 'load' }): Promise<{ status(): number } | null>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options: { encoding: 'base64'; type: 'png' }): Promise<string>;
  close(): Promise<void>;
}
export interface RenderBrowser {
  readonly connected: boolean;
  newPage(): Promise<RenderPage>;
}
export type BrowserLauncher = (binding: Fetcher) => Promise<RenderBrowser>;

/** Daily browser-seconds of the session's account (`usageAccount`). `quota(0)` only reads. */
export type BrowserQuota = (seconds: number) => Promise<{ used: number; limit: number }>;

export interface CloudBrowserOptions {
  readonly binding: Fetcher;
  /** Hosts refused with their subdomains: the service's own zone. */
  readonly blockedHosts: readonly string[];
  readonly quota: BrowserQuota;
  readonly launch?: BrowserLauncher;
  readonly timeoutMs?: number;
  readonly captureTimeoutMs?: number;
  /** Receives cleanup failures that must not replace a call's own result. Defaults to the Worker log. */
  readonly onError?: BrowserErrorReporter;
}

export type BrowserErrorReporter = (message: string, error: unknown) => void;

const logBrowserError: BrowserErrorReporter = (message, error) =>
  defaultEdgeLogger.warn(`[po-browser] ${message}: ${error instanceof Error ? error.message : String(error)}`);

const launchPuppeteer: BrowserLauncher = async (binding) => {
  // Loaded on first use, so sessions that never browse never evaluate puppeteer.
  if (typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__)
    throw new Error('Browser not included in personal builds');
  const { default: puppeteer } = await import('@cloudflare/puppeteer');
  return (await puppeteer.launch(binding as unknown as { fetch: typeof fetch }, {
    keep_alive: KEEP_ALIVE_MS,
  })) as unknown as RenderBrowser;
};

export function exhausted({ used, limit }: { used: number; limit: number }): Error {
  return new Error(
    `This account's daily browser allowance is used up (${used} of ${limit} seconds). All its sessions share it, and it resets at 00:00 UTC.`,
  );
}

/** Rejects with `message` when `signal` aborts first. */
export function raced<T>(work: Promise<T>, signal: AbortSignal, message: () => string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message()));
  const aborted = Effect.callback<never, Error>((resume) => {
    const onAbort = () => resume(Effect.fail(new Error(message())));
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
  return Effect.runPromise(Effect.raceFirst(Effect.tryPromise({ try: () => work, catch: (error) => error }), aborted));
}

/**
 * Sends every request the page makes, redirects included, through the outbound policy. Inline resources
 * reach no host, so a page may load them but not navigate to one. `takeBlocked` returns and clears the
 * first refused navigation since the last call.
 */
export async function guardPage(
  page: Pick<RenderPage, 'setRequestInterception' | 'on'>,
  policy: OutboundHostPolicy,
  onError: BrowserErrorReporter = logBrowserError,
): Promise<{ takeBlocked(): string | undefined }> {
  let blocked: string | undefined;
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const target = request.url();
    const navigation = request.isNavigationRequest();
    const reason = !navigation && /^(?:data|blob):/u.test(target) ? undefined : outboundHostRefusal(target, policy);
    // A request that already finished or whose page closed rejects here; the page outcome is decided elsewhere.
    if (!reason) return void request.continue().catch((error: unknown) => onError('Request continue failed', error));
    if (navigation) blocked ??= reason;
    void request.abort('blockedbyclient').catch((error: unknown) => onError('Request abort failed', error));
  });
  return {
    takeBlocked: () => {
      const reason = blocked;
      blocked = undefined;
      return reason;
    },
  };
}

/** One task at a time: a session cannot multiply its browser time by running calls in parallel. */
export function serialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail = Promise.resolve();
  return async (task) => {
    const previous = tail;
    const { promise, resolve } = Promise.withResolvers<void>();
    tail = promise;
    await previous;
    try {
      return await task();
    } finally {
      // Release the next task without retaining this task's result or intercepting its error.
      resolve();
    }
  };
}

/**
 * One browser per session, launched on first use and relaunched after Cloudflare closes it idle.
 * Pages render one at a time; every request a page makes, redirects included, passes the outbound
 * policy; the page has a hard deadline; and each call's wall time is charged to the account's daily quota.
 */
export function createCloudBrowser(options: CloudBrowserOptions): PoBrowserService & PoPageCaptureService {
  const policy: OutboundHostPolicy = { protocols: ['https:', 'http:'], blockedHosts: options.blockedHosts };
  const launch = options.launch ?? launchPuppeteer;
  const onError = options.onError ?? logBrowserError;
  const timeoutMs = options.timeoutMs ?? PAGE_TIMEOUT_MS;
  const captureTimeoutMs = options.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS;
  let browser: Promise<RenderBrowser> | undefined;
  const exclusive = serialQueue();

  const sessionBrowser = async (): Promise<RenderBrowser> => {
    const current = await browser?.catch(() => undefined);
    if (current?.connected) return current;
    browser = launch(options.binding);
    return browser;
  };

  /** A fresh page under the quota and a deadline; the page closes and the wall time is charged afterwards. */
  const charged = async <T>(
    signal: AbortSignal | undefined,
    limitMs: number,
    timedOut: () => string,
    work: (page: RenderPage) => Promise<T>,
  ): Promise<T> => {
    const before = await options.quota(0);
    if (before.used >= before.limit) throw exhausted(before);
    const deadline = AbortSignal.any([AbortSignal.timeout(limitMs), ...(signal ? [signal] : [])]);
    const started = Date.now();
    let page: RenderPage | undefined;
    try {
      return await raced(
        (async () => {
          page = await (await sessionBrowser()).newPage();
          return work(page);
        })(),
        deadline,
        timedOut,
      );
    } finally {
      // The page is already gone when close rejects; the browser's idle timeout reclaims the rest.
      void (page as RenderPage | undefined)?.close().catch((error: unknown) => onError('Page close failed', error));
      const seconds = Math.max(1, Math.ceil((Date.now() - started) / 1000));
      // Charging must not hide the call's own result or error.
      await options.quota(seconds).catch((error: unknown) => onError('Browser quota charge failed', error));
    }
  };

  const render = async <T>(
    url: string,
    signal: AbortSignal | undefined,
    work: (page: RenderPage, info: PoBrowserPageInfo) => Promise<T>,
  ): Promise<T> => {
    const refusal = outboundHostRefusal(url, policy);
    if (refusal) throw new OutboundRefusedError({ message: refusal });
    const timedOut = () =>
      signal?.aborted ? 'The web call was cancelled.' : `The page did not finish within ${timeoutMs / 1000} seconds.`;
    return charged(signal, timeoutMs, timedOut, async (page) => {
      const guard = await guardPage(page, policy, onError);
      await page.setViewport(VIEWPORT);
      let response: { status(): number } | null;
      try {
        response = await page.goto(url, { timeout: timeoutMs, waitUntil: 'load' });
      } catch (error) {
        const blocked = guard.takeBlocked();
        if (blocked) throw new OutboundRefusedError({ message: blocked });
        throw error instanceof Error ? error : new Error('Page navigation failed.', { cause: error });
      }
      const blocked = guard.takeBlocked();
      if (blocked) throw new OutboundRefusedError({ message: blocked });
      const finalUrl = page.url();
      const finalRefusal = outboundHostRefusal(finalUrl, policy);
      if (finalRefusal) throw new OutboundRefusedError({ message: finalRefusal });
      return work(page, {
        url: finalUrl,
        ...(response ? { status: response.status() } : {}),
        title: (await page.title()).slice(0, 500),
      });
    });
  };

  /** Offline HTML: scripts off, and every request but an inline data: one refused, so it reaches no host. */
  const captureHtml = (request: PoPageCaptureRequest, signal?: AbortSignal) =>
    exclusive(() =>
      charged(
        signal,
        captureTimeoutMs,
        () =>
          signal?.aborted
            ? 'The board image was cancelled.'
            : `The board image did not render within ${captureTimeoutMs / 1000} seconds.`,
        async (page) => {
          await page.setRequestInterception(true);
          page.on('request', (outgoing) => {
            const inline = outgoing.url().startsWith('data:');
            void (inline ? outgoing.continue() : outgoing.abort('blockedbyclient')).catch((error: unknown) =>
              onError('Capture request handling failed', error),
            );
          });
          await page.setJavaScriptEnabled(false);
          await page.emulateMediaFeatures([
            { name: 'prefers-color-scheme', value: request.darkMode ? 'dark' : 'light' },
          ]);
          await page.setViewport({ width: request.width, height: request.height });
          await page.setContent(request.html, { timeout: captureTimeoutMs, waitUntil: 'load' });
          const png = await page.screenshot({ encoding: 'base64', type: 'png' });
          const bytes = Math.floor((png.length * 3) / 4);
          if (bytes > MAX_CAPTURE_BYTES)
            throw new Error(
              `The board image is ${bytes} bytes, over the ${MAX_CAPTURE_BYTES}-byte cap. Use a lower scale.`,
            );
          return { png };
        },
      ),
    );

  return {
    abiVersion: 1,
    captureHtml,
    fetchPage: (url, signal) =>
      exclusive(() =>
        render(url, signal, async (page, info) => {
          const value = await page.evaluate('document.body ? document.body.innerText : ""');
          const text = typeof value === 'string' ? value : '';
          return { ...info, text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS };
        }),
      ),
    snapshot: (url, signal) =>
      exclusive(() =>
        render(url, signal, async (page, info) => {
          const html = await page.content();
          const links = (await page.evaluate(LINKS_SCRIPT)) as { text: string; href: string }[];
          return {
            ...info,
            html: html.slice(0, MAX_HTML_CHARS),
            links: Array.isArray(links) ? links : [],
            truncated: html.length > MAX_HTML_CHARS,
          };
        }),
      ),
    screenshot: (request, signal) =>
      exclusive(() =>
        render(request.url, signal, async (page, info) => {
          if (request.fullPage) {
            const height = Number(await page.evaluate('document.documentElement.scrollHeight')) || VIEWPORT.height;
            await page.setViewport({ width: VIEWPORT.width, height: Math.min(height, MAX_FULL_PAGE_HEIGHT) });
          }
          const data = await page.screenshot({ encoding: 'base64', type: 'png' });
          const bytes = Math.floor((data.length * 3) / 4);
          if (bytes > MAX_SCREENSHOT_BYTES)
            throw new Error(
              `The screenshot is ${bytes} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte cap. Retry without fullPage.`,
            );
          return { ...info, data, mimeType: 'image/png' as const };
        }),
      ),
  };
}

/**
 * The browser for one session, or undefined while `PO_CLOUD_WEB` is not `on` or the Worker has no `BROWSER`
 * binding. Without it no `page` namespace is registered. Time is charged to the session's account (`usageAccount`).
 */
export function cloudBrowser(
  env: Pick<PoWorkerEnv, 'PO_CLOUD_WEB' | 'BROWSER' | 'PO_IDENTITY_ISSUER' | 'PO_NETWORKS' | 'PO_OWNER'>,
  tenant: { org: string; workspaceId: string } | undefined,
  sessionId: string,
  launch?: BrowserLauncher,
  enabled = env.PO_CLOUD_WEB === 'on',
): (PoBrowserService & PoPageCaptureService) | undefined {
  if (!enabled || !env.BROWSER) return undefined;
  const account = usageAccount(env, tenant, sessionId, 'browser');
  return createCloudBrowser({
    binding: env.BROWSER,
    blockedHosts: mcpBlockedHosts(env),
    quota: (seconds) => account.seconds(seconds),
    ...(launch ? { launch } : {}),
  });
}

declare const __PO_PERSONAL__: boolean;
