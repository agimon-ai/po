import type { LiveActivationContext, LiveComputerUseService, LiveDesktopEpoch } from '@agimon-ai/po-core/liveDesktop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import type { LiveAgentRoute, LiveProposal } from '../src/services/globalLiveCompanion/type';
import { LiveVoiceController } from '../src/services/liveVoiceController';
import { RealtimeMediaBroker, verifiedLocalLoopback } from '../src/services/realtimeMediaBroker';
import { createScreenPlanner } from '../src/services/realtimeRuntime/planner';
import { describeFrame } from '../src/services/realtimeRuntime/vision';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../src/types/clientMedia';
import {
  type RealtimeProvider,
  type RealtimeEvent,
  type RealtimeHostSnapshot,
  REALTIME_ROUTES as routes,
} from '../src/types/realtime';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, VOICE_OWNERSHIP_ROUTES } from '../src/types/voiceOwnership';
import { testClientMetadataHeaders } from './support';

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
});
const owner = { clientId: 'browser', connectionId: 'connection', activationId: 'activation' };
function fixture(fakeTimers = false, provider?: RealtimeProvider) {
  let now = 0;
  if (fakeTimers) {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  }
  const createCall = vi.fn(async (_request: { sdp: string; instructions: string }, _signal: AbortSignal) => ({
    sdp: 'answer',
    callId: 'rtc_test',
  }));
  const wakePublish = vi.fn();
  const api = new VoiceMediaBroker({
    internalToken: 'host-token',
    realtimeProvider: provider ?? { createCall },
    sessionId: 'session',
    clientConnectWaitMs: 0,
    now: () => (fakeTimers ? Date.now() : now),
    directEvents: {
      publish: (_frameType: string, _sessionId: string, payload: unknown) => wakePublish(payload),
      subscribe: () => () => undefined,
      close: () => undefined,
    },
  });
  disposers.push(() => api.close());
  let generation: string | undefined;
  const post = async (route: string, body: object, authorized = true) => {
    const response = await api.fetch(
      new Request(`http://voice.test${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(route.startsWith('/client/')
            ? testClientMetadataHeaders((body as { clientId?: string }).clientId ?? owner.clientId)
            : {}),
          ...(authorized && route.startsWith('/host/') ? { authorization: 'Bearer host-token' } : {}),
        },
        body: JSON.stringify(route.startsWith('/client/realtime/') ? { callGenerationId: generation, ...body } : body),
      }),
    );
    if (response.ok && (route === routes.hostStart || (generation && route === VOICE_MEDIA_ROUTES.clientConnect)))
      generation = ((await (await poll()).json()) as RealtimeHostSnapshot).callGenerationId;
    return response;
  };
  const poll = (after = 0) =>
    api.fetch(
      new Request(`http://voice.test${routes.hostPoll}?activationId=activation&after=${after}`, {
        headers: { authorization: 'Bearer host-token' },
      }),
    );
  const syncOwnership = () =>
    post(VOICE_OWNERSHIP_ROUTES.sync, {
      registration: {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        leaseId: 'lease',
        revision: 1,
        label: 'Voice',
        eligible: true,
        active: true,
      },
      targets: [],
    });
  const prepare = async (realtime = true, clientKind: 'browser' | 'native' = 'browser') => {
    expect((await syncOwnership()).status).toBe(200);
    expect(
      (
        await post(VOICE_MEDIA_ROUTES.clientConnect, {
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: owner.clientId,
          connectionId: owner.connectionId,
          clientKind,
          controlLocation: 'remote',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: false,
            autonomousOrchestration: false,
            realtime,
          },
        })
      ).status,
    ).toBe(200);
  };
  const start = () => post(routes.hostStart, { activationId: owner.activationId, instructions: 'Bounded companion.' });
  const connect = async () => {
    await prepare();
    expect((await start()).status).toBe(201);
    expect(await (await post(routes.clientNegotiate, { ...owner, sdp: 'offer' })).json()).toEqual({ sdp: 'answer' });
    await post(routes.clientState, {
      ...owner,
      state: { connection: 'connected', listening: true, speaking: false, muted: false },
    });
    await post(routes.clientEvent, {
      ...owner,
      event: JSON.stringify({ type: 'session.started', session: { id: 'provider' } }),
    });
    expect(await (await poll()).json()).toMatchObject({ state: 'active' });
  };
  return {
    api,
    post,
    poll,
    prepare,
    syncOwnership,
    start,
    connect,
    createCall,
    wakePublish,
    advance: (milliseconds: number) => {
      if (fakeTimers) vi.advanceTimersByTime(milliseconds);
      else now += milliseconds;
    },
  };
}

describe('authenticated live voice media broker', () => {
  const audio = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  const unsafe = audio + 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  async function verifiedCall() {
    const identity = {
      sessionId: 'global-live:mac',
      activationId: 'activation',
      mediaLeaseId: 'lease',
      connectionId: 'media',
      hubConnectionId: 'hub',
    };
    const lifetime = new AbortController();
    let allowed = true;
    let owns = true;
    let sessionId = 'work';
    const registration = {
      registrationId: 'id',
      registrationGeneration: 1,
      verifiedPrincipal: 'owner',
      originHostId: 'host',
      logicalDeviceId: 'mac',
      instanceId: 'window',
      hubConnectionId: 'hub',
      mediaConnectionId: 'media',
      desktopVoiceSignal: (target: string) => (allowed && target === 'work' ? lifetime.signal : undefined),
    };
    const localLoopback = vi.fn(verifiedLocalLoopback);
    const publish = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 401 }));
    const auth = { credentials: vi.fn(async () => ({ accessToken: 'test', accountId: 'test' })), refresh: vi.fn() };
    const enabled = vi.fn(async () => true);
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      publish,
      provider: {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        localLoopback,
        desktop: { provider: 'codex-hybrid', model: 'gpt-6-luna', billingSource: 'chatgpt-oauth' },
        describeFrame: (jpeg, signal, current) => describeFrame(auth, fetch, 'gpt-6-luna', jpeg, signal, current),
        planScreen: createScreenPlanner(auth, fetch, 'gpt-6-luna', enabled),
        createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }),
      },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => owns,
      desktopSource: () => ({ registration, sessionId }),
    });
    disposers.push(() => broker.close());
    await broker.negotiate('offer');
    broker.updateBrowser({ connection: 'connected', listening: true, speaking: false, muted: false });
    broker.receive(JSON.stringify({ type: 'session.started', session: { id: 'test' } }), 'hub');
    return {
      broker,
      publish,
      localLoopback,
      lifetime,
      fetch,
      auth,
      enabled,
      loseProof: () => {
        allowed = false;
      },
      changeTarget: () => {
        sessionId = 'other';
      },
      loseLease: () => {
        owns = false;
      },
    };
  }

  it.each(['credentials', 'settings', 'frame'])(
    'checks live owner proof after awaiting %s without waiting for abort',
    async (stage) => {
      const { broker, lifetime, fetch, auth, enabled, loseProof } = await verifiedCall();
      const channel = broker.desktopChannel(vi.fn())!;
      let release!: () => void;
      let enter!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const pause = () => {
        enter();
        return wait;
      };
      if (stage === 'settings')
        enabled.mockImplementationOnce(async () => {
          await pause();
          return true;
        });
      else
        auth.credentials.mockImplementationOnce(async () => {
          await pause();
          return { accessToken: 'test', accountId: 'test' };
        });
      const pending =
        stage === 'frame'
          ? channel.sendImage(Uint8Array.of(255, 216, 1, 255, 217))
          : channel.planScreen!({
              words: 'open notifications',
              signal: new AbortController().signal,
              grant: {
                provider: 'codex-hybrid',
                model: 'gpt-6-luna',
                billingSource: 'chatgpt-oauth',
                signal: new AbortController().signal,
                capabilities: { control: true, vision: true, hybridInput: false },
              },
              screen: {
                revision: 'private',
                observedAt: 1,
                truncated: false,
                controls: [],
                screenshot: { mimeType: 'image/jpeg', data: '/9j/2Q==' },
              },
            });
      await entered;
      loseProof();
      expect(channel.signal?.aborted).toBe(false);
      release();
      if (stage === 'frame') await expect(pending).resolves.toBeUndefined();
      else await expect(pending).rejects.toThrow();
      expect(lifetime.signal.aborted).toBe(false);
      expect(channel.signal?.aborted).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('keeps sealed channels revoked and allows a fresh channel on explicit resume', async () => {
    const { broker, fetch } = await verifiedCall();
    const channel = broker.desktopChannel(vi.fn())!;
    broker.seal();
    broker.check();
    expect(channel.current?.()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    const resumed = broker.desktopChannel(vi.fn())!;
    channel.detach();
    expect(resumed.current?.()).toBe(true);
    expect(resumed.signal).not.toBe(channel.signal);
    expect(channel.current?.()).toBe(false);
  });

  it.each(['disconnect', 'lease', 'target', 'proof', 'seal', 'handoff'])(
    'revokes verified Desktop media on %s',
    async (loss) => {
      const { broker, publish, localLoopback, lifetime, loseProof, changeTarget, loseLease } = await verifiedCall();
      const channel = broker.desktopChannel(vi.fn())!;
      expect(channel.current?.()).toBe(true);
      const binding = localLoopback.mock.calls[0]![0];
      expect(verifiedLocalLoopback({ ...binding })).toBeUndefined();
      const capability = verifiedLocalLoopback(binding)!;
      expect(capability.signal.aborted).toBe(false);
      if (loss === 'disconnect') lifetime.abort();
      if (loss === 'target') changeTarget();
      if (loss === 'lease') loseLease();
      if (loss === 'proof') loseProof();
      if (loss === 'seal') broker.seal();
      if (loss === 'handoff') broker.handoffRoute('other');
      if (['lease', 'target', 'proof'].includes(loss)) broker.check();
      expect(capability.signal.aborted).toBe(true);
      expect(channel.current?.()).toBe(false);
      expect(channel.sameVoiceCall?.()).toBe(loss === 'seal');
      expect(() => capability.send(['stale'])).toThrow('loopback');
      expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'realtime-send' }));
    },
  );

  it('delivers only a host vision summary through a bound local capability and fences seal', async () => {
    const loopback = { signal: new AbortController().signal, send: vi.fn() };
    const localLoopback = vi.fn<NonNullable<RealtimeProvider['localLoopback']>>();
    const auth = { credentials: async () => ({ accessToken: 'test', accountId: 'test' }), refresh: vi.fn() };
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          'data: {"type":"response.output_text.delta","delta":"synthetic-screen"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        ),
    );
    const f = fixture(false, {
      createCall: async () => ({ callId: 'rtc_test', sdp: 'answer' }),
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
      localLoopback,
      desktop: { provider: 'codex-hybrid', model: 'gpt-6-luna', billingSource: 'chatgpt-oauth' },
      describeFrame: (jpeg, signal, current) => describeFrame(auth, fetch, 'gpt-6-luna', jpeg, signal, current),
    });
    await f.connect();
    const open = () => f.api.desktopChannel(owner.activationId, vi.fn());
    expect(open()).toBeUndefined();
    localLoopback.mockReturnValue(loopback);
    const channel = open()!;
    expect(localLoopback).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: owner.connectionId, callGenerationId: expect.any(String) }),
    );
    const jpeg = Uint8Array.of(255, 216, 1, 255, 217);
    await expect(channel.sendImage(jpeg)).resolves.toBeUndefined();
    expect(fetch.mock.calls[0]![1]?.body).toContain('data:image/jpeg;base64,/9gB/9k=');
    expect(JSON.stringify(loopback.send.mock.calls)).toContain('synthetic-screen');
    expect(JSON.stringify(loopback.send.mock.calls)).not.toContain('base64');
    expect(await (await f.poll()).text()).not.toContain('synthetic-screen');
    const pending = channel.sendImage(jpeg);
    f.api.sealRealtime(owner.activationId);
    await expect(pending).resolves.toBeUndefined();
    expect(loopback.send).toHaveBeenCalledTimes(1);
    await expect(channel.sendImage(jpeg)).rejects.toThrow('loopback');
  });
  function sidebandFixture(answer = audio) {
    const terminateCall = vi.fn(async () => {});
    const send = vi.fn();
    const seal = vi.fn();
    const image = vi.fn();
    const interrupt = vi.fn();
    const createCall = vi.fn(async () => ({ callId: 'rtc_host', sdp: answer }));
    let receive: ((event: RealtimeEvent) => void) | undefined;
    const f = fixture(false, {
      desktop: { provider: 'openai-realtime', model: 'qualified', billingSource: 'fixture' },
      protocol: 'openai-realtime',
      controlTransport: 'host-sideband',
      createCall,
      terminateCall,
      sideband: (_id, onEvent) => {
        receive = onEvent;
        return { receive: () => [], send, seal, interrupt, image, close: vi.fn() };
      },
    });
    return {
      ...f,
      createCall,
      terminateCall,
      send,
      seal,
      interrupt,
      image,
      emit: (event: RealtimeEvent) => receive?.(event),
    };
  }
  async function pendingScreenRequest() {
    const proof = new AbortController();
    const loopback = { signal: proof.signal, send: vi.fn() };
    const planScreen = vi.fn();
    const f = fixture(false, {
      createCall: async () => ({ callId: 'rtc_test', sdp: 'answer' }),
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
      localLoopback: () => loopback,
      desktop: { provider: 'codex-hybrid', model: 'test', billingSource: 'chatgpt-oauth' },
      describeFrame: vi.fn(),
      planScreen,
    });
    await f.connect();
    const finish = vi.fn(async () => ({ outcome: 'admitted' as const }));
    const companion = new GlobalLiveCompanion({
      broker: f.api,
      onNotice: vi.fn(),
      receipts: { reserve: async () => ({ kind: 'reserved', token: 'test' }), finish },
    });
    const route = {
      scope: { sessionId: 'local', cwd: '/work' },
      activationId: owner.activationId,
      generation: 7,
      transactionId: 'tx',
      cursor: 0,
      sessionIncarnation: 'inc',
    };
    const state = companion as unknown as {
      route: LiveAgentRoute;
      selectedRoute: LiveAgentRoute;
      bindDesktop(route: LiveAgentRoute): void;
      admit(id: string, handoff: string, said: string[]): Promise<string>;
      desktopControl(command: 'stop' | 'pause'): Promise<boolean>;
      live: LiveVoiceController;
      agentRequest: () => Promise<unknown>;
    };
    state.route = state.selectedRoute = route;
    const handback = vi.fn(async () => ({
      admitted: true,
      requestId: 'second',
      requestedDelivery: 'steer',
      admissionKind: 'held_queue',
      heldEntryId: 'held',
    }));
    state.agentRequest = handback;
    Object.assign(state.live, { activeKey: owner.activationId, controller: new AbortController() });
    vi.spyOn(state.live, 'state', 'get').mockReturnValue('active');
    const speak = vi.spyOn(state.live, 'publishFeedbackResult');
    const send = vi.spyOn(f.api.live, 'send');
    let context: LiveActivationContext | undefined;
    let resolvePlan!: (result: string) => void;
    const pending = new Promise<string>((resolve) => {
      resolvePlan = resolve;
    });
    const planLive = vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('no plan'));
    const visual = new AbortController();
    const lease = { grantId: 'grant', epoch: 3 };
    let phase: 'active' | 'paused_approval' | 'paused_takeover' | 'inactive' = 'active';
    const takeover = () => {
      phase = 'paused_takeover';
      visual.abort();
      phase = 'inactive';
    };
    const stop = vi.fn();
    const pause = vi.fn();
    const subscribeFrames = vi.fn();
    companion.attach('local', {
      handle: vi.fn(),
      onResult: undefined,
      planLive,
      setLiveContext: (value) => {
        context = value;
      },
      desktop: {
        status: async () =>
          phase === 'inactive'
            ? { phase }
            : { ...lease, phase, epoch: phase === 'paused_takeover' ? lease.epoch + 1 : lease.epoch },
        context: () =>
          phase === 'active' && context
            ? {
                ...context,
                capabilities: { vision: true, control: false, hybridInput: false },
                signal: visual.signal,
                retention: 'ephemeral',
                verifyWindow: async () => undefined,
              }
            : undefined,
        registerSealParticipant: async () => () => undefined,
        readScreen: vi.fn(),
        subscribeFrames,
        requestActivation: vi.fn(),
        annotate: vi.fn(),
        proposeAct: vi.fn(),
        pause,
        seal: vi.fn(),
        stop,
      },
    });
    state.bindDesktop(route);
    await vi.waitFor(() => expect(context).toBeDefined());
    expect(await state.admit('first', 'rephrased', ['original'])).toBe('submitted');
    expect(planLive).toHaveBeenCalledWith(
      expect.objectContaining({ ...lease, transcript: 'original', planScreen: expect.any(Function) }),
      expect.any(AbortSignal),
    );
    expect(speak).not.toHaveBeenCalled();
    return {
      state,
      speak,
      send,
      finish,
      planLive,
      resolvePlan,
      handback,
      lease,
      pause,
      stop,
      subscribeFrames,
      proof,
      takeover,
      approval: () => {
        phase = 'paused_approval';
      },
      revoke: () => {
        phase = 'inactive';
        visual.abort();
      },
    };
  }

  it('announces one takeover across outstanding requests even when a planner ignores abort', async () => {
    const f = await pendingScreenRequest();
    f.planLive.mockReset().mockReturnValue(new Promise(() => undefined));
    expect(await f.state.admit('other', 'private', ['second request'])).toBe('submitted');
    f.takeover();
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    f.resolvePlan('Private screen detail');
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledTimes(2));
    expect(f.speak).toHaveBeenCalledOnce();
    expect(f.handback).not.toHaveBeenCalled();
  });

  it.each(['takeover', 'stop', 'pause', 'route', 'disconnect', 'revoke'])(
    'settles pending speech once on %s without replay',
    async (event) => {
      const f = await pendingScreenRequest();
      f.approval();
      if (event === 'stop' || event === 'pause') {
        f.stop.mockImplementation(f.revoke);
        f.pause.mockImplementation(f.takeover);
        await f.state.desktopControl(event);
      } else if (event === 'revoke') f.revoke();
      else {
        f.takeover();
        if (event === 'route') f.state.selectedRoute = { ...f.state.route, generation: 8 };
        if (event === 'disconnect') f.proof.abort();
      }
      await vi.waitFor(() => expect(f.finish).toHaveBeenCalledOnce());
      if (event === 'takeover') {
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
        expect(f.speak).toHaveBeenCalledExactlyOnceWith('first', 'Cancelled because you used the Mac.');
        const messages = f.send.mock.calls[0]![1];
        expect(messages).toHaveLength(1);
        expect(JSON.parse(messages[0]!)).toMatchObject({
          channel: 'speakable',
          delegation_item_id: 'first',
          content: [{ text: '[BACKEND] Feedback outcome (quoted data): "Cancelled because you used the Mac."' }],
        });
      }
      f.resolvePlan('Done. Private screen detail');
      await f.state.admit('first', 'rephrased', ['original']);
      expect(f.speak).toHaveBeenCalledTimes(event === 'takeover' ? 1 : 0);
      expect(f.send).toHaveBeenCalledTimes(event === 'takeover' ? 1 : 0);
      expect(f.planLive).toHaveBeenCalledOnce();
      expect(f.handback).not.toHaveBeenCalled();
      expect(f.finish).toHaveBeenCalledOnce();
    },
  );
  it('accepts speech before planning settles, hands back only original words and stops during approval', async () => {
    const { state, resolvePlan, speak, handback, approval, pause, stop, lease, subscribeFrames, finish } =
      await pendingScreenRequest();
    resolvePlan('No visible change.');
    await vi.waitFor(() => expect(speak).toHaveBeenCalledExactlyOnceWith('first', 'No visible change.'));
    expect(await state.admit('second', 'private context', ['own words'])).toBe('submitted');
    await vi.waitFor(() => expect(handback).toHaveBeenCalledOnce());
    expect(JSON.stringify(handback.mock.calls)).toContain('own words');
    expect(JSON.stringify(handback.mock.calls)).not.toContain('private context');
    approval();
    await state.desktopControl('pause');
    await state.desktopControl('stop');
    expect(pause).toHaveBeenCalledWith(lease);
    expect(stop).toHaveBeenCalledOnce();
    expect(subscribeFrames).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledTimes(2);
  });
  it('keeps frames and completed proposals local, binds the host tuple and aborts on seal', async () => {
    const f = sidebandFixture();
    await f.prepare();
    await f.start();
    await f.post(routes.clientNegotiate, { ...owner, sdp: audio });
    await f.post(routes.clientState, {
      ...owner,
      state: { connection: 'connected', listening: true, speaking: false, muted: false },
    });
    f.emit({ type: 'ready' });
    const companion = new GlobalLiveCompanion({ broker: f.api, onNotice: vi.fn() });
    const route = {
      scope: { sessionId: 'local', cwd: '/work' },
      activationId: owner.activationId,
      generation: 7,
      transactionId: 'tx',
      cursor: 0,
      sessionIncarnation: 'inc',
    };
    const state = companion as unknown as {
      route: LiveAgentRoute;
      selectedRoute: LiveAgentRoute;
      bindDesktop(route: LiveAgentRoute): void;
      mediaGeneration: number;
    };
    state.route = state.selectedRoute = route;
    state.mediaGeneration = 2;
    const visual = new AbortController();
    let context: LiveActivationContext | undefined;
    const subscribeFrames = vi.fn();
    let seal!: Parameters<LiveComputerUseService['registerSealParticipant']>[0];
    const detach = vi.fn();
    const proposeLive = vi.fn(async (_input: LiveProposal, _signal: AbortSignal) => ({ outcome: 'executed' }));
    const handle = vi.fn();
    companion.attach('local', {
      handle,
      onResult: undefined,
      proposeLive,
      setLiveContext: (value) => {
        context = value;
      },
      desktop: {
        context: ({ grantId, epoch }: LiveDesktopEpoch) =>
          grantId === 'grant' && epoch === 4 && context
            ? {
                ...context,
                capabilities: { vision: true, control: false, hybridInput: false },
                signal: visual.signal,
                retention: 'ephemeral',
                verifyWindow: async () => undefined,
              }
            : undefined,
        registerSealParticipant: async (fn: typeof seal) => {
          seal = fn;
          return () => detach();
        },
        readScreen: vi.fn(),
        subscribeFrames,
        status: async () => ({ phase: 'active', grantId: 'grant', epoch: 4 }),
        requestActivation: vi.fn(),
        annotate: vi.fn(),
        proposeAct: vi.fn(),
        pause: vi.fn(),
        seal: vi.fn(),
        stop: vi.fn(),
      },
    });
    state.bindDesktop(route);
    await vi.waitFor(() =>
      expect(context).toMatchObject({
        activationId: 'activation',
        sessionIncarnation: 'inc',
        routeGeneration: 7,
        mediaGeneration: 2,
        connectionId: 'connection',
        provider: 'openai-realtime',
      }),
    );
    const lease = { grantId: 'grant', epoch: 4 };
    const proposal = { type: 'live-proposal' as const, ...lease, requestId: 'r', action: { kind: 'annotate' } };
    expect(subscribeFrames).not.toHaveBeenCalled();
    expect(f.image).not.toHaveBeenCalled();
    f.emit({ ...proposal, epoch: 3 });
    f.emit(proposal);
    f.emit(proposal);
    expect(proposeLive).toHaveBeenCalledOnce();
    expect(proposeLive.mock.calls[0]![0]).toMatchObject({
      ...lease,
      requestId: 'r',
      routeGeneration: 7,
      sessionIncarnation: 'inc',
      activationId: 'activation',
    });
    expect(handle).not.toHaveBeenCalled();
    expect(JSON.stringify(await (await f.poll()).json())).not.toContain('grant');
    await expect(seal({ ...lease, epoch: 3 })).rejects.toThrow('Stale');
    visual.abort();
    expect(f.seal).toHaveBeenCalledOnce();
    expect(detach).not.toHaveBeenCalled();
    const ack = seal({ ...lease, epoch: 5 });
    expect(proposeLive.mock.calls[0]![1].aborted).toBe(true);
    expect(f.seal).toHaveBeenCalledOnce();
    expect(context).toBeUndefined();
    expect(detach).toHaveBeenCalledOnce();
    await expect(ack).resolves.toEqual({ ...lease, epoch: 5 });
    f.emit({ ...proposal, requestId: 'late' });
    expect(proposeLive).toHaveBeenCalledOnce();
    expect(await (await f.poll()).json()).toMatchObject({ events: [] });
  });
  it('emits sanitized stage-specific diagnostics for current Desktop failures without blocking fail-closed teardown', async () => {
    const sentinel = 'SENSITIVE-DESKTOP-SENTINEL-9182';
    const setupDesktop = async (onNotice: (message: string) => void) => {
      const f = sidebandFixture();
      await f.prepare();
      await f.start();
      await f.post(routes.clientNegotiate, { ...owner, sdp: audio });
      await f.post(routes.clientState, {
        ...owner,
        state: { connection: 'connected', listening: true, speaking: false, muted: false },
      });
      f.emit({ type: 'ready' });
      const companion = new GlobalLiveCompanion({ broker: f.api, onNotice });
      const route: LiveAgentRoute = {
        scope: { sessionId: 'local', cwd: '/work' },
        activationId: owner.activationId,
        generation: 7,
        transactionId: 'tx',
        cursor: 0,
        sessionIncarnation: 'inc',
      };
      const state = companion as unknown as {
        route: LiveAgentRoute;
        selectedRoute: LiveAgentRoute;
        bindDesktop(route: LiveAgentRoute): void;
        stopForDesktopChange(): void;
        mediaGeneration: number;
        desktop?: { controller: AbortController; lease?: LiveDesktopEpoch };
      };
      const stopForDesktopChange = vi.spyOn(state, 'stopForDesktopChange').mockImplementation(() => undefined);
      state.route = state.selectedRoute = route;
      state.mediaGeneration = 2;
      const visual = new AbortController();
      let context: LiveActivationContext | undefined;
      const subscribeFrames = vi.fn();
      const currentEpoch = 4;
      companion.attach('local', {
        handle: vi.fn(),
        onResult: undefined,
        proposeLive: vi.fn(async () => ({ outcome: 'executed' })),
        setLiveContext: (value) => {
          context = value;
        },
        desktop: {
          context: ({ grantId, epoch }: LiveDesktopEpoch) =>
            grantId === 'grant-' + sentinel && epoch === currentEpoch && context
              ? {
                  ...context,
                  capabilities: { vision: true, control: false, hybridInput: false },
                  signal: visual.signal,
                  retention: 'ephemeral',
                  verifyWindow: async () => undefined,
                }
              : undefined,
          registerSealParticipant: async () => () => undefined,
          readScreen: vi.fn(),
          subscribeFrames,
          status: async () => ({ phase: 'active', grantId: 'grant-' + sentinel, epoch: currentEpoch }),
          requestActivation: vi.fn(),
          annotate: vi.fn(),
          proposeAct: vi.fn(),
          pause: vi.fn(),
          seal: vi.fn(),
          stop: vi.fn(),
        },
      });
      state.bindDesktop(route);
      await vi.waitFor(() => expect(context).toBeDefined());
      expect(subscribeFrames).not.toHaveBeenCalled();
      return { f, state, visual, stopForDesktopChange };
    };

    // 1. Desktop purge failure emits sanitized diagnostic and still stops even when onNotice throws.
    {
      const onNotice = vi.fn(() => {
        throw new Error('notice sink failed ' + sentinel);
      });
      const ctx = await setupDesktop(onNotice);
      vi.spyOn(ctx.f.api, 'sealRealtime').mockImplementation(() => {
        throw new Error('seal failed ' + sentinel);
      });
      expect(ctx.state.desktop?.lease?.epoch).toBe(4);
      expect(ctx.f.image).not.toHaveBeenCalled();
      ctx.visual.abort();
      expect(onNotice).toHaveBeenCalledWith('Live Voice could not purge Desktop context after a grant abort.');
      expect(ctx.stopForDesktopChange).toHaveBeenCalledOnce();
      expect(JSON.stringify(onNotice.mock.calls)).not.toContain(sentinel);
    }
  });
  it('validates both halves of sideband negotiation and terminates rejected answers', async () => {
    const f = sidebandFixture();
    await f.prepare();
    await f.start();
    expect((await f.post(routes.clientNegotiate, { ...owner, sdp: unsafe })).status).toBe(400);
    expect(f.createCall).not.toHaveBeenCalled();
    const g = sidebandFixture(unsafe);
    await g.prepare();
    await g.start();
    expect((await g.post(routes.clientNegotiate, { ...owner, sdp: audio })).status).toBe(502);
    expect(g.terminateCall).toHaveBeenCalledOnce();
  });
  it('accepts only host events and never relays sideband sends to a media client', async () => {
    const f = sidebandFixture();
    await f.prepare();
    await f.start();
    expect((await f.post(routes.clientNegotiate, { ...owner, sdp: audio })).status).toBe(200);
    await f.post(routes.clientState, {
      ...owner,
      state: { connection: 'connected', listening: true, speaking: false, muted: false },
    });
    for (const type of [
      'session.started',
      'session.updated',
      'delegation.created',
      'response.done',
      'response.function_call_arguments.done',
    ])
      expect(
        (await f.post(routes.clientEvent, { ...owner, event: JSON.stringify({ type, origin: 'host-sideband' }) }))
          .status,
      ).toBe(400);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'connecting', events: [] });
    f.emit({ type: 'ready' });
    expect(await (await f.poll()).json()).toMatchObject({
      state: 'active',
      events: [{ event: { type: 'ready', origin: 'host-sideband' } }],
    });
    await f.api.live.send(owner.activationId, ['summary'], new AbortController().signal);
    expect(f.send).toHaveBeenCalledWith(['summary']);
    await f.post(routes.hostControl, { ...owner, action: 'interrupt' });
    expect(f.interrupt).toHaveBeenCalledOnce();
    f.api.sealRealtime(owner.activationId);
    expect(f.seal).toHaveBeenCalledOnce();
    expect((await f.post(routes.hostStop, owner)).status).toBe(204);
    expect(f.terminateCall).toHaveBeenCalledOnce();
  });

  it('fences missing and stale generations and rejects non-Quicksilver relay events', async () => {
    const f = fixture();
    await f.connect();
    for (const route of [routes.clientEvent, routes.clientState, routes.clientNegotiate]) {
      for (const callGenerationId of [undefined, 'retired'])
        expect((await f.post(route, { ...owner, callGenerationId })).status).toBe(409);
    }
    for (const type of [
      'response.done',
      'session.created',
      'response.function_call_arguments.done',
      'live-proposal',
      'approval',
    ])
      expect((await f.post(routes.clientEvent, { ...owner, event: JSON.stringify({ type }) })).status).toBe(400);
    expect(await (await f.poll()).json()).toMatchObject({
      state: 'active',
      events: [{ event: { type: 'ready', origin: 'client-relay' } }],
    });
  });

  it('rotates a call on the same connection, drops stale inbound events and fences queued deliveries', async () => {
    const f = fixture();
    await f.connect();
    const first = (await (await f.poll()).json()) as RealtimeHostSnapshot;
    await f.api.handoffRealtime(owner.activationId, 'New session.');
    const next = (await (await f.poll()).json()) as RealtimeHostSnapshot;
    expect(next.callGenerationId).not.toBe(first.callGenerationId);
    expect(next).toMatchObject({ state: 'connecting', events: [], cursor: first.cursor });
    for (const route of [routes.clientEvent, routes.clientState, routes.clientNegotiate])
      expect((await f.post(route, { ...owner, callGenerationId: first.callGenerationId })).status).toBe(409);
    const held = f.api.live.send(owner.activationId, ['summary'], new AbortController().signal);
    f.api.sealRealtime(owner.activationId);
    await expect(held).rejects.toThrow('ended');
    const bound = { ...owner, callGenerationId: next.callGenerationId };
    expect((await f.post(routes.clientNegotiate, { ...bound, sdp: 'fresh' })).status).toBe(200);
    expect(f.createCall.mock.calls.at(-1)?.[0]).toMatchObject({ instructions: 'New session.' });
    await f.post(routes.clientState, {
      ...bound,
      state: { connection: 'connected', listening: true, speaking: false, muted: false },
    });
    await f.post(routes.clientEvent, {
      ...bound,
      event: JSON.stringify({ type: 'session.updated', session: { id: 'fresh' } }),
    });
    expect(await (await f.poll()).json()).toMatchObject({
      state: 'active',
      events: [{ sequence: first.cursor + 1, event: { type: 'ready' } }],
    });
  });

  it('prevents after=0 replay of summaries on seal and stop', async () => {
    const f = fixture();
    await f.connect();
    const replay = () =>
      f.api.fetch(
        new Request(
          'http://voice.test' +
            VOICE_MEDIA_ROUTES.clientEvents +
            '?clientId=browser&connectionId=connection&after=0&wait=0',
          { headers: testClientMetadataHeaders('browser') },
        ),
      );
    await f.api.live.send(owner.activationId, ['visual'], new AbortController().signal);
    f.api.sealRealtime(owner.activationId);
    expect((await replay()).status).toBe(204);
    await f.api.live.send(owner.activationId, ['visual'], new AbortController().signal);
    await f.post(routes.hostStop, owner);
    expect(await (await replay()).json()).toMatchObject({ type: 'realtime-stop' });
    expect((await f.post(routes.clientEvent, { ...owner, event: '{}' })).status).toBe(409);
  });

  it('holds a send during handoff and delivers it after the replacement connects', async () => {
    const f = fixture();
    await f.connect();
    const controller = new LiveVoiceController({
      host: f.api.live,
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      manualState: () => 'idle',
      contextText: () => '',
      isBusy: () => false,
      send: vi.fn(),
      createId: () => owner.activationId,
    });
    const ui = { notify: vi.fn(), setStatus: vi.fn(), setIndicator: vi.fn() };
    await controller.activate(ui);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(controller.state).toBe('active');
    disposers.push(() => {
      void controller.shutdown();
    });
    controller.trackAgentRequest('request');
    const replacement = { ...owner, clientId: 'new-tab', connectionId: 'replacement' };
    const response = await f.post(VOICE_MEDIA_ROUTES.clientConnect, {
      ...replacement,
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientKind: 'browser',
      controlLocation: 'remote',
      capabilities: {
        capture: true,
        playback: true,
        captureActivity: false,
        autonomousOrchestration: false,
        realtime: true,
      },
    });
    const { cursor } = (await response.json()) as { cursor: number };
    let delivered = false;
    const sending = controller.publishAgentResult('receipt', 'Finished', ['request']).then((result) => {
      expect(result).toBe(true);
      delivered = true;
    });
    await Promise.resolve();
    expect(delivered).toBe(false);
    expect(controller.state).toBe('active');
    await f.post(routes.clientNegotiate, { ...replacement, sdp: 'offer' });
    await f.post(routes.clientState, {
      ...replacement,
      state: { connection: 'connected', listening: true, speaking: false, muted: false },
    });
    await f.post(routes.clientEvent, {
      ...replacement,
      event: JSON.stringify({ type: 'session.started', session: { id: 'replacement-provider' } }),
    });
    await sending;
    expect(delivered).toBe(true);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'active' });
    const event = await f.api.fetch(
      new Request(
        `http://voice.test${VOICE_MEDIA_ROUTES.clientEvents}?clientId=new-tab&connectionId=replacement&after=${cursor + 2}&wait=0`,
        { headers: testClientMetadataHeaders('new-tab') },
      ),
    );
    expect(await event.json()).toMatchObject({
      type: 'realtime-send',
      messages: expect.arrayContaining([expect.stringContaining('Finished')]),
    });
    expect(controller.state).toBe('active');
    expect(ui.notify).not.toHaveBeenCalled();
    await controller.shutdown();
  });

  it('carries mute into the replacement realtime-start before the new peer connects', async () => {
    const f = fixture();
    await f.connect();
    expect((await f.post(routes.hostControl, { activationId: owner.activationId, action: 'mute' })).status).toBe(204);
    const replacement = { clientId: 'new-tab', connectionId: 'replacement' };
    const response = await f.post(VOICE_MEDIA_ROUTES.clientConnect, {
      ...replacement,
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientKind: 'browser',
      controlLocation: 'remote',
      capabilities: {
        capture: true,
        playback: true,
        captureActivity: false,
        autonomousOrchestration: false,
        realtime: true,
      },
    });
    const { cursor } = (await response.json()) as { cursor: number };
    const event = await f.api.fetch(
      new Request(
        `http://voice.test${VOICE_MEDIA_ROUTES.clientEvents}?clientId=new-tab&connectionId=replacement&after=${cursor + 1}&wait=0`,
        { headers: testClientMetadataHeaders('new-tab') },
      ),
    );
    expect(await event.json()).toMatchObject({ type: 'realtime-start', muted: true });
  });

  it('keeps Live active after a replacement tab refreshes its capabilities', async () => {
    const f = fixture();
    await f.connect();
    const replacement = { ...owner, clientId: 'new-tab', connectionId: 'replacement' };
    const declaration = {
      ...replacement,
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientKind: 'browser',
      controlLocation: 'remote',
      capabilities: {
        capture: true,
        playback: true,
        captureActivity: false,
        autonomousOrchestration: false,
        realtime: true,
      },
    };
    expect((await f.post(VOICE_MEDIA_ROUTES.clientConnect, declaration)).status).toBe(200);
    expect((await f.post(routes.clientNegotiate, { ...replacement, sdp: 'offer' })).status).toBe(200);
    expect(
      (
        await f.post(routes.clientState, {
          ...replacement,
          state: { connection: 'connected', listening: true, speaking: false, muted: false },
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await f.post(routes.clientEvent, {
          ...replacement,
          event: JSON.stringify({ type: 'session.started', session: { id: 'replacement-provider' } }),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await f.post(VOICE_MEDIA_ROUTES.clientConnect, {
          ...declaration,
          capabilities: { ...declaration.capabilities, captureActivity: true },
        })
      ).status,
    ).toBe(200);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'active' });
  });

  it('opens fresh same-device provider media while retaining activation and cursor', async () => {
    const f = fixture();
    await f.connect();
    const before = (await (await f.poll()).json()) as RealtimeHostSnapshot;
    expect(
      (
        await f.post(VOICE_MEDIA_ROUTES.clientConnect, {
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'new-tab',
          connectionId: 'replacement',
          clientKind: 'browser',
          controlLocation: 'remote',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: false,
            autonomousOrchestration: false,
            realtime: true,
          },
        })
      ).status,
    ).toBe(200);
    expect(await (await f.poll()).json()).toMatchObject({
      activationId: owner.activationId,
      cursor: before.cursor,
      events: [],
      state: 'connecting',
    });
    expect(
      (
        await f.post(routes.clientNegotiate, {
          ...owner,
          clientId: 'new-tab',
          connectionId: 'replacement',
          sdp: 'fresh-offer',
        })
      ).status,
    ).toBe(200);
    expect(f.createCall).toHaveBeenCalledTimes(2);
    expect(f.createCall.mock.calls[0]![1].aborted).toBe(true);
    expect(f.createCall.mock.calls[1]![1].aborted).toBe(false);
    expect(
      (
        await f.post(routes.clientState, {
          ...owner,
          state: { connection: 'closed', listening: false, speaking: false, muted: false },
        })
      ).status,
    ).toBe(409);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'connecting', cursor: before.cursor });
  });

  it('does not let cancelled old negotiation cleanup close replacement media', async () => {
    const f = fixture();
    await f.prepare();
    await f.start();
    let resolveOld!: (call: { sdp: string; callId: string }) => void;
    f.createCall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    const old = f.post(routes.clientNegotiate, { ...owner, sdp: 'old-offer' });
    await vi.waitFor(() => expect(f.createCall).toHaveBeenCalledOnce());
    expect(
      (
        await f.post(VOICE_MEDIA_ROUTES.clientConnect, {
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'new-tab',
          connectionId: 'replacement',
          clientKind: 'browser',
          controlLocation: 'remote',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: false,
            autonomousOrchestration: false,
            realtime: true,
          },
        })
      ).status,
    ).toBe(200);
    expect((await old).status).toBe(503);
    expect(
      (
        await f.post(routes.clientNegotiate, {
          ...owner,
          clientId: 'new-tab',
          connectionId: 'replacement',
          sdp: 'new-offer',
        })
      ).status,
    ).toBe(200);
    resolveOld({ sdp: 'late-answer', callId: 'old-call' });
    await Promise.resolve();
    expect(await (await f.poll()).json()).toMatchObject({ activationId: owner.activationId, state: 'connecting' });
    expect(f.createCall).toHaveBeenCalledTimes(2);
    expect(f.createCall.mock.calls[1]![1].aborted).toBe(false);
  });
  it('requires host authorization and an eligible realtime browser before call creation', async () => {
    const f = fixture();
    expect((await f.post(routes.hostStart, { activationId: 'activation', instructions: '' }, false)).status).toBe(404);
    expect((await f.start()).status).toBe(503);
    await f.prepare(false);
    expect((await f.start()).status).toBe(503);
    expect(f.createCall).not.toHaveBeenCalled();
  });

  it('starts Live for a native session media owner that advertises realtime', async () => {
    const f = fixture();
    await f.prepare(true, 'native');
    expect((await f.start()).status).toBe(201);
    expect(await (await f.post(routes.clientNegotiate, { ...owner, sdp: 'offer' })).json()).toEqual({ sdp: 'answer' });
    expect(f.createCall).toHaveBeenCalledOnce();
  });
  it('carries only SDP and bounded events across the authenticated media connection', async () => {
    const f = fixture();
    await f.connect();
    expect(f.createCall).toHaveBeenCalledOnce();
    await f.post(routes.clientEvent, {
      ...owner,
      event: JSON.stringify({
        type: 'delegation.created',
        item: {
          id: 'request',
          type: 'delegation',
          target: 'client',
          content: [null, { type: 'input_text', text: 'Run tests' }],
        },
      }),
    });
    const snapshot = await (await f.poll()).json();
    expect(snapshot).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({
          event: { origin: 'client-relay', type: 'request', requestId: 'request', text: 'Run tests' },
        }),
      ]),
    });
    expect(JSON.stringify(snapshot)).not.toContain('accessToken');
    expect(
      (
        await f.post(routes.hostSend, {
          activationId: owner.activationId,
          messages: ['{"type":"session.context.append"}'],
        })
      ).status,
    ).toBe(204);
    for (const action of ['mute', 'unmute', 'interrupt'])
      expect((await f.post(routes.hostControl, { activationId: owner.activationId, action })).status).toBe(204);
    expect((await f.post(routes.hostStop, { activationId: owner.activationId })).status).toBe(204);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'closed' });
  });

  it('rejects stale connection and activation identities before negotiation', async () => {
    const f = fixture();
    await f.prepare();
    await f.start();
    expect((await f.post(routes.clientNegotiate, { ...owner, connectionId: 'stale', sdp: 'offer' })).status).toBe(409);
    expect((await f.post(routes.clientNegotiate, { ...owner, activationId: 'stale', sdp: 'offer' })).status).toBe(409);
    expect(f.createCall).not.toHaveBeenCalled();
  });

  it('rejects legacy capture and playback during live reservation, including concurrent starts', async () => {
    const f = fixture();
    await f.prepare();
    const starts = await Promise.all([f.start(), f.start()]);
    expect(starts.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect(
      (
        await f.post(VOICE_MEDIA_ROUTES.hostCaptureStart, {
          captureId: 'capture',
          configuration: { mode: 'manual', activityControl: 'host' },
        })
      ).status,
    ).toBe(409);
    expect((await f.post(VOICE_MEDIA_ROUTES.hostPlaybackStart, { playbackId: 'playback', text: 'Speak' })).status).toBe(
      409,
    );
  });

  it('refuses live activation while manual capture owns media', async () => {
    const f = fixture();
    await f.prepare();
    expect(
      (
        await f.post(VOICE_MEDIA_ROUTES.hostCaptureStart, {
          captureId: 'capture',
          configuration: { mode: 'manual', activityControl: 'host' },
        })
      ).status,
    ).toBe(201);
    expect((await f.start()).status).toBe(409);
  });

  it('closes on browser disconnect and never replays an ended activation', async () => {
    const f = fixture();
    await f.connect();
    await f.post(VOICE_MEDIA_ROUTES.clientDisconnect, owner);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'closed' });
    expect((await f.start()).status).toBe(409);
  });

  it('closes on detected host-control loss even while the browser remains connected', async () => {
    const f = fixture();
    await f.connect();
    f.advance(10_001);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'closed' });
  });

  it('expires stale browser ownership while fresh host polls continue', async () => {
    const f = fixture(true);
    await f.connect();
    for (let elapsed = 5_000; elapsed <= 15_000; elapsed += 5_000) {
      f.advance(5_000);
      expect((await f.syncOwnership()).status).toBe(200);
      expect(await (await f.poll()).json()).toMatchObject({ state: 'active' });
    }
    f.advance(1_000);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'closed' });
    expect(f.wakePublish).toHaveBeenCalledWith(expect.objectContaining({ sequence: 2 }));
  });

  it('closes from the host watchdog without another HTTP request', async () => {
    const f = fixture(true);
    await f.connect();
    f.advance(11_000);
    expect(f.wakePublish).toHaveBeenCalledWith(expect.objectContaining({ sequence: 2 }));
  });

  it('keeps refreshed client ownership live only until the refreshed lease expires', async () => {
    const f = fixture(true);
    await f.connect();
    f.advance(9_000);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'active' });
    expect((await f.syncOwnership()).status).toBe(200);
    expect((await f.post(VOICE_MEDIA_ROUTES.clientHeartbeat, owner)).status).toBe(200);
    f.advance(7_000);
    expect(await (await f.poll()).json()).toMatchObject({ state: 'active' });
    f.advance(9_000);
    expect(f.wakePublish).toHaveBeenCalledWith(expect.objectContaining({ sequence: 2 }));
    expect(await (await f.poll()).json()).toMatchObject({ state: 'closed' });
  });

  it('requires negotiated suppression, drops queued speech and carries silence across call generations', async () => {
    const identity = { sessionId: 'work', activationId: 'activation', mediaLeaseId: 'lease', connectionId: 'first' };
    let supported = false;
    const publish = vi.fn();
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      publish,
      supportsOutputSuppression: () => supported,
      provider: { createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }) },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
    });
    disposers.push(() => broker.close());
    expect(() => broker.control('silenceOutput')).toThrow('does not support');
    expect(broker.outputSuppressed).toBe(false);
    supported = true;
    broker.handoff({ ...identity, connectionId: 'second' }, () => true);
    const delayed = broker.send(['queued']);
    broker.control('silenceOutput');
    await delayed;
    await broker.send(['quiet']);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'realtime-control', action: 'silenceOutput' }),
    );
    broker.handoff({ ...identity, connectionId: 'third' }, () => true);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'realtime-start', muted: false, outputSuppressed: true }),
    );
    broker.control('unsilenceOutput');
    expect(broker.outputSuppressed).toBe(false);
    expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'realtime-send' }));
  });

  it('binds single readbacks to a qualified provider and the authenticated relay generation', async () => {
    const identity = {
      sessionId: 'session',
      activationId: 'activation',
      mediaLeaseId: 'lease',
      connectionId: 'connection',
      hubConnectionId: 'hub',
    };
    const publish = vi.fn();
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      publish,
      provider: {
        protocol: 'quicksilver',
        controlTransport: 'client-relay',
        exactReadbackCorrelation: true,
        createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }),
      },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
    });
    disposers.push(() => broker.close());
    await broker.negotiate('offer');
    broker.updateBrowser({ connection: 'connected', listening: true, speaking: false, muted: false });
    const relay = (event: object, hub = 'hub') => broker.receive(JSON.stringify(event), hub);
    relay({ type: 'session.started', session: { id: 'test' } });
    const keys = { activationId: 'activation', readbackCorrelationId: 'one', approvalId: 'approval', revision: 1 };
    const message = (readbackCorrelationId: string) =>
      JSON.stringify({ kind: 'approval_readback', ...keys, readbackCorrelationId, text: 'Allow?' });
    const receipt = { type: 'approval_readback.completed', ...keys, suppressOutput: false, uninterrupted: true };
    const completions = () => broker.poll(0).events.filter(({ event }) => event.type === 'approval_readback.completed');
    expect(() => broker.send([message('one'), 'other'])).toThrow('unavailable');
    await broker.send([message('one')]);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'realtime-send', messages: [message('one')] }),
    );
    expect(relay(receipt, 'foreign')).toBe(false);
    relay({ type: 'turn.done' });
    expect(completions()).toHaveLength(0);
    relay(receipt);
    relay(receipt);
    expect(completions()).toEqual([
      {
        sequence: expect.any(Number),
        event: {
          ...keys,
          type: 'approval_readback.completed',
          origin: 'client-relay',
          readbackCompletedAt: expect.any(Number),
        },
      },
    ]);
    await broker.send([message('two')]);
    broker.control('interrupt');
    relay({ ...receipt, readbackCorrelationId: 'two' });
    expect(completions()).toHaveLength(1);
    await broker.send([message('three')]);
    broker.handoff({ ...identity, connectionId: 'next' }, () => true);
    expect(() => broker.send([message('four')])).toThrow('unavailable');
    relay({ ...receipt, readbackCorrelationId: 'three' });
    expect(completions()).toHaveLength(0);
  });

  it('retries an unconfirmed hangup without latching its rejected attempt', async () => {
    const identity = { sessionId: 'work', activationId: 'activation', mediaLeaseId: 'lease', connectionId: 'first' };
    const terminateCall = vi.fn(async () => {}).mockRejectedValueOnce(new Error('hangup failed'));
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      provider: {
        terminationMode: 'server_hangup',
        createCall: async () => ({ sdp: 'answer', callId: 'old-call' }),
        terminateCall,
      },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
      publish: vi.fn(),
    });
    disposers.push(() => broker.close());
    await broker.negotiate('offer');
    broker.handoff({ ...identity, connectionId: 'next' }, () => true);
    await expect(broker.awaitHandoff()).rejects.toThrow('hangup failed');
    await broker.awaitHandoff();
    expect(terminateCall).toHaveBeenCalledTimes(2);
    expect(terminateCall).toHaveBeenLastCalledWith('old-call', 'CLOSE');
  });

  it('reports sanitized cleanup failure diagnostics without releasing the retiring barrier on diagnostic throw', async () => {
    const sentinel = 'SENTINEL_BROKER_SECRET_9f2a';
    const identity = {
      sessionId: `work-${sentinel}`,
      activationId: `activation-${sentinel}`,
      mediaLeaseId: `lease-${sentinel}`,
      connectionId: `first-${sentinel}`,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const diagnostics: unknown[] = [];
    const terminateCall = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error(`hangup failed ${sentinel}`))
      .mockRejectedValueOnce(new Error(`still blocked ${sentinel}`));
    const createCall = vi.fn(async () => ({ sdp: 'answer', callId: `call-${sentinel}` }));
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: `private-${sentinel}`,
      provider: {
        terminationMode: 'server_hangup',
        createCall,
        terminateCall,
      },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
      publish: vi.fn(),
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
        throw new Error(`diagnostic sink failed ${sentinel}`);
      },
    });
    disposers.push(() => {
      warn.mockRestore();
      broker.close();
    });
    await broker.negotiate('offer');
    broker.handoff({ ...identity, connectionId: `next-${sentinel}` }, () => true);
    await vi.waitFor(() => expect(diagnostics).toHaveLength(1));
    expect(warn).not.toHaveBeenCalled();
    expect(diagnostics).toEqual([
      {
        code: 'cleanup_failed',
        owner: 'realtimeMediaBroker',
        stage: 'handoff_cleanup',
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(sentinel);
    // Replacement acquisition stays blocked until close succeeds, even though onDiagnostic threw.
    await expect(broker.negotiate('offer-next')).rejects.toThrow(`still blocked ${sentinel}`);
    expect(createCall).toHaveBeenCalledTimes(1);
    await broker.awaitHandoff();
    await expect(broker.negotiate('offer-next')).resolves.toBe('answer');
    expect(createCall).toHaveBeenCalledTimes(2);
  });

  it('bounds queued handoff bytes and sends in order after the new session is ready', async () => {
    const identity = {
      sessionId: 'session',
      activationId: 'activation',
      mediaLeaseId: 'lease',
      connectionId: 'connection',
    };
    const sent: string[] = [];
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      provider: { createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }) },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
      publish: (command) => {
        if (command.type === 'realtime-send') sent.push(...command.messages);
      },
    });
    disposers.push(() => broker.close());
    broker.handoff({ ...identity, connectionId: 'replacement' }, () => true);
    expect(() => broker.send(['é'.repeat(32767)])).toThrow('budget');
    const abort = new AbortController();
    const cancelled = broker.send(['x'.repeat(65532)], abort.signal);
    const messages = Array.from({ length: 127 }, (_, index) => String(index));
    const pending = messages.map((message) => Promise.resolve(broker.send([message])));
    expect(() => broker.send(['overflow'])).toThrow('budget');
    abort.abort();
    await expect(cancelled).rejects.toThrow('aborted');
    pending.push(Promise.resolve(broker.send(['last'])));
    await broker.negotiate('offer');
    broker.updateBrowser({ connection: 'connected', listening: true, speaking: false, muted: false });
    expect(sent).toEqual([]);
    broker.receive(JSON.stringify({ type: 'session.started', session: { id: 'test' } }));
    await Promise.all(pending);
    expect(sent).toEqual([...messages, 'last']);
  });

  it('rejects pending handoff sends on abort or closure without publishing them', async () => {
    const publish = vi.fn();
    const identity = {
      sessionId: 'session',
      activationId: 'activation',
      mediaLeaseId: 'lease',
      connectionId: 'connection',
    };
    const broker = new RealtimeMediaBroker({
      identity,
      instructions: '',
      provider: { createCall: vi.fn() },
      clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
      ownsMedia: () => true,
      publish,
    });
    disposers.push(() => broker.close());
    broker.handoff({ ...identity, connectionId: 'replacement' }, () => true);
    const controller = new AbortController();
    const aborted = broker.send(['aborted'], controller.signal);
    controller.abort();
    await expect(aborted).rejects.toThrow('aborted');
    const closed = broker.send(['closed']);
    broker.close();
    await expect(closed).rejects.toThrow('ended before delivery');
    expect(publish.mock.calls.every(([command]) => command.type !== 'realtime-send')).toBe(true);
  });

  it('clears its watchdog and fences a stale callback after closure', () => {
    const timer = 1 as unknown as ReturnType<typeof setTimeout>;
    let watchdog: (() => void) | undefined;
    const clear = vi.fn();
    const publish = vi.fn();
    const broker = new RealtimeMediaBroker({
      identity: { sessionId: 'session', activationId: 'activation', mediaLeaseId: 'lease', connectionId: 'connection' },
      instructions: 'Bounded companion.',
      provider: { createCall: vi.fn() },
      clock: {
        now: () => 0,
        setTimeout: vi.fn(() => timer),
        setInterval: vi.fn((callback) => {
          watchdog = callback;
          return timer;
        }),
        clear,
      },
      ownsMedia: () => true,
      publish,
    });
    broker.start();
    broker.close();
    expect(clear).toHaveBeenCalledWith(timer);
    expect(publish).toHaveBeenCalledTimes(2);
    watchdog?.();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('treats provider errors and browser-reported failure as failure, not readiness', async () => {
    const f = fixture();
    await f.connect();
    await f.post(routes.clientEvent, { ...owner, event: '{"type":"error","code":"offline_error"}' });
    expect(await (await f.poll()).json()).toMatchObject({ state: 'failed' });
    const second = fixture();
    await second.connect();
    await second.post(routes.clientState, {
      ...owner,
      state: { connection: 'failed', listening: false, speaking: false, muted: false },
    });
    expect(await (await second.poll()).json()).toMatchObject({ state: 'failed' });
  });

  it('rejects malformed and oversized control traffic without invoking the provider', async () => {
    const f = fixture();
    await f.prepare();
    expect((await f.post(routes.hostStart, { activationId: '', instructions: '' })).status).toBe(400);
    await f.start();
    expect((await f.post(routes.clientNegotiate, { ...owner, sdp: 'x'.repeat(65_537) })).status).toBe(400);
    expect((await f.post(routes.clientEvent, { ...owner, event: 1 })).status).toBe(400);
    expect((await f.post(routes.clientState, { ...owner, state: {} })).status).toBe(400);
    expect((await f.post(routes.hostControl, { ...owner, action: 'execute' })).status).toBe(400);
    expect((await f.post(routes.hostSend, { ...owner, messages: [42] })).status).toBe(400);
    expect((await f.poll(-1)).status).toBe(400);
    expect(f.createCall).not.toHaveBeenCalled();
  });

  it('fails closed on an event cursor gap instead of losing delegation silently', async () => {
    const f = fixture();
    await f.connect();
    for (let index = 0; index < 65; index += 1)
      await f.post(routes.clientEvent, {
        ...owner,
        event: '{"type":"input_transcript.added","item":{"text":"synthetic"}}',
      });
    expect((await f.poll()).status).toBe(503);
    expect((await f.poll(66)).status).toBe(200);
  });
  it('accepts browser failure during negotiation and retains actual closure evidence', async () => {
    const f = fixture();
    await f.prepare();
    await f.start();
    await f.post(routes.clientState, {
      ...owner,
      state: { connection: 'failed', listening: false, speaking: false, muted: false },
    });
    expect(await (await f.poll()).json()).toMatchObject({ state: 'failed' });
    expect(f.createCall).not.toHaveBeenCalled();
    expect(
      (
        await f.post(routes.clientState, {
          ...owner,
          state: { connection: 'closed', listening: false, speaking: false, muted: false },
        })
      ).status,
    ).toBe(204);
  });
});
