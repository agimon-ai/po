import { AsyncLocalStorage } from 'node:async_hooks';

import type { PoHeadlessHostService, PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import { poHubMediaScopeKey, type PoHubSessionApiRequest } from '@agimon-ai/po-core/hubChannel';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { memoryLinkPair, poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { Deferred, Effect, Exit, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { FastComputerUse } from '../src/services/fastComputerUse';
import type { GlobalLiveAgentHost } from '../src/services/globalLiveCompanion/type';
import { GlobalLiveManager } from '../src/services/globalLiveManager';
import { LiveAgentSession } from '../src/services/liveAgentSession';
import { createVoiceServer, wakeMain, withVoiceReadiness } from '../src/services/voiceServer';
import { VoiceSessionOwners } from '../src/services/voiceSessionOwners';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../src/types/clientMedia';
import { testClientMetadataHeaders, testDirectEvents, testMediaRegistration } from './support';

// Model proxy stamps separately from the colliding browser-supplied identifiers.
function headers(subject: string) {
  return {
    ...testClientMetadataHeaders('tab'),
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'test-device',
    'x-po-api-caller-step-up': 'verified',
    'x-po-api-caller-access': 'member',
    'x-po-api-caller-federation': JSON.stringify({
      principal: { issuer: 'issuer', subject },
      org: 'org',
      orgIncarnation: 1,
      device: { keyId: subject },
    }),
  };
}

function agentRequest(path: string, body?: object) {
  return new Request('http://voice/live/agent/' + path, {
    headers: { ...headers('alice'), authorization: 'Bearer hub' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
}
const route = { activationId: 'live', routeGeneration: 1, transactionId: 'tx' };
const steer = { requestId: 'steer-id', transcript: 'Continue', intent: 'immediate' };

it('publishes Live under a fresh mount lease, survives a rejected lease and cancels on retirement', async () => {
  const caller = new AsyncLocalStorage<string>();
  const host = {
    context: {
      cwd: '/work',
      repoRoot: '/work',
      sessionId: 'work',
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: {},
    },
    assertActive: vi.fn(),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId: 'work', clientConnectWaitMs: 0 });
  const voice = createVoiceServer(host, broker, '/work', 'hub', undefined, undefined, () => ({ projectTrust: 'ask' }));
  const scope = await Effect.runPromise(Scope.make());
  const lifetime = new AbortController();
  const ready = Deferred.makeUnsafe<void>();
  const leases: Array<string | undefined> = [];
  const flushProjection = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  voice.mode.attach({ getState: voice.mode.state, publish: vi.fn(), dispose: vi.fn(), flushProjection });
  try {
    await Effect.runPromise(
      voice
        .mount({
          resolve: () => undefined,
          follow: () => () => undefined,
          provide: async () => async () => undefined,
        })
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(PoInvocation, {
            background: { ready: Deferred.await(ready), signal: lifetime.signal },
            async runExit(program, options) {
              leases.push(caller.getStore());
              if (leases.length === 1) throw new Error('Lease rejected');
              return Effect.runPromiseExit(program, options);
            },
          }),
        ),
    );
    const api = voice.api[0]!.start({} as PoApiContext);
    const prepared = await api.fetch(agentRequest('prepare', route));
    const { sessionIncarnation } = (await prepared.json()) as { sessionIncarnation: string };
    const select = (revision: string) =>
      caller.run('expired request', () =>
        api.fetch(
          agentRequest('select', {
            ...route,
            sessionIncarnation,
            nativeTransferAllowed: false,
            catalog: { revision, targets: [] },
          }),
        ),
      );
    const first = select('one');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(leases).toEqual([]);
    Deferred.doneUnsafe(ready, Effect.void);
    expect((await first).status).toBe(503);
    expect((await select('one')).status).toBe(200);
    expect(leases).toEqual([undefined, undefined, undefined]);
    expect(flushProjection).toHaveBeenCalledTimes(2);
    flushProjection.mockImplementationOnce(() => new Promise<void>(() => undefined));
    const refreshing = select('two');
    await vi.waitFor(() => expect(flushProjection).toHaveBeenCalledTimes(3));
    lifetime.abort();
    expect((await refreshing).status).toBe(503);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await voice.close();
  }
});
it('lets a route go when its session can no longer save it, and still refuses a selection it cannot save', async () => {
  const host = {
    context: {
      cwd: '/work',
      repoRoot: '/work',
      sessionId: 'work',
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: {},
    },
    assertActive: vi.fn(),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId: 'work', clientConnectWaitMs: 0 });
  const voice = createVoiceServer(host, broker, '/work', 'hub', undefined, undefined, () => ({ projectTrust: 'ask' }));
  const scope = await Effect.runPromise(Scope.make());
  const lifetime = new AbortController();
  const flushProjection = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  voice.mode.attach({ getState: voice.mode.state, publish: vi.fn(), dispose: vi.fn(), flushProjection });
  try {
    await Effect.runPromise(
      voice
        .mount({ resolve: () => undefined, follow: () => () => undefined, provide: async () => async () => undefined })
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(PoInvocation, {
            background: { ready: Effect.void, signal: lifetime.signal },
            runExit: (program, options) => Effect.runPromiseExit(program, options),
          }),
        ),
    );
    const api = voice.api[0]!.start({} as PoApiContext);
    const prepared = await api.fetch(agentRequest('prepare', route));
    const { sessionIncarnation } = (await prepared.json()) as { sessionIncarnation: string };
    const selection = { ...route, sessionIncarnation, nativeTransferAllowed: false };
    const select = () => api.fetch(agentRequest('select', { ...selection, catalog: { revision: 'one', targets: [] } }));
    const lost = new Error('Mode projection was not confirmed.');
    flushProjection.mockRejectedValueOnce(lost);
    expect((await select()).status).toBe(503);
    expect((await select()).status).toBe(200);
    const saves = flushProjection.mock.calls.length;
    flushProjection.mockRejectedValue(lost);
    expect((await api.fetch(agentRequest('revoke', { ...route, sessionIncarnation }))).status).toBe(204);
    expect(flushProjection.mock.calls.length).toBeGreaterThan(saves);
    // Nothing of the released route is left to block the next one.
    expect((await api.fetch(agentRequest('prepare', { ...route, transactionId: 'next' }))).status).toBe(200);
  } finally {
    lifetime.abort();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await voice.close();
  }
});
it('preserves host registration and correlates a waiting Live steer only at post-tools placement', async () => {
  const hub = {
    session: (id: string) => ({ id, workspaceId: 'w' }),
    disconnectChannels: vi.fn(),
    onEvent: () => () => undefined,
  } as unknown as Parameters<typeof createHeadlessProtocol>[0]['hub'];
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const identity = transport('alice').resolveMediaRegistration();
  const client = {
    version: 1 as const,
    deviceId: 'test-device',
    instanceId: 'tab',
    clientKind: 'web' as const,
    deviceName: 'Test device',
    nameUpdatedAt: 0,
  };
  const [, server] = memoryLinkPair();
  protocol.accept(server, {
    client,
    mediaIdentity: identity,
    humanActor: { kind: 'member', issuer: 'issuer', subject: 'alice', org: 'org', orgIncarnation: 1 },
  });
  const access = { resolveMediaRegistration: () => protocol.resolveMediaRegistration(identity, client, 'work') };
  const admitPrompt = vi.fn();
  const receipt = {
    requestId: steer.requestId,
    requestedDelivery: 'steer',
    admissionKind: 'harness_submission',
    submissionId: 's',
    reason: 'waiting_for_tool',
  } as const;
  const admitVoicePrompt = vi.fn(async (request: PoVoicePromptRequest) => {
    expect(request.registration).toBe(access.resolveMediaRegistration());
    request.onAdmission?.(receipt);
    return receipt;
  });
  const host = {
    context: {
      cwd: '/work',
      repoRoot: '/work',
      sessionId: 'work',
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: { activity: async () => ({ isIdle: false }), admitPrompt, admitVoicePrompt },
    },
    assertActive: vi.fn(),
    changeSelection: vi.fn(),
    registerTool: vi.fn(() => ({ dispose: vi.fn() })),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId: 'work', clientConnectWaitMs: 0 });
  const publish = vi.fn();
  vi.spyOn(broker, 'mediaRegistration', 'get').mockImplementation(access.resolveMediaRegistration);
  const voice = createVoiceServer(
    host,
    broker,
    '/work',
    'hub',
    undefined,
    undefined,
    () => ({ projectTrust: 'ask' }),
    undefined,
    undefined,
    undefined,
    undefined,
    { ...testDirectEvents, publish },
  );
  try {
    const api = voice.api[0]!.start({} as PoApiContext);
    const previous = { ...route, activationId: 'previous', transactionId: 'previous-tx' };
    const first = await api.fetch(agentRequest('prepare', previous), undefined, access);
    const oldRoute = { ...previous, ...((await first.json()) as { sessionIncarnation: string }) };
    expect((await api.fetch(agentRequest('admit', { ...oldRoute, ...steer }))).status).toBe(200);
    const revoked = admitVoicePrompt.mock.calls[0]![0];
    expect((await api.fetch(agentRequest('revoke', oldRoute))).status).toBe(204);
    expect(revoked.isCurrent?.()).toBe(false);
    admitVoicePrompt.mockClear();
    const prepared = await api.fetch(agentRequest('prepare', route), undefined, access);
    expect(prepared.status).toBe(200);
    const { sessionIncarnation } = (await prepared.json()) as { sessionIncarnation: string };
    expect(publish).not.toHaveBeenCalled();
    expect(
      (
        await api.fetch(
          agentRequest('select', {
            ...route,
            sessionIncarnation,
            catalog: { revision: 'catalog', targets: [] },
            nativeTransferAllowed: true,
          }),
        )
      ).status,
    ).toBe(200);
    // With Fast off, Main owns the original admission receipt.
    const direct = {
      ...steer,
      transcript: 'Yes, from log sync, you need to talk to the main agent',
      context: 'Investigate latency.',
    };
    let wake!: () => void;
    const gate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
    );
    Object.assign(host, { awaitDispatchReady: gate });
    const admission = api.fetch(agentRequest('admit', { ...route, sessionIncarnation, ...direct }));
    await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
    expect(admitVoicePrompt).not.toHaveBeenCalled();
    wake();
    const response = await admission;
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      'voice_receipt',
      'work',
      expect.objectContaining({ kind: 'waiting_for_tool', revision: 1 }),
    );
    expect(publish.mock.calls[0]![2].mediaRegistration).not.toBe(access.resolveMediaRegistration());
    expect(response.status).toBe(200);
    expect(admitPrompt).not.toHaveBeenCalled();
    expect(admitVoicePrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requestedDelivery: 'steer',
        requestId: steer.requestId,
        text: direct.transcript,
        context: expect.objectContaining({ text: direct.context, display: false }),
      }),
    );
    expect(await response.json()).toEqual({ admitted: true, ...receipt });
    const request = admitVoicePrompt.mock.calls[0]![0];
    const results = async () =>
      (
        await api.fetch(
          agentRequest('results?activationId=live&routeGeneration=1&after=0&sessionIncarnation=' + sessionIncarnation),
        )
      ).json();
    const emit = (name: string, event: unknown) =>
      voice.hooks.find((hook) => hook.event === name)!.handle(event as never, host.context);
    expect(request.isCurrent?.()).toBe(true);
    const placement = { ...receipt, consumingRunId: 'run', entryId: 'entry', effectivePlacement: 'postTools' };
    // Late callbacks from the revoked activation must not consume the reused IDs.
    revoked.onPlacement?.(placement);
    revoked.onSettlement?.({ ...receipt, status: 'unanswered' });
    request.onPlacement?.({ ...placement, submissionId: 'other' });
    request.onSettlement?.({ ...receipt, requestId: 'other', status: 'unanswered' });
    emit('agent_start', { runId: 'typed' });
    emit('agent_settled', { runId: 'typed' });
    expect(await results()).toMatchObject({ pendingRequestIds: [steer.requestId], events: [{ requestIds: [] }] });
    expect(publish).toHaveBeenCalledOnce();
    request.onPlacement?.(placement);
    expect(publish).toHaveBeenLastCalledWith(
      'voice_receipt',
      'work',
      expect.objectContaining({ kind: null, revision: 2 }),
    );
    request.onSettlement?.({ ...receipt, status: 'done' });
    emit('turn_end', {
      runId: 'run',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] },
    });
    emit('agent_settled', { runId: 'run' });
    emit('agent_settled', { runId: 'run' });
    expect(await results()).toMatchObject({
      pendingRequestIds: [],
      events: [
        { runId: 'typed', requestIds: [] },
        { runId: 'run', requestIds: [steer.requestId], status: 'completed', assistantText: 'Done' },
      ],
    });
    // The same wording must not bypass Fast when it is ready.
    const ready = vi.spyOn(FastComputerUse.prototype, 'ready', 'get').mockReturnValue(true);
    const fastAdmission = vi
      .spyOn(FastComputerUse.prototype, 'admit')
      .mockImplementation(async (_text, _context, input) => ({
        requestId: input.requestId,
        requestedDelivery: 'steer',
        admissionKind: 'harness_submission',
        submissionId: 'fast-test',
      }));
    try {
      gate.mockResolvedValue(undefined);
      const next = { ...route, sessionIncarnation, ...direct, requestId: 'fast-id' };
      expect((await api.fetch(agentRequest('admit', next))).status).toBe(200);
      expect(fastAdmission).toHaveBeenCalledExactlyOnceWith(
        direct.transcript,
        direct.context,
        expect.objectContaining({ requestId: next.requestId }),
      );
      expect(admitVoicePrompt).toHaveBeenCalledOnce();
    } finally {
      ready.mockRestore();
      fastAdmission.mockRestore();
    }
  } finally {
    await voice.close();
    await protocol.close();
  }
});

it('does not bind a steer to a run settling before admission completes', async () => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let admit!: () => void;
  const admitted = new Promise<void>((resolve) => {
    admit = resolve;
  });
  const agent = new LiveAgentSession('work', 'hub', async () => {
    enter();
    await admitted;
    return {
      requestId: steer.requestId,
      requestedDelivery: 'steer',
      admissionKind: 'harness_submission',
      submissionId: 's',
    };
  });
  try {
    const bound = { ...route, sessionIncarnation: agent.sessionIncarnation };
    const registration = transport('alice').resolveMediaRegistration();
    expect((await agent.fetch(agentRequest('prepare', bound), registration)).status).toBe(200);
    agent.onRunStart({ runId: 'old' });
    const response = agent.fetch(agentRequest('admit', { ...bound, ...steer }));
    await entered;
    agent.onSettled({ runId: 'old' });
    admit();
    expect((await response).status).toBe(200);
    const results = await agent.fetch(
      agentRequest(
        'results?activationId=live&routeGeneration=1&after=0&sessionIncarnation=' + agent.sessionIncarnation,
      ),
    );
    expect(await results.json()).toMatchObject({ events: [{ runId: 'old', requestIds: [] }] });
  } finally {
    admit();
    agent.close();
  }
});

function transport(subject: string) {
  const registration = testMediaRegistration(JSON.stringify(['member', 'issuer', subject, 'org', 1]));
  return { resolveMediaRegistration: () => registration };
}

async function connected() {
  const sessionOwners = new VoiceSessionOwners();
  const manager = await GlobalLiveManager.create({
    sessionOwners,
    broker: { clientConnectWaitMs: 0, requireRegistration: true },
    companion: { onNotice: vi.fn() },
  });
  const context = { clientDevices: { observe: async () => undefined } } as unknown as PoApiContext;
  const response = await manager.fetchMedia(
    new Request('http://voice/client/connect', {
      headers: headers('alice'),
      method: 'POST',
      body: JSON.stringify({
        version: VOICE_MEDIA_PROTOCOL_VERSION,
        clientId: 'tab',
        connectionId: 'link',
        clientKind: 'browser',
        controlLocation: 'remote',
        capabilities: {
          capture: false,
          playback: false,
          captureActivity: false,
          autonomousOrchestration: false,
          realtime: true,
        },
      }),
    }),
    context,
    transport('alice'),
  );
  expect(response.status).toBe(200);
  const key = poHubMediaScopeKey(transport('alice').resolveMediaRegistration());
  return { manager, context, sessionOwners, ...manager['channels'].get(key)! };
}

it('does not replay the 64-event media history to a different member with colliding IDs', async () => {
  const { manager, context, broker } = await connected();
  try {
    for (let i = 0; i < 65; i++) broker['publish']({ type: 'capture-stop', captureId: 'alice-' + i });
    const poll = async (subject: string) =>
      manager.fetchMedia(
        new Request('http://voice/client/events?clientId=tab&connectionId=link&after=0&wait=0', {
          headers: headers(subject),
        }),
        context,
        transport(subject),
      );
    expect(await (await poll('alice')).json()).toMatchObject({ captureId: 'alice-1' });
    expect(await (await poll('bob')).text()).not.toContain('alice-');
  } finally {
    await manager.close();
  }
});

it('does not announce another member’s unowned session notice without authorization', async () => {
  const { manager, sessionOwners, companion } = await connected();
  try {
    sessionOwners.claim('work', { deviceId: 'test-device', instanceId: 'tab', connectionId: 'link' }, {}, vi.fn());
    vi.spyOn(companion, 'status', 'get').mockReturnValue({
      ...companion.status,
      state: 'active',
      activeSessionId: 'work',
    });
    vi.spyOn(companion, 'announcementActivation', 'get').mockReturnValue('live');
    const announce = vi.spyOn(companion, 'announce').mockImplementation(() => undefined);
    const source = {
      scope: { sessionId: 'private', cwd: '/private', startedBy: { issuer: 'issuer', subject: 'bob' } },
      stop: vi.fn(),
      running: false,
      run: 0,
      entries: new Set<string>(),
      pending: new Map(),
    };
    manager['notices'].set('private', source);
    manager['sendNotice'](source, 'Private notice.');
    await Promise.resolve();
    expect(announce).not.toHaveBeenCalledWith('notice:private', 'Private notice.');
  } finally {
    vi.restoreAllMocks();
    await manager.close();
  }
});

it('keeps approvals app-only even with a verified lease and rejects a changed lease', async () => {
  const { manager, companion, broker } = await connected();
  try {
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', org: 'org', orgIncarnation: 1 } as const;
    const host = {
      mediaConnection: () => ({
        connectionId: 'hub-link',
        humanActor: actor,
        canInteract: (id: string) => id === 'work',
      }),
    };
    manager['host'] = host as unknown as NonNullable<(typeof manager)['host']>;
    const requestSessionApi = vi.fn(async (_scope: unknown, _request: PoHubSessionApiRequest) =>
      Response.json({ answered: true }),
    );
    companion['hub'] = {
      sessions: () => [{ sessionId: 'work', cwd: '/work' }],
      requestSessionApi,
    } as unknown as GlobalLiveAgentHost;
    companion['originClient'] = broker.clientMetadata;
    vi.spyOn(companion['live'], 'state', 'get').mockReturnValue('active');
    companion['approvals'].set('work', {
      id: 'ask',
      toolCallId: 'tool',
      operation: { kind: 'tool', name: 'shell' },
      requirement: 'ask',
      title: 'Allow?',
      summary: 'Run tests',
      revision: 1,
    });
    companion['route'] = companion['selectedRoute'] = {
      ...route,
      generation: 1,
      sessionIncarnation: 'inc',
      cursor: 0,
      scope: { sessionId: 'work', cwd: '/work' },
    };
    vi.spyOn(companion['live'], 'readbackActivationId', 'get').mockReturnValue('live');
    const readback = vi.spyOn(companion['live'], 'readback').mockResolvedValue(undefined);
    vi.spyOn(companion['live'], 'publishFeedbackResult').mockResolvedValue(undefined);
    companion['replayApproval']('work');
    expect(readback).not.toHaveBeenCalled();
    const authority = companion['options'].voiceAuthority?.('work');
    await companion['admit']('decision', 'approve', ['approve']);
    companion['route'] = companion['selectedRoute'] = undefined;
    expect(requestSessionApi).not.toHaveBeenCalled();
    expect(authority?.actor).toEqual(actor);
    expect(authority?.recheck('work')).toBe(true);
    expect(authority?.recheck('private')).toBe(false);
    vi.spyOn(broker, 'mediaRegistration', 'get').mockReturnValue(undefined);
    expect(authority?.recheck('work')).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await manager.close();
  }
});

it.each(['cancel', 'route', 'inactive', 'lost'] as const)(
  'keeps readiness and exactly-once fences on %s',
  async (mode) => {
    const lifetime = new AbortController();
    let current = true;
    const enter = vi.fn(async () => {
      throw Error('lost');
    });
    const host = {
      awaitDispatchReady: vi.fn(async (options?: { signal?: AbortSignal }) => {
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        if (mode === 'cancel') lifetime.abort();
        if (mode === 'route') current = false;
      }),
      assertActive: vi.fn(() => {
        if (mode === 'inactive') throw Error('inactive');
      }),
    };
    await expect(withVoiceReadiness(host, lifetime.signal, () => current, enter)).rejects.toThrow();
    expect(enter).toHaveBeenCalledTimes(mode === 'lost' ? 1 : 0);
    expect(host.awaitDispatchReady).toHaveBeenCalledOnce();
  },
);

it('acknowledges only settled Fast review events with host metadata and no typed submission', async () => {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const admitMessage = vi.fn(async () => ({ requestId: 'review', settled }));
  const session = { admitMessage, admitVoicePrompt: vi.fn() };
  const signal = new AbortController().signal;
  const acknowledged = vi.fn();
  const wake = wakeMain(session, signal, 42, 'blocked', 'review').then(acknowledged);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(acknowledged).not.toHaveBeenCalled();
  settle();
  await wake;
  expect(admitMessage).toHaveBeenCalledWith(
    { type: 'po-fast-progress', text: '<fast_review marker="42" reason="blocked"/>', display: false },
    'steer',
    'review',
  );
  await expect(wakeMain(session, signal, NaN, 'blocked', 'review')).rejects.toThrow();
  await expect(wakeMain(session, signal, 42, 'journal evidence' as 'blocked', 'review')).rejects.toThrow();
  expect(admitMessage).toHaveBeenCalledTimes(1);
  expect(session.admitVoicePrompt).not.toHaveBeenCalled();
});

it('rejects untracked, mismatched, failed and retired Fast reviews', async () => {
  const lifetime = new AbortController();
  const wake = (session: Parameters<typeof wakeMain>[0]) =>
    wakeMain(session, lifetime.signal, 1, 'remaining', 'review');
  await expect(wake({})).rejects.toThrow();
  await expect(wake({ admitMessage: async () => undefined })).rejects.toThrow();
  await expect(
    wake({ admitMessage: async () => ({ requestId: 'other', settled: Promise.resolve() }) }),
  ).rejects.toThrow();
  await expect(
    wake({ admitMessage: async () => ({ requestId: 'review', settled: Promise.reject(new Error('failed')) }) }),
  ).rejects.toThrow('failed');
  const admitMessage = vi.fn(async () => ({ requestId: 'review', settled: new Promise<void>(() => undefined) }));
  const pending = wake({ admitMessage });
  await Promise.resolve();
  lifetime.abort();
  await expect(pending).rejects.toThrow();
  await expect(wake({ admitMessage })).rejects.toThrow();
  expect(admitMessage).toHaveBeenCalledTimes(1);
});
