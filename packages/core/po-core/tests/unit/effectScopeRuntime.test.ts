import { defineServiceContract } from '@agimon-ai/po-contract/serverContract';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { Context, Effect, Exit, Option, Scope } from 'effect';
import { expect, it } from 'vitest';

import { makeScopeRuntime } from '../../src/server/effectScopeRuntime';

const service = defineServiceContract<object>()('test/identity', { description: 'Identity', scope: 'host' });
const id = service.po.id;
const close = (scope: Scope.Closeable) => Effect.runSync(Scope.close(scope, Exit.void));

it('tracks nearest binding tokens across shadowing, same-object publication and rollback', () => {
  const runtime = makeScopeRuntime();
  const workspace = runtime.openWorkspace('w');
  const session = runtime.openSession('s', 'w');
  const first = Scope.makeUnsafe();
  const second = Scope.makeUnsafe();
  const ancestor = Scope.makeUnsafe();
  const value = {};
  const notices: number[] = [];
  runtime.subscribe((change) => {
    if (change.scope === session) notices.push(change.version);
  });
  const version = () => runtime.bindingVersion(session, id);
  Effect.runSync(Scope.provide(runtime.bind(workspace, service, value, 'provider'), first));
  const original = version();
  expect(original?.bindingToken).toBeTypeOf('symbol');
  expect(Option.getOrThrow(runtime.lookup(session, id)).bindingToken).toBe(original?.bindingToken);
  Effect.runSync(Scope.provide(runtime.bind('host', service, value, 'ancestor'), ancestor));
  expect(version()).toBe(original);
  expect(runtime.version(session, id)).toBe(1);
  Effect.runSync(Scope.provide(runtime.bind(workspace, service, value, 'provider'), second));
  expect(version()?.bindingToken).not.toBe(original?.bindingToken);
  close(second);
  expect(version()).toBe(original);
  close(ancestor);
  close(first);
  expect(version()).toBeUndefined();
  expect(notices).toEqual([1, 2, 3, 4]);
});

it('downgrades live inject edges to follow and fences late releases after scope reuse', () => {
  const runtime = makeScopeRuntime();
  const key = runtime.openWorkspace('w');
  const follow = Scope.makeUnsafe();
  const inject = Scope.makeUnsafe();
  const replacement = Scope.makeUnsafe();
  const kinds = () => runtime.snapshot().dependents.map((edge) => edge.kind);
  Effect.runSync(Scope.provide(runtime.dependOn('consumer', key, id, 'follow'), follow));
  Effect.runSync(Scope.provide(runtime.dependOn('consumer', key, id), inject));
  expect(kinds()).toEqual(['inject']);
  close(inject);
  expect(kinds()).toEqual(['follow']);
  Effect.runSync(Scope.provide(runtime.bind(key, service, {}, 'old'), follow));
  runtime.closeScope(key);
  expect(kinds()).toEqual([]);
  runtime.openWorkspace('w');
  Effect.runSync(Scope.provide(runtime.dependOn('consumer', key, id), replacement));
  Effect.runSync(Scope.provide(runtime.bind(key, service, {}, 'new'), replacement));
  close(follow);
  expect(kinds()).toEqual(['inject']);
  expect(Option.getOrThrow(runtime.lookup(key, id)).owner).toBe('new');
  close(replacement);
  expect(kinds()).toEqual([]);
});

it('publishes all winners and rollback stacks with participant cells before notifying', () => {
  const coordinator = new DiTransactionCoordinator(() => false);
  const runtime = makeScopeRuntime(coordinator);
  const workspace = runtime.openWorkspace('w');
  const first = Scope.makeUnsafe();
  const second = Scope.makeUnsafe();
  Effect.runSync(Scope.provide(runtime.bind('host', service, {}, 'original'), first));
  const original = runtime.bindingVersion('host', id);
  const cell = coordinator.factory.createCell(0);
  const seen: string[] = [];
  runtime.subscribe((change) => seen.push(change.scope + ':' + change.owner + ':' + cell.read()));
  const tx = coordinator.begin();
  const stage = runtime.prepareBindings(tx);
  const value = {};
  stage.bind(workspace, service, {}, 'near', second);
  stage.bind('host', service, value, 'outer', second);
  const batch = stage.prepareCommit();
  tx.prepareCommit([...batch.swaps, coordinator.factory.createSwap(cell, 0, 1)]);
  expect(runtime.bindingVersion(workspace, id)).toBe(original);
  expect(tx.commit()).toBe(true);
  expect(Option.getOrThrow(Context.getOption(runtime.services('host'), service))).toBe(value);
  expect(runtime.snapshot().scopes[0]?.bindings[0]?.queued).toBe(1);
  expect(Option.getOrThrow(runtime.lookup(workspace, id)).owner).toBe('near');
  expect(seen).toEqual([]);
  batch.notify();
  expect(seen).toEqual(['host:outer:1', 'workspace:w:near:1']);
  close(second);
  expect(runtime.bindingVersion(workspace, id)).toBe(original);
  close(first);
});

it('rejects a prepared wave when a candidate lifetime ends before commit', () => {
  const coordinator = new DiTransactionCoordinator(() => false);
  const runtime = makeScopeRuntime(coordinator);
  const lifetime = Scope.makeUnsafe();
  const tx = coordinator.begin();
  const stage = runtime.prepareBindings(tx);
  stage.bind('host', service, {}, 'cancelled', lifetime);
  const batch = stage.prepareCommit();
  tx.prepareCommit(batch.swaps);
  close(lifetime);
  expect(tx.commit()).toBe(false);
  stage.abort();
  expect(runtime.bindingVersion('host', id)).toBeUndefined();
  expect(runtime.snapshot().scopes[0]?.bindings).toEqual([]);
});

it('cannot resurrect a retired queued generation on a conflicting stack publication', () => {
  const coordinator = new DiTransactionCoordinator(() => false);
  const runtime = makeScopeRuntime(coordinator);
  const old = Scope.makeUnsafe();
  const current = Scope.makeUnsafe();
  const candidate = Scope.makeUnsafe();
  Effect.runSync(Scope.provide(runtime.bind('host', service, {}, 'old'), old));
  Effect.runSync(Scope.provide(runtime.bind('host', service, {}, 'current'), current));
  const tx = coordinator.begin();
  const stage = runtime.prepareBindings(tx);
  stage.bind('host', service, {}, 'candidate', candidate);
  tx.prepareCommit(stage.prepareCommit().swaps);
  close(old);
  expect(tx.commit()).toBe(false);
  stage.abort();
  close(candidate);
  expect(Option.getOrThrow(runtime.lookup('host', id)).owner).toBe('current');
  close(current);
  expect(runtime.bindingVersion('host', id)).toBeUndefined();
});
