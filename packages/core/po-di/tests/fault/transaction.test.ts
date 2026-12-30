import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { DiRealmMismatchError } from '../../src/dataTypes/DiRealmMismatchError';
import {
  DiTransactionCoordinator,
  DI_RUNTIME_INSTANCE_ID,
  DI_TX_PARTICIPANT_SYMBOL,
} from '../../src/exports/transaction';
function setup() {
  const owner = new DiTransactionCoordinator<boolean>((_, trusted) => trusted);
  const cell = owner.factory.createCell(0);
  const descriptor = { cell, expected: 0, next: 1 };
  const publish = (next: number) => {
    const tx = owner.begin();
    tx.prepareCommit([owner.factory.createSwap(cell, cell.read(), next)]);
    expect(tx.commit()).toBe(true);
  };
  return { owner, cell, descriptor, publish };
}
it('rejects ABA on structural read without publishing any write', () => {
  const { owner, cell, publish } = setup();
  const other = owner.factory.createCell(3);
  const tx = owner.begin();
  tx.observe(cell);
  tx.prepareCommit([owner.factory.createSwap(other, 3, 4)]);
  publish(1);
  publish(0);
  expect(tx.commit()).toBe(false);
  expect(other.read()).toBe(3);
});
it('reads descriptors once before linearization', () => {
  const { owner, descriptor, cell } = setup();
  const tx = owner.begin();
  const trap = vi.fn(Reflect.getOwnPropertyDescriptor);
  const proxy = Proxy.revocable<typeof descriptor>(descriptor, { getOwnPropertyDescriptor: trap });
  tx.prepareCommit([proxy.proxy]);
  proxy.revoke();
  expect(trap).toHaveBeenCalledTimes(3);
  expect(tx.commit()).toBe(true);
  expect(cell.read()).toBe(1);
});
it('fails closed on malformed descriptors, duplicate targets and reentrancy', () => {
  const { owner, descriptor, cell } = setup();
  const getter = vi.fn(() => 0);
  for (const swaps of [
    [Object.defineProperty({ ...descriptor }, 'next', { get: getter })],
    [descriptor, descriptor],
    [{ ...descriptor, cell: setup().cell }],
    [
      new Proxy(descriptor, {
        getPrototypeOf() {
          throw Error('trap');
        },
      }),
    ],
    [
      new Proxy(descriptor, {
        getPrototypeOf() {
          owner.begin().prepareCommit();
          return null;
        },
      }),
    ],
  ]) {
    const tx = owner.begin();
    expect(() => tx.prepareCommit(swaps)).toThrow();
    expect(() => tx.commit()).toThrow();
    expect(cell.read()).toBe(0);
  }
  expect(getter).not.toHaveBeenCalled();
});
it('checks provenance, runtime and cell ownership before staging and unwinds in reverse', async () => {
  const { owner, cell } = setup();
  const order: string[] = [];
  const stage = vi.fn(() => ({
    view: 1,
    prepareCommit: () => [],
    abort: () => {
      order.push('first');
    },
  }));
  const participant = { diRuntimeInstanceId: DI_RUNTIME_INSTANCE_ID, cells: [cell], [DI_TX_PARTICIPANT_SYMBOL]: stage };
  expect(() => owner.begin().stage('p', participant, false)).toThrow(/Untrusted/);
  expect(() => owner.begin().stage('p', { ...participant, diRuntimeInstanceId: Symbol() }, true)).toThrow(
    DiRealmMismatchError,
  );
  expect(() => owner.begin().stage('p', { ...participant, cells: [setup().cell] }, true)).toThrow(DiRealmMismatchError);
  expect(stage).not.toHaveBeenCalled();
  const tx = owner.begin();
  tx.stage('p', participant, true);
  tx.stage(
    'q',
    {
      ...participant,
      [DI_TX_PARTICIPANT_SYMBOL]: () => ({
        view: 2,
        prepareCommit: () => {
          throw Error('prepare');
        },
        abort: () => {
          order.push('second');
          throw Error('cleanup');
        },
      }),
    },
    true,
  );
  expect(() => tx.prepareCommit()).toThrow('prepare');
  expect(await tx.abort()).toHaveLength(1);
  expect(order).toEqual(['second', 'first']);
});
it('runs async abort sequentially in reverse and collects sync and async failures', async () => {
  const { owner, cell } = setup();
  const order: string[] = [];
  const makeParticipant = (label: string, failMode: 'none' | 'sync' | 'async') => ({
    diRuntimeInstanceId: DI_RUNTIME_INSTANCE_ID,
    cells: [cell],
    [DI_TX_PARTICIPANT_SYMBOL]: () => ({
      view: label,
      prepareCommit: () => [],
      abort: () => {
        order.push(label);
        if (failMode === 'sync') throw new Error('sync ' + label);
        if (failMode === 'async') return Promise.reject(new Error('async ' + label));
        return Promise.resolve();
      },
    }),
  });
  const tx = owner.begin();
  tx.stage('a', makeParticipant('a', 'sync'), true);
  tx.stage('b', makeParticipant('b', 'none'), true);
  tx.stage('c', makeParticipant('c', 'async'), true);
  const failures = await tx.abort();
  expect(order).toEqual(['c', 'b', 'a']);
  expect(failures).toHaveLength(2);
  expect((failures[0] as Error).message).toBe('async c');
  expect((failures[1] as Error).message).toBe('sync a');
});
it('runs postCommit hooks concurrently and reports settled outcomes once', async () => {
  const { owner, cell } = setup();
  const syncErr = new Error('sync afterCommit');
  const asyncErr = new Error('async afterCommit');
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const makeParticipant = (afterCommit: () => void | Promise<void>) => ({
    diRuntimeInstanceId: DI_RUNTIME_INSTANCE_ID,
    cells: [cell],
    [DI_TX_PARTICIPANT_SYMBOL]: () => ({
      view: 1,
      prepareCommit: () => [],
      abort: () => {},
      afterCommit,
    }),
  });
  const tx = owner.begin();
  tx.stage(
    'p1',
    makeParticipant(async () => {
      await firstStarted;
    }),
    true,
  );
  tx.stage(
    'p2',
    makeParticipant(() => {
      releaseFirst();
    }),
    true,
  );
  tx.stage(
    'p3',
    makeParticipant(() => {
      throw syncErr;
    }),
    true,
  );
  tx.stage(
    'p4',
    makeParticipant(() => Promise.reject(asyncErr)),
    true,
  );
  await expect(tx.postCommit()).rejects.toThrow('Transaction is open');
  tx.prepareCommit();
  expect(tx.commit()).toBe(true);
  const results = await tx.postCommit();
  expect(results).toEqual([
    { status: 'fulfilled', value: undefined },
    { status: 'fulfilled', value: undefined },
    { status: 'rejected', reason: syncErr },
    { status: 'rejected', reason: asyncErr },
  ]);
  expect(await tx.postCommit()).toEqual([]);
});
it('validates no-write fences and guards publication against synchronous reentry', () => {
  const { owner, cell, publish } = setup();
  const stale = owner.begin();
  stale.observe(cell);
  stale.prepareCommit();
  publish(1);
  publish(0);
  const callback = vi.fn(() => {
    expect(() => owner.factory.replace(cell, 0, 1)).toThrow('Reentrant DI transaction');
  });
  expect(stale.commit(Effect.sync(callback))).toBe(false);
  expect(callback).not.toHaveBeenCalled();
  const fresh = owner.begin();
  fresh.observe(cell);
  fresh.prepareCommit();
  const revision = owner.publication.revision;
  expect(fresh.commit(Effect.sync(callback))).toBe(true);
  expect(callback).toHaveBeenCalledOnce();
  expect(owner.publication.revision).toBe(revision + 1);
  expect(owner.factory.replace(cell, 0, 1)).toBe(true);
});
