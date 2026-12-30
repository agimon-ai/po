import {
  PO_HOST_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
  createHostConfigService,
  createWorkspaceConfigService,
} from '@agimon-ai/po-config';
import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT, PO_IDLE_CHECK_WORK_PROVIDER } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { createModelTierService, PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_USER_FEEDBACK_CONTRACT } from '@agimon-ai/po-core/userFeedback';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Exit, Path, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { buildNotificationRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/notificationRoot';
import { IDLE_CHECK_EVERY_MESSAGES, IDLE_CHECK_SETTLE_MS } from '../../../src/services/idleCheck';

type Hooks = { event: string; handle: () => void }[];

async function mount(
  options: {
    home?: boolean;
    idleCheck?: boolean;
    idleCard?: boolean;
    unattended?: boolean;
    child?: boolean;
    configRoot?: string;
  } = {},
) {
  const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => ({ dispose: vi.fn() }));
  const work = { register: vi.fn(() => ({ update: vi.fn(), dispose: vi.fn() })), snapshot: vi.fn(() => undefined) };
  const hostScope = await PoServerScope.open('host');
  const workspaceScope = await PoServerScope.open('workspace', hostScope);
  const scope = await PoServerScope.open('session', workspaceScope);
  const bind = <T>(contract: Parameters<typeof scope.bind<T>>[0], value: unknown) => scope.bind(contract, value as T);
  await bind(PO_CONFIG_CONTRACT, {
    getSnapshot: () => ({
      settings: { notifications: { idleCheck: options.idleCheck ?? true, idleCard: options.idleCard ?? true } },
    }),
  });
  await bind(PO_BACKGROUND_WORK_CONTRACT, work);
  // Like the real provider, cards are unavailable during autonomous Voice.
  await bind(PO_USER_FEEDBACK_CONTRACT, {
    questionsSchema: { type: 'array' },
    cardsAvailable: () => !execution.selection.state.mode.includes(PO_VOICE_AUTO_MODE_ID),
  });
  let selectionListener: ((selection: PoHeadlessSelection) => void) | undefined;
  const execution = {
    sessionId: 's1',
    environment: { PO_HOME: '/profile' },
    ...(options.configRoot
      ? {
          configRoot: options.configRoot,
          configHomeDirectory: '/original',
          configEnvironment: { PO_HOME: '~/settings' },
        }
      : {}),
    repoRoot: '/repo',
    selection: { state: { mode: [] as string[] } },
    interaction: options.unattended ? 'unattended' : 'interactive',
    sessionContext: options.child ? { parentSessionId: 'parent' } : undefined,
    model: { provider: 'test', id: 'model' },
    session: {
      activity: async () => ({ isIdle: true, hasPendingMessages: false }),
      async *entriesNewestFirst() {
        for (let index = 0; index < IDLE_CHECK_EVERY_MESSAGES; index++)
          yield { id: `m${index}`, message: { role: 'user' } };
      },
    },
    toolCompletion: {
      complete: vi.fn(async (_model: string, _request: unknown) => ({
        toolCalls: [{ name: 'session_finished', arguments: {} }],
      })),
    },
  };
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((_event: string, _id: string, _handle: (payload: unknown) => void) => unsubscribe);
  const agent = {
    context: execution,
    assertActive: vi.fn(),
    subscribeSelection: (next: (selection: PoHeadlessSelection) => void) => {
      selectionListener = next;
      return () => undefined;
    },
  } as unknown as PoHeadlessHostService;
  const host = {
    context: {
      ...(options.home === false ? {} : { homeDirectory: '/home' }),
      directEvents: { subscribe },
      onNotice: vi.fn(),
    },
  } as unknown as PoServerHostService;
  const readTextFile = vi.fn(async (_path: string) => ({ ok: true, value: 'notifications: {idleCheck: false}' }));
  const { path } = createNodePlatform({ homeDirectory: '/original' });
  const optionsForConfig = {
    path,
    fs: { readTextFile } as unknown as Context.Service.Shape<typeof PO_FS_CONTRACT>,
    homeDirectory: '/original',
    environment: { PO_HOME: '~/settings' },
    workspaceRoot: '/primary',
  };
  await hostScope.bind(PO_HOST_CONFIG_CONTRACT, createHostConfigService(optionsForConfig));
  await workspaceScope.bind(PO_WORKSPACE_CONFIG_CONTRACT, createWorkspaceConfigService(optionsForConfig));
  const pluginRead = vi.fn(async () => {
    throw new Error('plugin cannot read config');
  });
  const context = Context.make(PoHeadlessHost, agent).pipe(
    Context.add(Path.Path, path),
    Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
    Context.add(PO_SERVER_HOST_CONTRACT, host),
    Context.add(PO_SERVER_SCOPE_CONTRACT, scope.service()),
    Context.add(PO_FS_CONTRACT, { readTextFile: pluginRead } as unknown as Context.Service.Shape<
      typeof PO_FS_CONTRACT
    >),
  );
  const lifetime = Scope.makeUnsafe();
  const root = await Effect.runPromise(
    buildNotificationRoot.pipe(Scope.provide(lifetime), Effect.provideContext(context)),
  );
  const hooks = root.hooks as Hooks;
  const close = async () => {
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    await hostScope.dispose();
  };
  const setMode = (mode: string[]) => {
    execution.selection = { state: { mode } };
    selectionListener?.(execution.selection as unknown as PoHeadlessSelection);
  };
  return {
    root,
    host,
    readTextFile,
    pluginRead,
    hooks,
    scope,
    close,
    register,
    work,
    subscribe,
    unsubscribe,
    setMode,
    complete: execution.toolCompletion.complete,
  };
}

describe('notification session root', () => {
  it('shares admitted config layers across all five handles only for one operation', async () => {
    const { scope, register, setMode, readTextFile, pluginRead, close } = await mount({ configRoot: '/primary' });
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as Parameters<typeof scope.bind>[1]);
    setMode(['help']);
    const namespace = register.mock.calls[0]![1];
    const members = namespace.bind({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as never) as { read(): Promise<unknown>; reload(): Promise<unknown> };
    const files = ['/original/settings/config.yaml', '/primary/.po/config.yaml'];
    expect(await members.read()).toMatchObject({
      idleCheck: { saved: false, active: true, reloadNeeded: true },
      alerts: { finished: { host: { path: files[0] } } },
    });
    expect(readTextFile.mock.calls.map(([path]) => path)).toEqual(files);
    readTextFile.mockClear();
    readTextFile.mockResolvedValueOnce({ ok: true, value: 'notifications: {idleCard: false}' });
    expect(await members.reload()).toMatchObject({
      idleCard: { active: false, reloadNeeded: false },
      idleCheck: { active: false },
    });
    expect(readTextFile.mock.calls.map(([path]) => path)).toEqual(files);
    readTextFile.mockRejectedValueOnce(new Error('unreadable'));
    expect(await members.reload()).toMatchObject({
      idleCard: { active: false, host: { error: 'unreadable' } },
      alerts: { input: { host: { error: 'unreadable' } } },
    });
    expect(pluginRead).not.toHaveBeenCalled();
    await close();
  });

  it('starts both admitted reads together and ignores a cancelled reload', async () => {
    const { scope, register, setMode, readTextFile, close } = await mount({ configRoot: '/primary' });
    let release!: () => void;
    const pending = new Promise<{ ok: boolean; value: string }>((resolve) => {
      release = () => resolve({ ok: true, value: 'notifications: {idleCheck: false}' });
    });
    try {
      await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as Parameters<typeof scope.bind>[1]);
      setMode(['help']);
      const namespace = register.mock.calls[0]![1];
      const bind = (signal: AbortSignal) =>
        namespace.bind({
          sessionId: 's1',
          caller: 'main',
          signal,
          onDispose: () => undefined,
        } as never) as { read(): Promise<unknown>; reload(): Promise<unknown> };
      const controller = new AbortController();
      readTextFile.mockReturnValueOnce(pending);
      const reload = bind(controller.signal).reload();
      await vi.waitFor(() => expect(readTextFile).toHaveBeenCalledTimes(2));
      controller.abort();
      await expect(reload).rejects.toBeDefined();
      release();
      expect(await bind(new AbortController().signal).read()).toMatchObject({
        idleCheck: { saved: false, active: true, reloadNeeded: true },
      });
      expect(readTextFile).toHaveBeenCalledTimes(4);
    } finally {
      release();
      await close();
    }
  });

  it('mounts nothing without a home directory', async () => {
    const { root, work, close } = await mount({ home: false });
    expect(root).toEqual({ hooks: [] });
    expect(work.register).not.toHaveBeenCalled();
    await close();
  });

  it('registers its hold, does not hold while the session settles, and releases everything on dispose', async () => {
    const { hooks, work, subscribe, unsubscribe, close } = await mount();
    expect(hooks.map((hook) => hook.event)).toEqual(['agent_settled', 'agent_start']);
    expect(work.register).toHaveBeenCalledWith(expect.objectContaining({ provider: PO_IDLE_CHECK_WORK_PROVIDER }));
    expect(subscribe).toHaveBeenCalledWith(expect.any(String), 's1', expect.any(Function));

    hooks[0]!.handle();
    const listActiveWork = (work.register.mock.calls[0] as unknown as [{ listActiveWork: () => unknown[] }])[0]
      .listActiveWork;
    expect(listActiveWork()).toHaveLength(0);
    hooks[1]!.handle();
    expect(listActiveWork()).toHaveLength(0);

    await close();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([
    { unattended: false, child: false, mode: [], expected: 'card' },
    { unattended: true, child: false, mode: [], expected: 'notice' },
    { unattended: false, child: false, mode: [PO_VOICE_AUTO_MODE_ID], expected: 'notice' },
    { unattended: false, child: true, mode: [], expected: 'skip' },
    { unattended: false, child: false, mode: ['goal'], expected: 'skip' },
    { unattended: false, child: false, mode: [], idleCard: false, expected: 'notice' },
  ])(
    'gates structured verdicts: $expected for $mode (unattended: $unattended, child: $child, idleCard: $idleCard)',
    async (options) => {
      const { hooks, close, subscribe, complete, setMode } = await mount(options);
      vi.useFakeTimers();
      try {
        setMode(options.mode);
        hooks[0]!.handle();
        subscribe.mock.calls[0]![2]({ phase: 'idle', awaitingInput: false, idleEpoch: 'run-1' });
        await vi.advanceTimersByTimeAsync(IDLE_CHECK_SETTLE_MS);
        if (options.expected === 'skip') {
          expect(complete).not.toHaveBeenCalled();
          return;
        }
        await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
        const request = complete.mock.calls[0]![1] as { tools: { name: string; parameters: { properties: object } }[] };
        const properties = request.tools.find(({ name }) => name === 'needs_user_input')?.parameters.properties;
        expect(Object.hasOwn(properties ?? {}, 'questions')).toBe(options.expected === 'card');
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
  );
  it('reports an idle failure once without resolving a detached session host', async () => {
    const { host, hooks, close, subscribe, complete } = await mount();
    const notice = host.context.onNotice;
    vi.useFakeTimers();
    try {
      complete.mockImplementationOnce(async () => {
        Object.defineProperty(host, 'context', {
          get() {
            throw new Error('The session scope serves no host.');
          },
        });
        throw new Error('provider down');
      });
      hooks[0]!.handle();
      subscribe.mock.calls[0]![2]({ phase: 'idle', awaitingInput: false, idleEpoch: 'run-1' });
      await vi.advanceTimersByTimeAsync(IDLE_CHECK_SETTLE_MS);
      await vi.waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith('Idle check failed: Error: provider down'));
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it('reads approval activity at idle even if the service was mounted after the settle hook', async () => {
    const { hooks, close, scope, subscribe, complete } = await mount();
    vi.useFakeTimers();
    try {
      hooks[0]!.handle();
      const active = vi.fn(async () => true);
      await scope.bind(PO_APPROVAL_CONTRACT, { active } as unknown as Parameters<typeof scope.bind>[1]);
      subscribe.mock.calls[0]![2]({ phase: 'idle', awaitingInput: false, idleEpoch: 'run-1' });
      await vi.advanceTimersByTimeAsync(IDLE_CHECK_SETTLE_MS);
      expect(active).toHaveBeenCalledOnce();
      expect(complete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it('resolves PO_MODEL_TIERS_CONTRACT from scope so unset idleCheckModel uses the fast tier', async () => {
    const { hooks, close, scope, subscribe, complete } = await mount();
    vi.useFakeTimers();
    try {
      await scope.bind(
        PO_MODEL_TIERS_CONTRACT,
        createModelTierService({
          readTiers: async () => ({ fast: { models: ['tier/fast'], thinking: 'low' } }),
          sessionModel: () => ({ model: 'test/model' }),
        }),
      );
      hooks[0]!.handle();
      subscribe.mock.calls[0]![2]({ phase: 'idle', awaitingInput: false, idleEpoch: 'run-1' });
      await vi.advanceTimersByTimeAsync(IDLE_CHECK_SETTLE_MS);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect(complete).toHaveBeenCalledWith('tier/fast', expect.objectContaining({ thinkingLevel: 'low' }));
    } finally {
      vi.useRealTimers();
      await close();
    }
  });
  it('skips the check when the setting is off', async () => {
    const { hooks, work, close } = await mount({ idleCheck: false });
    hooks[0]!.handle();
    const listActiveWork = (work.register.mock.calls[0] as unknown as [{ listActiveWork: () => unknown[] }])[0]
      .listActiveWork;
    expect(listActiveWork()).toHaveLength(0);
    await close();
  });

  it('registers notificationSettings once with a declarative Help condition and refuses calls outside Help', async () => {
    const { scope, register, setMode, close } = await mount();
    // The namespace follows po-codemode, so binding it after the root mounted still reaches it.
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as Parameters<typeof scope.bind>[1]);
    expect(register).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledWith(
      '@agimon-ai/po-notification',
      expect.objectContaining({
        name: 'notificationSettings',
        when: expect.objectContaining({ state: { mode: 'help' } }),
        access: {
          caller: 'main',
          effect: 'write',
          members: { read: { effect: 'read' }, reload: { effect: 'session' } },
        },
      }),
    );

    setMode(['help']);
    expect(register).toHaveBeenCalledOnce();
    const namespace = register.mock.calls[0]![1];
    const members = namespace.bind({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as never) as { read(): Promise<unknown> };

    setMode([]);
    expect(register).toHaveBeenCalledOnce();
    await expect(members.read()).rejects.toThrow('Help mode');
    await close();
    expect(register.mock.results[0]!.value.dispose).toHaveBeenCalledOnce();
  });
});
