import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { bindGenerationContext } from '../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import type { PoApiContext } from '../../src/schemas/packageApi';
import { defineServiceContract, type PoServiceBindingMetadata } from '../../src/schemas/serverScope';
import { makeScopeRuntime, type PoScopeChange } from '../../src/server/effectScopeRuntime';
import { generationContext, makeGenerationGate } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';

// Step 2: package-only stacked bindings, batched notices and scoped follow().

interface Version {
  readonly version: string;
}

const A = defineServiceContract<Version>('test/binding-stack/a', { scope: 'session' });
const B = defineServiceContract<Version>('test/binding-stack/b', { scope: 'session' });

const owner = (packageName: string): PoServiceBindingMetadata => ({
  owner: { kind: 'package', packageName, origin: 'unknown' },
  contracts: [],
});

async function served(sessionId = 'stack') {
  const context: PoApiContext = { scope: 'session', sessionId, cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return {
    scope,
    close: async () => {
      await scope.dispose();
      host.dispose();
    },
  };
}

describe('package-only stacked bindings', () => {
  it('isolates binding listeners and their deferred work from a handed-off request', async () => {
    const { scope, close } = await served();
    const gate = makeGenerationGate();
    const observed: unknown[] = [];
    const stop = scope.watch(A.name, () => {
      observed.push(generationContext.current(), scope.resolve(A)?.version);
      queueMicrotask(() => observed.push(generationContext.current()));
    });
    try {
      const request = gate.request('reload', () => generationContext.current());
      if (request?.kind !== 'request') throw new Error('Expected a request context');
      expect(request.scope.active).toBe(false);
      await generationContext.run(request, async () => {
        await scope.bind(A, { version: 'new' }, owner('pkg-a'));
        expect(generationContext.current()).toBe(request);
      });
      expect(observed).toEqual([undefined, 'new', undefined]);
    } finally {
      stop();
      await close();
    }
  });

  it('keeps queued reload work independent of the request that submitted it', async () => {
    const { scope, close } = await served();
    const gate = makeGenerationGate();
    const plan = vi.fn(() => generationContext.current());
    try {
      const submitted = gate.request('reload', () => ({ work: scope.reload([], { onPlanReady: plan }) }));
      await submitted.work;
      expect(plan).toHaveReturnedWith(undefined);
    } finally {
      await close();
    }
  });
  it('stacks a package generation over its own previous binding and leaks no lifetime on overlap', async () => {
    const { scope, close } = await served();
    try {
      const seen: (string | undefined)[] = [];
      const stop = scope.watch(A.name, () => seen.push(scope.resolve(A)?.version));
      const unbindV1 = await scope.bind(A, { version: 'v1' }, owner('pkg-a'));
      const unbindV2 = await scope.bind(A, { version: 'v2' }, owner('pkg-a'));
      expect(scope.resolve(A)).toEqual({ version: 'v2' });
      // Retiring the superseded generation changes nothing visible.
      await unbindV1();
      expect(scope.resolve(A)).toEqual({ version: 'v2' });
      // A second call of a disposer is a no-op.
      await unbindV1();
      expect(scope.resolve(A)).toEqual({ version: 'v2' });
      await unbindV2();
      expect(scope.resolve(A)).toBeUndefined();
      expect(seen).toEqual(['v1', 'v2', undefined]);
      expect(
        scope.runtime
          .snapshot()
          .scopes.find((node) => node.key === scope.key)
          ?.bindings.filter((binding) => binding.tagId === A.name),
      ).toEqual([]);
      stop();
    } finally {
      await close();
    }
  });

  it('restores the older generation when the newer one ends first', async () => {
    const { scope, close } = await served();
    try {
      await scope.bind(A, { version: 'v1' }, owner('pkg-a'));
      const unbindV2 = await scope.bind(A, { version: 'v2' }, owner('pkg-a'));
      await unbindV2();
      expect(scope.resolve(A)).toEqual({ version: 'v1' });
    } finally {
      await close();
    }
  });

  it('still refuses a duplicate from another package or from the host', async () => {
    const { scope, close } = await served();
    try {
      await scope.bind(A, { version: 'v1' }, owner('pkg-a'));
      await expect(scope.bind(A, { version: 'x' }, owner('pkg-b'))).rejects.toThrow(/already provided/);
      await expect(scope.bind(A, { version: 'host' })).rejects.toThrow(/already provided/);
      await scope.bind(B, { version: 'host' });
      await expect(scope.bind(B, { version: 'host-2' })).rejects.toThrow(/already provided/);
      await expect(scope.bind(B, { version: 'pkg' }, owner('pkg-a'))).rejects.toThrow(/already provided/);
    } finally {
      await close();
    }
  });

  it('closes every stacked lifetime when the scope disposes', async () => {
    const { scope, close } = await served();
    await scope.bind(A, { version: 'v1' }, owner('pkg-a'));
    await scope.bind(A, { version: 'v2' }, owner('pkg-a'));
    const runtime = scope.runtime;
    await close();
    expect(runtime.snapshot().scopes.find((node) => node.key === scope.key)).toBeUndefined();
  });
});

describe('scope runtime batch', () => {
  it('emits one notice per affected tag after a multi-contract batch, with no intermediate state', async () => {
    const runtime = makeScopeRuntime();
    runtime.openWorkspace('w');
    runtime.openSession('s', 'w');
    const notices: PoScopeChange[] = [];
    runtime.subscribe((change) => notices.push(change));
    const tagA = A as never;
    const tagB = B as never;
    const lifetime = Scope.makeUnsafe();
    await Effect.runPromise(
      Scope.provide(
        runtime.batch(
          Effect.gen(function* () {
            yield* runtime.bind('session:s', tagA, { version: 'v1' }, 'pkg-a');
            yield* runtime.bind('session:s', tagB, { version: 'v1' }, 'pkg-a');
            // Nothing is announced until the batch commits.
            expect(notices).toEqual([]);
          }),
        ),
        lifetime,
      ),
    );
    expect(notices.map((notice) => notice.tagId).sort()).toEqual([A.name, B.name].sort());
    notices.length = 0;
    // A rebinding that ends where it started inside one batch announces nothing.
    const swap = Scope.makeUnsafe();
    await Effect.runPromise(
      runtime.batch(
        Effect.gen(function* () {
          yield* Scope.provide(runtime.bind('session:s', tagA, { version: 'v2' }, 'pkg-a'), swap);
          yield* Scope.close(swap, Exit.void);
        }),
      ),
    );
    expect(notices).toEqual([]);
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    expect(notices.map((notice) => notice.tagId).sort()).toEqual([A.name, B.name].sort());
  });
});

describe('scoped follow', () => {
  it('never wakes for a sibling scope and never attaches undefined during a same-package swap', async () => {
    const context: PoApiContext = { scope: 'workspace', workspaceId: 'w', cwd: '/repo', onNotice: vi.fn() };
    const host = createPoServerHost({ scope: 'workspace', context });
    const workspace = await PoServerScope.open('workspace');
    await workspace.serve({ host, platform: createNodePlatform() });
    const left = await PoServerScope.open('session', workspace);
    const right = await PoServerScope.open('session', workspace);
    try {
      const events: string[] = [];
      left.follow(A, (value) => {
        events.push(`attach ${value.version}`);
        return () => events.push(`detach ${value.version}`);
      });
      const unbindRight = await right.bind(A, { version: 'right' }, owner('pkg-a'));
      expect(events).toEqual([]);
      const unbindV1 = await left.bind(A, { version: 'v1' }, owner('pkg-a'));
      await left.bind(A, { version: 'v2' }, owner('pkg-a'));
      await unbindV1();
      await unbindRight();
      expect(events).toEqual(['attach v1', 'detach v1', 'attach v2']);
    } finally {
      await workspace.dispose();
      host.dispose();
    }
  });
});
