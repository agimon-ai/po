import { Effect, Exit, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { DiNodeCell, type DiMountContext, type DiPreparedNode } from '../../src/services/diNodeCell';
import { DiProbation } from '../../src/services/diProbation';
import { DiTransactionCoordinator } from '../../src/services/diTransaction';

const recipe = (effectiveBuildIdentity: string) => ({
  effectiveBuildIdentity,
  packageName: 'pkg',
  snapshotHash: 'hash',
});
type Recipe = ReturnType<typeof recipe>;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function setup() {
  const coordinator = new DiTransactionCoordinator<unknown>(() => false);
  const node = (nodeKey: string) =>
    new DiNodeCell<Recipe, string>(coordinator, { scopeId: 'host', nodeKey, timeoutMs: 10 });
  const cell = node('p');
  const closed: string[] = [];
  const mount = async (r: Recipe, ctx: DiMountContext) => {
    ctx.own(() => {
      closed.push(r.effectiveBuildIdentity);
    });
    return r.effectiveBuildIdentity;
  };
  const commit = async (...stages: DiPreparedNode<Recipe, string>[]) => {
    const tx = coordinator.begin();
    tx.prepareCommit(stages.map((s) => s.swap));
    expect(tx.commit()).toBe(true);
    await Promise.all(stages.map((s) => s.afterCommit()));
  };
  return { coordinator, node, cell, closed, mount, commit };
}
it('publishes P and C together and invalidates both swaps if one is superseded after extraction', async () => {
  const { node, cell, coordinator, mount, commit, closed } = setup();
  const child = node('c');
  await commit(await cell.prepare(recipe('P1'), 'overlap', mount), await child.prepare(recipe('C1'), 'overlap', mount));
  const p = await cell.prepare(recipe('P2'), 'overlap', mount);
  const c = await child.prepare(recipe('C2'), 'overlap', mount);
  const tx = coordinator.begin();
  tx.prepareCommit([p.swap, c.swap]);
  await child.defer(recipe('C3'), ['missing']);
  expect(tx.commit()).toBe(false);
  await tx.abort();
  await p.abort();
  await c.abort();
  expect([cell.active?.value, child.active?.value]).toEqual(['P1', 'C1']);
  expect(closed).toEqual(['C2', 'P2']);
  expect(child.pending).toEqual({
    outcome: 'active_with_pending_replacement',
    pendingDesired: recipe('C3'),
    missingContracts: ['missing'],
  });
  await commit(await cell.prepare(recipe('P3'), 'overlap', mount), await child.prepare(recipe('C3'), 'overlap', mount));
  expect([cell.active?.value, child.active?.value]).toEqual(['P3', 'C3']);
  expect(child.pending).toBeUndefined();
});
it('interrupts staging, runs owned cleanup and skips obsolete queued mounts', async () => {
  const { cell, commit, mount, closed } = setup();
  expect((await cell.defer(recipe('A'), ['foo']))?.outcome).toBe('pending_initial');
  const started = deferred();
  const a = cell.prepare(recipe('A'), 'overlap', async (r, ctx) => {
    await mount(r, ctx);
    started.resolve();
    return new Promise<string>((_, reject) =>
      ctx.signal.addEventListener('abort', () => reject(new Error('interrupted'))),
    );
  });
  await started.promise;
  const skipped = vi.fn(mount);
  const b = cell.prepare(recipe('B'), 'overlap', skipped);
  const c = cell.prepare(recipe('C'), 'overlap', mount);
  await expect(a).rejects.toThrow('interrupted');
  await expect(b).rejects.toThrow();
  await commit(await c);
  expect(skipped).not.toHaveBeenCalled();
  expect(closed).toEqual(['A']);
});
it('rolls C back to confirmed A only for the exact generation and quarantines the effective identity', async () => {
  const { cell, mount, commit } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount, true));
  await commit(await cell.prepare(recipe('B'), 'overlap', mount));
  const b = cell.active!;
  await commit(await cell.prepare(recipe('C'), 'overlap', mount));
  const c = cell.active!;
  expect(cell.record(b, 'defect')).toBe('ignored');
  expect(cell.record({ ...c, scopeId: 'session' }, 'defect')).toBe('ignored');
  expect(cell.record(c, 'defect')).toBe('tripped');
  expect(() => cell.prepareRollback(b.generationId, 'overlap', mount)).toThrow('Stale');
  const rollback = await cell.prepareRollback(c.generationId, 'overlap', mount);
  if (!('swap' in rollback)) throw Error('unexpected refusal');
  await commit(rollback);
  expect(cell.active?.value).toBe('A');
  await expect(cell.prepare(recipe('C'), 'overlap', mount)).rejects.toThrow('Quarantined');
});
it.each([true, false])(
  'fences forward SQL across mount failure and later probation (mount fails: %s)',
  async (fail) => {
    const { cell, mount, commit } = setup();
    await commit(await cell.prepare(recipe('A'), 'overlap', mount, true));
    const b = cell.prepare(recipe('B'), 'stop-first', async (r, ctx) => {
      expect(cell.active).toBeUndefined();
      ctx.admitForwardMigration();
      if (fail) throw Error('sql');
      return mount(r, ctx);
    });
    if (fail) {
      await expect(b).rejects.toThrow('sql');
      expect(await cell.prepareRestore('stop-first', mount)).toEqual({ outcome: 'failed_lost', previous: 'lost' });
    } else await commit(await b);
    await commit(await cell.prepare(recipe('C'), 'overlap', mount));
    const c = cell.active!;
    cell.record(c, 'defect');
    expect(await cell.prepareRollback(c.generationId, 'overlap', mount)).toEqual({
      outcome: 'failed_lost',
      previous: 'lost',
    });
    expect(cell.active).toBeUndefined();
    await commit(await cell.prepare(recipe('D'), 'overlap', mount));
    for (let i = 0; i < 20; i++) cell.record(cell.active!, 'success');
    expect(cell.lineageForwardMigrationBarrier).toBe(false);
    expect(cell.lastConfirmedRecipe).toEqual(recipe('D'));
  },
);
it('fences a hung close, continues other cleanup and clears the ledger on late resolution', async () => {
  vi.useFakeTimers();
  try {
    const { cell, mount, commit, closed } = setup();
    const hung = deferred();
    await commit(
      await cell.prepare(recipe('A'), 'stop-first', async (r, ctx) => {
        const v = await mount(r, ctx);
        const scope = await Effect.runPromise(Scope.make());
        await Effect.runPromise(
          Scope.addFinalizer(
            scope,
            Effect.promise(() => hung.promise),
          ),
        );
        ctx.own(() => Effect.runPromise(Scope.close(scope, Exit.void)));
        return v;
      }),
    );
    const blocked = expect(cell.prepare(recipe('B'), 'stop-first', mount)).rejects.toThrow('Unresolved');
    await vi.advanceTimersByTimeAsync(10);
    await blocked;
    expect(closed).toEqual(['A']);
    expect(cell.unresolved).toEqual([{ generationId: 1, nodeKey: 'p', reason: 'timeout' }]);
    await expect(cell.prepare(recipe('B'), 'stop-first', mount)).rejects.toThrow('Unresolved');
    hung.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(cell.unresolved).toEqual([]);
    await commit(await cell.prepare(recipe('B'), 'stop-first', mount));
  } finally {
    vi.useRealTimers();
  }
});
it('keeps one live generation after 1000 replacements', async () => {
  const { cell, commit, mount, closed } = setup();
  for (let i = 0; i < 1000; i++) await commit(await cell.prepare(recipe(String(i)), 'overlap', mount));
  expect(closed).toHaveLength(999);
  expect(cell.unresolved).toEqual([]);
  await cell.stop();
  expect(closed).toHaveLength(1000);
});
it('attributes only unique live hashes and applies time, consecutive and rate thresholds', () => {
  const key = { scopeId: 's', nodeKey: 'p', generationId: 1 };
  const a = new DiProbation(key, recipe('a'), 0);
  const b = new DiProbation({ ...key, scopeId: 't' }, recipe('b'), 0);
  expect(DiProbation.uniqueMatch([a, b], 'pkg', 'hash')).toBeUndefined();
  expect(a.record(key, 'tick', 60000)).toBe('confirmed');
  expect(DiProbation.uniqueMatch([a, b], 'pkg', 'hash')).toEqual(b.key);
  for (let i = 0; i < 3; i++) b.record(b.key, 'failure', 1);
  expect(b.status).toBe('tripped');
  const c = new DiProbation(key, recipe('c'), 0);
  for (const kind of 'fsfsfsfsfs') c.record(key, kind === 'f' ? 'failure' : 'success', 1);
  expect(c.status).toBe('watching');
  expect(c.record(key, 'failure', 2)).toBe('tripped');
});

it('invalidates a staged copy of a newly quarantined build and retires both on rollback loss', async () => {
  const { cell, coordinator, mount, commit, closed } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const next = await cell.prepare(recipe('A'), 'overlap', mount);
  const tx = coordinator.begin();
  tx.prepareCommit([next.swap]);
  expect(cell.record(cell.active!, 'defect')).toBe('tripped');
  expect(tx.commit()).toBe(false);
  await tx.abort();
  expect(await cell.prepareRollback(1, 'overlap', mount)).toEqual({ outcome: 'failed_lost', previous: 'lost' });
  expect(cell.active).toBeUndefined();
  expect(closed).toEqual(['A', 'A']);
});

it('rejects a copy quarantined while its mount was pending', async () => {
  const { cell, mount, commit, closed } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const next = cell.prepare(recipe('A'), 'overlap', async (r, ctx) => {
    const value = await mount(r, ctx);
    cell.record(cell.active!, 'defect');
    return value;
  });
  await expect(next).rejects.toThrow('Quarantined');
  expect(closed).toEqual(['A']);
  await cell.stop();
});

it('stops during replacement even if the interrupted mount returns a value', async () => {
  const { cell, mount, commit, closed } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount, true));
  const started = deferred();
  const next = cell.prepare(recipe('B'), 'overlap', async (r, ctx) => {
    const value = await mount(r, ctx);
    started.resolve();
    await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
    return value;
  });
  await started.promise;
  await Promise.all([expect(next).rejects.toMatchObject({ name: 'AbortError' }), cell.stop()]);
  expect(closed).toEqual(['B', 'A']);
  expect(cell.state).toBe('retired');
});

it('retires a tripped generation when the confirmed fallback has the same quarantined identity', async () => {
  const { cell, mount, commit, closed } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount, true));
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const current = cell.active!;
  expect(cell.record(current, 'defect')).toBe('tripped');
  expect(await cell.prepareRollback(current.generationId, 'overlap', mount)).toEqual({
    outcome: 'failed_lost',
    previous: 'lost',
  });
  expect(cell.active).toBeUndefined();
  expect(cell.isQuarantined('A')).toBe(true);
  expect(closed).toEqual(['A', 'A']);
});

it('fences a burst of overlapping replacements behind failed candidate teardown', async () => {
  const { cell, mount, commit, closed } = setup();
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const gate = deferred();
  const staged = await cell.prepare(recipe('B'), 'overlap', async (r, ctx) => {
    const value = await mount(r, ctx);
    ctx.own(async () => {
      await gate.promise;
      throw Error('cleanup failed');
    });
    return value;
  });
  const closing = staged.abort();
  const attempted = vi.fn(mount);
  const burst = Array.from({ length: 100 }, (_, i) => cell.prepare(recipe(String(i)), 'overlap', attempted));
  const last = expect(burst.pop()!).rejects.toThrow('Unresolved retirement');
  const skipped = await Promise.allSettled(burst);
  expect(skipped.every((result) => result.status === 'rejected' && result.reason.name === 'AbortError')).toBe(true);
  gate.resolve();
  await Promise.all([closing, last]);
  expect(attempted).not.toHaveBeenCalled();
  expect(cell.unresolved).toEqual([{ generationId: 2, nodeKey: 'p', reason: 'failed' }]);
  expect(cell.active?.value).toBe('A');
  await cell.stop();
  expect(closed).toEqual(['B', 'A']);
});
