import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { PageLifecycleError } from '../../src/dataTypes/PageLifecycleError';
import {
  makePageLifecycle,
  PageLifecycle,
  pageLifecycleLayer,
  PageLifecycleLive,
} from '../../src/services/PageLifecycle';

describe('PageLifecycle', () => {
  it('provides PageLifecycleLive via Effect Layer and tracks Reserved -> Active -> Closed', async () => {
    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* PageLifecycle;
        const handle = yield* lifecycle.reserve({
          id: 'page-1',
          browserId: 'browser-1',
          ownerId: 'owner-1',
          mode: 'playwright',
        });

        expect(handle.generation).toBe(1);
        expect(handle.state()).toBe('Reserved');
        expect(handle.isCurrent()).toBe(true);

        expect(handle.activate()).toBe(true);
        expect(handle.state()).toBe('Active');
        expect(handle.activate()).toBe(false);

        const activeSnap = yield* lifecycle.snapshot;
        expect(activeSnap.activeCount).toBe(1);
        expect(activeSnap.reservedCount).toBe(0);
        expect(activeSnap.browserCounts).toEqual({ 'browser-1': 1 });

        expect(yield* lifecycle.close('page-1', handle.generation)).toBe(true);
        expect(handle.state()).toBe('Closed');
        expect(handle.isCurrent()).toBe(false);

        return yield* lifecycle.snapshot;
      }).pipe(Effect.provide(PageLifecycleLive)),
    );

    expect(snapshot).toEqual({
      activeCount: 0,
      reservedCount: 0,
      totalCount: 0,
      browserCounts: {},
      nextGeneration: 2,
      disposed: false,
    });
  });

  it('enforces generation-qualified closure and keeps generations monotonic', () => {
    const lifecycle = Effect.runSync(makePageLifecycle());

    const gen1 = lifecycle.reserveSync({ id: 'page-1', browserId: 'b1', mode: 'playwright' });
    expect(gen1.generation).toBe(1);
    expect(lifecycle.closeSync('page-1', 999)).toBe(false);
    expect(gen1.isCurrent()).toBe(true);

    expect(lifecycle.closeSync('page-1', gen1.generation)).toBe(true);
    expect(lifecycle.closeSync('page-1', gen1.generation)).toBe(false);

    const gen2 = lifecycle.reserveSync({ id: 'page-1', browserId: 'b1', mode: 'playwright' });
    expect(gen2.generation).toBe(2);
    expect(gen1.isCurrent()).toBe(false);
    expect(gen2.isCurrent()).toBe(true);
    expect(gen1.close()).toBe(false);
    expect(lifecycle.isCurrentSync('page-1', gen1.generation)).toBe(false);
    expect(lifecycle.isCurrentSync('page-1', gen2.generation)).toBe(true);
    expect(gen2.close()).toBe(true);
  });

  it('runs cleanups and reservation releases at most once even if cleanup throws or re-enters', () => {
    const lifecycle = Effect.runSync(makePageLifecycle());
    const release = vi.fn();
    const onCleanup = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const handle = lifecycle.reserveSync({
        id: 'page-1',
        browserId: 'b1',
        mode: 'playwright',
        reservePage: () => ({ release }),
        onCleanup,
      });

      handle.registerCleanup(() => {
        expect(handle.close()).toBe(false);
        throw new Error('cleanup boom');
      });

      expect(handle.close()).toBe(true);
      expect(handle.close()).toBe(false);
      expect(onCleanup).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(lifecycle.snapshotSync().totalCount).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('enforces maxPages and maxPagesPerBrowser and rolls back earlier reservation seams on rejection', () => {
    const releaseFirst = vi.fn();
    const lifecycle = Effect.runSync(
      makePageLifecycle({
        maxPages: 2,
        maxPagesPerBrowser: 1,
        reservePage: () => ({ release: releaseFirst }),
      }),
    );

    const h1 = lifecycle.reserveSync({ id: 'p1', browserId: 'b1', mode: 'playwright' });

    // Per-browser bound rejects without calling reservation seam
    expect(() => lifecycle.reserveSync({ id: 'p2', browserId: 'b1', mode: 'playwright' })).toThrow(PageLifecycleError);

    // Per-call seam rejection rolls back service-level seam reservation
    const hostError = new Error('host admission denied');
    expect(() =>
      lifecycle.reserveSync({
        id: 'p3',
        browserId: 'b2',
        mode: 'playwright',
        reservePage: () => {
          throw hostError;
        },
      }),
    ).toThrow(hostError);
    expect(releaseFirst).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshotSync().totalCount).toBe(1);

    const h2 = lifecycle.reserveSync({ id: 'p4', browserId: 'b2', mode: 'playwright' });
    expect(() => lifecycle.reserveSync({ id: 'p5', browserId: 'b3', mode: 'playwright' })).toThrow(PageLifecycleError);

    h1.close();
    h2.close();
    expect(releaseFirst).toHaveBeenCalledTimes(3);
  });

  it('disposes all active pages and rejects subsequent reservations', async () => {
    const release = vi.fn();
    const count = await Effect.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* PageLifecycle;
        lifecycle.reserveSync({ id: 'p1', browserId: 'b1', mode: 'playwright' });
        lifecycle.reserveSync({ id: 'p2', browserId: 'b2', mode: 'extension' });
        const closed = yield* lifecycle.dispose;
        expect(() => lifecycle.reserveSync({ id: 'p3', browserId: 'b1', mode: 'playwright' })).toThrow(
          PageLifecycleError,
        );
        return closed;
      }).pipe(Effect.provide(pageLifecycleLayer({ reservePage: () => ({ release }) }))),
    );

    expect(count).toBe(2);
    expect(release).toHaveBeenCalledTimes(2);
  });
});
