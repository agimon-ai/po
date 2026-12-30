import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_CONTRACT } from '@agimon-ai/po-environment/contract';
import { Context, Effect, Exit, Fiber, Layer, Path, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, vi } from 'vitest';

import hostRoot from '../../../src/extensions/(backend)/root.server';
import sessionRoot from '../../../src/extensions/workspaces/sessions/(backend)/root.server';
import { BROWSE_MANAGER_CONTRACT, BROWSE_PROFILE_RUNTIME_CONTRACT } from '../../../src/schemas/contracts';
import { createBrowseHost } from '../../../src/services/browseRuntime';
import type { BrowseHost } from '../../../src/services/browseRuntime/type';
import { fakeBrowseRuntime } from '../../fixtures/fakeBrowseRuntime';
import { hostPaths } from '../../fixtures/hostPaths';

it('routes two scoped sessions through a shared backing without carrying private proxy credentials', async () => {
  const { runtime, fake } = fakeBrowseRuntime();
  const backings = new Map<string, string>();
  const tabs = new Map<
    string,
    { id: string; ownerId: string; browserId: string; mode: string; url: string; title: string }
  >();
  fake.pageRegistry.get.mockImplementation((id) => tabs.get(id));
  fake.pageRegistry.findByOwner.mockImplementation((owner) => [...tabs.values()].filter((t) => t.ownerId === owner));
  Object.assign(runtime.browserService, { getBrowser: (id: string) => ({ id, profileName: id }) });
  let next = 0;
  const host = createBrowseHost(runtime);
  const call = vi.spyOn(host, 'call').mockImplementation(async (owner, tool, input) => {
    expect(tool).toBe('browser_launch');
    const name = String(input.profileName);
    if (!backings.has(name)) backings.set(name, name);
    const id = 'page-' + ++next;
    tabs.set(id, { id, ownerId: owner, browserId: name, mode: String(input.mode), url: 'about:blank', title: '' });
    return { text: JSON.stringify({ browserId: backings.get(name), pageId: id, mode: input.mode }), images: [] };
  });
  vi.spyOn(host, 'closeOwnedPages').mockImplementation(async (session) => {
    for (const [id, tab] of tabs) if (tab.ownerId === 'po-' + session) tabs.delete(id);
  });
  const mount = async (sessionId: string) => {
    const scope = Scope.makeUnsafe();
    let tools: PoCodemodeNamespace | undefined;
    const proxy = vi.fn(async () => 'http://alice:secret@example.test');
    const selection = new AbortController();
    const signal = selection.signal;
    let allowed = true;
    const policy = {
      readSelection: () => ({
        generation: 1,
        signal,
        integration: {
          browser: {
            profileName: sessionId,
            mode: 'playwright',
            proxySecret: 'proxy',
            fingerprint: { required: true },
          },
        },
      }),
      resolveProxySecret: proxy,
      readBrowserResources: () => (allowed ? { search: { mode: 'extension', profileName: 'po-shared-search' } } : {}),
    };
    const root = await Effect.runPromise(
      Layer.buildWithScope(sessionRoot.layer, scope).pipe(
        Effect.provideService(Path.Path, hostPaths),
        Effect.provideService(hostRoot.tag, { browse: host, scope: 'host' }),
        Effect.provideService(PoHeadlessHost, { assertActive: vi.fn() } as unknown as PoHeadlessHostService),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, {
          context: { sessionId, onNotice: vi.fn() },
        } as unknown as PoServerHostService),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
          resolve: (key: unknown) => (key === BROWSE_PROFILE_RUNTIME_CONTRACT ? policy : undefined),
          follow: (key: unknown, subscribe: (api: unknown) => () => void) =>
            key === PO_CODEMODE_CONTRACT
              ? subscribe({
                  register: (_: string, namespace: PoCodemodeNamespace) => {
                    tools = namespace;
                    return { dispose: vi.fn() };
                  },
                })
              : () => undefined,
        } as unknown as PoServerScopeService),
        Effect.map(Context.get(sessionRoot.tag)),
      ),
    );
    const run: PoCodemodeRun = {
      sessionId,
      signal,
      onDispose: vi.fn(),
      operation: async (op, perform) => ({ value: await perform(op.args), notes: [] }),
    };
    const browser = tools!.bind(run) as { launch(input: object): Promise<string>; pages(): { pageId: string }[] };
    await browser.launch({});
    const shared = await root.service.bind(run).launch({ mode: 'extension', resource: 'search' });
    expect(proxy).toHaveBeenCalledTimes(1);
    return {
      shared,
      browser,
      revoke: () => {
        allowed = false;
        selection.abort();
      },
      dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  };
  try {
    const a = await mount('alice');
    const b = await mount('bob');
    expect(backings.size).toBe(3);
    expect(a.shared.browserId).toBe(b.shared.browserId);
    expect(a.shared.pageId).not.toBe(b.shared.pageId);
    for (const [, , input, , policy] of call.mock.calls) {
      if (input.mode === 'extension') {
        expect(input).toEqual({ mode: 'extension', profileName: 'po-shared-search', strictChromeForTesting: true });
        expect(policy).toBeUndefined();
      } else expect(input).toMatchObject({ proxy: { password: 'secret' }, fingerprint: { required: true } });
    }
    expect(a.browser.pages()).toHaveLength(2);
    a.revoke();
    await vi.waitFor(() => expect(tabs.size).toBe(2));
    expect(a.browser.pages()).toEqual([]);
    await a.dispose();
    await expect(a.browser.launch({})).rejects.toThrow();
    expect(tabs.size).toBe(2);
    expect(b.browser.pages().map((t) => t.pageId)).toContain(b.shared.pageId);
    await b.dispose();
    expect(tabs.size).toBe(0);
  } finally {
    await host.shutdown();
  }
});

function mountSession(
  scope: Scope.Closeable,
  browse: BrowseHost,
  onNotice: (message: string) => void,
  manager?: unknown,
  environment?: Record<string, string>,
) {
  return Layer.buildWithScope(sessionRoot.layer, scope).pipe(
    Effect.provideService(Path.Path, hostPaths),
    Effect.provideService(hostRoot.tag, { browse, scope: 'host' }),
    Effect.provideService(PoHeadlessHost, { assertActive: vi.fn() } as unknown as PoHeadlessHostService),
    Effect.provideService(PO_SERVER_HOST_CONTRACT, {
      context: { sessionId: 's1', onNotice, environment },
    } as PoServerHostService),
    Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
      follow: (key: unknown, subscribe: (value: unknown) => void) => {
        if (manager && key === BROWSE_MANAGER_CONTRACT) subscribe(manager);
        return () => undefined;
      },
    } as unknown as PoServerScopeService),
    Effect.map(Context.get(sessionRoot.tag)),
  );
}

it('pins push to each session mount independently of Effect execution and rolls back to polling', async () => {
  const host = createBrowseHost(fakeBrowseRuntime().runtime);
  const scopes = [Scope.makeUnsafe(), Scope.makeUnsafe(), Scope.makeUnsafe()] as const;
  const environment: Record<string, string> = { PO_BROWSE_EFFECT_EXECUTION: '1' };
  const mount = (scope: Scope.Closeable) =>
    Effect.runPromise(mountSession(scope, host, vi.fn(), undefined, environment));
  try {
    const initial = await mount(scopes[0]);
    environment.PO_BROWSE_EFFECT_EXECUTION = '0';
    environment.PO_BROWSE_FRAME_PUSH = '1';
    const enabled = await mount(scopes[1]);
    environment.PO_BROWSE_FRAME_PUSH = '0';
    const rollback = await mount(scopes[2]);
    expect(initial.liveView.subscribeFrames).toBeUndefined();
    expect(enabled.liveView.subscribeFrames).toBeTypeOf('function');
    expect(rollback.liveView.subscribeFrames).toBeUndefined();
    expect(rollback.liveView.fetchFrame).toBeTypeOf('function');
  } finally {
    for (const scope of scopes) await Effect.runPromise(Scope.close(scope, Exit.void));
    await host.shutdown();
  }
});
it('bounds a pending bound-view departure and observes late rejection without delaying host cleanup', async () => {
  const { runtime } = fakeBrowseRuntime();
  const host = createBrowseHost(runtime);
  const cleanup = vi.spyOn(host, 'closeOwnedPages');
  const notice = vi.fn();
  const token = Symbol();
  let fail!: (reason: Error) => void;
  const manager = {
    mountSession: () => token,
    releaseSession: vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    ),
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* mountSession(scope, host, notice, manager);
      const disposing = yield* Effect.forkChild(Scope.close(scope, Exit.void), { startImmediately: true });
      yield* TestClock.adjust(10000);
      expect(disposing.pollUnsafe()).toEqual(Exit.void);
      expect(manager.releaseSession).toHaveBeenCalledExactlyOnceWith('s1', token);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith('s1', true);
      expect(notice).toHaveBeenCalledWith('Session browser cleanup is still running after the shutdown wait.');
      fail(new Error('private path'));
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(notice).toHaveBeenLastCalledWith('Session browser cleanup failed.')),
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it.each([false, true])('bounds scope disposal while the driver is pending (late rejection: %s)', async (reject) => {
  const { runtime, fake } = fakeBrowseRuntime();
  runtime.browserService.recordBrowserActivity = vi.fn();
  Object.assign(runtime.browserService, { getBrowser: (id: string) => ({ id }) });
  let settleDriver!: () => void;
  const driver = new Promise<{ content: [] }>((resolve, refuse) => {
    settleDriver = () => (reject ? refuse(new Error('private driver failure')) : resolve({ content: [] }));
  });
  Object.assign(runtime.tools, {
    browser_work: {
      getDefinition: () => ({ name: 'browser_work', description: '', inputSchema: { type: 'object', properties: {} } }),
      getInputSchema: () => ({ shape: {}, parse: (value: unknown) => value }),
      execute: () => driver,
    },
  });
  const old = {
    id: 'old',
    ownerId: 'po-s1',
    browserId: 'old-browser',
    mode: 'playwright',
    page: {
      isClosed: () => false,
      screenshot: vi.fn(async () => Buffer.from([1, 2])),
      close: vi.fn(async () => {
        if (reject) throw new Error('private profile /private/path https://private.test');
      }),
    },
  };
  const other = {
    ...old,
    id: 'other',
    ownerId: 'po-s2',
    browserId: 'other-browser',
    page: { ...old.page, close: vi.fn() },
  };
  const pages = new Map([
    [old.id, old],
    [other.id, other],
  ]);
  fake.pageRegistry.get.mockImplementation((id) => pages.get(id));
  fake.pageRegistry.findByOwner.mockImplementation((owner) =>
    [...pages.values()].filter((page) => page.ownerId === owner),
  );
  fake.pageRegistry.remove.mockImplementation((id) => pages.delete(id));
  const idle = vi.spyOn(runtime.idleCleanup, 'start');
  const browse = createBrowseHost(runtime);
  const isPinned = idle.mock.calls[0]![1]!;
  const onNotice = vi.fn();
  const controller = new AbortController();

  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const previous = yield* mountSession(scope, browse, onNotice);
      const caller = browse.call('po-s1', 'browser_work', { pageId: old.id }, controller.signal);
      controller.abort(new Error('Caller disposed.'));
      yield* Effect.promise(() => expect(caller).rejects.toThrow('Caller disposed.'));
      const disposing = yield* Effect.forkChild(Scope.close(scope, Exit.void), { startImmediately: true });

      yield* TestClock.adjust(9_999);
      expect(disposing.pollUnsafe()).toBeUndefined();
      expect(onNotice).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(disposing.pollUnsafe()).toEqual(Exit.void);
      yield* Fiber.join(disposing);
      expect(onNotice.mock.calls).toEqual([['Session browser cleanup is still running after the shutdown wait.']]);
      expect(isPinned(old.browserId)).toBe(true);
      expect(old.page.close).not.toHaveBeenCalled();

      const replacementScope = yield* Scope.make();
      const replacement = yield* mountSession(replacementScope, browse, vi.fn());
      const cleanup = browse.closeOwnedPages('s1');
      expect(browse.closeOwnedPages('s1')).toBe(cleanup);
      const replacementSignal = yield* Scope.provide(Effect.abortSignal, replacementScope);
      yield* Effect.promise(() =>
        expect(browse.call('po-s1', 'browser_work', {}, replacementSignal)).rejects.toThrow(
          'The session browser pages are closing.',
        ),
      );
      yield* Effect.promise(() =>
        expect(replacement.liveView.fetchFrame('po-s1', old.id, 'png')).resolves.toEqual({ state: 'closed' }),
      );
      expect(browse.runPage('po-s2', other.id, () => 'available')).toBe('available');

      settleDriver();
      if (reject) {
        // Do not observe cleanup here: the scope's late observer must handle the rejection itself.
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(onNotice).toHaveBeenLastCalledWith('Session browser cleanup failed.')),
        );
        // The replacement retries after settlement. The failed page was already removed,
        // so the retry clears the fence without attempting a second page close.
        yield* Effect.promise(() => vi.waitFor(() => expect(browse.isOwnerClosing?.('po-s1')).toBe(false)));
        pages.set('replacement', { ...old, id: 'replacement', page: { ...old.page, close: vi.fn() } });
        expect(browse.runPage('po-s1', 'replacement', () => 'available')).toBe('available');
      } else {
        yield* Effect.promise(() => cleanup);
        expect(onNotice).toHaveBeenCalledOnce();
        expect(browse.isOwnerClosing?.('po-s1')).toBe(false);
        const fresh = { ...old, id: 'fresh', page: { ...old.page, close: vi.fn() } };
        pages.set(fresh.id, fresh);
        yield* Effect.promise(() =>
          expect(previous.liveView.fetchFrame('po-s1', fresh.id, 'png')).resolves.toEqual({ state: 'closed' }),
        );
        yield* Effect.promise(() =>
          expect(replacement.liveView.fetchFrame('po-s1', fresh.id, 'png')).resolves.toMatchObject({ state: 'ok' }),
        );
      }
      expect(isPinned(old.browserId)).toBe(false);
      expect(old.page.close).toHaveBeenCalledOnce();
      expect(other.page.close).not.toHaveBeenCalled();
      expect(pages.has(old.id)).toBe(false);
      yield* Effect.promise(() =>
        expect(previous.liveView.fetchFrame('po-s1', old.id, 'png')).resolves.toEqual({ state: 'closed' }),
      );
      yield* Scope.close(replacementScope, Exit.void);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it('reports a cleanup failure before the deadline without failing disposal', async () => {
  const { runtime } = fakeBrowseRuntime();
  const browse = createBrowseHost(runtime);
  vi.spyOn(browse, 'closeOwnedPages').mockRejectedValueOnce(new Error('private profile /private/path'));
  const onNotice = vi.fn();

  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* mountSession(scope, browse, onNotice);
      yield* Scope.close(scope, Exit.void);
      expect(onNotice.mock.calls).toEqual([['Session browser cleanup failed.']]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it('releases each browse manager binding when it unbinds or swaps mid-session', async () => {
  const { runtime } = fakeBrowseRuntime();
  const browse = createBrowseHost(runtime);
  vi.spyOn(browse, 'closeOwnedPages').mockResolvedValue(undefined);
  const genA = Symbol('genA');
  const genB = Symbol('genB');
  const managerA = {
    mountSession: vi.fn(() => genA),
    releaseSession: vi.fn(async () => undefined),
  };
  const managerB = {
    mountSession: vi.fn(() => genB),
    releaseSession: vi.fn(async () => undefined),
  };
  let listener: ((value: unknown) => (() => void) | void) | undefined;
  let cleanup: (() => void) | void = () => undefined;
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    Layer.buildWithScope(sessionRoot.layer, scope).pipe(
      Effect.provideService(Path.Path, hostPaths),
      Effect.provideService(hostRoot.tag, { browse, scope: 'host' }),
      Effect.provideService(PoHeadlessHost, { assertActive: vi.fn() } as unknown as PoHeadlessHostService),
      Effect.provideService(PO_SERVER_HOST_CONTRACT, {
        context: { sessionId: 's1', onNotice: vi.fn() },
      } as unknown as PoServerHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
        resolve: () => undefined,
        follow: (key: unknown, attach: (value: unknown) => (() => void) | void) => {
          if (key === BROWSE_MANAGER_CONTRACT) {
            listener = attach;
            cleanup = attach(managerA);
          }
          return () => {
            cleanup?.();
            cleanup = undefined;
          };
        },
      } as unknown as PoServerScopeService),
    ),
  );
  expect(managerA.mountSession).toHaveBeenCalledWith('s1');
  expect(managerA.releaseSession).not.toHaveBeenCalled();

  // Mid-session swap detaches managerA with its mounted generation before attaching managerB.
  cleanup?.();
  cleanup = listener?.(managerB);
  expect(managerA.releaseSession).toHaveBeenCalledExactlyOnceWith('s1', genA);
  expect(managerB.mountSession).toHaveBeenCalledWith('s1');
  expect(managerB.releaseSession).not.toHaveBeenCalled();

  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(managerB.releaseSession).toHaveBeenCalledExactlyOnceWith('s1', genB);
  expect(managerA.releaseSession).toHaveBeenCalledTimes(1);
});

it('cleans up the previous environment observer on rebind before its cleanup runs and accepts lower generations', async () => {
  const { runtime } = fakeBrowseRuntime();
  const browse = createBrowseHost(runtime);
  const closeOwnedPages = vi.spyOn(browse, 'closeOwnedPages').mockResolvedValue(undefined);
  let envListener: ((value: unknown) => (() => void) | void) | undefined;
  const unsubA = vi.fn();
  const unsubB = vi.fn();
  const signalsA: AbortSignal[] = [];
  const signalsB: AbortSignal[] = [];
  let resolveLateA!: (value: { profile: { id: string }; generation: number }) => void;
  let resolveB!: (value: { profile: { id: string }; generation: number }) => void;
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
      // Keep listener reachable so we can trigger a second in-flight read before rebind.
      envAOnChange = listener;
      return unsubA;
    }),
  };
  let envAOnChange: (() => void) | undefined;
  let envBOnChange: (() => void) | undefined;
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
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    Layer.buildWithScope(sessionRoot.layer, scope).pipe(
      Effect.provideService(Path.Path, hostPaths),
      Effect.provideService(hostRoot.tag, { browse, scope: 'host' }),
      Effect.provideService(PoHeadlessHost, { assertActive: vi.fn() } as unknown as PoHeadlessHostService),
      Effect.provideService(PO_SERVER_HOST_CONTRACT, {
        context: { sessionId: 's1', onNotice: vi.fn() },
      } as unknown as PoServerHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
        resolve: () => undefined,
        follow: (key: unknown, attach: (value: unknown) => (() => void) | void) => {
          if (key === PO_ENVIRONMENT_CONTRACT) {
            envListener = attach;
            cleanupA = attach(envA);
          }
          return () => {
            cleanupA?.();
            cleanupB?.();
          };
        },
      } as unknown as PoServerScopeService),
    ),
  );
  await vi.waitFor(() => expect(envA.current).toHaveBeenCalledTimes(1));
  await Promise.resolve();

  // Start an in-flight read on envA, then rebind to envB before cleanupA runs.
  envAOnChange?.();
  expect(envA.current).toHaveBeenCalledTimes(2);
  cleanupB = envListener?.(envB);

  expect(unsubA).toHaveBeenCalledTimes(1);
  expect(signalsA[1]?.aborted).toBe(true);
  expect(closeOwnedPages).toHaveBeenCalledWith('s1');
  expect(envB.current).toHaveBeenCalledTimes(1);
  expect(unsubB).not.toHaveBeenCalled();

  // Late envA resolution and late cleanupA must not disturb envB or double-unsubscribe envA.
  resolveLateA({ profile: { id: 'env-a' }, generation: 99 });
  cleanupA?.();
  await Promise.resolve();
  expect(unsubA).toHaveBeenCalledTimes(1);
  expect(unsubB).not.toHaveBeenCalled();
  expect(signalsB[0]?.aborted).toBe(false);

  // envB starts with a reset generation (1 < 5) and must be accepted, so advancing to 2 invalidates once more.
  resolveB({ profile: { id: 'env-b' }, generation: 1 });
  await Promise.resolve();
  const invalidationsAfterRebind = closeOwnedPages.mock.calls.length;
  expect(invalidationsAfterRebind).toBe(1);
  envBOnChange?.();
  await vi.waitFor(() => expect(closeOwnedPages).toHaveBeenCalledTimes(2));
  // Closing the session scope detaches envB exactly once.
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(unsubB).toHaveBeenCalledTimes(1);
  expect(signalsB[0]?.aborted).toBe(true);
  expect(unsubA).toHaveBeenCalledTimes(1);
});
