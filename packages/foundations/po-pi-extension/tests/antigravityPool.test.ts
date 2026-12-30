import { win32 } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Path, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, vi } from 'vitest';

import {
  makeAntigravityPool,
  makeAntigravityPoolWith,
  type AntigravityProcessSpec,
} from '../src/services/piExtensionHost/antigravityPool';

const providePath = Effect.provideService(Path.Path, createNodePlatform().path!);

const spec: AntigravityProcessSpec = {
  cwd: '/folder',
  home: '/home/.pi/agent/antigravity-bridge',
  command: 'agy',
  args: ['acp'],
  env: { PATH: '/bin' },
  idleTimeoutMs: 1000,
  context: {
    cwd: '/folder',
    workspaceId: 'workspace',
    homeDirectory: '/home',
    filesystemId: 'node:local',
    requestToken: {},
    environment: { PATH: '/bin' },
    files: {
      canonicalPath: async (path) => ({ ok: true, value: path === '/alias' ? '/folder' : path }),
      fileInfo: async (path) => ({ ok: true, value: { name: 'agy', path, kind: 'file', size: 1, mtimeMs: 0 } }),
      readTextFile: async () => ({ ok: true, value: '{}' }),
    },
  },
};

function child(connection = Promise.resolve()) {
  const listeners = new Set<() => void>();
  return {
    connection,
    listeners,
    draining: false,
    drain() {
      this.draining = true;
    },
    close: vi.fn(async () => {}),
    lose() {
      for (const listener of listeners) listener();
    },
    onLost(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

it('shares cold startup and expires only after the last release', async () => {
  const process = child();
  const start = vi.fn(() => process);
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* makeAntigravityPool;
      const [a, b] = yield* Effect.promise(() =>
        Promise.all([pool.acquire(spec, start), pool.acquire({ ...spec, cwd: '/alias' }, start)]),
      );
      expect(a?.process).toBe(b?.process);
      expect(start).toHaveBeenCalledTimes(1);
      yield* Effect.promise(() => a!.release());
      yield* TestClock.adjust(10_000);
      expect(process.close).not.toHaveBeenCalled();
      yield* Effect.promise(() => b!.release());
      yield* TestClock.adjust(999);
      expect(process.close).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(process.close).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, providePath, Effect.provide(TestClock.layer())),
  );
});

it('evicts failed startup and drains only its generation while tracking it for shutdown', async () => {
  const scope = Scope.makeUnsafe();
  const pool = await Effect.runPromise(
    Scope.provide(makeAntigravityPool, scope).pipe(Effect.provideService(Path.Path, createNodePlatform().path!)),
  );
  const starting = pool.acquire(spec, () => child(Promise.reject(new Error('startup failed'))));
  await expect(starting).rejects.toThrow();
  const old = child();
  const a = (await pool.acquire(spec, () => old))!;
  const b = (await pool.acquire(spec, () => {
    throw new Error('unexpected restart');
  }))!;
  await a.invalidate();
  await a.release();
  expect(old.close).not.toHaveBeenCalled();
  const replacement = child();
  const c = (await pool.acquire(spec, () => replacement))!;
  old.lose();
  const d = await pool.acquire(spec, () => {
    throw new Error('stale invalidation');
  });
  expect(d?.process).toBe(c.process);
  const other = child();
  expect((await pool.acquire({ ...spec, env: { ...spec.env, HOME: '/another' } }, () => other))?.process).toBe(other);
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(b.process).toBe(old);
  expect(old.close).toHaveBeenCalled();
  expect(replacement.close).toHaveBeenCalled();
  expect(other.close).toHaveBeenCalled();
  await expect(pool.acquire(spec, () => child())).rejects.toThrow('closed');
});

it('closes an unshared process at once on invalidation and removes the loss listener', async () => {
  const process = child();
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* makeAntigravityPool;
      const lease = yield* Effect.promise(() => pool.acquire(spec, () => process));
      expect(process.listeners.size).toBe(1);
      yield* Effect.promise(() => lease!.invalidate());
      expect(process.close).toHaveBeenCalledTimes(1);
      yield* Effect.promise(() => lease!.release());
    }).pipe(Effect.scoped, providePath, Effect.provide(TestClock.layer())),
  );
  expect(process.close).toHaveBeenCalledTimes(1);
  expect(process.listeners.size).toBe(0);
});

it('keeps a shared unhealthy worker for siblings only up to the 10 s drain cap', async () => {
  const process = child();
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* makeAntigravityPool;
      const a = yield* Effect.promise(() => pool.acquire(spec, () => process));
      const b = yield* Effect.promise(() => pool.acquire(spec, () => process));
      yield* Effect.promise(() => a!.invalidate());
      yield* TestClock.adjust(9_999);
      expect(process.close).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(process.close).toHaveBeenCalledTimes(1);
      yield* Effect.promise(() => Promise.all([a!.release(), b!.release()]));
    }).pipe(Effect.scoped, providePath, Effect.provide(TestClock.layer())),
  );
});

it('evicts the least recently used idle process to admit a new one and refuses when all are busy', async () => {
  const specFor = (cwd: string) => ({ ...spec, cwd, idleTimeoutMs: 60_000 });
  const [first, second, third, fourth] = [child(), child(), child(), child()];
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* makeAntigravityPoolWith({ capacity: 2 });
      const a = yield* Effect.promise(() => pool.acquire(specFor('/a'), () => first));
      yield* TestClock.adjust(10);
      const b = yield* Effect.promise(() => pool.acquire(specFor('/b'), () => second));
      yield* TestClock.adjust(10);
      yield* Effect.promise(() => b!.release());
      yield* TestClock.adjust(10);
      yield* Effect.promise(() => a!.release());
      // Both idle: /b went idle first, so it is evicted, and /a stays warm.
      const c = yield* Effect.promise(() => pool.acquire(specFor('/c'), () => third));
      expect(second.close).toHaveBeenCalledTimes(1);
      expect(first.close).not.toHaveBeenCalled();
      const again = yield* Effect.promise(() => pool.acquire(specFor('/a'), () => child()));
      expect(again?.process).toBe(first);
      const refused = yield* Effect.promise(() =>
        pool
          .acquire(specFor('/d'), () => fourth)
          .then(
            () => undefined,
            (error: unknown) => error,
          ),
      );
      expect(refused).toMatchObject({ _tag: 'BridgeError', reason: 'CapacityExhausted' });
      yield* Effect.promise(() => c!.release());
      const d = yield* Effect.promise(() => pool.acquire(specFor('/d'), () => fourth));
      expect(d?.process).toBe(fourth);
      expect(third.close).toHaveBeenCalledTimes(1);
      yield* Effect.promise(() => Promise.all([again!.release(), d!.release()]));
    }).pipe(Effect.scoped, providePath, Effect.provide(TestClock.layer())),
  );
});

it('splits Windows PATH on semicolons and resolves relative entries under the admitted drive', async () => {
  const path = Path.make({ ...createNodePlatform().path!, ...win32 });
  const cwd = 'C:/workspace';
  const home = 'D:/profile';
  const command = win32.resolve(cwd, 'tools', spec.command);
  const canonicalPath = vi.fn(async (value: string) => ({ ok: true as const, value }));
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* makeAntigravityPool;
      const lease = yield* Effect.promise(() =>
        pool.acquire(
          {
            ...spec,
            cwd,
            home,
            env: { PATH: 'tools;D:/other' },
            context: { ...spec.context, files: { ...spec.context.files, canonicalPath } },
          },
          () => child(),
        ),
      );
      expect(canonicalPath.mock.calls.map(([value]) => value)).toEqual([cwd, home, command]);
      yield* Effect.promise(() => lease!.release());
    }).pipe(Effect.scoped, Effect.provideService(Path.Path, path)),
  );
});
