import { Effect, Exit, Scope } from 'effect';
import { expect, it } from 'vitest';

import { makeSavedSessionServices } from '../../../../../src/server/headlessHub';
import { savedSessionPlacementKey } from '../../../../../src/server/savedSessionServices';

it('shares demand only for the same placement while keeping page readers independent of execution', async () => {
  const record = { sessionId: 'one', workspaceId: 'w', cwd: '/one', name: 'Test', createdAt: 'now' };
  let reads = 0;
  const opened: string[] = [];
  const closed: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make();
      const resolve = yield* Scope.provide(owner)(
        makeSavedSessionServices({
          reader: ({ cwd }) => {
            reads++;
            return (page: number) => [cwd, page];
          },
          open: ({ cwd }) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                opened.push(cwd);
                return cwd;
              }),
              () =>
                Effect.sync(() => {
                  closed.push(cwd);
                }),
            ),
        }),
      );
      const proxy = resolve(record);
      expect(resolve(record)).toBe(proxy);
      expect(reads).toBe(0);
      expect(yield* Effect.scoped(Effect.map(proxy.loader, (read) => read(2)))).toEqual(['/one', 2]);
      expect(opened).toEqual([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pair = yield* Effect.all([proxy.resource, proxy.resource], { concurrency: 'unbounded' });
          expect(pair).toEqual(['/one', '/one']);
          expect(opened).toEqual(['/one']);
          expect(yield* resolve({ ...record, cwd: '/two' }).resource).toBe('/two');
          expect(closed).toEqual([]);
        }),
      );
      expect(reads).toBe(1);
      expect(closed.sort()).toEqual(['/one', '/two']);
      yield* Scope.close(owner, Exit.void);
      expect(Exit.isFailure(yield* Effect.exit(Effect.scoped(proxy.resource)))).toBe(true);
      expect(opened).toEqual(['/one', '/two']);
    }),
  );
});

it('coalesces concurrent execution demands across distinct objects with identical placement', async () => {
  const first = { sessionId: 'same', workspaceId: 'w', cwd: '/repo', name: 'A', createdAt: 't1' };
  const second = { sessionId: 'same', workspaceId: 'w', cwd: '/repo', name: 'A', createdAt: 't2' };
  expect(savedSessionPlacementKey(first)).toBe(savedSessionPlacementKey(second));
  const changedWorkspace = { ...first, workspaceId: 'w2' };
  const changedRepo = { ...first, repoRoot: '/worktree' };
  expect(savedSessionPlacementKey(changedWorkspace)).not.toBe(savedSessionPlacementKey(first));
  expect(savedSessionPlacementKey(changedRepo)).not.toBe(savedSessionPlacementKey(first));

  let opened = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make();
      const resolve = yield* Scope.provide(owner)(
        makeSavedSessionServices({
          reader: (record) => record.cwd,
          open: (record) =>
            Effect.sync(() => {
              opened++;
              return `${record.workspaceId}:${record.cwd}:${opened}`;
            }),
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const [a, b] = yield* Effect.all([resolve(first).resource, resolve(second).resource], {
            concurrency: 'unbounded',
          });
          expect(a).toBe('w:/repo:1');
          expect(b).toBe('w:/repo:1');
          expect(opened).toBe(1);
          const other = yield* resolve(changedWorkspace).resource;
          expect(other).toBe('w2:/repo:2');
        }),
      );
      yield* Scope.close(owner, Exit.void);
    }),
  );
});

it('invalidates dormant placement recipes without opening runtimes', async () => {
  const record = { sessionId: 'dormant', workspaceId: 'w', cwd: '/dormant', name: 'Dormant', createdAt: 'now' };
  let reads = 0;
  let opens = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make();
      const resolve = yield* Scope.provide(owner)(
        makeSavedSessionServices({
          reader: () => {
            reads++;
            return reads;
          },
          open: () =>
            Effect.sync(() => {
              opens++;
              return opens;
            }),
        }),
      );
      expect(yield* Effect.scoped(resolve(record).loader)).toBe(1);
      expect(opens).toBe(0);
      yield* resolve.invalidate();
      expect(opens).toBe(0);
      expect(yield* Effect.scoped(resolve(record).loader)).toBe(2);
      expect(opens).toBe(0);
      expect(yield* Effect.scoped(resolve(record).resource)).toBe(1);
      yield* resolve.invalidate(record);
      expect(yield* Effect.scoped(resolve(record).resource)).toBe(2);
      yield* Scope.close(owner, Exit.void);
    }),
  );
});
