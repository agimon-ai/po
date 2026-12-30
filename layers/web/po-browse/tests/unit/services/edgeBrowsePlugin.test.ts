import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_BROWSER_SESSION_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_CONTRACT } from '@agimon-ai/po-environment/contract';
import { Effect, Exit, Layer, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { subscribeLiveFrames } from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/browseLive';
import { edgeBrowsePlugin } from '../../../src/services/edgeBrowsePlugin';

it('detaches the prior edge environment provider on rebind and accepts a reset generation', async () => {
  const sessionRoot = edgeBrowsePlugin.session!.roots[0]!;
  const unsubA = vi.fn();
  const unsubB = vi.fn();
  const signalsA: AbortSignal[] = [];
  const signalsB: AbortSignal[] = [];
  let resolveLateA!: (value: { profile: { id: string }; generation: number }) => void;
  let resolveB!: (value: { profile: { id: string }; generation: number }) => void;
  let envListener: ((value: unknown) => (() => void) | void) | undefined;
  let envAOnChange: (() => void) | undefined;
  let envBOnChange: (() => void) | undefined;

  let envACall = 0;
  const envA = {
    current: vi.fn((signal?: AbortSignal) => {
      if (signal) signalsA.push(signal);
      envACall += 1;
      if (envACall === 1) return Promise.resolve({ profile: { id: 'env-a' }, generation: 5 });
      return new Promise<{ profile: { id: string }; generation: number }>((resolve) => {
        resolveLateA = resolve;
      });
    }),
    subscribe: vi.fn((listener: () => void) => {
      envAOnChange = listener;
      return unsubA;
    }),
  };

  let envBCall = 0;
  const envB = {
    current: vi.fn((signal?: AbortSignal) => {
      if (signal) signalsB.push(signal);
      envBCall += 1;
      if (envBCall === 2) return Promise.resolve({ profile: { id: 'env-b' }, generation: 2 });
      return new Promise<{ profile: { id: string }; generation: number }>((resolve) => {
        resolveB = resolve;
      });
    }),
    subscribe: vi.fn((listener: () => void) => {
      envBOnChange = listener;
      return unsubB;
    }),
  };

  let cleanupA: (() => void) | void = () => undefined;
  let cleanupB: (() => void) | void = () => undefined;
  let browserCleanup: (() => void) | void = () => undefined;
  let codemodeCleanup: (() => void) | void = () => undefined;
  const register = vi.fn(() => ({ dispose: vi.fn() }));
  const browser = { supportsEnvironmentIsolation: true };
  const codemode = { register };
  const scope = Scope.makeUnsafe();

  const sessionLayer = sessionRoot.layer as unknown as Layer.Layer<
    unknown,
    never,
    PoHeadlessHostService | PoServerScopeService
  >;
  const rootContext = await Effect.runPromise(
    Layer.buildWithScope(sessionLayer, scope).pipe(
      Effect.provideService(PoHeadlessHost, {
        context: { sessionId: 'edge-s1', client: { notify: vi.fn() } },
        assertActive: vi.fn(),
      } as unknown as PoHeadlessHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
        resolve: () => undefined,
        follow: (key: unknown, attach: (value: unknown) => (() => void) | void) => {
          if (key === PO_ENVIRONMENT_CONTRACT) {
            envListener = attach;
            cleanupA = attach(envA);
            return () => {
              cleanupA?.();
              cleanupB?.();
            };
          }
          if (key === PO_BROWSER_SESSION_CONTRACT) {
            browserCleanup = attach(browser);
            return () => {
              browserCleanup?.();
            };
          }
          if (key === PO_CODEMODE_CONTRACT) {
            codemodeCleanup = attach(codemode);
            return () => {
              codemodeCleanup?.();
            };
          }
          return () => undefined;
        },
      } as unknown as PoServerScopeService),
    ) as Effect.Effect<never, never, never>,
  );

  const built = Effect.runSync(
    Effect.service(sessionRoot.tag as never).pipe(Effect.provide(rootContext)) as Effect.Effect<
      { watch: { rebind?: () => void } },
      never,
      never
    >,
  );
  const rebind = vi.fn();
  built.watch.rebind = rebind;

  await vi.waitFor(() => expect(envA.current).toHaveBeenCalledTimes(1));
  await Promise.resolve();

  // Start an in-flight read on envA, then rebind to envB before cleanupA runs.
  envAOnChange?.();
  expect(envA.current).toHaveBeenCalledTimes(2);
  cleanupB = envListener?.(envB);

  expect(unsubA).toHaveBeenCalledTimes(1);
  expect(signalsA[1]?.aborted).toBe(true);
  expect(rebind).toHaveBeenCalledTimes(1);
  expect(envB.current).toHaveBeenCalledTimes(1);
  expect(unsubB).not.toHaveBeenCalled();

  // Late envA resolution and late cleanupA must not disturb envB or double-unsubscribe envA.
  resolveLateA({ profile: { id: 'env-a' }, generation: 99 });
  cleanupA?.();
  await Promise.resolve();
  expect(unsubA).toHaveBeenCalledTimes(1);
  expect(unsubB).not.toHaveBeenCalled();
  expect(signalsB[0]?.aborted).toBe(false);
  expect(rebind).toHaveBeenCalledTimes(1);

  // envB starts with a reset generation (1 < 5) and must be accepted, so advancing to 2 retires it once more.
  resolveB({ profile: { id: 'env-b' }, generation: 1 });
  await Promise.resolve();
  expect(rebind).toHaveBeenCalledTimes(1);

  envBOnChange?.();
  await vi.waitFor(() => expect(rebind).toHaveBeenCalledTimes(2));

  // A stale failure cannot retire the binding confirmed by a newer refresh.
  let rejectStale!: (reason: Error) => void;
  envB.current.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectStale = reject;
      }),
  );
  envBOnChange?.();
  envB.current.mockResolvedValueOnce({ profile: { id: 'env-b' }, generation: 2 });
  envBOnChange?.();
  await Promise.resolve();
  rejectStale(new Error('Stale refresh'));
  await Promise.resolve();
  expect(rebind).toHaveBeenCalledTimes(2);

  envB.current.mockRejectedValueOnce(new Error('Provider unavailable'));
  envBOnChange?.();
  await vi.waitFor(() => expect(rebind).toHaveBeenCalledTimes(3));
  // Closing the session scope detaches envB exactly once.
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(unsubB).toHaveBeenCalledTimes(1);
  expect(signalsB[0]?.aborted).toBe(true);
  expect(unsubA).toHaveBeenCalledTimes(1);
});

it('omits browse_live_frame on edge hosts and falls back permanently to browse.frame polling', async () => {
  const session = edgeBrowsePlugin.session!;
  const sessionRoot = session.roots[0]!;
  const channelLayers = session.contributions.channels ?? [];
  const methodLayers = session.contributions.methods ?? [];

  const peekFrame = vi
    .fn<(pageId: string, since?: number) => Promise<{ seq: number; src?: string } | undefined>>()
    .mockResolvedValueOnce({ seq: 1, src: 'data:image/jpeg;base64,EDGE1' })
    .mockResolvedValueOnce({ seq: 1 })
    .mockRejectedValueOnce(new Error('edge capture failed'))
    .mockResolvedValueOnce(undefined);

  const scope = Scope.makeUnsafe();
  const sessionLayer = sessionRoot.layer as unknown as Layer.Layer<
    unknown,
    never,
    PoHeadlessHostService | PoServerScopeService
  >;
  const rootContext = await Effect.runPromise(
    Layer.buildWithScope(sessionLayer, scope).pipe(
      Effect.provideService(PoHeadlessHost, {
        context: { sessionId: 'edge-fallback-1', client: { notify: vi.fn() } },
        assertActive: vi.fn(),
      } as unknown as PoHeadlessHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
        resolve: () => undefined,
        follow: (key: unknown, attach: (value: unknown) => (() => void) | void) => {
          if (key === PO_BROWSER_SESSION_CONTRACT) return attach({ peekFrame }) ?? (() => undefined);
          if (key === PO_CODEMODE_CONTRACT)
            return attach({ register: () => ({ dispose: vi.fn() }) }) ?? (() => undefined);
          return () => undefined;
        },
      } as unknown as PoServerScopeService),
    ) as Effect.Effect<never, never, never>,
  );

  try {
    const channelDefs = await Promise.all(
      channelLayers.map((entry) =>
        Effect.runPromise(
          (entry as unknown as { make: Effect.Effect<{ frameType?: string }, never, never> }).make.pipe(
            Effect.provide(rootContext),
          ) as Effect.Effect<{ frameType?: string }, never, never>,
        ),
      ),
    );
    const frameTypes = channelDefs.map((channel) => channel.frameType);
    expect(frameTypes).toContain('browse_activity');
    expect(frameTypes).not.toContain('browse_live_frame');

    const serverMethod = (await Effect.runPromise(
      (methodLayers[0] as unknown as { make: Effect.Effect<unknown, never, never> }).make.pipe(
        Effect.provide(rootContext),
      ) as Effect.Effect<unknown, never, never>,
    )) as {
      register: (host: {
        registerMethod: (
          definition: { service: string; method: string },
          handler: (input: {
            tabId: string;
            since?: number;
          }) => Promise<
            | { state: 'ok'; src: string; seq: number }
            | { state: 'unchanged'; seq: number }
            | { state: 'closed' }
            | { state: 'error' }
          >,
        ) => () => void;
      }) => () => void;
    };
    let registeredDef: { service: string; method: string } | undefined;
    let handleFrame:
      | ((input: {
          tabId: string;
          since?: number;
        }) => Promise<
          | { state: 'ok'; src: string; seq: number }
          | { state: 'unchanged'; seq: number }
          | { state: 'closed' }
          | { state: 'error' }
        >)
      | undefined;
    serverMethod.register({
      registerMethod(definition, handler) {
        registeredDef = definition;
        handleFrame = handler;
        return () => undefined;
      },
    });
    expect(registeredDef?.service).toBe('browse');
    expect(registeredDef?.method).toBe('frame');
    const frames: Array<{ src: string; seq?: number; live: boolean }> = [];
    const signals: AbortSignal[] = [];
    let unchanged = 0;
    let problems = 0;
    let closed = 0;

    const sub = subscribeLiveFrames({
      pageId: 'edge-page',
      // Edge hosts lack targeted live-frame push, so send returns false immediately.
      send: () => false,
      listen: () => () => undefined,
      fetchFrame: (since, signal) => {
        signals.push(signal);
        return handleFrame!(since === undefined ? { tabId: 'edge-page' } : { tabId: 'edge-page', since });
      },
      onFrame: (frame) => frames.push(frame),
      onUnchanged: () => {
        unchanged += 1;
      },
      onProblem: () => {
        problems += 1;
      },
      onClosed: () => {
        closed += 1;
      },
    });

    await vi.waitFor(() => expect(closed).toBe(1), { timeout: 5_000 });
    expect(frames).toEqual([{ src: 'data:image/jpeg;base64,EDGE1', seq: 1, live: false }]);
    expect(unchanged).toBe(1);
    expect(problems).toBe(1);
    expect(peekFrame).toHaveBeenNthCalledWith(1, 'edge-page', undefined);
    expect(peekFrame).toHaveBeenNthCalledWith(2, 'edge-page', 1);

    sub.stop();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
