import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { defineRoot, defineService } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { bindGenerationContext, makeGenerationGate } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { scopePlugin } from '../support/effectPlugin';

const api = defineServiceContract<{ id: number }>('test/workspace-api', { scope: 'workspace' });
function fixture() {
  let count = 0;
  const closed: number[] = [];
  const provider = defineEffectServerPlugin({
    name: 'provider',
    provides: { workspace: [api] },
    workspace: {
      contributions: {},
      roots: [
        defineRoot(Effect.void, {
          services: [
            defineService(
              api,
              Effect.gen(function* () {
                const id = ++count;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closed.push(id);
                  }),
                );
                return { id };
              }),
            ),
          ],
        }),
      ],
    },
    session: { roots: [], contributions: {} },
  });
  return { provider, closed };
}

it('starts providers first without a workspace and cleans up on disable', async () => {
  const { provider, closed } = fixture();
  const session = await PoServerScope.open('session');
  try {
    const seen: unknown[] = [];
    await session.install([
      scopePlugin(
        'consumer',
        (scope) => {
          seen.push(scope.resolve(api));
        },
        { inject: [api] },
      ),
      provider,
    ]);
    expect(seen).toEqual([{ id: 1 }]);
    expect(session.resolve(api)).toBe(seen[0]);
    expect(session.snapshot().services.find((service) => service.name === api.name)).toMatchObject({
      provenance: 'session-local-fallback',
      declaredScope: 'workspace',
      physicalScope: 'session',
    });
    await session.uninstall(['provider']);
    expect(session.resolve(api)).toBeUndefined();
    expect(closed).toEqual([1]);
  } finally {
    await session.dispose();
  }
});

it.each(['install', 'reload'] as const)('hands off live local providers and consumers via %s', async (method) => {
  const { provider, closed } = fixture();
  const workspace = await PoServerScope.open('workspace');
  const session = await PoServerScope.open('session', workspace);
  const other = await PoServerScope.open('session', workspace);
  try {
    const seen: unknown[] = [];
    await session.install([
      provider,
      scopePlugin(
        'consumer',
        (scope) => {
          seen.push(scope.resolve(api));
        },
        { inject: [api] },
      ),
    ]);
    expect(workspace.resolve(api)).toBeUndefined();
    expect(other.resolve(api)).toBeUndefined();
    expect(seen).toEqual([{ id: 1 }]);
    await workspace[method]([provider]);
    expect(seen).toEqual([{ id: 1 }, { id: 2 }]);
    expect(workspace.resolve(api)).toBe(seen[1]);
    expect(session.resolve(api)).toBe(seen[1]);
    await expect.poll(() => closed).toEqual([1]);
  } finally {
    await workspace.dispose();
  }
});

it('aborts the entire handoff if a dependent cannot remount', async () => {
  const { provider, closed } = fixture();
  const workspace = await PoServerScope.open('workspace');
  const session = await PoServerScope.open('session', workspace);
  try {
    await session.install([
      provider,
      scopePlugin(
        'reader',
        (scope) => {
          if (scope.resolve(api)?.id === 2) throw new Error('reject handoff');
        },
        { inject: [api] },
      ),
    ]);
    const original = session.resolve(api);
    await expect(workspace.install([provider])).rejects.toThrow();
    expect(workspace.resolve(api)).toBeUndefined();
    expect(session.resolve(api)).toBe(original);
    expect(closed).toEqual([2]);
  } finally {
    await workspace.dispose();
  }
});

it('refuses a conflicting ancestor build without bypassing the incumbent', async () => {
  const { provider } = fixture();
  const workspace = await PoServerScope.open('workspace');
  const session = await PoServerScope.open('session', workspace);
  try {
    await session.install([provider]);
    await expect(workspace.install([fixture().provider])).rejects.toThrow('Incompatible workspace handoff');
    expect(session.resolve(api)).toEqual({ id: 1 });
    expect(workspace.resolve(api)).toBeUndefined();
  } finally {
    await workspace.dispose();
  }
});

it('does not let a public provide or session-only layer masquerade as a fallback', async () => {
  const session = await PoServerScope.open('session');
  const failures: string[] = [];
  try {
    await session.install(
      [
        scopePlugin('manual', async (scope) => {
          await scope.provide(api, { id: 1 });
        }),
      ],
      { onPackageFailed: (f) => failures.push(f.reason) },
    );
    expect(failures.join()).toContain('cannot be provided');
    await session.install(
      [
        defineEffectServerPlugin({
          name: 'spoof',
          provides: { workspace: [api] },
          session: {
            contributions: {},
            roots: [defineRoot(Effect.void, { services: [defineService(api, Effect.succeed({ id: 2 }))] })],
          },
        }),
      ],
      { onPackageFailed: (f) => failures.push(f.reason) },
    );
    expect(failures.join()).toContain('Missing workspace implementation');
    expect(session.resolve(api)).toBeUndefined();
  } finally {
    await session.dispose();
  }
});

it('detects cycles through workspace-only providers before allocating roots', async () => {
  const session = await PoServerScope.open('session');
  const notices: string[] = [];
  let allocated = 0;
  const other = defineServiceContract<{ id: number }>('test/other', { scope: 'workspace' });
  const make = (name: string, out: typeof api, input: typeof api) =>
    defineEffectServerPlugin({
      name,
      provides: { workspace: [out] },
      workspace: {
        roots: [
          defineRoot(Effect.void, {
            inject: [input],
            services: [
              defineService(
                out,
                Effect.sync(() => ({ id: ++allocated })),
              ),
            ],
          }),
        ],
        contributions: {},
      },
    });
  try {
    await session.install([make('a', api, other), make('b', other, api)], { onNotice: (n) => notices.push(n) });
    expect(notices.join()).toContain('cycle');
    expect(allocated).toBe(0);
  } finally {
    await session.dispose();
  }
});

it('swaps visibility before the old fallback lease drains', async () => {
  bindGenerationContext(createNodePlatform().asyncContext);
  const { provider, closed } = fixture();
  const workspace = await PoServerScope.open('workspace');
  const session = await PoServerScope.open('session', workspace);
  const request = makeGenerationGate({ generationId: 57 }).admitRequest()!;
  try {
    await session.install([provider]);
    try {
      expect(request.run(() => session.resolve(api))).toEqual({ id: 1 });
      await workspace.install([provider]);
      expect(session.resolve(api)).toEqual({ id: 2 });
      expect(closed).toEqual([]);
    } finally {
      request.release();
    }
    await expect.poll(() => closed).toEqual([1]);
  } finally {
    await workspace.dispose();
  }
});
