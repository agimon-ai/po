import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { defineRoot, defineService } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { makeSharedDiscovery } from '../../src/extensions/sharedDiscovery';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { makeAdmittedSessionReadContext } from '../../src/server/savedSessionServices';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';

const key = {
  root: '/workspace',
  checkout: '/repo',
  fingerprint: 'config',
  compositionRevision: 'build',
  sourceRevision: '1',
};

it('binds only the authorized document and rejects mismatched or cancelled reads', async () => {
  const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'saved', createdAt: 'now' };
  const controller = new AbortController();
  const readDocument = vi.fn(async () => 'private');
  const input = { record, sessionId: 'one', workspaceId: 'w', signal: controller.signal, revision: '1', readDocument };
  expect(() => makeAdmittedSessionReadContext({ ...input, workspaceId: 'other' })).toThrow();
  expect(() => makeAdmittedSessionReadContext({ ...input, sessionId: 'two' })).toThrow();
  const context = makeAdmittedSessionReadContext(input);
  expect(Object.isFrozen(context)).toBe(true);
  expect(context).not.toHaveProperty('files');
  expect(context.artifactRoot).toBeUndefined();
  const pending = context.readDocument!();
  controller.abort();
  await expect(pending).rejects.toThrow();
  await expect(context.readDocument!()).rejects.toThrow();
  expect(readDocument).toHaveBeenCalledTimes(1);
  expect(readDocument).toHaveBeenCalledWith(controller.signal);
});

it('isolates borrower cancellation, retries failures and fences generation teardown', async () => {
  const owner = Scope.makeUnsafe();
  const events = vi.fn();
  const load = vi.fn(async () => 'ok').mockRejectedValueOnce(new Error('retry'));
  const cache = await Effect.runPromise(
    Scope.provide(makeSharedDiscovery({ capacity: 1, load, onDiscovery: events }), owner),
  );
  await expect(Effect.runPromise(cache.get(key))).rejects.toThrow('retry');
  const controller = new AbortController();
  const first = Effect.runPromise(cache.get(key), { signal: controller.signal });
  const sibling = Effect.runPromise(cache.get(key));
  controller.abort();
  await expect(first).rejects.toThrow();
  expect(await sibling).toBe('ok');
  expect(await Effect.runPromise(cache.get(key))).toBe('ok');
  expect(events.mock.calls.map(([result]) => result)).toEqual(['miss', 'miss', 'coalesced', 'hit']);
  expect(events.mock.calls.every(([, ms]) => ms >= 0)).toBe(true);
  for (const field of Object.keys(key)) await Effect.runPromise(cache.get({ ...key, [field]: 'changed' }));
  await Effect.runPromise(cache.get(key));
  expect(load).toHaveBeenCalledTimes(8);
  await Effect.runPromise(cache.invalidate);
  const stale = Effect.runPromise(cache.get(key));
  await Effect.runPromise(cache.invalidate);
  await expect(stale).rejects.toThrow();
  expect(await Effect.runPromise(cache.get(key))).toBe('ok');
  await Effect.runPromise(Scope.close(owner, Exit.void));
  await Effect.runPromise(cache.invalidate);
  await expect(Effect.runPromise(cache.get(key))).rejects.toThrow();
});

it('leases one workspace discovery across separately projected session roots', async () => {
  const load = vi.fn(async () => Object.freeze(['a', 'b']));
  const engine = makeSharedDiscovery({ load });
  type Engine = Effect.Success<typeof engine>;
  const inventory = defineServiceContract<Engine>('test/inventory', { scope: 'workspace' });
  const readers: (() => Promise<readonly string[]>)[] = [];
  const plugin = defineEffectServerPlugin({
    name: 'inventory',
    workspace: {
      roots: [defineRoot(Effect.void, { services: [defineService(inventory, engine)] })],
      contributions: {},
    },
    session: {
      roots: [
        defineRoot(
          Effect.gen(function* () {
            const service = yield* inventory;
            const admitted = readers.length ? 'b' : 'a';
            readers.push(async () => (await Effect.runPromise(service.get(key))).filter((item) => item === admitted));
          }),
        ),
      ],
      contributions: {},
    },
  });
  const workspace = await PoServerScope.open('workspace');
  const platform = createNodePlatform();
  const hosts = (['workspace', 'session', 'session'] as const).map((scope) =>
    createPoServerHost({ scope, context: { scope, cwd: '/repo', onNotice: vi.fn() } }),
  );
  try {
    await workspace.serve({ host: hosts[0]!, platform });
    await workspace.install([plugin]);
    const sessions = [];
    for (const host of hosts.slice(1)) {
      const session = await PoServerScope.open('session', workspace);
      await session.serve({ host, platform });
      await session.install([plugin]);
      sessions.push(session);
    }
    expect(await Promise.all(readers.map((read) => read()))).toEqual([['a'], ['b']]);
    await sessions[0]!.dispose();
    expect(await readers[1]!()).toEqual(['b']);
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    await workspace.dispose();
    for (const host of hosts) host.dispose();
  }
});
