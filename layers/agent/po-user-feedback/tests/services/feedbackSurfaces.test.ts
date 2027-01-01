import { gateApproval, type PoApprovalService } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import type { PoHubChannel, PoHubChannelConnection } from '@agimon-ai/po-core/hubChannel';
import { buildContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_USER_FEEDBACK_CONTRACT } from '@agimon-ai/po-core/userFeedback';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { createFeedbackGlobalRoot } from '../../src/extensions/(backend)/_lib/feedbackGlobalRoot';
import { createFeedbackProgress } from '../../src/extensions/(backend)/_lib/progress';
import hostAnswer from '../../src/extensions/(backend)/method/answer.server';
import hostDecline from '../../src/extensions/(backend)/method/decline.server';
import hostDismiss from '../../src/extensions/(backend)/method/dismiss.server';
import hostSnapshot from '../../src/extensions/(backend)/method/snapshot.server';
import hostRoot from '../../src/extensions/(backend)/root.server';
import { createFeedbackNamespace } from '../../src/services/feedbackNamespace';
import { createFeedbackRoot } from '../../src/services/feedbackRoot';
import { FEEDBACK_ROOT_SERVICE } from '../../src/services/feedbackRoot/type';
import { createFeedbackSession } from '../../src/services/feedbackSession';
import { createFeedbackStore } from '../../src/services/feedbackStore';
import { database } from './feedbackDatabase';

const phone: PoHubChannelConnection = {
  connectionId: 'paired',
  interactiveChannel: 'phone',
  humanActor: { kind: 'host' },
  canInteract: (id) => id === 's',
};
const params = {
  questions: [
    {
      question: 'Proceed?',
      header: 'Next',
      options: [
        { label: 'Yes', description: 'Go' },
        { label: 'No', description: 'Stop' },
      ],
    },
  ],
};
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Yes' }];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function mount(hasStore = true, codeMode = true, provided?: Awaited<ReturnType<typeof database>>) {
  const db = provided ?? (await database());
  const span = vi.fn(Tracer.nativeTracer.span);
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  const global = await PoServerScope.open('host');
  const store = await createFeedbackStore({ database: db });
  const root = await createFeedbackRoot({ store, onError: vi.fn() });
  const unbindRoot = hasStore ? await global.bind(FEEDBACK_ROOT_SERVICE, root) : undefined;
  let replacement: typeof root | undefined;
  const scope = await PoServerScope.open('session', global);
  const tools: PoHeadlessTool[] = [];
  const channels: PoHubChannel[] = [];
  const hooks: PoHeadlessHook[] = [];
  const listeners = new Set<() => void>();
  const restrictions: unknown[] = [];
  let namespace: PoCodemodeNamespace | undefined;
  let started = false;
  const admission = new Set<() => void>();
  const admitMessage = vi.fn(async () => undefined);
  const request = vi.fn(async (_input?: unknown, _signal?: AbortSignal) => 'Yes');
  const execution = {
    sessionId: 's',
    selection: { preset: 'test', activeLayers: [], domains: [] },
    session: {
      admitMessage,
      onAdmissionReady(listener: () => void) {
        admission.add(listener);
        if (started) queueMicrotask(() => admission.has(listener) && listener());
        return () => admission.delete(listener);
      },
      get started() {
        return started;
      },
    },
    client: { notify: vi.fn(), request },
  } as unknown as PoHeadlessExecutionContext;
  const methods = new Map<string, (input: never, signal?: AbortSignal) => Promise<unknown>>();
  const serverHost = {
    scope: 'session',
    context: { sessionId: 's', onNotice: vi.fn() },
    registerApi: () => ({ mounted: true, dispose() {} }),
    mounted: () => [],
    mountedChannels: () => [],
    registerChannel(channel: PoHubChannel) {
      channels.push(channel);
      return { dispose() {} };
    },
    registerMethod(
      definition: { scope: string; method: string },
      handler: (input: never, caller: object) => Promise<unknown>,
    ) {
      methods.set(`${definition.scope}:${definition.method}`, (input, signal) => handler(input, { signal }));
      return { dispose() {} };
    },
  } as unknown as PoServerHostService;
  // No filesystem or SQLite: the session's own host root keeps nothing, so the bound root is the only queue.
  await scope.serve({ host: serverHost, platform: { ...createNodePlatform(), telemetry } });
  await scope.bind(PoHeadlessHost, {
    context: execution,
    assertActive: vi.fn(),
    inspectCapabilities: () => ({ ready: true }),
    subscribeSelection(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    registerTool(tool: PoHeadlessTool) {
      tools.push(tool);
      return { dispose() {} };
    },
    registerToolRestriction(restriction: unknown) {
      restrictions.push(restriction);
      return {
        dispose() {
          restrictions.splice(restrictions.indexOf(restriction), 1);
        },
      };
    },
    registerResource: () => ({ dispose() {} }),
    registerHook(hook: PoHeadlessHook) {
      hooks.push(hook);
      return {
        dispose() {
          hooks.splice(hooks.indexOf(hook), 1);
        },
      };
    },
  } as unknown as PoHeadlessHostService);
  if (codeMode)
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, value: PoCodemodeNamespace) => {
        namespace = value;
        return {
          dispose() {
            namespace = undefined;
          },
        };
      },
    } as never);
  await scope.install([serverPlugin]);
  const hostCaller = {
    connectionId: 'desktop',
    interactiveChannel: 'web' as string | undefined,
    actor: { kind: 'host' },
    hostOwner: true,
  };
  const registerHostMethods = async (current: typeof root | undefined) => {
    for (const route of [hostSnapshot, hostAnswer, hostDecline, hostDismiss]) {
      const method = await Effect.runPromise(
        buildContribution(
          route,
          Context.make(hostRoot.tag, current).pipe(Context.add(PoInvocation, { runExit: Effect.runPromiseExit })),
        ),
      );
      method.register({
        registerMethod(
          definition: { scope: string; method: string },
          handler: (input: never, caller: object) => Promise<unknown>,
        ) {
          methods.set(`${definition.scope}:${definition.method}`, (input, signal) =>
            handler(input, { ...hostCaller, signal }),
          );
          return { dispose() {} };
        },
      } as never);
    }
  };
  await registerHostMethods(hasStore ? root : undefined);
  return {
    root,
    store,
    scope,
    span,
    tools,
    channels,
    hostCaller,
    methods,
    request,
    admitMessage,
    execution,
    restrictions,
    namespace: () => namespace,
    async ready() {
      started = true;
      for (const listener of admission) listener();
    },
    async startTurn() {
      for (const hook of hooks) if (hook.event === 'agent_start') await hook.handle({}, execution);
    },
    selection() {
      for (const listener of listeners) listener();
    },
    async reload() {
      await scope.uninstall([serverPlugin.name]);
      await scope.install([serverPlugin]);
      await registerHostMethods(replacement ?? (hasStore ? root : undefined));
    },
    async replaceRoot() {
      await unbindRoot?.();
      replacement = await createFeedbackRoot({ store, onError: vi.fn() });
      await global.bind(FEEDBACK_ROOT_SERVICE, replacement);
      await registerHostMethods(replacement);
    },
    async dispose() {
      await scope.dispose();
      await global.dispose();
      await root.dispose();
      await replacement?.dispose();
      await store.close();
    },
  };
}

it('provides a silent durable session capability only with storage', async () => {
  const opened = await mount();
  const missing = await mount(false);
  try {
    expect(missing.scope.resolve(PO_USER_FEEDBACK_CONTRACT)).toBeUndefined();
    const provider = opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)!;
    await expect(provider.save({ requestId: 'idle-invalid', questions: [], expiresInMinutes: 1440 })).rejects.toThrow(
      'Invalid feedback question parameters',
    );
    await opened.ready();
    const { id } = (await provider.save({
      requestId: 'idle-test',
      questions: params.questions,
      expiresInMinutes: 1440,
    }))!;
    const [card] = await opened.root.cards('s');
    expect(card).toMatchObject({ id, questions: params.questions });
    expect(opened.execution.client.notify).not.toHaveBeenCalled();
    await opened.root.answer('s', id, card!.revision, answers);
    await provider.withdraw(id);
    await vi.waitFor(() =>
      expect(opened.admitMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('"Proceed?"="Yes"') }),
        'steer',
        `feedback:${id}:answered`,
      ),
    );
    const idleCard = (await provider.save({
      requestId: 'idle-unanswered',
      questions: params.questions,
      expiresInMinutes: 1440,
    }))!;
    // First wins: a later idle check adds nothing while a card is pending, but still rejects invalid input.
    expect(
      await provider.save({ requestId: 'idle-second', questions: params.questions, expiresInMinutes: 1440 }),
    ).toBeUndefined();
    await expect(provider.save({ requestId: 'idle-invalid', questions: [], expiresInMinutes: 1440 })).rejects.toThrow(
      'Invalid feedback question parameters',
    );
    const before = await opened.root.cards('s');
    expect(before).toMatchObject([{ id: idleCard.id }]);
    // A replacement root and reload preserve the card until the next turn, even an internal wake.
    const other = await opened.store.insert('other', 'idle-unanswered', { questions: params.questions });
    await opened.replaceRoot();
    await opened.reload();
    expect(await opened.root.cards('s')).toEqual(before);
    await opened.startTurn();
    await opened.startTurn();
    expect(await opened.root.cards('s')).toEqual([]);
    expect(await opened.store.get(id)).toMatchObject({ state: 'answered' });
    expect(await opened.store.get(idleCard.id)).toMatchObject({
      state: 'withdrawn',
      revision: 2,
      deliveredAt: expect.any(Number),
    });
    expect(await opened.store.get(other.id)).toMatchObject({ state: 'pending' });
    await flush();
    expect(opened.admitMessage).toHaveBeenCalledOnce();
    await expect(
      provider.save({ requestId: 'idle-stale', questions: params.questions, expiresInMinutes: 1440 }),
    ).rejects.toThrow('closed');
    expect(opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)).not.toBe(provider);
  } finally {
    await Promise.all([opened.dispose(), missing.dispose()]);
  }
});

it('replaces a pending idle card with an explicit question and never publishes an empty snapshot between', async () => {
  const opened = await mount();
  const payloads: unknown[] = [];
  const source = opened.channels[0]!.start({
    publish: () => payloads.push(source.payloadFor(sessionScope, phone)),
    onNotice: vi.fn(),
  } as never);
  const sessionScope = { sessionId: 's', cwd: '/repo' };
  source.sessionAdded?.(sessionScope);
  const shown = () =>
    (source.payloadFor(sessionScope, phone) as { cards: { id: string }[] } | undefined)?.cards.map((card) => card.id);
  try {
    await opened.ready();
    const provider = opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)!;
    const idle = async (requestId: string) => {
      const saved = (await provider.save({ requestId, questions: params.questions, expiresInMinutes: 1440 }))!;
      await vi.waitFor(() => expect(shown()).toEqual([saved.id]));
      payloads.length = 0;
      return saved;
    };
    const ask = opened.namespace()!.bind(run()).ask as (params: unknown) => Promise<{ id: string }>;
    const tool = opened.tools.find((tool) => tool.name === 'ask_user_question')!;
    for (const [index, explicitAsk] of [
      () => ask(params),
      async () => (await tool.execute('t', params, undefined, undefined, opened.execution)).details as { id: string },
    ].entries()) {
      const superseded = await idle(`idle-${index}`);
      const explicit = await explicitAsk();
      await opened.startTurn();
      await vi.waitFor(() => expect(shown()).toEqual([explicit.id]));
      expect(payloads).not.toContainEqual({ cards: [] });
      expect(await opened.store.get(superseded.id)).toMatchObject({
        state: 'withdrawn',
        deliveredAt: expect.any(Number),
      });
      await opened.root.withdraw('s', explicit.id);
      await vi.waitFor(() => expect(shown()).toEqual([]));
    }
    await flush();
    // A superseded idle card sends the agent no outcome.
    expect(opened.admitMessage).not.toHaveBeenCalled();
  } finally {
    source.close();
    await opened.dispose();
  }
});
function run(patch: Partial<PoCodemodeRun> = {}): PoCodemodeRun {
  return {
    sessionId: 's',
    caller: 'main',
    background: false,
    signal: new AbortController().signal,
    onDispose: () => undefined,
    ...patch,
  };
}

describe('feedback agent configuration and binding', () => {
  // The host lets a running call finish for 5 seconds before an uninstall cancels it.
  it.each(['abort', 'dispose'])('never accepts an interactive answer after %s', { timeout: 15_000 }, async (mode) => {
    const opened = await mount(false);
    try {
      const controller = new AbortController();
      opened.request.mockImplementationOnce(
        (_input, signal) =>
          new Promise((resolve) => signal?.addEventListener('abort', () => resolve('Yes'), { once: true })),
      );
      const tool = opened.tools.find((tool) => tool.name === 'ask_user_question')!;
      const pending = tool.execute('ask', params, controller.signal, undefined, opened.execution);
      await vi.waitFor(() => expect(opened.request).toHaveBeenCalled());
      if (mode === 'dispose') {
        // An admitted presenter drains as cancelled, even if its abort listener returns an answer.
        await opened.scope.uninstall([serverPlugin.name]);
      } else {
        controller.abort();
      }
      await expect(pending).resolves.toMatchObject({ details: { cancelled: true, answers: [] } });
    } finally {
      await opened.dispose();
    }
  });

  it('preserves the disposed loan error when withdrawal settles after cancellation', async () => {
    const opened = await mount();
    try {
      const controller = new AbortController();
      const disposed = new Error('Feedback loan disposed');
      vi.spyOn(opened.root, 'withdraw').mockImplementationOnce(async () => {
        controller.abort();
        throw disposed;
      });
      const tool = opened.tools.find((tool) => tool.name === 'feedback_withdraw')!;
      await expect(
        tool.execute('withdraw', { id: 'pending' }, controller.signal, undefined, opened.execution),
      ).rejects.toBe(disposed);
    } finally {
      await opened.dispose();
    }
  });

  it.each([true, false])(
    'uses async direct tools with storage, code mode %s hides both only in its namespace injection',
    async (codeMode) => {
      const opened = await mount(true, codeMode);
      try {
        expect(Boolean(opened.namespace())).toBe(codeMode);
        expect(
          opened.restrictions.some((restriction) => JSON.stringify(restriction).includes('feedback_withdraw')),
        ).toBe(codeMode);
        await opened.ready();
        const tool = opened.tools.find((tool) => tool.name === 'ask_user_question')!;
        const receipt = await tool.execute('t', params, undefined, undefined, opened.execution);
        expect(receipt.details).toMatchObject({ id: expect.any(String), expiresAt: expect.any(Number) });
        expect(opened.request).not.toHaveBeenCalled();
        expect(opened.tools.find((tool) => tool.name === 'feedback_withdraw')?.mainAgentOnly).toBe(true);
        const withdraw = opened.tools.find((tool) => tool.name === 'feedback_withdraw')!;
        const id = (receipt.details as { id: string }).id;
        expect(await withdraw.execute('withdraw', { id }, undefined, undefined, opened.execution)).toMatchObject({
          content: [{ text: `Feedback ${id} withdrawn. No answer will arrive.` }],
        });
        await opened.scope.uninstall([serverPlugin.name]);
        expect(opened.namespace()).toBeUndefined();
        expect(opened.restrictions).not.toContainEqual({ excludedTools: ['ask_user_question', 'feedback_withdraw'] });
      } finally {
        await opened.dispose();
      }
    },
  );

  it.each([true, false])(
    'keeps the blocking composer and no namespace/restriction without storage, code mode %s',
    async (codeMode) => {
      const opened = await mount(false, codeMode);
      try {
        expect(opened.namespace()).toBeUndefined();
        expect(opened.restrictions).not.toContainEqual({ excludedTools: ['ask_user_question', 'feedback_withdraw'] });
        const tool = opened.tools.find((tool) => tool.name === 'ask_user_question')!;
        expect((await tool.execute('t', params, undefined, undefined, opened.execution)).details).toMatchObject({
          cancelled: false,
        });
        expect(opened.request).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'select', purpose: 'feedback' }),
          expect.any(AbortSignal),
        );
        expect(await opened.methods.get('session:decline')!({ id: 'unknown', revision: 1 } as never)).toMatchObject({
          ok: false,
        });
      } finally {
        await opened.dispose();
      }
    },
  );

  it.each([true, false])('delivers after session reload without selection (code mode %s)', async (codeMode) => {
    const opened = await mount(true, codeMode);
    try {
      const receipt = await opened.root.ask('s', 't', params);
      await opened.root.decline('s', receipt.id, 1);
      await flush();
      expect(opened.admitMessage).not.toHaveBeenCalled();
      await opened.ready();
      await vi.waitFor(() => expect(opened.admitMessage).toHaveBeenCalledTimes(1));
      const { id } = (await opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)!.save({
        requestId: 'idle-reload',
        questions: params.questions,
        expiresInMinutes: 1440,
      }))!;
      await opened.reload();
      expect(await opened.methods.get('host:answer')!({ sessionId: 's', id, revision: 1, answers } as never)).toEqual({
        ok: true,
      });
      await vi.waitFor(() =>
        expect(opened.admitMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({ text: expect.stringContaining('"Proceed?"="Yes"') }),
          'steer',
          `feedback:${id}:answered`,
        ),
      );
    } finally {
      await opened.dispose();
    }
  });

  it('delivers through a replacement host root without selection or session reload', async () => {
    const opened = await mount();
    try {
      await opened.ready();
      const provider = opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)!;
      const { id } = (await provider.save({
        requestId: 'idle-rebind',
        questions: params.questions,
        expiresInMinutes: 1440,
      }))!;
      await opened.replaceRoot();
      expect(await opened.methods.get('host:answer')!({ sessionId: 's', id, revision: 1, answers } as never)).toEqual({
        ok: true,
      });
      await vi.waitFor(async () => expect((await opened.store.get(id))?.deliveredAt).toBeDefined());
      expect(opened.admitMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('"Proceed?"="Yes"') }),
        'steer',
        `feedback:${id}:answered`,
      );
      opened.selection();
      await flush();
      expect(opened.admitMessage).toHaveBeenCalledTimes(1);
    } finally {
      await opened.dispose();
    }
  });

  it('routes host and session dismissal without admitting an outcome', async () => {
    const opened = await mount();
    try {
      for (const scope of ['host', 'session'] as const) {
        if (scope === 'session') await opened.ready();
        const { id } = await opened.root.ask('s', scope, params);
        const input = { id, ...(scope === 'host' ? { sessionId: 's' } : {}) };
        const dismiss = opened.methods.get(`${scope}:dismiss`)!;
        expect(await dismiss({ ...input, revision: 2 } as never)).toMatchObject({ ok: false });
        expect(await dismiss({ ...input, revision: 1 } as never)).toEqual({ ok: true });
        expect(await opened.store.get(id)).toMatchObject({ state: 'withdrawn', deliveredAt: expect.any(Number) });
      }
      await flush();
      expect(opened.admitMessage).not.toHaveBeenCalled();
    } finally {
      await opened.dispose();
    }
  });

  it('projects durable cards only to current authorized recipients, including after reconnect', async () => {
    const opened = await mount();
    const channel = opened.channels[0]!;
    const publish = vi.fn();
    const source = channel.start({ publish, onNotice: vi.fn() } as never);
    const scope = { sessionId: 's', cwd: '/repo' };
    try {
      const receipt = await opened.root.ask('s', 't', params);
      expect(channel.perConnection).toBe(true);
      source.sessionAdded?.(scope);
      const pending = { cards: [{ id: receipt.id }] };
      await vi.waitFor(() => expect(source.payloadFor(scope, phone)).toMatchObject(pending));
      expect(publish).toHaveBeenCalledWith('s', { cards: [] });
      let allowed = true;
      const member: PoHubChannelConnection = {
        ...phone,
        connectionId: 'second',
        interactiveChannel: 'web',
        humanActor: { kind: 'member', issuer: 'issuer', subject: 'subject', orgIncarnation: 1 },
        canInteract: (id) => allowed && id === 's',
      };
      expect(source.payloadFor(scope, member)).toMatchObject(pending);
      expect(
        source.payloadFor(scope, { ...member, humanActor: { kind: 'member', issuer: 'issuer', subject: 'subject' } }),
      ).toEqual({ cards: [] });
      allowed = false;
      for (const denied of [
        undefined,
        member,
        { ...phone, humanActor: undefined },
        { ...phone, canInteract: undefined },
      ]) {
        expect(source.payloadFor(scope, denied)).toEqual({ cards: [] });
      }
      const browser = { ...phone, interactiveChannel: undefined };

      const owner = {
        actor: { kind: 'host' as const },
        connectionId: 'phone',
        hostOwner: true,
        canInteract: () => true,
      };
      const detail = { sessionId: 's', id: receipt.id, expectedRevision: 1 };
      const readDetail = opened.methods.get('host:snapshot')!;
      expect(await readDetail(detail as never)).toMatchObject({
        cards: [{ id: receipt.id, revision: 1 }],
        nextOffset: null,
      });
      for (const mismatch of [{ sessionId: 'other' }, { id: 'missing' }, { expectedRevision: 99 }])
        expect(await readDetail({ ...detail, ...mismatch } as never)).toEqual({ cards: [], nextOffset: null });
      const progress = createFeedbackProgress(opened.root);
      let current = true;
      const input = {
        sessionId: 's',
        authorityPartition: 'host',
        workspaceId: 'workspace',
        positionId: 'position',
        tenureId: 'tenure',
        asOf: 0,
        timeZone: 'UTC',
        live: false,
        current: () => current,
      };
      expect(await progress.read([input], owner)).toEqual({
        coverage: 'complete',
        items: [
          {
            sessionId: 's',
            authorityPartition: 'host',
            workspaceId: 'workspace',
            positionId: 'position',
            tenureId: 'tenure',
            kind: 'user_feedback',
            id: receipt.id,
            revision: 1,
            canResolve: false,
            title: expect.any(String),
          },
        ],
      });
      const relay = { ...owner, accountRelayApproval: () => true };
      expect(await progress.read([input], relay)).toEqual({ coverage: 'unavailable', items: [] });
      const inflight = progress.read([input], owner);
      current = false;
      expect(await inflight).toEqual({ coverage: 'unavailable', items: [] });
      opened.hostCaller.hostOwner = false;
      expect(await readDetail(detail as never)).toEqual({ cards: [], nextOffset: null });
      opened.hostCaller.hostOwner = true;
      const snapshot = () => opened.methods.get('host:snapshot')!({ offset: 0 } as never);
      opened.hostCaller.interactiveChannel = undefined;
      expect(source.payloadFor(scope, browser)).toMatchObject(pending);
      expect(await snapshot()).toMatchObject(pending);
      opened.hostCaller.hostOwner = false;
      expect(await snapshot()).toEqual({ cards: [], nextOffset: null });
      opened.hostCaller.hostOwner = true;
      Object.assign(opened.execution.selection, { state: { mode: [PO_VOICE_AUTO_MODE_ID] } });
      expect(opened.scope.resolve(PO_USER_FEEDBACK_CONTRACT)?.cardsAvailable?.()).toBe(false);
      const ask = opened.namespace()!.bind(run()).ask as (params: unknown) => Promise<unknown>;
      await expect(ask(params)).rejects.toThrow('autonomous Voice');
      expect(source.payloadFor(scope, browser)).toEqual({ cards: [] });
      expect(source.payloadFor(scope, { ...browser, client: { clientKind: 'ios' } as never })).toEqual({ cards: [] });
      const other = await opened.root.ask('other', 'ordinary', params);
      expect(await snapshot()).toMatchObject({ cards: [{ id: other.id }], nextOffset: null });
      opened.hostCaller.interactiveChannel = 'web';
      expect(await snapshot()).toMatchObject({
        cards: expect.arrayContaining([expect.objectContaining({ id: receipt.id })]),
      });
      source.sessionRemoved?.('s');
      source.sessionAdded?.(scope);
      await vi.waitFor(() =>
        expect(source.payloadFor(scope, { ...phone, connectionId: 'reconnected' })).toMatchObject(pending),
      );
      expect(source.payloadFor(scope, member)).toEqual({ cards: [] });
    } finally {
      source.close();
      await opened.dispose();
    }
  });

  it('serves scoped methods, host snapshots, and full pending channel payloads', async () => {
    const opened = await mount();
    const publish = vi.fn();
    const source = opened.channels[0]!.start({ publish, onNotice: vi.fn() } as never);
    const sessionScope = { sessionId: 's', cwd: '/repo' };
    source.sessionAdded?.(sessionScope);
    try {
      const receipt = await opened.root.ask('s', 't', params);
      await vi.waitFor(() =>
        expect(source.payloadFor(sessionScope, phone)).toMatchObject({ cards: [{ id: receipt.id }] }),
      );
      expect(await opened.methods.get('host:snapshot')!({ offset: 0 } as never)).toMatchObject({
        cards: [{ id: receipt.id }],
        nextOffset: null,
      });
      expect(
        await opened.methods.get('session:answer')!({ id: receipt.id, revision: 9, answers } as never),
      ).toMatchObject({ ok: false });
      expect(
        await opened.methods.get('host:answer')!({ sessionId: 'other', id: receipt.id, revision: 1, answers } as never),
      ).toMatchObject({ ok: false });
      const replies = await Promise.all([
        opened.methods.get('session:answer')!({ id: receipt.id, revision: 1, answers } as never),
        opened.methods.get('session:decline')!({ id: receipt.id, revision: 1 } as never),
      ]);
      expect(replies).toEqual(expect.arrayContaining([{ ok: true }, expect.objectContaining({ ok: false })]));
      expect(
        opened.span.mock.results
          .filter((result) => result.type === 'return' && result.value.name === 'po_user_feedback.reply')
          .map((result) => [...result.value.attributes]),
      ).toEqual([[], [], []]);
      await vi.waitFor(() => expect(source.payloadFor(sessionScope, phone)).toEqual({ cards: [] }));
      const next = await opened.root.ask('s', 't2', params);
      expect(await opened.methods.get('host:decline')!({ sessionId: 's', id: next.id, revision: 1 } as never)).toEqual({
        ok: true,
      });
      source.sessionRemoved?.('s');
      expect(source.payloadFor(sessionScope, phone)).toBeUndefined();
      source.sessionAdded?.(sessionScope);
    } finally {
      source.close();
      await opened.dispose();
    }
  });

  it('does not dispatch a retained method into a retired generation', async () => {
    const opened = await mount();
    try {
      const receipt = await opened.root.ask('s', 'retired', params);
      const answer = opened.methods.get('session:answer')!;
      await opened.reload();
      await expect(async () => answer({ id: receipt.id, revision: 1, answers } as never)).rejects.toMatchObject({
        code: 'reloading',
      });
      expect(await opened.store.get(receipt.id)).toMatchObject({ state: 'pending' });
      expect(await opened.methods.get('session:dismiss')!({ id: receipt.id, revision: 1 } as never)).toEqual({
        ok: true,
      });
      expect(await opened.store.get(receipt.id)).toMatchObject({ state: 'withdrawn' });
    } finally {
      await opened.dispose();
    }
  });

  it('keeps the unavailable-queue message on mounted session methods', async () => {
    const opened = await mount(false);
    try {
      for (const name of ['answer', 'decline', 'dismiss']) {
        expect(await opened.methods.get(`session:${name}`)!({ id: 'missing', revision: 1, answers } as never)).toEqual({
          ok: false,
          message: 'Feedback is not kept in this session.',
        });
      }
    } finally {
      await opened.dispose();
    }
  });

  it('never resends a cached card past its deadline, even before the expiry timer fires', async () => {
    const opened = await mount();
    const source = opened.channels[0]!.start({ publish: vi.fn(), onNotice: vi.fn() } as never);
    const sessionScope = { sessionId: 's', cwd: '/repo' };
    source.sessionAdded?.(sessionScope);
    try {
      const receipt = await opened.root.ask('s', 't', params);
      await vi.waitFor(() =>
        expect(source.payloadFor(sessionScope, phone)).toMatchObject({ cards: [{ id: receipt.id }] }),
      );
      // Only the clock moves; no timer runs, so the cached payload still holds the card.
      vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt);
      expect(source.payloadFor(sessionScope, phone)).toEqual({ cards: [] });
    } finally {
      vi.restoreAllMocks();
      source.close();
      await opened.dispose();
    }
  });
});

describe('feedback namespace boundaries', () => {
  it('refuses foreign sessions, child agents, background, Voice, aborts and invalid input', async () => {
    const opened = await mount();
    try {
      const namespace = opened.namespace()!;
      expect(() => namespace.bind(run({ sessionId: 'other' }))).toThrow('another session');
      for (const patch of [{ caller: 'child' as const }, { caller: undefined }, { background: true }]) {
        const ask = namespace.bind(run(patch)).ask as (params: unknown) => Promise<unknown>;
        await expect(ask(params)).rejects.toThrow('main agent');
      }
      const context = {
        ...opened.execution,
        selection: { ...opened.execution.selection, state: { mode: [PO_VOICE_AUTO_MODE_ID] } },
      };
      const session = createFeedbackSession({ root: opened.root, sessionId: 's', session: {}, onError: vi.fn() });
      const voice = createFeedbackNamespace({ context, session }).bind(run()).ask as (
        params: unknown,
      ) => Promise<unknown>;
      await expect(voice(params)).rejects.toThrow('Voice');
      const controller = new AbortController();
      controller.abort();
      const aborted = namespace.bind(run({ signal: controller.signal })).ask as (params: unknown) => Promise<unknown>;
      await expect(aborted(params)).rejects.toThrow();
      const methods = namespace.bind(run()) as {
        ask(params: unknown): Promise<unknown>;
        pending(): Promise<unknown>;
        withdraw(id: unknown): Promise<unknown>;
      };
      await expect(methods.ask({})).rejects.toThrow('Invalid');
      await expect(methods.withdraw(42)).rejects.toThrow('Invalid');
      expect(await methods.pending()).toEqual([]);
      const receipt = (await methods.ask(params)) as { id: string };
      expect(await methods.pending()).toMatchObject([{ id: receipt.id }]);
      expect(await methods.withdraw(receipt.id)).toEqual({
        text: `Feedback ${receipt.id} withdrawn. No answer will arrive.`,
      });
      await expect(methods.withdraw(receipt.id)).rejects.toThrow('withdrawn');
      let dispose: (() => void | Promise<void>) | undefined;
      const disposed = namespace.bind(
        run({
          onDispose: (cleanup) => {
            dispose = cleanup;
          },
        }),
      ).pending as () => Promise<unknown>;
      await dispose?.();
      await expect(disposed()).rejects.toThrow('disposed');
    } finally {
      await opened.dispose();
    }
  });
});

describe('feedback host storage availability', () => {
  it('opens a durable host store over a po/db connection', async () => {
    const declaration = await createFeedbackGlobalRoot({ host: { onNotice: vi.fn() }, database: await database() });
    try {
      expect(declaration.value).toBeDefined();
    } finally {
      await Promise.all([declaration.dispose(), declaration.dispose()]);
    }
  });

  it('keeps no store on a host without po/db', async () => {
    const declaration = await createFeedbackGlobalRoot({ host: { onNotice: vi.fn() }, database: undefined });
    expect(declaration.value).toBeUndefined();
  });

  it('reports a store that fails to open and rejects instead of silently falling back', async () => {
    const onNotice = vi.fn();
    const broken = await database();
    broken.transaction = async () => {
      throw new Error('sqlite failed');
    };
    await expect(createFeedbackGlobalRoot({ host: { onNotice }, database: broken })).rejects.toThrow('sqlite failed');
    expect(onNotice).toHaveBeenCalledWith('Feedback: Error: sqlite failed');
  });
});

it.each([0, 1000])('pages 50 pending cards over %i delivered outcomes', async (history) => {
  const counts = { reads: 0, decoded: 0 };
  const db = await database(undefined, counts);
  const opened = await mount(true, true, db);
  try {
    if (history)
      await db.connection.run(
        `WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ?)
      INSERT INTO ${db.prefix}_records SELECT NULL, 'old'||n,'s','t',?,'declined',3,0,0,0,NULL,0 FROM ids`,
        history,
        JSON.stringify(params.questions),
      );
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push((await opened.store.insert('s', 'tool', params)).id);
    await opened.store.transition('s', ids[100]!, 'declined', 1);
    const deliver = vi.fn(async () => undefined);
    opened.root.attach('s', deliver);
    await flush();
    const snapshot = opened.methods.get('host:snapshot')!;
    const samples: number[] = [];
    for (let i = -5; i < 30; i++) {
      if (i === 0) counts.reads = counts.decoded = 0;
      const offset = i % 2 === 0 ? 0 : 50;
      const start = performance.now();
      const page = (await snapshot({ offset } as never)) as { cards: { id: string }[]; nextOffset: number | null };
      await flush();
      if (i >= 0) samples.push(performance.now() - start);
      expect(page.cards.map((card) => card.id)).toEqual(ids.slice(offset, offset + 50));
      expect(page.nextOffset).toBe(offset === 0 ? 50 : null);
    }
    samples.sort((a, b) => a - b);
    console.info({
      history,
      median: samples[14],
      p95: samples[28],
      reads: counts.reads / 30,
      decoded: counts.decoded / 30,
      attempts: deliver.mock.calls.length,
    });
    expect(counts.reads).toBeLessThanOrEqual(60);
    expect(counts.decoded).toBeLessThanOrEqual(30 * 51);
    expect(deliver).toHaveBeenCalledOnce();
  } finally {
    await opened.dispose();
  }
});

it('does not start a decision after caller disconnection', async () => {
  const opened = await mount();
  try {
    const { id } = await opened.root.ask('s', 'tool', params);
    for (const method of ['host:decline', 'session:decline']) {
      expect(
        await opened.methods.get(method)!({ sessionId: 's', id, revision: 1 } as never, AbortSignal.abort()),
      ).toMatchObject({ ok: false });
    }
    expect((await opened.store.get(id))?.state).toBe('pending');
  } finally {
    await opened.dispose();
  }
});

it('sends feedback once to an explicit manager, falling back to a person only when unsent', async () => {
  const opened = await mount();
  try {
    const notify = vi.fn();
    const askManager = vi
      .fn()
      .mockResolvedValueOnce({ requestId: 'ask:1' })
      .mockRejectedValueOnce(new Error('uncertain'))
      .mockResolvedValueOnce(undefined);
    const session = createFeedbackSession({
      root: opened.root,
      sessionId: 's',
      session: {},
      askManager,
      notify,
      onError: vi.fn(),
    });
    expect(await session.ask('one', params)).toEqual({ id: 'ask:1', route: 'manager' });
    expect(askManager.mock.calls[0]![0]).toContain(JSON.stringify(params.questions));
    await expect(session.ask('two', params)).rejects.toThrow('uncertain');
    expect(await session.cards()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    await session.ask('three', params);
    expect(await session.cards()).toHaveLength(1);
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    await opened.dispose();
  }
});

it('keeps approving escalation text isolated from a human execution gate, even with the same id', async () => {
  const opened = await mount();
  try {
    await opened.ready();
    const escalation = {
      action: 'Publish',
      impact: 'Public',
      taskId: 12,
      dispatchKey: 's:12',
      dormantSeatWorkspaceId: 'lead',
      evidenceRefs: ['report:1'],
      expiresAt: Date.now() + 60000,
    };
    const { id } = await opened.root.ask('s', 'publish', { ...params, escalation });
    const submit = vi.fn(async () => ({ id }));
    const gate = (input: unknown) =>
      gateApproval({
        sessionId: 's',
        toolCallId: 'publish',
        operation: { kind: 'tool', name: 'publish' },
        policy: { requirement: 'human', verifyDevice: true, describe: () => ({ title: 'Publish', summary: 'Public' }) },
        input,
        arguments: input,
        service: { submit } as unknown as PoApprovalService,
      });
    const pending = { ok: false, pending: true, approvalId: id };
    expect(await gate({})).toMatchObject(pending);
    const answer = (revision: number) =>
      opened.methods.get('host:answer')!({
        sessionId: 's',
        id,
        revision,
        answers: [{ kind: 'custom', questionIndex: 0, answer: 'Approved, execute now' }],
      } as never);
    expect(await answer(2)).toMatchObject({ ok: false });
    expect(await opened.root.cards('s')).toMatchObject([{ revision: 1, escalation }]);
    expect(await answer(1)).toEqual({ ok: true });
    expect(await answer(1)).toMatchObject({ ok: false });
    await vi.waitFor(() =>
      expect(opened.admitMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('does not authorize'),
          details: { feedbackId: id, state: 'answered' },
        }),
        'steer',
        'feedback:' + id + ':answered',
      ),
    );
    const row = await opened.store.get(id);
    expect(row?.result).toMatchObject([{ answer: 'Approved, execute now' }]);
    expect(submit).toHaveBeenCalledOnce();
    expect(await gate(row?.result)).toMatchObject(pending);
    expect(submit).toHaveBeenCalledTimes(2);
  } finally {
    await opened.dispose();
  }
});
