import { Deferred, Effect, Exit } from 'effect';
import type { Browser } from 'playwright';
import { launchBrowserWithFallback, type BrowserLease } from './screenshot';
import { log } from './log';

const BROWSER_IDLE_MS = 30 * 60 * 1000;

/** Server-owned Chrome. Each capture borrows it until its context cleanup settles. */
export function createStoryBrowser(launch: () => Promise<Browser> = launchBrowserWithFallback) {
  let pending: Promise<Browser> | undefined;
  let closing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = 0;
  let disposed = false;
  let drained = Promise.resolve();
  let resolveDrained: (() => void) | undefined;
  const clearIdle = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    const generation = pending;
    if (!generation) return Promise.resolve();
    closing = generation
      .then((browser) => browser.close())
      .then(() => {
        if (pending === generation) pending = undefined;
      })
      .finally(() => {
        closing = undefined;
      });
    return closing;
  };
  const idle = () => {
    if (disposed || active !== 0 || !pending) return;
    clearIdle();
    const generation = pending;
    timer = setTimeout(() => {
      timer = undefined;
      if (active !== 0 || pending !== generation) return;
      void close().catch((error: unknown) => {
        log.error('[story-browser] Idle close failed:', error);
        idle();
      });
    }, BROWSER_IDLE_MS);
    timer.unref();
  };
  return {
    async acquire(): Promise<BrowserLease> {
      if (disposed) throw new Error('The story browser is shut down.');
      clearIdle();
      if (active++ === 0) {
        const deferred = Deferred.makeUnsafe<void>();
        resolveDrained = () => {
          Deferred.doneUnsafe(deferred, Exit.void);
        };
        drained = Effect.runPromise(Deferred.await(deferred));
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (--active === 0) {
          resolveDrained?.();
          idle();
        }
      };
      try {
        if (closing) await closing;
        if (disposed) throw new Error('The story browser is shut down.');
        if (!pending) {
          const generation = launch()
            .then((browser) => {
              browser.once('disconnected', () => {
                if (pending === generation) {
                  pending = undefined;
                  clearIdle();
                }
              });
              return browser;
            })
            .catch((error: unknown) => {
              if (pending === generation) pending = undefined;
              throw error;
            });
          pending = generation;
        }
        const browser = await pending;
        if (disposed) throw new Error('The story browser is shut down.');
        return { browser, release };
      } catch (error) {
        release();
        throw error;
      }
    },
    async dispose(): Promise<void> {
      disposed = true;
      clearIdle();
      await drained;
      await close();
    },
  };
}
