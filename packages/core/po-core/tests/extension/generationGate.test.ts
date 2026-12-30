import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Cause, Context, Deferred, Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { bindGenerationContext } from '../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import { PluginGenerationFaultError } from '../../src/dataTypes/effectErrors';
import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import type { PoApiContext } from '../../src/schemas/packageApi';
import { PoInvocation } from '../../src/schemas/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '../../src/schemas/serverPlugin';
import {
  generationContext,
  leasedApi,
  leasedHost,
  leasedTool,
  makeGenerationGate,
} from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';
import type { PoServerInvocationReport } from '../../src/types/server/serverScope';

// Step 4: per-generation admission and lease drain, defect isolation and daemon attribution.

type Invocation = Context.Service.Shape<typeof PoInvocation>;

describe('generation gate', () => {
  it('pins injected providers through request release and unwinds partial admission', async () => {
    const first = makeGenerationGate();
    const provider = makeGenerationGate();
    const consumer = makeGenerationGate({ providers: [first, provider] });
    const request = consumer.admitRequest()!;
    const draining = provider.drain(1_000);
    expect(consumer.admitRequest()).toBeUndefined();
    expect(first.borrowLeaseCount).toBe(1);
    expect(provider.borrowLeaseCount).toBe(1);
    expect(provider.signal.aborted).toBe(false);
    request.release();
    expect(await draining).toEqual({ drained: true, abandoned: 0 });
    expect(first.borrowLeaseCount).toBe(0);
  });
  it('drains leases before aborting, and refuses new work once admission closed', async () => {
    const gate = makeGenerationGate();
    const release = gate.admitRequest()!.release;
    const draining = gate.drain(1_000);
    expect(gate.open).toBe(false);
    expect(gate.admitRequest()).toBeUndefined();
    expect(gate.signal.aborted).toBe(false);
    release();
    expect(await draining).toEqual({ drained: true, abandoned: 0 });
    expect(gate.signal.aborted).toBe(true);
  });

  it('aborts what still runs once the drain bound passes', async () => {
    const gate = makeGenerationGate();
    gate.admitRequest();
    expect(await gate.drain(10)).toEqual({ drained: false, abandoned: 1 });
    expect(gate.signal.aborted).toBe(true);
  });

  it('answers an API request that arrives after admission closed with a retryable 503', async () => {
    const context: PoApiContext = { scope: 'session', sessionId: 's', cwd: '/repo', onNotice: vi.fn() };
    const host = createPoServerHost({ scope: 'session', context });
    const gate = makeGenerationGate();
    leasedHost(host, gate).registerApi({
      basePath: 'a',
      start: () => ({ fetch: async () => new Response('ok'), close: () => undefined }),
    });
    expect(await (await host.handlerFor('a')!.fetch(new Request('http://x/'))).text()).toBe('ok');
    await gate.drain(0);
    const refused = await host.handlerFor('a')!.fetch(new Request('http://x/'));
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('1');
    expect(await refused.json()).toMatchObject({ code: 'reloading' });
  });
});

describe('defect isolation', () => {
  async function mounted(root: Effect.Effect<void, never, never> = Effect.void) {
    const context: PoApiContext = { scope: 'session', sessionId: 'faults', cwd: '/repo', onNotice: vi.fn() };
    const host = createPoServerHost({ scope: 'session', context });
    const scope = await PoServerScope.open('session');
    await scope.serve({ host, platform: createNodePlatform() });
    const reports: PoServerInvocationReport[] = [];
    let invocation: Invocation | undefined;
    const plugin = defineEffectServerPlugin({
      name: 'faulty',
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              yield* PO_SERVER_HOST_CONTRACT;
              invocation = yield* PoInvocation;
              yield* root;
            }),
          ),
        ],
        contributions: {},
      },
    });
    await scope.install([plugin], { onInvocation: (report) => reports.push(report) });
    return {
      reports,
      invocation: () => invocation!,
      close: async () => {
        await scope.dispose();
        host.dispose();
      },
    };
  }

  it('exposes mount readiness and stops background producers when their generation closes', async () => {
    const { invocation, close } = await mounted();
    const background = invocation().background!;
    try {
      await Effect.runPromise(background.ready);
      expect(background.signal.aborted).toBe(false);
    } finally {
      await close();
    }
    expect(background.signal.aborted).toBe(true);
    const work = vi.fn();
    expect(Exit.isFailure(await invocation().runExit(Effect.sync(work)))).toBe(true);
    expect(work).not.toHaveBeenCalled();
  });

  it('keeps an admitted invocation live after its sender settles, but refuses stale senders', async () => {
    const { invocation, close } = await mounted();
    try {
      const sender = makeGenerationGate().admitRequest()!;
      const provider = makeGenerationGate();
      const pending = sender.run(() =>
        invocation().runExit(
          Effect.promise(async () => {
            await Promise.resolve();
            return provider.admitBorrow();
          }),
        ),
      );
      const stale = sender.run(async () => {
        await Promise.resolve();
        return invocation().runExit(Effect.succeed(true));
      });
      sender.release();
      expect(await pending).toEqual(Exit.succeed(true));
      expect(provider.borrowLeaseCount).toBe(0);
      expect(Exit.isFailure(await stale)).toBe(true);
    } finally {
      await close();
    }
  });

  it.each(['before release', 'explicit signal'] as const)('keeps detached work cancellable: %s', async (when) => {
    const { invocation, close } = await mounted();
    const parent = new AbortController();
    const owner = new AbortController();
    const sender = makeGenerationGate().admitRequest(parent.signal)!;
    try {
      const pending = sender.run(() => invocation().runExit(Effect.never, { detached: true, signal: owner.signal }));
      if (when === 'before release') parent.abort();
      else {
        sender.release();
        owner.abort();
      }
      const exit = await pending;
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } finally {
      sender.release();
      await close();
    }
  });
  it('propagates sender cancellation to an independently admitted invocation', async () => {
    const { invocation, close } = await mounted();
    const controller = new AbortController();
    const sender = makeGenerationGate().admitRequest(controller.signal)!;
    try {
      const pending = sender.run(() => invocation().runExit(Effect.never));
      sender.release();
      controller.abort();
      const exit = await pending;
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } finally {
      await close();
    }
  });

  it('turns a defect into a typed fault for that caller only and reports it as a defect', async () => {
    const { reports, invocation, close } = await mounted();
    try {
      const exit = await invocation().runExit(Effect.die(new Error('boom')));
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(PluginGenerationFaultError);
      expect(await invocation().runExit(Effect.succeed('next'))).toEqual(Exit.succeed('next'));
      expect(reports.map(({ kind }) => kind)).toEqual(['defect', 'success']);
      // A typed failure stays the caller's own error and counts as a failure, not a defect.
      expect(await invocation().runExit(Effect.fail('typed'))).toEqual(Exit.fail('typed'));
      expect(reports.at(-1)?.kind).toBe('failure');
    } finally {
      await close();
    }
  });

  it('attributes a detached daemon defect to its generation', async () => {
    const { reports, invocation, close } = await mounted();
    try {
      await invocation().runExit(
        Effect.forkDetach(Effect.die(new Error('daemon'))).pipe(Effect.andThen(Effect.sleep(20))),
      );
      await vi.waitFor(() => expect(reports.some(({ kind }) => kind === 'defect')).toBe(true));
      expect(reports.find(({ kind }) => kind === 'defect')?.packageName).toBe('faulty');
    } finally {
      await close();
    }
  });

  it('defers leasedApi and leasedTool pre-entry behind pending publications and respects cancellation', async () => {
    const publication = Effect.runSync(Deferred.make<void>());
    let pending = true;
    const gate = makeGenerationGate({
      hasPendingPublications: () => pending,
      pendingPublications: () => Deferred.await(publication),
    });
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    leasedApi(
      {
        basePath: '/deferred',
        start: () => ({ fetch: fetchSpy, close: () => undefined }),
      } as never,
      gate,
    ).start({} as never);

    // Temporarily fail the initial synchronous admission via a stale/inactive parent? No: simulate
    // a closing provider whose admission opens only after publication settles via a custom provider check.
    let providerOpen = false;
    const gatedWithProvider = makeGenerationGate({
      providers: [{ admitBorrow: () => providerOpen }],
      hasPendingPublications: () => pending,
      pendingPublications: () => Deferred.await(publication),
    });
    const deferredApi = leasedApi(
      {
        basePath: '/deferred-provider',
        start: () => ({ fetch: fetchSpy, close: () => undefined }),
      } as never,
      gatedWithProvider,
    ).start({} as never);

    const cancel = new AbortController();
    const cancelledRes = deferredApi.fetch(
      new Request('http://localhost/deferred-provider', { signal: cancel.signal }),
      undefined as never,
    );
    cancel.abort('client_cancelled');
    expect((await cancelledRes).status).toBe(499);
    expect(fetchSpy).not.toHaveBeenCalled();

    const waitingRes = deferredApi.fetch(new Request('http://localhost/deferred-provider'), undefined as never);
    const toolSpy = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] }));
    const tool = leasedTool(
      {
        kind: 'portable',
        name: 'deferred-tool',
        description: 'test',
        parameters: {},
        execute: toolSpy,
      } as never,
      gatedWithProvider,
      { context: { onNotice: () => undefined } } as never,
      new AbortController().signal,
    );
    const toolCancel = new AbortController();
    const cancelledTool = (tool.execute as (...args: unknown[]) => Promise<{ isError?: boolean }>)(
      'call-cancel',
      {},
      toolCancel.signal,
      undefined,
      { cwd: '.', client: { notify: () => undefined } },
    );
    toolCancel.abort('tool_cancelled');
    await expect(cancelledTool).rejects.toBe('tool_cancelled');
    expect(toolSpy).not.toHaveBeenCalled();

    const waitingTool = (tool.execute as (...args: unknown[]) => Promise<{ isError?: boolean }>)(
      'call-ok',
      {},
      undefined,
      undefined,
      { cwd: '.', client: { notify: () => undefined } },
    );

    providerOpen = true;
    pending = false;
    Effect.runSync(Deferred.succeed(publication, undefined));

    expect((await waitingRes).status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect((await waitingTool).isError).toBeUndefined();
    expect(toolSpy).toHaveBeenCalledOnce();

    // Fast path with no pending publication never defers on stale ALS.
    const staleLease = await generationContext.run(
      {
        kind: 'request',
        scope: { active: false, signal: new AbortController().signal, onRelease: () => undefined } as never,
      },
      () => gate.admitRequestDeferred(),
    );
    expect(staleLease).toBeUndefined();
  });
});
