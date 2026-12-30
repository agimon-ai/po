import { type Cause, Effect, Exit, Fiber, PubSub, Queue, RcMap, Result, Scope, Stream } from 'effect';
import { Base64 } from 'effect/encoding';
import type { CDPSession, Page } from 'playwright';

import { browseLog } from '../utils/logger.js';

/** One immutable cached JPEG frame and its monotonic sequence number. */
export interface LiveFrameSnapshot {
  readonly seq: number;
  readonly data: Uint8Array;
}

export interface LiveFrame extends LiveFrameSnapshot {
  readonly at: number;
}

export interface LiveFrameSourceOptions {
  /** JPEG quality for screencast frames, matching the screenshot path. */
  readonly quality: number;
  /** Stop a page's screencast after this long without a fetch. */
  readonly idleMs?: number;
  /** Past this age the cached frame is replaced by a fresh screenshot. */
  readonly staleMs?: number;
  /** Maximum decoded frame size in bytes before rejecting a CDP frame. */
  readonly maxFrameBytes?: number;
  /** Maximum concurrent page-generation producers held in the RcMap. */
  readonly maxPages?: number;
  /** Bounded sliding PubSub capacity for live frame fan-out. */
  readonly pubsubCapacity?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
  /** Optional observer called when a CDP frame exceeds maxFrameBytes before decode. */
  readonly onOversizedFrame?: (pageId: string, estimatedBytes: number) => void;
}

interface ScreencastFramePayload {
  data: string;
  sessionId: number;
}

interface ManagedProducer {
  readonly pubsub: PubSub.PubSub<LiveFrameSnapshot>;
  readonly session?: CDPSession;
  readonly onClose?: () => void;
  readonly fiber?: Fiber.Fiber<void>;
  readonly unsupported: boolean;
}

interface PageEntry {
  readonly pageId: string;
  readonly generation: number;
  readonly key: string;
  readonly page: Page;
  active: boolean;
  stopped: boolean;
  viewers: number;
  unsupported: boolean;
  latest?: LiveFrame;
  idleTimer?: ReturnType<typeof setTimeout>;
  starting?: Promise<void>;
  session?: CDPSession;
  onClose?: () => void;
  handleScope?: Scope.Closeable;
  pubsub?: PubSub.PubSub<LiveFrameSnapshot>;
}

export const DEFAULT_IDLE_MS = 2000;
export const DEFAULT_STALE_MS = 1000;
export const DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PAGES = 8;
export const DEFAULT_PUBSUB_CAPACITY = 1;

/**
 * Estimates the decoded byte length of a base64 string without allocating a
 * decoded Uint8Array. For standard CDP base64 (no embedded whitespace) the result
 * is exact; embedded whitespace can only cause a conservative overestimate.
 */
export function estimateDecodedBase64Bytes(encoded: string): number {
  let end = encoded.length;
  while (end > 0 && encoded.charCodeAt(end - 1) <= 32) end--;
  if (end === 0) return 0;
  let padding = 0;
  if (encoded.charCodeAt(end - 1) === 61 /* '=' */) {
    padding = 1;
    if (end >= 2 && encoded.charCodeAt(end - 2) === 61 /* '=' */) padding = 2;
  }
  return Math.max(0, Math.floor((end * 3) / 4) - padding);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Live CDP frame source for one runtime instance.
 *
 * - Wraps CDP `Page.screencastFrame` events in `Stream.callback`
 *   (`bufferSize: 1, strategy: 'sliding'`), ACKing CDP promptly independent of
 *   viewer speed and enforcing `maxFrameBytes` before base64 decode.
 * - Shares one producer per authorized page generation via a bounded `RcMap`
 *   and fans out immutable JPEG snapshots through a bounded sliding `PubSub`.
 * - Preserves identical-frame (`unchanged`) suppression, stale-frame screenshot
 *   fallback, non-CDP fallback, post-interaction `expire()`, idle grace stop,
 *   and immediate synchronous `invalidate()` / `dispose()` teardown.
 */
export class LiveFrameSource {
  private readonly active = new Map<string, PageEntry>();
  private readonly entriesByKey = new Map<string, PageEntry>();
  /** Shared across pages, generations, and restarts so a sequence number is never reused. */
  private seq = 0;
  private nextGeneration = 0;
  private disposed = false;

  private readonly quality: number;
  private readonly idleMs: number;
  private readonly staleMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxPages: number;
  private readonly pubsubCapacity: number;
  private readonly now: () => number;
  private readonly onOversizedFrame?: (pageId: string, estimatedBytes: number) => void;

  private readonly rootScope: Scope.Closeable;
  private readonly rcMap: RcMap.RcMap<string, ManagedProducer, Cause.ExceededCapacityError>;

  constructor(options: LiveFrameSourceOptions) {
    this.quality = options.quality;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
    this.pubsubCapacity = Math.max(1, options.pubsubCapacity ?? DEFAULT_PUBSUB_CAPACITY);
    this.now = options.now ?? Date.now;
    this.onOversizedFrame = options.onOversizedFrame;

    this.rootScope = Scope.makeUnsafe();
    this.rcMap = Effect.runSync(
      RcMap.make({
        lookup: (key: string) => this.acquireProducer(key),
        capacity: this.maxPages,
      }).pipe(Scope.provide(this.rootScope)),
    );
  }

  /**
   * Returns the latest frame for a page. Starts the CDP screencast on first
   * access and runs `screenshot` when no fresh screencast frame exists.
   */
  async frame(pageId: string, page: Page, screenshot: () => Promise<Uint8Array>): Promise<LiveFrameSnapshot> {
    if (this.disposed || (!this.active.has(pageId) && this.active.size >= this.maxPages)) {
      const data = await this.boundedScreenshot(pageId, screenshot);
      return { seq: ++this.seq, data };
    }

    let entry = this.active.get(pageId);
    if (entry && entry.page !== page) {
      this.stop(pageId, entry);
      entry = undefined;
    }
    if (!entry) {
      entry = this.createEntry(pageId, page);
      this.active.set(pageId, entry);
    }

    this.keepAlive(pageId, entry);

    if (!entry.unsupported && !entry.session) {
      entry.starting ??= this.start(entry).finally(() => {
        entry.starting = undefined;
      });
      await entry.starting;
    }

    const latest = entry.latest;
    if (latest && this.now() - latest.at < this.staleMs) {
      return { seq: latest.seq, data: latest.data };
    }

    const data = await this.boundedScreenshot(pageId, screenshot);
    if (!entry.active) {
      // Entry was invalidated or disposed while screenshot was running:
      // do not resurrect it into the active cache.
      return { seq: ++this.seq, data };
    }
    const stored = this.store(entry, data);
    if (entry.pubsub) {
      PubSub.publishUnsafe(entry.pubsub, { seq: stored.seq, data: stored.data });
    }
    return { seq: stored.seq, data: stored.data };
  }

  /**
   * Subscribes to live immutable frames for a page generation via the shared
   * scoped `RcMap` producer and its bounded sliding `PubSub`.
   */
  subscribe(pageId: string, page: Page): Stream.Stream<LiveFrameSnapshot> {
    if (this.disposed) return Stream.empty;

    return Stream.unwrap(
      Effect.gen(
        function* (this: LiveFrameSource) {
          if (this.disposed) return Stream.empty;
          let entry = this.active.get(pageId);
          if (entry && entry.page !== page) {
            this.stop(pageId, entry);
            entry = undefined;
          }
          if (!entry) {
            if (this.active.size >= this.maxPages) return Stream.empty;
            entry = this.createEntry(pageId, page);
            this.active.set(pageId, entry);
          }
          const current = entry;
          if (current.viewers >= 4 || current.unsupported) return Stream.empty;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              current.viewers++;
              clearTimeout(current.idleTimer);
            }),
            () =>
              Effect.sync(() => {
                current.viewers--;
                this.keepAlive(pageId, current);
              }),
          );
          // Only the page scope holds the producer. Invalidation must end every subscriber.
          if (!current.session) {
            current.starting ??= this.start(current).finally(() => {
              current.starting = undefined;
            });
            yield* Effect.promise(() => current.starting!);
          }
          return current.active && current.pubsub ? Stream.fromPubSub(current.pubsub) : Stream.empty;
        }.bind(this),
      ),
    );
  }

  /** Ages out the cached frame so the next fetch screenshots, used right after interaction. */
  expire(pageId: string): void {
    const entry = this.active.get(pageId);
    if (entry?.latest) entry.latest = { seq: entry.latest.seq, data: entry.latest.data, at: Number.NEGATIVE_INFINITY };
  }

  /**
   * Synchronously invalidates the page's cached frame, detaches listeners, and
   * marks the generation inactive before tearing down CDP resources.
   */
  invalidate(pageId: string): void {
    const entry = this.active.get(pageId);
    if (!entry) return;
    this.stop(pageId, entry);
  }

  /** Synchronously invalidates all active pages and closes the RcMap scope. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of this.active.keys()) {
      this.invalidate(id);
    }
    void Effect.runPromise(Scope.close(this.rootScope, Exit.void)).catch(() =>
      browseLog.warn('Live frame root scope close failed.'),
    );
  }

  /** Number of currently active page entries. */
  getActiveCount(): number {
    return this.active.size;
  }

  /** Monotonic generation of the currently active entry for a page, if any. */
  getGeneration(pageId: string): number | undefined {
    return this.active.get(pageId)?.generation;
  }

  private createEntry(pageId: string, page: Page): PageEntry {
    const generation = ++this.nextGeneration;
    const key = `${pageId}\0${generation}`;
    const entry: PageEntry = {
      pageId,
      generation,
      key,
      page,
      active: true,
      stopped: false,
      viewers: 0,
      unsupported: false,
    };
    this.entriesByKey.set(key, entry);
    return entry;
  }

  private async boundedScreenshot(pageId: string, screenshot: () => Promise<Uint8Array>): Promise<Uint8Array> {
    const data = await screenshot();
    if (data.byteLength > this.maxFrameBytes) {
      this.onOversizedFrame?.(pageId, data.byteLength);
      throw new RangeError('Live screenshot exceeds the frame byte limit.');
    }
    return data;
  }

  private keepAlive(pageId: string, entry: PageEntry): void {
    if (!entry.active || entry.viewers) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.stop(pageId, entry), this.idleMs);
    entry.idleTimer.unref?.();
  }

  private async openSession(page: Page): Promise<CDPSession | undefined> {
    try {
      return await page.context().newCDPSession(page);
    } catch {
      // CDP is optional (absent on Firefox and WebKit). Use screenshots for this page instead.
      return undefined;
    }
  }

  private async start(entry: PageEntry): Promise<void> {
    if (!entry.active) return;

    const handleScope = Scope.makeUnsafe();
    entry.handleScope = handleScope;

    try {
      const producer = await Effect.runPromise(RcMap.get(this.rcMap, entry.key).pipe(Scope.provide(handleScope)));
      if (!entry.active || producer.unsupported) {
        entry.unsupported = producer.unsupported;
        await Effect.runPromise(Scope.close(handleScope, Exit.void)).catch(() =>
          browseLog.warn('Live frame startup scope close failed.'),
        );
        if (entry.handleScope === handleScope) entry.handleScope = undefined;
        await Effect.runPromise(RcMap.invalidate(this.rcMap, entry.key)).catch(() =>
          browseLog.warn('Live frame startup invalidation failed.'),
        );
        return;
      }
      entry.session = producer.session;
      entry.onClose = producer.onClose;
      entry.pubsub = producer.pubsub;
    } catch {
      // RcMap ExceededCapacityError or unexpected acquisition failure: fall back to screenshots.
      entry.unsupported = true;
      await Effect.runPromise(Scope.close(handleScope, Exit.void)).catch(() =>
        browseLog.warn('Live frame failed start scope close failed.'),
      );
      if (entry.handleScope === handleScope) entry.handleScope = undefined;
      this.entriesByKey.delete(entry.key);
    }
  }

  private acquireProducer(key: string): Effect.Effect<ManagedProducer, never, Scope.Scope> {
    const { entriesByKey, pubsubCapacity, quality, maxFrameBytes, onOversizedFrame } = this;
    const openSession = (page: Page) => this.openSession(page);
    const stop = (pageId: string, entry: PageEntry) => this.stop(pageId, entry);
    const store = (entry: PageEntry, data: Uint8Array) => this.store(entry, data);

    return Effect.gen(function* () {
      const entry = entriesByKey.get(key);
      const pubsub = yield* Effect.acquireRelease(PubSub.sliding<LiveFrameSnapshot>(pubsubCapacity), (ps) =>
        PubSub.shutdown(ps),
      );

      if (!entry || !entry.active) {
        return { pubsub, unsupported: true };
      }

      const session = yield* Effect.promise(() =>
        openSession(entry.page).then(async (opened) => {
          if (opened && !entry.active) {
            await opened.detach().catch(() => undefined);
            return undefined;
          }
          return opened;
        }),
      );
      if (!session) {
        entry.unsupported = true;
        return { pubsub, unsupported: true };
      }

      let closed = false;
      let onClose: (() => void) | undefined;
      let fiber: Fiber.Fiber<void> | undefined;
      let shouldStopScreencast = false;
      let cleanupPromise: Promise<void> | undefined;

      const cleanupSession = (): Promise<void> => {
        if (closed) return cleanupPromise ?? Promise.resolve();
        closed = true;
        if (onClose) {
          entry.page.off?.('close', onClose);
          onClose = undefined;
        }
        cleanupPromise = (async () => {
          if (shouldStopScreencast) {
            await session.send('Page.stopScreencast').catch(() => undefined);
          }
          await session.detach().catch(() => undefined);
          entriesByKey.delete(key);
        })();
        return cleanupPromise;
      };

      if (!entry.active) {
        // Invalidated or stopped while opening CDP session.
        yield* Effect.promise(() => cleanupSession());
        return { pubsub, unsupported: true };
      }

      const frameStream = Stream.callback<LiveFrameSnapshot>(
        (queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const onFrame = (payload: ScreencastFramePayload) => {
                if (!entry.active) return;
                // ACK CDP promptly independent of viewer speed.
                session.send('Page.screencastFrameAck', { sessionId: payload.sessionId }).catch(() => {
                  // The page or session went away mid-frame; next fetch screenshots or restarts.
                  if (entry.active) {
                    stop(entry.pageId, entry);
                  }
                });
                // Enforce frame ceiling before base64 decode.
                const estimated = typeof payload.data === 'string' ? estimateDecodedBase64Bytes(payload.data) : 0;
                if (typeof payload.data !== 'string' || estimated > maxFrameBytes) {
                  onOversizedFrame?.(entry.pageId, estimated);
                  return;
                }
                const decoded = Base64.decodeLenient(payload.data.replace(/\s+/g, ''));
                if (Result.isFailure(decoded)) {
                  return;
                }
                const data = decoded.success;
                if (data.byteLength > maxFrameBytes) {
                  onOversizedFrame?.(entry.pageId, data.byteLength);
                  return;
                }
                // Update latest synchronously so polling callers observe painted frames immediately.
                const stored = store(entry, data);
                Queue.offerUnsafe(queue, { seq: stored.seq, data: stored.data });
              };
              session.on('Page.screencastFrame', onFrame);
              return onFrame;
            }),
            (onFrame) =>
              Effect.sync(() => {
                session.off?.('Page.screencastFrame', onFrame);
                Queue.endUnsafe(queue);
              }),
          ),
        { bufferSize: 1, strategy: 'sliding' },
      );

      // Register finalizer before starting CDP screencast so cancellation during startup
      // still tears down the CDP session cleanly.
      const producerScope = yield* Scope.Scope;
      fiber = yield* frameStream.pipe(
        Stream.runForEach((snapshot) => PubSub.publish(pubsub, snapshot)),
        Effect.forkIn(producerScope),
      );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (fiber) yield* Fiber.interrupt(fiber);
          yield* Effect.promise(() => cleanupSession());
        }),
      );

      shouldStopScreencast = true;
      const started = yield* Effect.promise(() =>
        session.send('Page.startScreencast', { format: 'jpeg', quality }).then(
          () => true,
          () => false,
        ),
      );
      if (!started) {
        // A Chromium build that refuses screencasts falls back to screenshots for this page.
        entry.unsupported = true;
        shouldStopScreencast = false;
        yield* Fiber.interrupt(fiber);
        yield* Effect.promise(() => cleanupSession());
        return { pubsub, unsupported: true };
      }

      if (!entry.active) {
        // Stopped while starting: nobody owns this session, so end it immediately.
        yield* Fiber.interrupt(fiber);
        yield* Effect.promise(() => cleanupSession());
        return { pubsub, unsupported: true };
      }

      onClose = () => {
        if (entry.active) {
          stop(entry.pageId, entry);
        }
      };
      entry.page.once('close', onClose);

      return { pubsub, session, onClose, fiber, unsupported: false };
    });
  }

  private store(entry: PageEntry, data: Uint8Array): LiveFrame {
    const at = this.now();
    if (entry.latest && bytesEqual(entry.latest.data, data)) {
      const refreshed: LiveFrame = { seq: entry.latest.seq, data: entry.latest.data, at };
      entry.latest = refreshed;
      return refreshed;
    }
    const frame: LiveFrame = { seq: ++this.seq, data, at };
    entry.latest = frame;
    return frame;
  }

  private stop(pageId: string, entry: PageEntry): void {
    if (entry.stopped) return;
    entry.stopped = true;
    entry.active = false;
    entry.latest = undefined;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;

    if (this.active.get(pageId) === entry) {
      this.active.delete(pageId);
    }

    if (entry.onClose) {
      entry.page.off?.('close', entry.onClose);
      entry.onClose = undefined;
    }

    const handleScope = entry.handleScope;
    entry.handleScope = undefined;
    entry.session = undefined;
    entry.pubsub = undefined;

    if (handleScope) {
      void Effect.runPromise(
        Scope.close(handleScope, Exit.void).pipe(Effect.ensuring(RcMap.invalidate(this.rcMap, entry.key))),
      ).catch(() => browseLog.warn('Live frame stop cleanup failed.'));
    } else {
      this.entriesByKey.delete(entry.key);
    }
  }
}
