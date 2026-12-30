import { Deferred, Duration, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';

import { DiNodeCell, type DiMountContext, type DiPreparedNode } from '../../src/services/diNodeCell';
import { isDiExcludedInvocation } from '../../src/services/diProbation';
import { DiTransactionCoordinator } from '../../src/services/diTransaction';

const recipe = (effectiveBuildIdentity: string) => ({
  effectiveBuildIdentity,
  packageName: 'pkg',
  snapshotHash: 'hash',
});
type Recipe = ReturnType<typeof recipe>;

function setup(now?: () => number) {
  const coordinator = new DiTransactionCoordinator<unknown>(() => false);
  const node = (nodeKey: string) =>
    new DiNodeCell<Recipe, string>(coordinator, { scopeId: 'host', nodeKey, timeoutMs: 10, now });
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

it('never starts or graduates a dormant generation on wall-clock ticks alone', async () => {
  let time = 0;
  const { cell, mount, commit } = setup(() => time);
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const active = cell.active!;
  expect(active.probation.started).toBe(false);
  expect(active.probation.status).toBe('watching');

  time = 60_000;
  expect(cell.record(active, 'tick')).toBe('watching');
  time = 600_000;
  expect(cell.record(active, 'tick')).toBe('watching');
  expect(active.probation.started).toBe(false);
  expect(cell.lastConfirmedRecipe).toBeUndefined();

  // First qualifying execution evidence starts the probation clock.
  expect(cell.record(active, 'success')).toBe('watching');
  expect(active.probation.started).toBe(true);
  time = 660_000;
  expect(cell.record(active, 'tick')).toBe('confirmed');
  expect(cell.lastConfirmedRecipe).toEqual(recipe('A'));
  await cell.dispose();
});

it('excludes cancellation, withdrawal and admission refusal from probation and defects', async () => {
  expect(isDiExcludedInvocation('cancelled')).toBe(true);
  expect(isDiExcludedInvocation('withdrawn')).toBe(true);
  expect(isDiExcludedInvocation('admission_refused')).toBe(true);
  expect(isDiExcludedInvocation('success')).toBe(false);
  expect(isDiExcludedInvocation('failure')).toBe(false);
  expect(isDiExcludedInvocation('defect')).toBe(false);
  expect(isDiExcludedInvocation('tick')).toBe(false);

  const { cell, mount, commit } = setup(() => 0);
  await commit(await cell.prepare(recipe('A'), 'overlap', mount));
  const active = cell.active!;

  for (let i = 0; i < 20; i++) {
    expect(cell.record(active, 'cancelled')).toBe('ignored');
    expect(cell.record(active, 'withdrawn')).toBe('ignored');
    expect(cell.record(active, 'admission_refused')).toBe('ignored');
  }
  expect(active.probation.started).toBe(false);
  expect(active.probation.status).toBe('watching');
  expect(active.probation.counts).toEqual({ defects: 0, consecutive: 0, calls: 0, failures: 0 });
  expect(active.probation.excluded).toBe(60);
  await cell.dispose();
});

it('fences probation and rollback by incarnation across nodes sharing a numeric generation', async () => {
  const { node, mount, commit } = setup(() => 0);
  const first = node('p');
  const second = node('p');
  await commit(await first.prepare(recipe('A'), 'overlap', mount));
  await commit(await second.prepare(recipe('B'), 'overlap', mount));
  const firstKey = first.active!;
  const secondKey = second.active!;
  expect(firstKey.generationId).toBe(secondKey.generationId);
  expect(firstKey.incarnation).not.toBe(secondKey.incarnation);

  // Forged bare numeric key without incarnation cannot trip the active generation.
  expect(
    first.record(
      { scopeId: firstKey.scopeId, nodeKey: firstKey.nodeKey, generationId: firstKey.generationId },
      'defect',
    ),
  ).toBe('ignored');
  expect(first.record(secondKey, 'defect')).toBe('ignored');
  expect(() => first.prepareRollback(firstKey.generationId, 'overlap', mount, secondKey.incarnation)).toThrow(
    'Stale rollback',
  );
  expect(first.record(firstKey, 'defect')).toBe('tripped');

  await first.dispose();
  await second.dispose();
});

it('fences a hung close using Effect TestClock and Deferred without wall-clock sleeps', async () => {
  const { cell, mount, commit, closed } = setup(() => 0);
  await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const preparedA = yield* cell.prepareEffect(recipe('A'), 'stop-first', async (r, ctx) => {
        const value = await mount(r, ctx);
        ctx.own(() => Effect.runPromise(Deferred.await(gate)));
        return value;
      });
      yield* Effect.promise(() => commit(preparedA));

      const fiberB = yield* Effect.forkChild(cell.prepareEffect(recipe('B'), 'stop-first', mount));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(10));
      const exitB = yield* Fiber.await(fiberB);
      expect(Exit.isFailure(exitB)).toBe(true);
      expect(closed).toEqual(['A']);
      expect(cell.unresolved).toEqual([{ generationId: 1, nodeKey: 'p', reason: 'timeout' }]);
      expect(cell.supervisionStatus.retiringCount).toBe(1);

      yield* Deferred.succeed(gate, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(cell.unresolved).toEqual([]);
      expect(cell.supervisionStatus.retiringCount).toBe(0);

      const preparedB = yield* cell.prepareEffect(recipe('B'), 'stop-first', mount);
      yield* Effect.promise(() => commit(preparedB));
      expect(cell.active?.value).toBe('B');
      yield* cell.disposeEffect();
      expect(cell.supervisionStatus).toEqual({
        activeTransition: false,
        retiringCount: 0,
        backgroundCount: 0,
        disposed: true,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it('supervises keyed background fibers and clears all fibers on disposeEffect', async () => {
  const { cell, mount, commit } = setup(() => 0);
  await Effect.runPromise(
    Effect.gen(function* () {
      const prepared = yield* cell.prepareEffect(recipe('A'), 'overlap', mount);
      yield* Effect.promise(() => commit(prepared));
      yield* cell.runBackgroundEffect('probe', Effect.never);
      expect(cell.supervisionStatus.backgroundCount).toBe(1);
      yield* cell.stopBackgroundEffect('probe');
      expect(cell.supervisionStatus.backgroundCount).toBe(0);

      yield* cell.runBackgroundEffect('probe-2', Effect.never);
      expect(cell.supervisionStatus.backgroundCount).toBe(1);
      yield* cell.disposeEffect();
      expect(cell.supervisionStatus).toEqual({
        activeTransition: false,
        retiringCount: 0,
        backgroundCount: 0,
        disposed: true,
      });
    }),
  );
  await expect(cell.prepare(recipe('B'), 'overlap', mount)).rejects.toMatchObject({ name: 'AbortError' });
});

it('prepares closure rollback only when all generations match and aborts staged nodes on partial loss', async () => {
  const { node, mount, commit, closed } = setup(() => 0);
  const parent = node('parent');
  const child = node('child');
  await commit(
    await parent.prepare(recipe('P1'), 'overlap', mount, true),
    await child.prepare(recipe('C1'), 'overlap', mount, true),
  );
  await commit(
    await parent.prepare(recipe('P2'), 'overlap', mount),
    await child.prepare(recipe('C2'), 'overlap', mount),
  );
  const p2 = parent.active!;
  const c2 = child.active!;

  // Stale generation on any member fences the entire closure rollback before touching parent.
  await commit(await child.prepare(recipe('C3'), 'overlap', mount));
  await expect(
    DiNodeCell.prepareClosureRollback([
      { cell: parent, generationId: p2.generationId, incarnation: p2.incarnation, policy: 'overlap', mount },
      { cell: child, generationId: c2.generationId, incarnation: c2.incarnation, policy: 'overlap', mount },
    ]),
  ).rejects.toThrow('Stale rollback');
  expect(parent.active?.value).toBe('P2');

  const c3 = child.active!;
  const ok = await DiNodeCell.prepareClosureRollback([
    { cell: parent, generationId: p2.generationId, incarnation: p2.incarnation, policy: 'overlap', mount },
    { cell: child, generationId: c3.generationId, incarnation: c3.incarnation, policy: 'overlap', mount },
  ]);
  expect(ok.outcome).toBe('prepared');
  if (ok.outcome !== 'prepared') throw new Error('Expected prepared closure rollback');
  await commit(...ok.stages);
  expect([parent.active?.value, child.active?.value]).toEqual(['P1', 'C1']);
  expect(parent.active!.generationId).toBeGreaterThan(p2.generationId);
  expect(child.active!.generationId).toBeGreaterThan(c3.generationId);

  // When a member cannot restore, previously prepared stages are aborted cleanly.
  await commit(
    await parent.prepare(recipe('P4'), 'overlap', mount),
    await child.prepare(recipe('C1'), 'overlap', mount),
  );
  const p4 = parent.active!;
  const c4 = child.active!;
  expect(child.record(c4, 'defect')).toBe('tripped');
  const closedBefore = closed.length;
  const lost = await DiNodeCell.prepareClosureRollback([
    { cell: parent, generationId: p4.generationId, incarnation: p4.incarnation, policy: 'overlap', mount },
    { cell: child, generationId: c4.generationId, incarnation: c4.incarnation, policy: 'overlap', mount },
  ]);
  expect(lost).toEqual({ outcome: 'failed_lost', failedNodeKey: 'child' });
  expect(closed.length).toBeGreaterThan(closedBefore);

  await parent.dispose();
  await child.dispose();
});

it('coordinates deferEffect, stopEffect and rollback Effect methods with clean failure handling', async () => {
  const { node, mount, commit, closed } = setup(() => 0);
  const parent = node('parent');
  const child = node('child');
  await Effect.runPromise(
    Effect.gen(function* () {
      const deferred = yield* parent.deferEffect(recipe('P0'), ['dep']);
      expect(deferred?.outcome).toBe('pending_initial');
      const p1 = yield* parent.prepareEffect(recipe('P1'), 'overlap', mount, true);
      const c1 = yield* child.prepareEffect(recipe('C1'), 'overlap', mount, true);
      yield* Effect.promise(() => commit(p1, c1));

      const p2 = yield* parent.prepareEffect(recipe('P2'), 'overlap', mount);
      const c2 = yield* child.prepareEffect(recipe('C2'), 'overlap', mount);
      yield* Effect.promise(() => commit(p2, c2));

      const parentActive = parent.active!;
      const childActive = child.active!;
      const stale = yield* Effect.exit(
        parent.prepareRollbackEffect(parentActive.generationId, 'overlap', mount, childActive.incarnation),
      );
      expect(Exit.isFailure(stale)).toBe(true);

      const rollback = yield* DiNodeCell.prepareClosureRollbackEffect([
        {
          cell: parent,
          generationId: parentActive.generationId,
          incarnation: parentActive.incarnation,
          policy: 'overlap',
          mount,
        },
        {
          cell: child,
          generationId: childActive.generationId,
          incarnation: childActive.incarnation,
          policy: 'overlap',
          mount,
        },
      ]);
      expect(rollback.outcome).toBe('prepared');
      if (rollback.outcome !== 'prepared') expect.fail('Expected prepared closure rollback');
      yield* Effect.promise(() => commit(...rollback.stages));
      expect([parent.active?.value, child.active?.value]).toEqual(['P1', 'C1']);

      yield* parent.stopEffect();
      yield* child.stopEffect();
      expect(parent.state).toBe('retired');
      expect(child.state).toBe('retired');
      expect(closed).toContain('P1');
      expect(closed).toContain('C1');
      yield* parent.disposeEffect();
      yield* child.disposeEffect();
    }),
  );
});

it('handles synchronous throwing close steps as failed unresolved retirements and continues cleanup', async () => {
  const { cell, mount, commit, closed } = setup(() => 0);
  const closeFailure = new Error('sync close boom');
  await Effect.runPromise(
    Effect.gen(function* () {
      const prepared = yield* cell.prepareEffect(recipe('A'), 'stop-first', async (r, ctx) => {
        const value = await mount(r, ctx);
        ctx.own(() => {
          throw closeFailure;
        });
        return value;
      });
      yield* Effect.promise(() => commit(prepared));
      yield* cell.stopEffect();
      expect(cell.unresolved).toEqual([{ generationId: 1, nodeKey: 'p', reason: 'failed' }]);
      expect(closed).toEqual(['A']);
      yield* cell.disposeEffect();
    }),
  );
});
