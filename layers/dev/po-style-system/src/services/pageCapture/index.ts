import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoPageCaptureRequest, PoPageCaptureService } from '@agimon-ai/po-core/platform';
import { defineSharedResource, defineSharedResourceContract } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_SERVER_SCOPE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_BROWSER_CAPACITY_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { createStoryBrowser, launchBrowserWithFallback } from '@agimon-ai/po-style-system-tooling';
import { Effect, Exit, FiberSet, Scope } from 'effect';

type StoryBrowserLease = Awaited<ReturnType<ReturnType<typeof createStoryBrowser>['acquire']>>;

// Only this provider can drive Chrome. Other plugins borrow the offline page-capture facade.
const STORY_BROWSER = defineSharedResourceContract<ReturnType<typeof createStoryBrowser>>()(
  'po-style-system/story-browser',
  {
    description: 'Isolated story and board captures on the same Chrome process.',
    concurrency: 4,
    maxWaiters: 64,
    idleMs: 30 * 60_000,
  },
);

/** Adapt the tooling's Promise lease to a scoped borrow held through context cleanup. */
export const makeStoryBrowser = Effect.gen(function* () {
  const run = yield* FiberSet.makeRuntimePromise();
  const services = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const launch = async () => {
    const capacity = services.resolve(PO_BROWSER_CAPACITY_CONTRACT);
    if (!capacity) throw new Error('Host browser capacity is unavailable for story capture.');
    // The process can outlive the render, the idle manager and even a retiring provider.
    const lifetime = Scope.makeUnsafe();
    const release = () => runAtBoundary(Scope.close(lifetime, Exit.void));
    const start = async () => {
      const permit = await run(Scope.provide(capacity.acquire, lifetime));
      return { permit, browser: await launchBrowserWithFallback() };
    };
    const { permit, browser } = await start().catch(async (error: unknown) => {
      await release();
      throw error;
    });
    const report = () => host.context.onNotice('Story browser capacity cleanup failed.');
    const disconnected = () => {
      void release().catch(report);
    };
    browser.once('disconnected', disconnected);
    if (!browser.isConnected()) disconnected();
    await runAtBoundary(permit.launched).catch(report);
    return browser;
  };
  const shared = yield* defineSharedResource(
    STORY_BROWSER,
    Effect.acquireRelease(
      Effect.sync(() => createStoryBrowser(launch)),
      (manager) => Effect.promise(() => manager.dispose()),
    ),
  );
  return async (signal?: AbortSignal): Promise<StoryBrowserLease> => {
    const scope = Scope.makeUnsafe();
    // Each story or Canvas borrow creates one isolated context with one primary page.
    let releaseContext: (() => void) | undefined;
    let releasePage: (() => void) | undefined;
    const close = () => {
      releasePage?.();
      releaseContext?.();
      return run(Scope.close(scope, Exit.void));
    };
    try {
      const manager = await run(Scope.provide(shared.acquire, scope), signal ? { signal } : {});
      const capacity = services.resolve(PO_BROWSER_CAPACITY_CONTRACT);
      releaseContext = capacity?.reserve?.('context');
      releasePage = capacity?.reserve?.('page');
      const lease = await manager.acquire();
      let released = false;
      return {
        browser: lease.browser,
        release() {
          if (released) return;
          released = true;
          lease.release();
          void close();
        },
      };
    } catch (error) {
      await close();
      signal?.throwIfAborted();
      throw error;
    }
  };
});

/**
 * `po/page-capture` over the shared story Chrome: the page renders offline with scripts off, and only data: URLs load,
 * so a board's own markup cannot reach the network or the disk.
 */
export function createStyleSystemPageCapture(
  acquire: (signal?: AbortSignal) => Promise<StoryBrowserLease>,
): PoPageCaptureService {
  return {
    abiVersion: 1,
    async captureHtml(request: PoPageCaptureRequest, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const lease = await acquire(signal);
      try {
        signal?.throwIfAborted();
        const context = await lease.browser.newContext({
          viewport: { width: request.width, height: request.height },
          deviceScaleFactor: 1,
          colorScheme: request.darkMode ? 'dark' : 'light',
          javaScriptEnabled: false,
          offline: true,
        });
        // Closing on abort fails the pending step; a close that fails means the context is already gone.
        const abort = () => void context.close().catch(() => undefined);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          signal?.throwIfAborted();
          await context.route('**/*', (route) =>
            route.request().url().startsWith('data:') ? route.continue() : route.abort(),
          );
          const page = await context.newPage();
          await page.setContent(request.html, { waitUntil: 'load' });
          const png = await page.screenshot({ type: 'png', fullPage: false });
          signal?.throwIfAborted();
          return { png: png.toString('base64') };
        } finally {
          signal?.removeEventListener('abort', abort);
          await context.close().catch(() => undefined); // Already closed by abort or a crashed browser.
        }
      } finally {
        lease.release();
      }
    },
  };
}
