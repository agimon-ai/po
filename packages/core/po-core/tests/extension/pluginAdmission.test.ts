import { DiReloadingError } from '@agimon-ai/po-di/lifecycle';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Deferred, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { PoHeadlessHook, PoHeadlessHostService } from '../../src/schemas/headless';
import type { PoApi, PoApiContext, PoApiHandler } from '../../src/schemas/packageApi';
import { bindGenerationContext, makeGenerationGate } from '../../src/server/generationGate';
import { registerStaged } from '../../src/server/pluginMountPublish';
import { createPoServerHost } from '../../src/services/serverHost';

bindGenerationContext(createNodePlatform().asyncContext);

function makeAgentHost() {
  const hooks: PoHeadlessHook[] = [];
  const registration = { dispose: () => undefined, mounted: true };
  const agent = {
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return registration;
    },
    registerTool: () => registration,
    registerToolRestriction: () => registration,
    registerResource: () => registration,
    registerCommand: () => registration,
    registerActivity: () => registration,
  } as unknown as PoHeadlessHostService;
  return { agent, hooks };
}

function makeApi(basePath: string, fetchSpy: PoApiHandler['fetch']): PoApi {
  return {
    basePath,
    start: () => ({ fetch: fetchSpy, close: () => undefined }),
  } as unknown as PoApi;
}

describe('pluginMountPublish generation admission for API and hook registration', () => {
  it('keeps committed synchronous hooks synchronous and releases the lease immediately', async () => {
    const gate = makeGenerationGate({ generationId: 1 });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const hookSpy = vi.fn(() => ({ systemPrompt: 'sync' }));
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        hooks: [
          {
            event: 'before_agent_start',
            name: 'sync-hook',
            handle: hookSpy,
          } as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'sync-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: new AbortController().signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => true,
    );

    const result = hooks[0]!.handle({} as never, { signal: new AbortController().signal } as never);
    expect(result).toEqual({ systemPrompt: 'sync' });
    expect(hookSpy).toHaveBeenCalledOnce();
    expect(gate.active).toBe(0);
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('defers overlapping API and hook calls behind pending publications, preserves cancellation, and avoids replay', async () => {
    const publication = Deferred.makeUnsafe<void>();
    let pending = true;
    let providerOpen = false;
    let committed = false;

    const gate = makeGenerationGate({
      generationId: 2,
      providers: [{ admitBorrow: () => providerOpen }],
      hasPendingPublications: () => pending,
      pendingPublications: () => Deferred.await(publication),
    });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    const hookSpy = vi.fn(async () => ({ systemPrompt: 'deferred' }));
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        api: [makeApi('overlap', fetchSpy)],
        hooks: [
          {
            event: 'before_agent_start',
            name: 'overlap-hook',
            handle: hookSpy,
          } as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'overlap-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: new AbortController().signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => committed,
    );

    const apiHandler = host.handlerFor('overlap')!;
    const hook = hooks[0]!;

    // Overlapping calls while publication is pending and provider is closed.
    const cancelledApiController = new AbortController();
    const cancelledApi = apiHandler.fetch(
      new Request('http://localhost/overlap', { signal: cancelledApiController.signal }),
      {} as never,
    );
    const waitingApi = apiHandler.fetch(new Request('http://localhost/overlap'), {} as never);

    const cancelledHookController = new AbortController();
    const cancelledHook = hook.handle({} as never, { signal: cancelledHookController.signal } as never);
    const waitingHook = hook.handle({} as never, { signal: new AbortController().signal } as never);

    // Neither handler has entered and no request leases are held while waiting.
    expect(gate.active).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hookSpy).not.toHaveBeenCalled();

    // Cancel the cancellable API and hook calls while publication is still pending.
    cancelledApiController.abort('api_cancelled');
    cancelledHookController.abort('hook_cancelled');
    expect((await cancelledApi).status).toBe(499);
    await expect(cancelledHook).rejects.toBe('hook_cancelled');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hookSpy).not.toHaveBeenCalled();

    // Complete publication and commit generation.
    providerOpen = true;
    pending = false;
    committed = true;
    Effect.runSync(Deferred.succeed(publication, undefined));

    const apiResponse = await waitingApi;
    expect(apiResponse.status).toBe(200);
    expect(await apiResponse.text()).toBe('ok');
    expect(await waitingHook).toEqual({ systemPrompt: 'deferred' });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(hookSpy).toHaveBeenCalledOnce();
    expect(gate.active).toBe(0);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('never invokes API or hook when a replacement aborts or stays uncommitted', async () => {
    const publication = Deferred.makeUnsafe<void>();
    let pending = true;
    const providerOpen = false;
    const committed = false;

    const gate = makeGenerationGate({
      generationId: 3,
      providers: [{ admitBorrow: () => providerOpen }],
      hasPendingPublications: () => pending,
      pendingPublications: () => Deferred.await(publication),
    });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const fetchSpy = vi.fn(async () => new Response('stale', { status: 200 }));
    const hookSpy = vi.fn(async () => ({ systemPrompt: 'stale' }));
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        api: [makeApi('aborted', fetchSpy)],
        hooks: [
          {
            event: 'before_agent_start',
            name: 'aborted-hook',
            handle: hookSpy,
          } as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'aborted-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: new AbortController().signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => committed,
    );

    const apiPromise = host.handlerFor('aborted')!.fetch(new Request('http://localhost/aborted'), {} as never);
    const hookPromise = hooks[0]!.handle({} as never, { signal: new AbortController().signal } as never);

    pending = false;
    Effect.runSync(Deferred.succeed(publication, undefined));

    expect((await apiPromise).status).toBe(503);
    await expect(hookPromise).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hookSpy).not.toHaveBeenCalled();
    expect(gate.active).toBe(0);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('rejects immediately with DiReloadingError when a bare gate admits an uncommitted generation', async () => {
    const gate = makeGenerationGate({ generationId: 4 });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const fetchSpy = vi.fn(async () => new Response('stale', { status: 200 }));
    const hookSpy = vi.fn(() => ({ systemPrompt: 'stale' }));
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        api: [makeApi('uncommitted', fetchSpy)],
        hooks: [
          {
            event: 'before_agent_start',
            name: 'uncommitted-hook',
            handle: hookSpy,
          } as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'uncommitted-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: new AbortController().signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => false,
    );

    await expect(
      host.handlerFor('uncommitted')!.fetch(new Request('http://localhost/uncommitted'), {} as never),
    ).rejects.toBeInstanceOf(DiReloadingError);
    expect(() => hooks[0]!.handle({} as never, { signal: new AbortController().signal } as never)).toThrow(
      DiReloadingError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hookSpy).not.toHaveBeenCalled();
    expect(gate.active).toBe(0);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('forwards the generation-lease AbortSignal into mounted hooks with a caller signal and refuses replay on retirement', async () => {
    const gate = makeGenerationGate({ generationId: 5 });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const mountController = new AbortController();
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    let observedSignal: AbortSignal | undefined;
    let observedMarker: string | undefined;
    const hookSpy = vi.fn(async (_event: unknown, context: { signal?: AbortSignal; marker?: string }) => {
      observedSignal = context.signal;
      observedMarker = context.marker;
      Effect.runSync(Deferred.succeed(started, undefined));
      await Effect.runPromise(Deferred.await(finish));
      return { systemPrompt: 'leased' };
    });
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        hooks: [
          {
            event: 'before_agent_start',
            name: 'leased-caller-signal-hook',
            handle: hookSpy,
          } as unknown as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'leased-caller-signal-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: mountController.signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => true,
    );

    const callerController = new AbortController();
    const pending = hooks[0]!.handle({} as never, { signal: callerController.signal, marker: 'preserved' } as never);
    await Effect.runPromise(Deferred.await(started));

    expect(observedMarker).toBe('preserved');
    expect(observedSignal).toBeDefined();
    expect(observedSignal).not.toBe(callerController.signal);
    expect(observedSignal?.aborted).toBe(false);

    // Retiring the gate aborts the forwarded lease signal even while the caller signal remains live.
    const drained = await gate.drain(0);
    expect(drained).toEqual({ drained: false, abandoned: 1 });
    expect(callerController.signal.aborted).toBe(false);
    expect(observedSignal?.aborted).toBe(true);

    // Once retired, new calls reject synchronously without replaying the hook handler.
    expect(() => hooks[0]!.handle({} as never, { signal: new AbortController().signal } as never)).toThrow();
    expect(hookSpy).toHaveBeenCalledOnce();

    Effect.runSync(Deferred.succeed(finish, undefined));
    await expect(pending).resolves.toEqual({ systemPrompt: 'leased' });
    expect(hookSpy).toHaveBeenCalledOnce();
    expect(gate.active).toBe(0);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('forwards the generation-lease AbortSignal into mounted hooks without a caller signal', async () => {
    const gate = makeGenerationGate({ generationId: 6 });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    const { agent, hooks } = makeAgentHost();
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    let observedSignal: AbortSignal | undefined;
    const hookSpy = vi.fn(async (_event: unknown, context: { signal?: AbortSignal }) => {
      observedSignal = context.signal;
      Effect.runSync(Deferred.succeed(started, undefined));
      await Effect.runPromise(Deferred.await(finish));
      return { systemPrompt: 'no-caller-signal' };
    });
    const cleanups: (() => void | Promise<void>)[] = [];

    await registerStaged(
      {
        hooks: [
          {
            event: 'before_agent_start',
            name: 'leased-no-caller-signal-hook',
            handle: hookSpy,
          } as unknown as PoHeadlessHook,
        ],
      },
      {
        plugin: { name: 'leased-no-caller-signal-plugin' },
        level: 'session',
        host,
        agent,
        own: (fn) => cleanups.push(fn),
        signal: new AbortController().signal,
        gate,
        onAbandonFailure: () => undefined,
      },
      () => true,
    );

    const pending = hooks[0]!.handle({} as never, {} as never);
    await Effect.runPromise(Deferred.await(started));

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    const drained = await gate.drain(0);
    expect(drained).toEqual({ drained: false, abandoned: 1 });
    expect(observedSignal?.aborted).toBe(true);

    // No synchronous replay after retirement even without a caller signal.
    expect(() => hooks[0]!.handle({} as never, {} as never)).toThrow();
    expect(hookSpy).toHaveBeenCalledOnce();

    Effect.runSync(Deferred.succeed(finish, undefined));
    await expect(pending).resolves.toEqual({ systemPrompt: 'no-caller-signal' });
    expect(gate.active).toBe(0);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });
});
