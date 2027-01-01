import { expect, it } from 'vitest';

import {
  DiTree,
  DiScopeBindings,
  type DiBinding,
  type DiRebindOptions,
  type DiBindingOwner,
} from '../../src/exports/graph';
import { DiTransactionCoordinator } from '../../src/exports/transaction';
const owner = (scopeId: string, generationId = 1) => ({
  scopeId,
  generationId,
  owner: 'owner',
  packageName: 'consumer',
});
function borrow() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
function setup(options: DiRebindOptions = {}) {
  const coordinator = new DiTransactionCoordinator(() => false);
  const tree = new DiTree('t', 'h', coordinator);
  tree.add('w', 'h');
  tree.add('s', 'w');
  const bindings = new DiScopeBindings(tree, options);
  const log: string[] = [];
  const attach =
    (name: string) =>
    ({ bindingIdentity: { generationId } }: DiBinding) => {
      log.push(name + '+' + generationId);
      return () => {
        log.push(name + '-' + generationId);
      };
    };
  function begin() {
    const tx = coordinator.begin();
    const stage = bindings.begin(tx);
    return {
      stage,
      tx,
      prepare: (retiring: DiBindingOwner[] = [], revoked = false) => {
        const batch = stage.prepareCommit(retiring, revoked);
        tx.prepareCommit(batch.swaps);
        return batch;
      },
    };
  }
  const value = {};
  function publish(gen: number, scope = 'h', revoked = false) {
    const { stage, tx, prepare } = begin();
    stage.bind(scope, 'x', gen, value);
    const batch = prepare([], revoked);
    expect(tx.commit()).toBe(true);
    batch.notify();
    return batch;
  }
  return { tree, bindings, begin, publish, attach, log };
}

it('publishes only local overrides and follows the nearest surviving provider across scopes', () => {
  const { tree, bindings, begin, publish, attach, log } = setup();
  tree.add('sibling', 'w');
  publish(1);
  bindings.follow(owner('s'), 'x', attach('s'));
  bindings.follow(owner('sibling'), 'x', attach('other'));
  const { stage, tx, prepare } = begin();
  stage.bind('w', 'x', 2, 'workspace');
  stage.bind('s', 'x', 3, 'session');
  expect(stage.resolve('sibling', 'x')?.value).toBe('workspace');
  const batch = prepare();
  expect(bindings.local('s', 'x')).toBeUndefined();
  expect(tx.commit()).toBe(true);
  batch.notify();
  expect(bindings.resolve('s', 'x')?.value).toBe('session');
  expect(bindings.resolve('sibling', 'x')).toBe(bindings.local('w', 'x'));
  log.length = 0;
  publish(4, 'w');
  expect(log).toEqual(['other-2', 'other+4']);
  const next = begin();
  next.stage.withdraw('s', 'x');
  expect(next.stage.resolve('s', 'x')).toBe(bindings.local('w', 'x'));
  const removal = next.prepare();
  expect(next.tx.commit()).toBe(true);
  removal.notify();
  expect(log).toEqual(['other-2', 'other+4', 's-3', 's+4']);
  bindings.closeScope('s');
  expect(bindings.resolve('sibling', 'x')).toBe(bindings.local('w', 'x'));
});
it('uses winner tokens rather than value identity and retains independent injection counts', () => {
  const { publish, bindings: b, log, attach } = setup();
  expect(b.version('s', 'x')).toBe(0);
  publish(1);
  const first = b.resolve('s', 'x');
  const stop = b.follow(owner('s'), 'x', attach('s'));
  const release = b.retain('s', 1, 'x', 'inject');
  expect(b.references('s', 1, 'x')).toEqual({ follow: 1, inject: 1 });
  release();
  release();
  expect(b.references('s', 1, 'x')).toEqual({ follow: 1, inject: 0 });
  publish(2, 'w');
  publish(3);
  expect(b.resolve('s', 'x')?.value).toBe(first?.value);
  expect(b.version('s', 'x')).toBe(2);
  expect(log).toEqual(['s+1', 's-1', 's+2']);
  b.closeGeneration('s', 1);
  b.retain('s', 2, 'x', 'inject');
  stop();
  expect(b.references('s', 2, 'x').inject).toBe(1);
  b.closeScope('s');
  expect(b.references('s', 2, 'x').inject).toBe(0);
});
it('keeps tombstones local, reacts to staged changes, promotes without churn and retires once', () => {
  const { publish, bindings: b, log, attach, begin } = setup();
  publish(1);
  publish(2, 'w');
  b.follow(owner('s'), 'x', attach('old'));
  const { stage, prepare, tx } = begin();
  stage.withdraw('w', 'x');
  stage.follow(owner('s', 2), 'x', attach('new'));
  stage.bind('w', 'x', 3, {});
  expect(log).toEqual(['old+2', 'new+1', 'new-1', 'new+3']);
  const batch = prepare([owner('s')]);
  log.length = 0;
  expect(tx.commit()).toBe(true);
  expect(b.resolve('s', 'x')?.bindingIdentity.generationId).toBe(3);
  batch.notify();
  expect(log).toEqual([]);
  batch.retire();
  batch.retire();
  publish(4, 'w');
  expect(log).toEqual(['old-2', 'new-3', 'new+4']);
});
it('invalidates a staged absent read and follows unshadowed publications only until abort', () => {
  const { publish, log, attach, begin } = setup();
  const { stage, tx, prepare } = begin();
  expect(stage.resolve('s', 'x')).toBeUndefined();
  stage.follow(owner('s'), 'x', attach('c'));
  publish(1);
  stage.bind('w', 'x', 2, {});
  publish(3);
  prepare();
  expect(tx.commit()).toBe(false);
  stage.abort();
  publish(4);
  expect(log).toEqual(['c+1', 'c-1', 'c+2', 'c-2']);
});
it('fences ancestry ABA and registration after prepare', () => {
  const { tree, begin, bindings, attach } = setup();
  const a = begin();
  a.stage.resolve('s', 'x');
  a.prepare();
  tree.remove('s');
  tree.add('s', 'w');
  expect(a.tx.commit()).toBe(false);
  a.stage.abort();
  const b = begin();
  b.prepare();
  bindings.follow(owner('s'), 'x', attach('late'));
  expect(b.tx.commit()).toBe(false);
  b.stage.abort();
});
it('orders sync and leased work by depth despite faults, defers destructive cleanup and skips superseded targets', async () => {
  const gate = borrow();
  const errors: unknown[] = [];
  const {
    publish,
    bindings: b,
    log,
    attach,
  } = setup({ drainBorrows: () => gate.promise, onError: (e) => errors.push(e) });
  publish(1);
  b.followDeferredDestructive(owner('s'), 'x', attach('deferred'));
  b.followLeased(owner('s'), 'x', attach('s'));
  b.follow(owner('w'), 'x', () => () => {
    throw Error('failed');
  });
  b.follow(owner('h'), 'x', attach('h'));
  log.length = 0;
  const drain = publish(2).drain();
  await Promise.resolve();
  expect(log).toEqual(['h-1', 'h+2', 's-1', 's+2']);
  expect(errors).toHaveLength(1);
  const other = publish(3).drain();
  gate.resolve();
  await Promise.all([drain, other]);
  expect(log.slice(-2)).toEqual(['deferred-1', 'deferred+3']);
});
it('revocation bypasses outstanding drains; close detaches once', async () => {
  const gate = borrow();
  const { publish, bindings: b, log, attach } = setup({ drainBorrows: () => gate.promise });
  publish(1);
  const stop = b.followDeferredDestructive(owner('s'), 'x', attach('s'));
  const drain = publish(2).drain();
  await Promise.resolve();
  publish(3, 'h', true);
  stop();
  gate.resolve();
  await drain;
  expect(log).toEqual(['s+1', 's-1', 's+3', 's-3']);
});
it('can restore a previous local entry without allowing fabricated tokens', () => {
  const { bindings, begin, publish } = setup();
  publish(1);
  const previous = bindings.local('h', 'x')!;
  publish(2);
  const { stage, tx, prepare } = begin();
  expect(() => stage.restore('h', 'x', { ...previous })).toThrow('Foreign binding');
  stage.restore('h', 'x', previous);
  const batch = prepare();
  expect(tx.commit()).toBe(true);
  batch.notify();
  expect(bindings.resolve('s', 'x')).toBe(previous);
});
it('transitions deferred followers when drainBorrows exceeds the configured timeout', async () => {
  const gate = borrow();
  const { publish, bindings: b, log, attach } = setup({ drainBorrows: () => gate.promise, handoffDrainMs: 15 });
  publish(1);
  b.followDeferredDestructive(owner('s'), 'x', attach('deferred'));
  log.length = 0;
  await publish(2).drain();
  expect(log).toEqual(['deferred-1', 'deferred+2']);
  gate.resolve();
});
it('reports drainBorrows failures via onError and still transitions deferred followers', async () => {
  const errors: unknown[] = [];
  const boom = new Error('drain failed');
  const {
    publish,
    bindings: b,
    log,
    attach,
  } = setup({
    drainBorrows: () => Promise.reject(boom),
    onError: (error) => errors.push(error),
  });
  publish(1);
  b.followDeferredDestructive(owner('s'), 'x', attach('deferred'));
  log.length = 0;
  await publish(2).drain();
  expect(errors).toEqual([boom]);
  expect(log).toEqual(['deferred-1', 'deferred+2']);
});
it('cancels an active drainBorrows immediately on stop without waiting for the borrow or timeout', async () => {
  const gate = borrow();
  const started = borrow();
  const {
    publish,
    bindings: b,
    log,
    attach,
  } = setup({
    drainBorrows: () => {
      started.resolve();
      return gate.promise;
    },
    handoffDrainMs: 5000,
  });
  publish(1);
  const stop = b.followDeferredDestructive(owner('s'), 'x', attach('deferred'));
  const drain = publish(2).drain();
  await started.promise;
  stop();
  await drain;
  expect(log).toEqual(['deferred+1', 'deferred-1']);
  gate.resolve();
});
it('rejects drain before notify is called on a prepared stage', async () => {
  const { begin } = setup();
  const { stage, prepare } = begin();
  stage.bind('h', 'x', 1, {});
  const batch = prepare();
  await expect(batch.drain()).rejects.toThrow('Unpublished binding stage');
  stage.abort();
});
it('caches ancestry and skips unaffected versions and followers during prepareCommit', () => {
  const { tree, bindings: b, begin, attach, log } = setup();
  tree.add('s2', 'w');
  tree.add('s3', 'w');
  const tx0 = begin();
  tx0.stage.bind('s', 'x', 1, {});
  tx0.stage.bind('s2', 'x', 2, {});
  tx0.stage.bind('s3', 'y', 3, {});
  const b0 = tx0.prepare();
  expect(tx0.tx.commit()).toBe(true);
  b0.notify();
  b.version('s', 'x');
  b.version('s2', 'x');
  b.version('s3', 'y');
  const stop1 = b.follow(owner('s'), 'x', attach('s'));
  const stop2 = b.follow(owner('s2'), 'x', attach('s2'));
  const stop3 = b.follow(owner('s3'), 'y', attach('s3'));
  log.length = 0;
  const calls: string[] = [];
  const origAncestry = tree.ancestry.bind(tree);
  tree.ancestry = (scope, tx) => {
    calls.push(scope);
    return origAncestry(scope, tx);
  };
  try {
    const tx1 = begin();
    tx1.stage.withdraw('s', 'x');
    calls.length = 0;
    const b1 = tx1.prepare();
    expect(tx1.tx.commit()).toBe(true);
    b1.notify();
    // s3 only watches 'y', so its ancestry is never even queried; s2 is queried at most once.
    expect(calls.filter((scope) => scope === 's3')).toHaveLength(0);
    expect(calls.filter((scope) => scope === 's2').length).toBeLessThanOrEqual(1);
    expect(b.version('s', 'x')).toBe(2);
    expect(b.version('s2', 'x')).toBe(1);
    expect(b.version('s3', 'y')).toBe(1);
    expect(log).toEqual(['s-1']);
  } finally {
    tree.ancestry = origAncestry;
    stop1();
    stop2();
    stop3();
  }
});
it('isolates version buckets on conflict and resets only the closed scope', () => {
  const { tree, bindings, begin, publish } = setup();
  bindings.version('s', 'x');
  bindings.version('w', 'x');
  const stale = begin();
  stale.stage.bind('s', 'x', 1, {});
  stale.prepare();
  expect(bindings.version('s', 'x')).toBe(0);
  publish(2);
  expect(stale.tx.commit()).toBe(false);
  stale.stage.abort();
  publish(3);
  expect(bindings.version('s', 'x')).toBe(2);
  bindings.closeScope('s');
  tree.add('s', 'w');
  expect(bindings.version('s', 'x')).toBe(1);
  expect(bindings.version('w', 'x')).toBe(2);
});
it('does not leak a first absent version read into an already prepared publication', () => {
  const { bindings, begin } = setup();
  const { stage, prepare, tx } = begin();
  stage.bind('h', 'x', 1, {});
  const batch = prepare();
  expect(bindings.version('s', 'x')).toBe(0);
  expect(tx.commit()).toBe(true);
  batch.notify();
  expect(bindings.version('s', 'x')).toBe(1);
});
