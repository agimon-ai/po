/**
 * IdleCleanupService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on idle resource cleanup)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { Clock, Duration, Effect, type Fiber, Schedule } from 'effect';

import { IdleCleanupSweepError } from '../dataTypes/IdleCleanupSweepError.js';
import { browseLog } from '../utils/logger.js';
import type { IBrowserService } from './BrowserService.js';
import type { IPageRegistry } from './PageRegistry.js';
import type { IStealthLauncher } from './StealthLauncher.js';

const PAGE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SERVER_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;

function createUnrefClock(base: Clock.Clock): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
    currentTimeMillis: base.currentTimeMillis,
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
    currentTimeNanos: base.currentTimeNanos,
    sleep: (duration) => {
      const ms = Math.max(0, Duration.toMillis(duration));
      return Effect.callback<void>((resume) => {
        const timer = setTimeout(() => {
          resume(Effect.void);
        }, ms);
        // Allow the process to exit even if the scheduled wait is still pending
        if (typeof timer === 'object' && 'unref' in timer) {
          timer.unref();
        }
        return Effect.sync(() => {
          clearTimeout(timer);
        });
      });
    },
  };
}
export const BROWSER_IDLE_TIMEOUT_MINUTES_ENV_VAR = 'PLAYWRIGHT_BROWSER_IDLE_TIMEOUT_MINUTES';
export const SERVER_IDLE_TIMEOUT_MINUTES_ENV_VAR = 'BROWSE_TOOL_SERVER_IDLE_TIMEOUT_MINUTES';

/** Parses `PLAYWRIGHT_BROWSER_IDLE_TIMEOUT_MINUTES`-style minutes into milliseconds. */
export function resolveBrowserIdleTimeoutMs(rawTimeoutMinutes: string | undefined): number {
  if (!rawTimeoutMinutes) {
    return DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
  }

  const timeoutMinutes = Number.parseFloat(rawTimeoutMinutes);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    return DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
  }

  return Math.round(timeoutMinutes * 60 * 1000);
}

/**
 * How long the daemon may sit with no work before shutting itself down.
 * `0` disables the self-shutdown, which is what long-lived local setups want.
 */
export function resolveServerIdleTimeoutMs(rawTimeoutMinutes: string | undefined): number {
  if (!rawTimeoutMinutes) {
    return DEFAULT_SERVER_IDLE_TIMEOUT_MS;
  }

  const timeoutMinutes = Number.parseFloat(rawTimeoutMinutes);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes < 0) {
    return DEFAULT_SERVER_IDLE_TIMEOUT_MS;
  }

  return Math.round(timeoutMinutes * 60 * 1000);
}

export interface IIdleCleanupService {
  /**
   * @param onServerIdle - Invoked once the daemon has had no requests and no
   * browsers for the server idle timeout. Omit it to keep the server running.
   */
  start(onServerIdle?: () => void, isPinned?: (browserId: string, pageId?: string) => boolean): void;
  stop(): void;
  recordServerActivity(): void;
}

export class IdleCleanupService implements IIdleCleanupService {
  private sweepFiber: Fiber.Fiber<void, never> | null = null;
  private readonly browserIdleTimeoutMs: number;
  private readonly serverIdleTimeoutMs: number;
  private lastRequestAt = Date.now();
  private onServerIdle: (() => void) | undefined;
  private serverIdleSignalled = false;
  private isPinned: (browserId: string, pageId?: string) => boolean = () => false;
  /** Mounted hosts release the owners through the same path as explicit close. */
  releaseIdle?: (id: string, pageId?: string) => Promise<boolean>;
  private generation = 0;

  constructor(
    private browserService: IBrowserService,
    private pageRegistry: IPageRegistry,
    private stealthLauncher?: IStealthLauncher,
    options: { browserIdleMs?: number; serverIdleMs?: number } = {},
  ) {
    this.browserIdleTimeoutMs =
      options.browserIdleMs !== undefined && options.browserIdleMs > 0
        ? options.browserIdleMs
        : DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    this.serverIdleTimeoutMs =
      options.serverIdleMs !== undefined && options.serverIdleMs >= 0
        ? options.serverIdleMs
        : DEFAULT_SERVER_IDLE_TIMEOUT_MS;
  }

  /**
   * Starts the periodic idle cleanup check.
   * Runs every 60 seconds to close idle pages (>15min) and browsers (>30min),
   * and to shut the whole daemon down once it has had nothing to do at all.
   */
  start(onServerIdle?: () => void, isPinned?: (browserId: string, pageId?: string) => boolean): void {
    if (this.sweepFiber !== null) {
      return;
    }

    const runGeneration = ++this.generation;
    this.onServerIdle = onServerIdle;
    this.isPinned = isPinned ?? (() => false);
    this.lastRequestAt = Date.now();
    this.serverIdleSignalled = false;

    const sweep = Effect.tryPromise({
      try: () => this.cleanup(runGeneration),
      catch: (cause) => new IdleCleanupSweepError({ cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (this.canSweep(runGeneration)) {
            browseLog.warn('[IdleCleanup] Error during cleanup:', error.cause);
          }
        }),
      ),
    );

    const loop = Clock.clockWith((baseClock) =>
      Effect.sleep(CLEANUP_INTERVAL_MS).pipe(
        Effect.andThen(
          sweep.pipe(
            Effect.repeat({
              schedule: Schedule.spaced(CLEANUP_INTERVAL_MS),
              while: () => this.canSweep(runGeneration),
            }),
          ),
        ),
        Effect.provideService(Clock.Clock, createUnrefClock(baseClock)),
      ),
    );

    this.sweepFiber = Effect.runFork(loop);

    const serverTimeoutLabel = this.serverIdleTimeoutMs > 0 ? `${this.serverIdleTimeoutMs / 60000}min` : 'disabled';
    browseLog.info(
      `[IdleCleanup] Started (page timeout: ${PAGE_IDLE_TIMEOUT_MS / 60000}min, browser timeout: ${this.browserIdleTimeoutMs / 60000}min, server timeout: ${serverTimeoutLabel})`,
    );
  }

  /**
   * Stops the periodic idle cleanup check.
   */
  stop(): void {
    this.generation += 1;
    this.onServerIdle = undefined;
    this.isPinned = () => false;

    const fiber = this.sweepFiber;
    this.sweepFiber = null;
    if (fiber !== null) {
      fiber.interruptUnsafe();
      browseLog.info('[IdleCleanup] Stopped');
    }
  }

  /**
   * Marks the daemon as having served work, which restarts its idle countdown.
   */
  recordServerActivity(): void {
    this.lastRequestAt = Date.now();
  }

  /**
   * Performs a single cleanup pass: closes idle pages, then idle browsers.
   */
  private async cleanup(runGeneration: number): Promise<void> {
    if (!this.canSweep(runGeneration)) return;
    const now = Date.now();
    await this.cleanupIdlePages(now, runGeneration);
    if (!this.canSweep(runGeneration)) return;
    await this.cleanupIdleBrowsers(now, runGeneration);
    if (!this.canSweep(runGeneration)) return;
    await this.cleanupIdleStealthBrowsers(now, runGeneration);
    if (this.canSweep(runGeneration)) this.checkServerIdle(now, runGeneration);
  }

  private isBrowserPinned(browserId: string): boolean {
    return (
      this.isPinned(browserId) ||
      this.pageRegistry.list().some((page) => page.browserId === browserId && this.isPinned(browserId, page.id))
    );
  }

  private canSweep(runGeneration: number): boolean {
    return this.sweepFiber !== null && this.generation === runGeneration;
  }

  /**
   * Shuts the daemon down once it has served no request and owns no browsers for
   * the server idle timeout.
   *
   * The daemon is spawned on demand and never exits on its own, so without this
   * every workspace root that ever ran a browser leaves a node process and its
   * registry rows behind forever. Requiring both signals means a daemon parked on
   * an open browser (an agent between steps) is left alone.
   */
  private checkServerIdle(now: number, runGeneration: number): void {
    if (
      !this.canSweep(runGeneration) ||
      this.serverIdleTimeoutMs <= 0 ||
      this.serverIdleSignalled ||
      !this.onServerIdle
    ) {
      return;
    }

    const browserCount = this.browserService.listBrowsers().length + (this.stealthLauncher?.listBrowsers().length ?? 0);
    if (browserCount > 0) {
      return;
    }

    const idleMs = now - this.lastRequestAt;
    if (idleMs < this.serverIdleTimeoutMs) {
      return;
    }

    browseLog.info(`[IdleCleanup] Shutting down idle server (idle ${Math.round(idleMs / 60000)}min, no browsers open)`);
    this.serverIdleSignalled = true;
    this.onServerIdle();
  }

  /**
   * Closes stealth-mode Chrome processes that have been idle longer than the
   * browser timeout. These live in StealthLauncher's own registry and are not
   * visible to BrowserService, so they need their own sweep.
   */
  private async cleanupIdleStealthBrowsers(now: number, runGeneration: number): Promise<void> {
    const instances = this.stealthLauncher?.listBrowsers() ?? [];

    for (const instance of instances) {
      if (!this.canSweep(runGeneration)) return;
      if (this.isBrowserPinned(instance.id)) continue;
      const idleMs = now - instance.lastAccessedAt.getTime();
      if (idleMs < this.browserIdleTimeoutMs) {
        continue;
      }

      browseLog.debug(
        `[IdleCleanup] Closing idle stealth browser "${instance.id}" (idle ${Math.round(idleMs / 60000)}min)`,
      );

      try {
        await this.stealthLauncher?.close(instance.id);
      } catch (error) {
        browseLog.warn(`[IdleCleanup] Failed to close stealth browser "${instance.id}":`, error);
      }
    }
  }

  /**
   * Closes pages that have been idle longer than PAGE_IDLE_TIMEOUT_MS.
   */
  private async cleanupIdlePages(now: number, runGeneration: number): Promise<void> {
    const pages = this.pageRegistry.list();

    for (const pageEntry of pages) {
      if (!this.canSweep(runGeneration)) return;
      if (this.isPinned(pageEntry.browserId, pageEntry.id)) continue;
      // Only the owning host can confirm a remote tab close. Never just forget it.
      if (!pageEntry.page && !this.releaseIdle) continue;
      const idleMs = now - pageEntry.lastAccessedAt.getTime();
      if (idleMs < PAGE_IDLE_TIMEOUT_MS) {
        continue;
      }

      browseLog.debug(`[IdleCleanup] Closing idle page "${pageEntry.id}" (idle ${Math.round(idleMs / 60000)}min)`);

      try {
        if (!(await this.releaseIdle?.(pageEntry.browserId, pageEntry.id))) await pageEntry.page?.close();
      } catch (error) {
        browseLog.warn(`[IdleCleanup] Failed to close page "${pageEntry.id}":`, error);
      }
    }
  }

  /**
   * Closes browsers that have been idle longer than their timeout.
   * Spec-origin browsers use the shorter PAGE_IDLE_TIMEOUT_MS (15min).
   * Other browsers use the configured browser idle timeout.
   */
  private async cleanupIdleBrowsers(now: number, runGeneration: number): Promise<void> {
    const browsers = this.browserService.listBrowsers();

    for (const browser of browsers) {
      if (!this.canSweep(runGeneration)) return;
      if (this.isBrowserPinned(browser.id)) continue;
      // A browser with no pages left has nothing an agent could be working on,
      // so it is reaped on the shorter page timeout rather than lingering for
      // the full browser timeout. Never longer than the configured timeout.
      const usesShortTimeout = browser.specOrigin || browser.pageIds.size === 0;
      const timeoutMs = usesShortTimeout
        ? Math.min(PAGE_IDLE_TIMEOUT_MS, this.browserIdleTimeoutMs)
        : this.browserIdleTimeoutMs;
      const idleMs = now - browser.lastAccessedAt.getTime();
      if (idleMs < timeoutMs) {
        continue;
      }

      browseLog.debug(`[IdleCleanup] Closing idle browser "${browser.id}" (idle ${Math.round(idleMs / 60000)}min)`);

      try {
        if (!(await this.releaseIdle?.(browser.id))) await this.browserService.closeBrowser(browser.id);
      } catch (error) {
        browseLog.warn(`[IdleCleanup] Failed to close browser "${browser.id}":`, error);
      }
    }
  }
}
