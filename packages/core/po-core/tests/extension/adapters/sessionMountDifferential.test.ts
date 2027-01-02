import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it, vi } from 'vitest';

import { defineRoot, defineRoute } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { PoInvocation } from '../../../src/schemas/pluginAbi';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import { bindGenerationContext, makeGenerationGate } from '../../../src/server/generationGate';
import { mountLevel } from '../../../src/server/pluginMount';
import * as publication from '../../../src/server/pluginMountPublish';
import { PoServerScope } from '../../../src/server/serverScope';
import { resolveMountInjections } from '../../../src/server/serverScopeGrant';
import { SessionMounts } from '../../../src/server/sessionMounts';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

// Compare a single scoped root against the staged path, including registration rollback.
async function trace(reference: 'root' | 'stagedRoot' | 'staged' | 'direct', fail: boolean) {
  const events: string[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  bindGenerationContext(createNodePlatform().asyncContext!);
  const gate = makeGenerationGate();
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/repo', onNotice: vi.fn() } });
  const route = (basePath: string) =>
    defineRoute(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const invocation = yield* PoInvocation;
        return {
          basePath,
          start: () => {
            events.push('start:' + basePath);
            if (fail && basePath === 'second') throw new Error('registration refused');
            return {
              fetch: async () => {
                expect(gate.active).toBe(1);
                const result = await invocation.runExit(digest.digestHex(Digest.sha256, new Uint8Array()));
                return new Response(path.join('repo', basePath) + ':' + result._tag);
              },
              close: () => {
                events.push('close:' + basePath);
              },
            };
          },
        };
      }),
    );
  const finalized = vi.fn();
  const root = defineRoot(
    Effect.gen(function* () {
      const invocation = yield* PoInvocation;
      yield* Effect.addFinalizer(() => Effect.sync(() => finalized(invocation)));
      return {};
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'probe',
    session: {
      roots: reference === 'root' || reference === 'stagedRoot' ? [root] : [],
      contributions: { api: [route('first'), route('second')] },
    },
  });
  const abandoned = vi.fn();
  try {
    const mounting = mountLevel({
      plugin,
      ...(reference === 'staged' || reference === 'stagedRoot' ? { directSessionContext: false } : {}),
      level: 'session',
      base: Context.empty(),
      host,
      agent: undefined,
      share: {
        outer: () => [
          {
            context: Context.empty(),
            levels: new Set(['workspace']),
            acquire: () => {
              events.push('lease');
              return async () => {
                events.push('release');
              };
            },
          },
        ],
        run: () => () => {},
        acquire: async () => {
          throw new Error('unexpected share');
        },
      },
      provide: async (tag) => {
        events.push('provide:' + tag.key);
      },
      own: (cleanup) => cleanups.push(cleanup),
      signal: new AbortController().signal,
      gate,
      onAbandonFailure: abandoned,
    });
    if (fail) await expect(mounting).rejects.toThrow(/second.*was refused/);
    else {
      await mounting;
      expect(finalized).not.toHaveBeenCalled();
      const response = await host.handlerFor('first')!.fetch(new Request('http://localhost/first'));
      events.push(await response.text());
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    host.dispose();
  }
  expect(finalized).toHaveBeenCalledTimes(reference === 'root' || reference === 'stagedRoot' ? 1 : 0);
  expect(abandoned).not.toHaveBeenCalled();
  expect([gate.active, gate.borrowLeaseCount, vi.getTimerCount()]).toEqual([0, 0, 0]);
  return events;
}

it.each([false, true])('matches staged session contributions and cleanup (registration failure: %s)', async (fail) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const stage = vi.spyOn(publication, 'stageMountedLayer');
    const staged = await trace('root', fail);
    expect(staged).toEqual([
      'lease',
      'start:first',
      'start:second',
      ...(fail ? [] : ['repo/first:Success', 'close:second']),
      'close:first',
      'release',
    ]);
    expect(await trace('stagedRoot', fail)).toEqual(staged);
    expect(await trace('staged', fail)).toEqual(staged);
    expect(stage).toHaveBeenCalledTimes(3);
    expect(await trace('direct', fail)).toEqual(staged);
    expect(stage).toHaveBeenCalledTimes(3);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('bypasses the layer owner for fresh surface-only installs through the real scope', async () => {
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/repo', onNotice: vi.fn() } });
  const session = await PoServerScope.open('session');
  try {
    await session.serve({ host, platform: createNodePlatform() });
    const stage = vi.spyOn(publication, 'stageMountedLayer');
    const route = defineRoute(
      Effect.succeed({
        basePath: 'direct',
        start: () => ({ fetch: async () => new Response('direct'), close: () => undefined }),
      }),
    );
    await session.install([
      defineEffectServerPlugin({ name: 'direct', session: { roots: [], contributions: { api: [route] } } }),
    ]);
    expect(session.loadedPackages().map(({ packageName }) => packageName)).toContain('direct');
    expect(await (await host.handlerFor('direct')!.fetch(new Request('http://localhost/direct'))).text()).toBe(
      'direct',
    );
    expect(stage).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await session.dispose();
    host.dispose();
  }
});

it('isolates colliding sessions, delayed retirement and same-id wake across workspace boundaries', async () => {
  const left = await PoServerScope.open('workspace');
  const right = await PoServerScope.open('workspace');
  const hosts: ReturnType<typeof createPoServerHost>[] = [];
  const scopes: PoServerScope[] = [];
  const retiring = barrier();
  const finish = barrier();
  const attached = new Set<object>();
  const detached = vi.fn();
  const access = defineServiceContract<string>('test.session-access', { scope: 'session' });
  const probe = defineServiceContract<{ identity: string; cache: Map<string, string> }>('test.session-probe', {
    scope: 'session',
  });
  const build = (revision: number) =>
    scopePlugin(
      'probe',
      async (scope, host) => {
        const { workspaceId, sessionId, cwd, environment, internalToken } = host.context;
        const identity = [
          workspaceId,
          sessionId,
          cwd,
          environment?.policy,
          environment?.selection,
          internalToken,
          scope.resolve(access),
          revision,
        ].join(':');
        const value = { identity, cache: new Map<string, string>() };
        await scope.provide(probe, value);
        attached.add(value);
        return async () => {
          if (cwd === '/a' && revision === 1) {
            retiring.release();
            await finish.waiting;
          }
          detached(value);
          attached.delete(value);
        };
      },
      { inject: [access] },
    );
  const initial = build(1);
  async function open(parent: PoServerScope | undefined, sessionId: string, key: string, grant: string) {
    const host = createPoServerHost({
      scope: 'session',
      context: {
        scope: 'session',
        sessionId,
        ...(parent ? { workspaceId: parent === left ? 'left' : 'right' } : {}),
        cwd: '/' + key,
        environment: { policy: grant, selection: key },
        internalToken: 'token-' + key,
        onNotice: vi.fn(),
      },
    });
    hosts.push(host);
    const session = await PoServerScope.open('session', parent);
    scopes.push(session);
    await session.serve({ host, platform: createNodePlatform() });
    await session.bind(access, grant);
    await session.install([initial]);
    return session;
  }
  try {
    const [a, b, c, d] = await Promise.all([
      open(left, 'same', 'a', 'allow'),
      open(left, 'other', 'b', 'deny'),
      open(right, 'same', 'c', 'deny'),
      open(undefined, 'same', 'd', 'allow'),
    ] as const);
    const read = (scope: PoServerScope) => scope.resolve(probe)!;
    expect([a, b, c, d].map((s) => read(s).identity)).toEqual([
      'left:same:/a:allow:a:token-a:allow:1',
      'left:other:/b:deny:b:token-b:deny:1',
      'right:same:/c:deny:c:token-c:deny:1',
      ':same:/d:allow:d:token-d:allow:1',
    ]);
    expect(() => left.resolve(probe)).toThrow('cannot see');
    const previous = read(b);
    previous.cache.set('key', 'private');
    expect([a, c, d].every((s) => read(s).cache.size === 0)).toBe(true);
    await b.dispose();
    await b.dispose();
    expect(detached).toHaveBeenCalledOnce();
    const replacing = a.install([build(2)]);
    await Promise.race([retiring.waiting, replacing.then(() => retiring.waiting)]);
    const replacement = read(a);
    expect(replacement.identity).toMatch(/:2$/);
    expect(attached.size).toBe(4);
    finish.release();
    await replacing;
    expect(read(a)).toBe(replacement);
    expect(attached.has(replacement)).toBe(true);
    expect(attached.size).toBe(3);
    const awake = await open(left, 'other', 'b', 'deny');
    expect(read(awake)).not.toBe(previous);
    expect(read(awake).cache.size).toBe(0);
  } finally {
    finish.release();
    for (const scope of scopes) await scope.dispose();
    await left.dispose();
    await right.dispose();
    for (const host of hosts) host.dispose();
  }
  expect(attached.size).toBe(0);
  expect(detached).toHaveBeenCalledTimes(6);
});

it('reuses static edges across revisions but isolates replacement builds and workspaces', () => {
  const tag = defineServiceContract<string>('test.revision', { scope: 'session' });
  const build = () => scopePlugin('reader', async () => {}, { inject: [tag] });
  const plugin = build();
  const workspace = new SessionMounts();
  const initial = workspace.dependencies(plugin);
  const before = workspace.stats([plugin]);
  expect(before.entries).toBe(1);
  expect(before.bytes).toBeGreaterThan(0);
  for (let revision = 1; revision <= 100; revision++) {
    const edges = workspace.dependencies(plugin);
    expect(edges).toBe(initial);
    expect(resolveMountInjections(edges.required, [], false, () => revision)?.injected.get(tag.name)).toBe(revision);
  }
  expect(workspace.stats([plugin])).toEqual(before);
  expect(new SessionMounts().dependencies(plugin)).not.toBe(initial);
  const replacement = build();
  expect(workspace.dependencies(replacement)).not.toBe(initial);
  expect(workspace.stats([replacement])).toEqual({ ...before, rebuilds: 2 });
});
