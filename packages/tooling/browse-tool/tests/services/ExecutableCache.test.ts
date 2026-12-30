import { Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';

import { ExecutableCacheError } from '../../src/dataTypes/ExecutableCacheError';
import {
  ExecutableCache,
  type ExecutableCacheKey,
  executableCacheLayer,
  formatExecutableCacheKey,
  makeExecutableCache,
} from '../../src/services/ExecutableCache';

const baseKey: ExecutableCacheKey = {
  cacheDir: '/cache/a',
  platform: 'darwin-arm64',
  version: '147.0.0.1',
  strictVersion: false,
};

describe('ExecutableCache', () => {
  it('validates positive integer capacity and concurrency options', () => {
    expect(() =>
      Effect.runSync(
        makeExecutableCache({
          executableCapacity: 0,
          resolveExecutable: () => Effect.succeed('/chrome'),
          resolveMetadata: () => Effect.succeed({}),
        }),
      ),
    ).toThrow(RangeError);

    expect(() =>
      Effect.runSync(
        makeExecutableCache({
          metadataCapacity: -1,
          resolveExecutable: () => Effect.succeed('/chrome'),
          resolveMetadata: () => Effect.succeed({}),
        }),
      ),
    ).toThrow(RangeError);

    expect(() =>
      Effect.runSync(
        makeExecutableCache({
          maxConcurrentLookups: 1.5,
          resolveExecutable: () => Effect.succeed('/chrome'),
          resolveMetadata: () => Effect.succeed({}),
        }),
      ),
    ).toThrow(RangeError);
  });

  it('coalesces 100 concurrent equivalent executable lookups into 1 execution', async () => {
    let calls = 0;

    const program = Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const cache = yield* makeExecutableCache({
        resolveExecutable: () =>
          Effect.gen(function* () {
            calls += 1;
            yield* Deferred.await(gate);
            return '/cache/a/chrome';
          }),
        resolveMetadata: () => Effect.succeed({ version: '147.0.0.1' }),
      });

      const fibers = yield* Effect.forEach(
        Array.from({ length: 100 }, () => cache.getExecutable(baseKey)),
        (effect) => Effect.forkChild(effect),
      );

      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const results = yield* Effect.forEach(fibers, Fiber.join);
      return results;
    });

    const results = await Effect.runPromise(program);
    expect(calls).toBe(1);
    expect(results).toHaveLength(100);
    expect(results.every((path) => path === '/cache/a/chrome')).toBe(true);
  });

  it('coalesces concurrent metadata lookups into 1 fetch and caches immutable results', async () => {
    let calls = 0;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache<{ version: string }>({
        resolveExecutable: () => Effect.succeed('/chrome'),
        resolveMetadata: (version) =>
          Effect.gen(function* () {
            calls += 1;
            yield* Effect.sleep('20 millis');
            return { version };
          }),
      });

      const firstBatch = yield* Effect.all(
        Array.from({ length: 20 }, () => cache.getMetadata('147.0.0.1')),
        { concurrency: 'unbounded' },
      );
      const cached = yield* cache.getMetadata('147.0.0.1');
      return { firstBatch, cached };
    });

    const { firstBatch, cached } = await Effect.runPromise(program);
    expect(calls).toBe(1);
    expect(firstBatch.every((item) => item.version === '147.0.0.1')).toBe(true);
    expect(cached).toEqual({ version: '147.0.0.1' });
  });

  it('never caches failed executable or metadata lookups so subsequent calls retry safely', async () => {
    let execAttempts = 0;
    let metaAttempts = 0;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache<string>({
        resolveExecutable: () =>
          Effect.suspend(() => {
            execAttempts += 1;
            return execAttempts === 1
              ? Effect.fail(new ExecutableCacheError({ message: 'transient download failure' }))
              : Effect.succeed('/cache/a/chrome-retried');
          }),
        resolveMetadata: (version) =>
          Effect.suspend(() => {
            metaAttempts += 1;
            return metaAttempts === 1
              ? Effect.fail(new ExecutableCacheError({ message: 'transient fetch failure' }))
              : Effect.succeed(`meta:${version}`);
          }),
      });

      const firstExec = yield* Effect.exit(cache.getExecutable(baseKey));
      const secondExec = yield* cache.getExecutable(baseKey);

      const firstMeta = yield* Effect.exit(cache.getMetadata('147.0.0.1'));
      const secondMeta = yield* cache.getMetadata('147.0.0.1');

      return { firstExec, secondExec, firstMeta, secondMeta };
    });

    const result = await Effect.runPromise(program);
    expect(Exit.isFailure(result.firstExec)).toBe(true);
    expect(result.secondExec).toBe('/cache/a/chrome-retried');
    expect(execAttempts).toBe(2);

    expect(Exit.isFailure(result.firstMeta)).toBe(true);
    expect(result.secondMeta).toBe('meta:147.0.0.1');
    expect(metaAttempts).toBe(2);
  });

  it('bounds concurrent distinct lookups with maxConcurrentLookups', async () => {
    let active = 0;
    let maxActive = 0;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        maxConcurrentLookups: 2,
        resolveExecutable: (key) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              active += 1;
              maxActive = Math.max(maxActive, active);
            }),
            () => Effect.sleep('25 millis').pipe(Effect.as(`${key.cacheDir}/${key.version}`)),
            () =>
              Effect.sync(() => {
                active -= 1;
              }),
          ),
        resolveMetadata: () => Effect.succeed({}),
      });

      const keys = Array.from({ length: 6 }, (_, i) => ({
        ...baseKey,
        version: `147.0.0.${i}`,
      }));
      return yield* Effect.forEach(keys, (key) => cache.getExecutable(key), { concurrency: 'unbounded' });
    });

    const results = await Effect.runPromise(program);
    expect(results).toHaveLength(6);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBeGreaterThanOrEqual(1);
  });

  it('isolates entries by cacheDir, platform, version, strictVersion, and environment', async () => {
    let calls = 0;

    const keys: ExecutableCacheKey[] = [
      baseKey,
      { ...baseKey, cacheDir: '/cache/b' },
      { ...baseKey, platform: 'linux64' },
      { ...baseKey, version: '148.0.0.1' },
      { ...baseKey, strictVersion: true },
      { ...baseKey, environment: 'staging' },
    ];

    expect(new Set(keys.map(formatExecutableCacheKey)).size).toBe(keys.length);

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        resolveExecutable: (key) =>
          Effect.sync(() => {
            calls += 1;
            return `${key.cacheDir}:${key.platform}:${key.version}:${key.strictVersion}:${key.environment ?? 'default'}`;
          }),
        resolveMetadata: () => Effect.succeed({}),
      });

      const values = yield* Effect.forEach(keys, (key) => cache.getExecutable(key));
      const snap = yield* cache.snapshot;
      return { values, snap };
    });

    const { values, snap } = await Effect.runPromise(program);
    expect(calls).toBe(keys.length);
    expect(snap.executables).toBe(keys.length);
    expect(new Set(values).size).toBe(keys.length);
  });

  it('bounds cache size by configured capacity', async () => {
    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        executableCapacity: 2,
        metadataCapacity: 2,
        resolveExecutable: (key) => Effect.succeed(`/bin/${key.version}`),
        resolveMetadata: (version) => Effect.succeed(version),
      });

      yield* cache.getExecutable({ ...baseKey, version: '1' });
      yield* cache.getExecutable({ ...baseKey, version: '2' });
      yield* cache.getExecutable({ ...baseKey, version: '3' });
      yield* cache.getMetadata('m1');
      yield* cache.getMetadata('m2');
      yield* cache.getMetadata('m3');

      return yield* cache.snapshot;
    });

    const snap = await Effect.runPromise(program);
    expect(snap.executables).toBe(2);
    expect(snap.metadata).toBe(2);
  });

  it('expires cached entries after TTL', async () => {
    let calls = 0;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        executableTtl: '30 millis',
        resolveExecutable: () =>
          Effect.sync(() => {
            calls += 1;
            return `/chrome-${calls}`;
          }),
        resolveMetadata: () => Effect.succeed({}),
      });

      const first = yield* cache.getExecutable(baseKey);
      const second = yield* cache.getExecutable(baseKey);
      yield* Effect.sleep('50 millis');
      const third = yield* cache.getExecutable(baseKey);

      return { first, second, third };
    });

    const { first, second, third } = await Effect.runPromise(program);
    expect(first).toBe('/chrome-1');
    expect(second).toBe('/chrome-1');
    expect(third).toBe('/chrome-2');
    expect(calls).toBe(2);
  });

  it('invalidates entries by path, cacheDir, key, metadata, and invalidateAll', async () => {
    let resolveCount = 0;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        resolveExecutable: (key) =>
          Effect.sync(() => {
            resolveCount += 1;
            return `${key.cacheDir}/chrome-${key.version}`;
          }),
        resolveMetadata: (version) => Effect.succeed(version),
      });

      const keyA1 = { ...baseKey, cacheDir: '/cache/a', version: '1' };
      const keyA2 = { ...baseKey, cacheDir: '/cache/a', version: '2' };
      const keyB1 = { ...baseKey, cacheDir: '/cache/b', version: '1' };

      yield* cache.getExecutable(keyA1);
      yield* cache.getExecutable(keyA2);
      yield* cache.getExecutable(keyB1);
      yield* cache.getMetadata('1');

      const removedByPath = yield* cache.invalidatePath('/cache/a/chrome-1');
      const removedByDir = yield* cache.invalidateCacheDir('/cache/a');
      const afterDir = yield* cache.snapshot;

      yield* cache.invalidateMetadata('1');
      const afterMeta = yield* cache.snapshot;

      yield* cache.invalidateAll;
      const afterAll = yield* cache.snapshot;

      return { removedByPath, removedByDir, afterDir, afterMeta, afterAll };
    });

    const result = await Effect.runPromise(program);
    expect(resolveCount).toBe(3);
    expect(result.removedByPath).toBe(1);
    expect(result.removedByDir).toBe(1);
    expect(result.afterDir).toEqual({ executables: 1, metadata: 1 });
    expect(result.afterMeta).toEqual({ executables: 1, metadata: 0 });
    expect(result.afterAll).toEqual({ executables: 0, metadata: 0 });
  });

  it('re-resolves when validateExecutable reports a stale cached path', async () => {
    let calls = 0;
    let valid = true;

    const program = Effect.gen(function* () {
      const cache = yield* makeExecutableCache({
        resolveExecutable: () =>
          Effect.sync(() => {
            calls += 1;
            return `/cache/a/chrome-${calls}`;
          }),
        resolveMetadata: () => Effect.succeed({}),
        validateExecutable: () => Effect.sync(() => valid),
      });

      const first = yield* cache.getExecutable(baseKey);
      const hit = yield* cache.getExecutable(baseKey);
      valid = false;
      const invalidatedAndResolved = yield* cache.getExecutable(baseKey);

      return { first, hit, invalidatedAndResolved };
    });

    const result = await Effect.runPromise(program);
    expect(result.first).toBe('/cache/a/chrome-1');
    expect(result.hit).toBe('/cache/a/chrome-1');
    expect(result.invalidatedAndResolved).toBe('/cache/a/chrome-2');
    expect(calls).toBe(2);
  });

  it('provides the service via executableCacheLayer', async () => {
    const layer = executableCacheLayer({
      resolveExecutable: () => Effect.succeed('/layer/chrome'),
      resolveMetadata: (version) => Effect.succeed({ version }),
    });

    const path = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* ExecutableCache;
        return yield* cache.getExecutable(baseKey);
      }).pipe(Effect.provide(layer)),
    );

    expect(path).toBe('/layer/chrome');
  });
});
