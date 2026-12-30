import { Effect, TxRef } from 'effect';
import { expect, it } from 'vitest';

import { DiGenerationGate } from '../../../src/exports/lifecycle';
import { DiTransactionCoordinator, DiPublicationOwner } from '../../../src/exports/transaction';

it('rejects stale publication without exposing accompanying readiness changes', () => {
  const coordinator = new DiTransactionCoordinator(() => false);
  const cell = coordinator.factory.createCell('old');
  const ready = Effect.runSync(TxRef.make(false));
  const tx = coordinator.begin();
  tx.prepareCommit([coordinator.factory.createSwap(cell, 'old', 'new')]);
  coordinator.factory.replace(cell, 'old', 'other');
  coordinator.factory.replace(cell, 'other', 'old');
  expect(tx.commit(TxRef.set(ready, true))).toBe(false);
  expect(Effect.runSync(TxRef.get(ready))).toBe(false);
  expect(cell.read()).toBe('old');
  expect(coordinator.publication.revision).toBe(2);
});

it('pins a unique generation vector and drains after scope exit', async () => {
  const owner = new DiPublicationOwner();
  const make = (nodeKey: string) =>
    new DiGenerationGate({
      scopeId: 's',
      nodeKey,
      generationId: 1,
      leaseDrainMs: 100,
      carrier: { current: () => undefined, run: (_, fn) => fn() },
    });
  const a = make('a');
  const b = make('b');
  const provider = owner.stage(b, [], 'first');
  expect(owner.metadata('s', 'b')).toBeUndefined();
  const consumer = owner.stage(a, [b, b]);
  expect(consumer.current()).toBe(false);
  owner.commit([], [], Effect.andThen(provider.publish, consumer.publish));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const lease = yield* consumer.lease();
        expect(lease.identities).toEqual([a.identity, b.identity]);
        expect(b.classACount).toBe(1);
      }),
    ),
  );
  expect([a.classACount, b.classACount]).toEqual([0, 0]);
  const replacement = owner.stage(make('b'), [], 'next');
  expect(owner.metadata('s', 'b')).toBe('first');
  owner.commit([], [], replacement.publish);
  provider.withdraw('dispose');
  expect(consumer.current()).toBe(false);
  expect(replacement.current()).toBe(true);
  expect(owner.metadata('s', 'b')).toBe('next');
  replacement.withdraw();
  expect(owner.readiness.readEntry(JSON.stringify(['s', 'b'])).kind).toBe('withdrawn');
  const closing = owner.stage(make('closing'));
  owner.commit([], [], closing.publish);
  closing.withdraw('dispose');
  expect(closing.current()).toBe(false);
  expect(owner.readiness.readEntry(JSON.stringify(['s', 'closing'])).kind).toBe('absent');
  expect(owner.metadata('s', 'b')).toBeUndefined();
  // A failed STM publication must leave direct metadata reads on the committed generation.
  const aborted = owner.stage(make('b'), [], 'aborted');
  expect(() => owner.commit([], [], Effect.andThen(aborted.publish, Effect.die('rollback')))).toThrow();
  expect(owner.metadata('s', 'b')).toBeUndefined();
  owner.commit([], [], aborted.publish);
  expect(owner.metadata('s', 'b')).toBe('aborted');
  owner.readiness.withdraw(JSON.stringify(['s', 'b']));
  expect(owner.metadata('s', 'b')).toBeUndefined();
});
