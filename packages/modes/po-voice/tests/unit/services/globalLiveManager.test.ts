import { PO_APPROVAL_VOICE_EVENT } from '@agimon-ai/po-core/approval';
import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import {
  poHubMediaScopeKey,
  poHubMediaIdentity,
  PO_SESSION_ATTENTION_EVENT,
  PO_SESSION_NOTIFICATION_EVENT,
  type PoHubSessionExecutionState,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker, voiceMediaRegistration } from '../../../src/services/clientMediaApi';
import type {
  GlobalLiveAgentHost,
  GlobalLiveReceipts,
  LiveAgentRoute,
} from '../../../src/services/globalLiveCompanion/type';
import { GlobalLiveManager } from '../../../src/services/globalLiveManager';
import { LiveAgentSession } from '../../../src/services/liveAgentSession';
import type { LiveVoiceController } from '../../../src/services/liveVoiceController';
import { VoiceOwnershipCoordinator } from '../../../src/services/voiceOwnershipCoordinator';
import { VoiceSessionOwners } from '../../../src/services/voiceSessionOwners';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../../../src/types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, type VoiceOwnershipRegistration } from '../../../src/types/voiceOwnership';
import { liveAdmission } from '../../liveAdmission';
import { testDirectEvents, testMediaRegistration } from '../../support';

function request(deviceId: string, path: string, body?: object): Request {
  return new Request(`http://voice.test${path}`, {
    headers: {
      [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
        version: 1,
        deviceId,
        instanceId: `tab-${deviceId}`,
        clientKind: 'web',
        deviceName: deviceId,
        nameUpdatedAt: 1,
      }),
    },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
}
const connect = (device: string, extra: object = {}) =>
  request(device, '/client/connect', {
    version: VOICE_MEDIA_PROTOCOL_VERSION,
    clientId: `tab-${device}`,
    connectionId: `connection-${device}`,
    clientKind: 'browser',
    controlLocation: 'remote',
    capabilities: {
      capture: false,
      playback: false,
      captureActivity: false,
      autonomousOrchestration: false,
      realtime: true,
    },
    ...extra,
  });

async function fixture(latestAttention: Record<string, unknown> = {}, requireRegistration = false) {
  const createCall = vi.fn(async () => ({ sdp: 'answer', callId: 'fake-call' }));
  const receipts = {
    reserve: vi.fn(async () => ({ kind: 'reserved' as const, token: 'token' })),
    finish: vi.fn(async () => ({ outcome: 'admitted' as const })),
  } satisfies GlobalLiveReceipts;
  const options = {
    sessionOwners: new VoiceSessionOwners(),
    broker: { realtimeProvider: { createCall }, clientConnectWaitMs: 0, requireRegistration },
    companion: { receipts, onNotice: vi.fn() },
  };
  const manager = await GlobalLiveManager.create(options);
  const scopes: PoHubSessionScope[] = [
    { sessionId: 'work-a', cwd: '/work/a' },
    { sessionId: 'work-b', cwd: '/work/b' },
  ];
  const agents = new Map<string, LiveAgentSession>();
  const add = (sessionId: string) => {
    if (!scopes.some((scope) => scope.sessionId === sessionId)) scopes.push({ sessionId, cwd: `/${sessionId}` });
    const agent = new LiveAgentSession(sessionId, 'token', liveAdmission('same-run'), undefined, {
      client: { pendingFeedback: () => undefined, answerFeedback: () => false },
      outcome: async () => '',
    });
    agents.set(sessionId, agent);
    manager.attach(sessionId, agent);
    return agent;
  };
  add('work-a');
  add('work-b');
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const directEvents: GlobalLiveAgentHost['directEvents'] = {
    ...testDirectEvents,
    subscribe(frame, sessionId, listener, options) {
      if (options?.replayLatest && frame === PO_SESSION_ATTENTION_EVENT && sessionId in latestAttention)
        listener(latestAttention[sessionId]);
      const key = `${frame}:${sessionId}`;
      const callbacks = listeners.get(key) ?? new Set<(payload: unknown) => void>();
      callbacks.add(listener);
      listeners.set(key, callbacks);
      return () => {
        callbacks.delete(listener);
      };
    },
  };
  const emit = (frame: string, sessionId: string, payload: unknown) => {
    for (const listener of listeners.get(`${frame}:${sessionId}`) ?? []) listener(payload);
  };
  const readExecutionState = vi.fn(async (): Promise<PoHubSessionExecutionState> => ({
    isIdle: true,
    hasPendingMessages: false,
    backgroundWork: { items: [], errors: [] },
  }));
  const host = {
    sessions: () => scopes,
    directEvents,
    onNotice: vi.fn(),
    sessionService: { readExecutionState },
  } as unknown as GlobalLiveAgentHost;
  manager.bind(host);
  const context = {
    clientDevices: {
      get: async (deviceId: string) => ({ deviceId, deviceName: deviceId }),
      observe: vi.fn(async () => undefined),
    },
  } as unknown as PoApiContext;
  return {
    manager,
    host,
    readExecutionState,
    emit,
    createCall,
    receipts,
    scopes,
    agents,
    add,
    context,
    options,
    listenerCount: () => [...listeners.values()].reduce((count, callbacks) => count + callbacks.size, 0),
  };
}

async function activate(f: Awaited<ReturnType<typeof fixture>>, device: string, sessionId: string) {
  expect((await f.manager.fetchMedia(connect(device), f.context)).status).toBe(200);
  const response = await f.manager.fetchVoice(
    request(device, '/live/control', {
      action: 'activate',
      sessionId,
      browser: { clientId: `tab-${device}`, connectionId: `connection-${device}` },
    }),
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<{ activeSessionId: string }>;
}

async function transferred(
  f: Awaited<ReturnType<typeof fixture>>,
  device: string,
  sessionId: string,
  takeoverGeneration?: number,
) {
  const read = async () => {
    const event = await f.manager.fetchMedia(
      request(device, `/client/events?clientId=tab-${device}&connectionId=connection-${device}&after=0&wait=0`),
      f.context,
    );
    return (await event.json()) as { type: string; sequence: number };
  };
  const before = await read();
  const response = f.manager.fetchVoice(
    request(device, '/live/control', { action: 'transfer', sessionId, takeoverGeneration }),
  );
  // A committed route retires the old peer. The transfer's announcements wait for the replacement.
  const cursor = await vi.waitFor(async () => {
    const stop = await read();
    expect(stop.sequence).toBeGreaterThan(before.sequence);
    expect(stop.type).toBe('realtime-stop');
    return stop.sequence;
  });
  await connected(f, device, cursor);
  return response;
}

async function connected(
  f: Awaited<ReturnType<typeof fixture>>,
  device: string,
  after = 0,
  transport?: Parameters<GlobalLiveManager['fetchMedia']>[2],
  connectionId = 'connection-' + device,
): Promise<string> {
  const response = await f.manager.fetchMedia(
    request(device, `/client/events?clientId=tab-${device}&connectionId=${connectionId}&after=${after}&wait=0`),
    f.context,
    transport,
  );
  const start = (await response.json()) as { activationId: string; callGenerationId: string };
  expect(
    (
      await f.manager.fetchMedia(
        request(device, '/client/realtime/negotiate', {
          clientId: `tab-${device}`,
          connectionId,
          activationId: start.activationId,
          callGenerationId: start.callGenerationId,
          sdp: 'fake-offer',
        }),
        f.context,
        transport,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await f.manager.fetchMedia(
        request(device, '/client/realtime/state', {
          clientId: `tab-${device}`,
          connectionId,
          activationId: start.activationId,
          callGenerationId: start.callGenerationId,
          state: { connection: 'connected', speaking: false, listening: true, muted: false },
        }),
        f.context,
        transport,
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await f.manager.fetchMedia(
        request(device, '/client/realtime/event', {
          clientId: `tab-${device}`,
          connectionId,
          activationId: start.activationId,
          callGenerationId: start.callGenerationId,
          event: JSON.stringify({ type: 'session.updated', session: { id: 'fake-provider-session' } }),
        }),
        f.context,
        transport,
      )
    ).status,
  ).toBe(204);
  await vi.waitFor(async () =>
    expect(await (await f.manager.fetchVoice(request(device, '/live/status'), transport)).json()).toMatchObject({
      state: 'active',
    }),
  );
  return start.activationId;
}

function dailyWork(f: Awaited<ReturnType<typeof fixture>>, deviceId = 'a', sessionId = 'work-a') {
  const narrate = vi.fn(async (_text: string, _deviceId: string, _signal: AbortSignal): Promise<void> => undefined);
  f.manager.attach(sessionId, Object.assign(f.agents.get(sessionId)!, { narrate }));
  f.options.sessionOwners.claim(
    sessionId,
    { deviceId, instanceId: `tab-${deviceId}`, connectionId: `connection-${deviceId}` },
    {},
    vi.fn(),
  );
  const coordinator = new VoiceOwnershipCoordinator({ send: vi.fn() }, vi.fn(), {
    deviceId,
    now: () => Date.now(),
    createId: () => 'coordinator',
    leaseMs: 60_000,
  });
  const registration: VoiceOwnershipRegistration = {
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    deviceId,
    leaseId: `lease-${deviceId}`,
    revision: 1,
    label: sessionId,
    eligible: true,
    active: true,
  };
  coordinator.update(sessionId, registration);
  f.manager.setCatalog(deviceId, coordinator);
  return { narrate, coordinator, registration };
}

const attention = (phase: 'turn' | 'idle', extra: object = {}) => ({
  name: 'Builder',
  phase,
  awaitingInput: false,
  ...extra,
});
const feedback = (id = 'question-1') =>
  attention('idle', {
    awaitingInput: true,
    dialog: { id, title: 'Which color?', purpose: 'feedback' },
  });
const entry = (entryId: string, title = 'Which color?') => ({
  entryId,
  data: { version: 1, title, subtitle: '', body: 'Your input is needed.', level: 'info', attention: true },
});

describe('per-device Global Live manager', () => {
  it('forwards only the current device projection and consumes the exact envelope once', async () => {
    const f = await fixture();
    try {
      const liveContext = vi.fn(() => ({ projectionId: crypto.randomUUID(), text: 'projected summary' }));
      const liveContextSent = vi.fn(() => true);
      Object.assign(f.agents.get('work-a')!, { liveContext, liveContextSent });
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      await vi.waitFor(() => expect(liveContextSent).toHaveBeenCalled());
      expect(liveContextSent.mock.calls[0]?.at(0)).toBe(liveContext.mock.results[0]?.value);
      const { companion } = f.manager['channels'].get('a')!;
      const proxy = companion['agents'].get('work-a')!;
      const route = companion['route']!;
      expect(proxy.liveContext?.({ ...route, generation: route.generation + 1 })).toBeUndefined();
      const projection = proxy.liveContext!(route)!;
      expect(proxy.liveContextSent!({ ...projection })).toBe(false);
      expect(proxy.liveContextSent!(projection)).toBe(true);
      expect(proxy.liveContextSent!(projection)).toBe(false);
      const stale = proxy.liveContext!(route)!;
      f.manager.attach('work-a', f.agents.get('work-a')!);
      expect(proxy.liveContextSent!(stale)).toBe(false);
    } finally {
      await f.manager.close();
    }
  });

  it('forwards a Fast hold through the device proxy without a transcript', async () => {
    const f = await fixture();
    try {
      const holdFast = vi.fn();
      const heard = vi.fn();
      Object.assign(f.agents.get('work-a')!, { holdFast, heard });
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      const { companion } = f.manager['channels'].get('a')!;
      companion['agents'].get('work-a')!.holdFast?.();
      expect(holdFast).toHaveBeenCalledOnce();
      expect(heard).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
    }
  });

  it('reads the work session during a call check without checking the call again', async () => {
    const f = await fixture();
    try {
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      const broker = [...f.manager['channels'].values()][0]!.broker;
      const realtime = broker['realtime']!;
      const current = vi.fn(() => realtime['options'].desktopSource?.().sessionId === 'work-a');
      realtime['desktop'] = { abort: vi.fn(), current };
      expect(broker.realtimeActive).toBe(true);
      expect(current).toHaveBeenCalledTimes(1);
      expect(current).toHaveReturnedWith(true);
    } finally {
      await f.manager.close();
    }
  });

  it('retains only a same-hub terminal report route before rotating a Live registration', async () => {
    const f = await fixture({}, true);
    let media = testMediaRegistration('principal', { logicalDeviceId: 'a', instanceId: 'tab-a' });
    const transport = {
      resolveMediaRegistration: (_client: unknown, rotate?: boolean) => {
        if (rotate)
          media = {
            ...media,
            registrationId: crypto.randomUUID(),
            registrationGeneration: media.registrationGeneration + 1,
            mediaConnectionId: crypto.randomUUID(),
          };
        return media;
      },
    };
    try {
      expect((await f.manager.fetchMedia(connect('a'), f.context, transport)).status).toBe(200);
      const previous = media;
      const broker = f.manager['channels'].get(poHubMediaScopeKey(previous))!.broker;
      const confirm = vi.fn(async () => new Response(null, { status: 204 }));
      vi.spyOn(broker, 'retiringRealtimeReport').mockImplementation(() => {
        expect(media).toBe(previous);
        return { provenance: previous, retirementGeneration: 1, callGenerationId: 'retiring', confirm };
      });
      expect((await f.manager.fetchMedia(connect('a'), f.context, transport)).status).toBe(200);
      expect(media.registrationId).not.toBe(previous.registrationId);
      const terminal = () =>
        request('a', '/client/realtime/state', {
          callGenerationId: 'retiring',
          state: { connection: 'closed', peerClosed: true },
        });
      const foreign = { resolveMediaRegistration: () => ({ ...media, hubConnectionId: 'another-hub' }) };
      expect((await f.manager.fetchMedia(terminal(), f.context, foreign)).ok).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect((await f.manager.fetchMedia(terminal(), f.context, transport)).status).toBe(204);
      expect((await f.manager.fetchMedia(terminal(), f.context, transport)).ok).toBe(false);
      expect(confirm).toHaveBeenCalledOnce();
    } finally {
      await f.manager.close();
    }
  });

  it.each(['direct', 'hub'])(
    'rotates once and forwards the verified global registration through %s prepare',
    async (path) => {
      const f = await fixture({}, true);
      const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
      const initial = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal, {
        logicalDeviceId: 'a',
        instanceId: 'tab-a',
      });
      const issued = {
        ...initial,
        registrationId: 'global',
        registrationGeneration: 2,
        mediaConnectionId: 'global-media',
      };
      const session = { ...initial, registrationId: 'session', mediaConnectionId: 'session-media' };
      let current = initial;
      let rotations = 0;
      const transport = {
        resolveMediaRegistration: (_client: unknown, rotate?: boolean) => {
          if (rotate) {
            rotations++;
            current = issued;
          }
          return current;
        },
      };
      f.host.mediaConnection = (media) =>
        media.registrationId === initial.registrationId
          ? undefined
          : {
              connectionId: media.hubConnectionId,
              humanActor: actor,
              canInteract: () => true,
            };
      const agent = f.agents.get('work-a')!;
      if (path === 'hub') {
        f.manager.attach('work-a', agent)();
        f.host.requestSessionApi = async (_scope, input) => {
          const req = new Request('http://voice.test' + input.path, {
            method: input.method,
            headers: input.headers,
            body: input.body,
          });
          return agent.handle(req, voiceMediaRegistration(req, input));
        };
      }
      try {
        expect((await f.manager.fetchMedia(connect('a'), f.context, transport)).status).toBe(200);
        expect(rotations).toBe(1);
        expect([...f.manager['channels'].keys()]).toEqual([poHubMediaScopeKey(issued)]);
        const activateRequest = () =>
          request('a', '/live/control', {
            action: 'activate',
            sessionId: 'work-a',
            browser: { clientId: 'tab-a', connectionId: issued.mediaConnectionId },
          });
        expect(
          (await f.manager.fetchVoice(activateRequest(), { resolveMediaRegistration: () => initial })).status,
        ).toBe(403);
        expect(
          (
            await f.manager.fetchVoice(activateRequest(), {
              resolveMediaRegistration: () => ({ ...session, hubConnectionId: 'foreign' }),
            })
          ).status,
        ).not.toBe(200);
        const sessionTransport = { resolveMediaRegistration: () => session };
        const response = await f.manager.fetchVoice(activateRequest(), sessionTransport);
        expect(response.status, await response.text()).toBe(200);
        await connected(f, 'a', 0, transport, issued.mediaConnectionId);
        expect(agent.selectedRoute?.mediaRegistration).toEqual(issued);
        expect(agent.selectedCatalog?.devices).toEqual([
          expect.objectContaining({ registrationId: 'global', logicalDeviceId: 'a', registrationGeneration: 2 }),
        ]);
        expect(await (await f.manager.fetchVoice(request('a', '/live/status'), sessionTransport)).json()).toMatchObject(
          { activeSessionId: 'work-a' },
        );
        const route = agent.selectedRoute!;
        const input = { ...route, sourceSessionId: 'work-a', ordinal: 1, catalogRevision: 'catalog' };
        const resolve = vi.fn(() => undefined);
        expect(() => f.manager.nativeTransfer(input, session, resolve)).toThrow('deviceUnavailable');
        expect(resolve).not.toHaveBeenCalled();
        expect(() => f.manager.nativeTransfer(input, issued, resolve)).toThrow('catalog or source route is stale');
        expect(resolve).toHaveBeenCalledOnce();
        const destination = {
          ...issued,
          logicalDeviceId: 'b',
          instanceId: 'tab-b',
          registrationId: 'global-b',
          hubConnectionId: 'hub-b',
          mediaConnectionId: 'media-b',
        };
        const targetTransport = { resolveMediaRegistration: () => destination };
        expect((await f.manager.fetchMedia(connect('b'), f.context, targetTransport)).status).toBe(200);
        const target = agent.selectedCatalog?.devices?.find((device) => device.logicalDeviceId === 'b');
        expect(target?.registrationId).toBe(destination.registrationId);
        expect(
          f.manager.nativeTransfer(
            { ...input, targetDeviceId: 'b', deviceCatalogRevision: target?.deviceCatalogRevision },
            issued,
            () => 'work-b',
          ),
        ).toEqual({ requested: true });
        await vi.waitFor(async () => {
          const status = await f.manager.fetchVoice(request('b', '/live/status'), targetTransport);
          expect(await status.json()).toMatchObject({ activeSessionId: 'work-b' });
        });
        await connected(f, 'b', 0, targetTransport, destination.mediaConnectionId);
        expect(f.agents.get('work-b')?.selectedRoute?.mediaRegistration).toEqual(destination);
        expect(agent.selectedRoute).toBeUndefined();
      } finally {
        await f.manager.close();
      }
    },
  );

  it('requires live hub authority and an exact current transfer to cancel without stopping the source', async () => {
    const f = await fixture({}, true);
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const media = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal, {
      logicalDeviceId: 'a',
      instanceId: 'tab-a',
    });
    const transport = { resolveMediaRegistration: () => media };
    let allowed = true;
    f.host.mediaConnection = () => ({
      connectionId: media.hubConnectionId,
      humanActor: actor,
      canInteract: () => allowed,
    });
    try {
      expect((await f.manager.fetchMedia(connect('a'), f.context, transport)).status).toBe(200);
      expect(
        (
          await f.manager.fetchVoice(
            request('a', '/live/control', {
              action: 'activate',
              sessionId: 'work-a',
              browser: { clientId: 'tab-a', connectionId: media.mediaConnectionId },
            }),
            transport,
          )
        ).status,
      ).toBe(200);
      await connected(f, 'a', 0, transport, media.mediaConnectionId);

      const key = poHubMediaScopeKey(media);
      const coordinator = new VoiceOwnershipCoordinator({ send: vi.fn() }, vi.fn(), {
        deviceId: 'a',
        now: () => Date.now(),
        createId: () => 'catalog',
      });
      f.manager.setCatalog(key, coordinator);
      const target = f.agents.get('work-b')!;
      let resolve!: (response: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const prepare = vi.spyOn(target, 'handle').mockReturnValueOnce(pending);
      const companion = f.manager['channels'].get(key)!.companion;
      const moved = companion.handoff('work-a', 'work-b', 'move');
      await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
      const cancel = (transferId = 'move') =>
        f.manager.fetchVoice(
          request('a', '/live/control', { action: 'cancelTransfer', sessionId: 'work-a', transferId }),
          transport,
        );
      allowed = false;
      expect((await cancel()).status).toBe(403);
      allowed = true;
      expect((await cancel('stale')).status).toBe(409);
      expect((await cancel()).status).toBe(200);
      expect(await moved).toBe(false);
      resolve(Response.json({ available: false }));
      expect(companion.status).toMatchObject({ activeSessionId: 'work-a', state: 'active' });
      expect(f.manager['reservations'].get(key)?.has('work-b')).toBe(false);
      expect(f.manager['reservations'].get(key)?.has('work-a')).toBe(true);
      expect((await cancel()).status).toBe(409);
    } finally {
      await f.manager.close();
    }
  });

  it('keeps tool decisions in the app even with exact readback support', async () => {
    const f = await fixture({}, true);
    Object.assign(f.options.broker.realtimeProvider, {
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
      exactReadbackCorrelation: true,
    });
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const media = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal, {
      logicalDeviceId: 'a',
      instanceId: 'tab-a',
    });
    const transport = { resolveMediaRegistration: () => media };
    const allowed = true;
    f.host.mediaConnection = () => ({
      connectionId: media.hubConnectionId,
      humanActor: actor,
      canInteract: () => allowed,
    });
    try {
      expect((await f.manager.fetchMedia(connect('a'), f.context, transport)).status).toBe(200);
      expect(
        (
          await f.manager.fetchVoice(
            request('a', '/live/control', {
              action: 'activate',
              sessionId: 'work-a',
              browser: { clientId: 'tab-a', connectionId: media.mediaConnectionId },
            }),
            transport,
          )
        ).status,
      ).toBe(200);
      await connected(f, 'a', 0, transport, media.mediaConnectionId);
      const { companion } = f.manager['channels'].get(poHubMediaScopeKey(media))!;
      const read = vi.spyOn(companion['live'], 'readback');
      const answer = vi.fn<typeof f.host.requestSessionApi>().mockResolvedValue(Response.json({ answered: true }));
      f.host.requestSessionApi = answer;
      const prompt = {
        id: 'approval-a',
        toolCallId: 'tool',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow?',
        summary: 'Run tests',
      };
      const feedback = vi.spyOn(companion['live'], 'publishFeedbackResult');
      for (const requirement of ['ask', 'human']) {
        f.emit(PO_APPROVAL_VOICE_EVENT, 'work-a', { ...prompt, requirement, revision: 1 });
        for (const word of ['approve', 'deny']) {
          const id = requirement + word;
          await companion['admit'](id, word, [word]);
          expect(feedback).toHaveBeenCalledWith(id, 'Waiting for approval in the app.');
          expect(companion.status.armedApproval).toBeUndefined();
        }
      }
      expect(read).not.toHaveBeenCalled();
      expect(answer.mock.calls.filter(([, request]) => request.basePath === 'approval')).toHaveLength(0);
    } finally {
      await f.manager.close();
    }
  });

  it('isolates notices and routes native transfer only to a current authorized registration', async () => {
    const f = await fixture({}, true);
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const principal = poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal;
    let allowed = true;
    f.host.mediaConnection = (media) => ({
      connectionId: media.hubConnectionId,
      humanActor: actor,
      canInteract: () => allowed,
    });
    const add = async (device: string, id: string, originHostId = 'host-a', subject = principal) => {
      const media = testMediaRegistration(subject, {
        originHostId,
        logicalDeviceId: device,
        instanceId: 'tab-' + device,
        registrationId: id,
        mediaConnectionId: 'media-' + id,
        hubConnectionId: 'hub-' + id,
      });
      const transport = { resolveMediaRegistration: () => media };
      expect((await f.manager.fetchMedia(connect(device), f.context, transport)).status).toBe(200);
      const key = poHubMediaScopeKey(media);
      return { key, transport, ...f.manager['channels'].get(key)! };
    };
    try {
      const a = await add('a', 'one');
      await add('b', 'two');
      const old = f.manager['deviceCatalog'](a.key, 'work-a');
      const b = await add('b', 'three');
      await add('a', 'foreign', 'host-a', 'another');
      await add('b', 'remote', 'host-b');
      const devices = f.manager['deviceCatalog'](a.key, 'work-a');
      expect(devices.map((row) => row.registrationId)).toEqual(['one', 'two', 'three']);
      const input = {
        sourceSessionId: 'work-a',
        activationId: 'live',
        sessionIncarnation: 'inc',
        routeGeneration: 1,
        ordinal: 1,
        catalogRevision: 'sessions',
        targetDeviceId: 'b',
        deviceCatalogRevision: devices[0]!.deviceCatalogRevision,
      };
      const select = (fields: object) => f.manager['selectDevice'](a.key, { ...input, ...fields }, 'work-b');
      expect(() => select({ deviceCatalogRevision: old[0]!.deviceCatalogRevision })).toThrow('staleCatalog');
      expect(() => select({})).toThrow('ambiguousDevice');
      expect(() => select({ registrationId: 'remote' })).toThrow('deviceUnavailable');
      const control = vi.spyOn(b.companion, 'control').mockResolvedValue({
        ...b.companion.status,
        state: 'active',
        activeSessionId: 'work-b',
      });
      const coordinator = new VoiceOwnershipCoordinator({ send: vi.fn() }, vi.fn(), {
        deviceId: 'b',
        now: () => Date.now(),
        createId: () => 'coordinator',
      });
      const publishLiveTransfer = vi.spyOn(coordinator, 'publishLiveTransfer');
      f.manager.setCatalog(b.key, coordinator);
      await select({ registrationId: 'three' })!();
      f.manager.setCatalog(b.key, undefined);
      expect(publishLiveTransfer.mock.calls.map(([value]) => value.phase)).toEqual([
        'preparing',
        'rebinding',
        'committed',
      ]);
      expect(control).toHaveBeenCalledWith(
        {
          action: 'activate',
          sessionId: 'work-b',
          browser: { clientId: 'tab-b', connectionId: 'media-three' },
        },
        publishLiveTransfer.mock.calls[0]![0].deadlineMs,
      );
      await f.manager['reserve'](a.key, 'work-a');
      vi.spyOn(a.companion, 'status', 'get').mockReturnValue({
        ...a.companion.status,
        state: 'active',
        activeSessionId: 'work-a',
      });
      vi.spyOn(a.companion, 'announcementActivation', 'get').mockReturnValue('live');
      const announce = vi.spyOn(a.companion, 'announce').mockImplementation(() => undefined);
      const source = f.manager['notices'].get('work-b')!;
      f.manager['sendNotice'](source, 'Allowed.');
      await Promise.resolve();
      expect(announce).toHaveBeenCalledWith('notice:work-b', 'Allowed.');
      f.manager['sendNotice'](source, 'Revoked.');
      allowed = false;
      await Promise.resolve();
      expect(announce).not.toHaveBeenCalledWith('notice:work-b', 'Revoked.');
    } finally {
      vi.restoreAllMocks();
      await f.manager.close();
    }
  });

  it('announces another session only after it fully finishes with remote access absent', async () => {
    const f = await fixture();
    try {
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      const channels = (
        f.manager as unknown as {
          channels: Map<string, { companion: { live: LiveVoiceController } }>;
        }
      ).channels;
      const announce = vi.spyOn(channels.get('a')!.companion.live, 'announce');
      vi.useFakeTimers();
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { name: 'Builder', phase: 'turn', awaitingInput: false });
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { name: 'Builder', phase: 'idle', awaitingInput: false });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(announce).not.toHaveBeenCalledWith('notice:work-b', expect.any(String));
      await vi.advanceTimersByTimeAsync(1);
      expect(f.readExecutionState).toHaveBeenCalledWith('work-b');
      expect(announce).toHaveBeenCalledWith('notice:work-b', 'Builder finished.');
    } finally {
      vi.useRealTimers();
      await f.manager.close();
    }
  });

  it('stays quiet about finishing once the idle check marks the session waiting', async () => {
    const f = await fixture();
    try {
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      const channels = (
        f.manager as unknown as {
          channels: Map<string, { companion: { live: LiveVoiceController } }>;
        }
      ).channels;
      const announce = vi.spyOn(channels.get('a')!.companion.live, 'announce');
      vi.useFakeTimers();
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { name: 'Builder', phase: 'turn', awaitingInput: false });
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { name: 'Builder', phase: 'idle', awaitingInput: false });
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { name: 'Builder', phase: 'idle', awaitingInput: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(announce).not.toHaveBeenCalledWith('notice:work-b', 'Builder finished.');
    } finally {
      vi.useRealTimers();
      await f.manager.close();
    }
  });

  it('routes fresh questions and attention entries through Daily work once per identity', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback());
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback());
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).toHaveBeenCalledOnce();
      expect(narrate).toHaveBeenLastCalledWith('Builder needs your input: Which color?', 'a', expect.any(AbortSignal));
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('entry-1', 'Choose a release'));
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('entry-1', 'Choose a release'));
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).toHaveBeenCalledTimes(2);
      expect(narrate).toHaveBeenLastCalledWith(
        'Builder needs your input: Choose a release.',
        'a',
        expect.any(AbortSignal),
      );
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('filters child entries and approvals before any attention update', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    f.manager.unbind(f.host);
    f.scopes.find((scope) => scope.sessionId === 'work-b')!.parentSessionId = 'parent';
    f.manager.bind(f.host);
    try {
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('child-entry'));
      f.emit(PO_APPROVAL_VOICE_EVENT, 'work-b', {
        id: 'child-approval',
        toolCallId: 'call',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow command?',
        summary: 'Run tests',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('uses the body for an attention entry without a title', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('untitled', ''));
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).toHaveBeenCalledWith(
        'work-b needs your input: Your input is needed.',
        'a',
        expect.any(AbortSignal),
      );
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('does not discard an unrelated entry when a dialog opens in the same tick', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('unrelated', 'Review the separate report'));
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback());
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).toHaveBeenCalledWith(
        'Builder needs your input: Review the separate report.',
        'a',
        expect.any(AbortSignal),
      );
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });
  it('drops own-session, child-session and foreign-owned notices', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-a', feedback());
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', { ...feedback(), parentSessionId: 'parent' });
      f.options.sessionOwners.claim(
        'work-b',
        { deviceId: 'b', instanceId: 'tab-b', connectionId: 'connection-b' },
        {},
        vi.fn(),
      );
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback('foreign-question'));
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('waits for background work before announcing fully finished in Daily work', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.readExecutionState.mockResolvedValueOnce({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [{ id: 'task', sessionId: 'work-b', provider: 'po-task' }], errors: [] },
      });
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('turn'));
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(narrate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(narrate).toHaveBeenCalledOnce();
      expect(narrate).toHaveBeenCalledWith('Builder finished.', 'a', expect.any(AbortSignal));
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it.each(['new turn', 'removed', 'unbound'] as const)(
    'cancels pending completion when the source is %s',
    async (change) => {
      vi.useFakeTimers();
      const f = await fixture();
      const { narrate } = dailyWork(f);
      try {
        f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('turn'));
        f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
        if (change === 'new turn') f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('turn'));
        else if (change === 'removed') f.manager.sessionRemoved('work-b');
        else f.manager.unbind(f.host);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(narrate).not.toHaveBeenCalled();
      } finally {
        await f.manager.close();
        vi.useRealTimers();
      }
    },
  );

  it('does not replay a completion to Voice activated after the event', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('turn'));
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
      const { narrate } = dailyWork(f);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('revalidates the destination after an asynchronous completion check', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate, coordinator, registration } = dailyWork(f);
    let resolve!: (state: PoHubSessionExecutionState) => void;
    f.readExecutionState.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('turn'));
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.readExecutionState).toHaveBeenCalledOnce();
      coordinator.update('work-a', { ...registration, revision: 2, active: false });
      resolve({ isIdle: true, hasPendingMessages: false, backgroundWork: { items: [], errors: [] } });
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('clears a resolved question before deferred speech starts', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { narrate } = dailyWork(f);
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback());
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it.each(['dialog first', 'entry first'])(
    'coalesces a built-in approval and its attention entry (%s)',
    async (order) => {
      vi.useFakeTimers();
      const f = await fixture();
      const { narrate } = dailyWork(f);
      const approval = {
        id: 'approval-b',
        toolCallId: 'tool-b',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow command?',
        summary: 'Run tests',
      };
      const dialog = () => {
        f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', attention('idle'));
        f.emit(PO_APPROVAL_VOICE_EVENT, 'work-b', approval);
      };
      const notification = () =>
        f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', {
          entryId: 'entry-1',
          // Translated title and a source-named body: matching must use the ref, never the text.
          data: {
            ...entry('entry-1').data,
            title: '需要批准',
            body: 'Calendar request',
            ref: { kind: 'approval', id: approval.id },
          },
        });
      try {
        if (order === 'dialog first') {
          dialog();
          notification();
        } else {
          notification();
          dialog();
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(narrate).toHaveBeenCalledOnce();
        expect(narrate).toHaveBeenCalledWith(
          'Builder needs your input: approval in the app.',
          'a',
          expect.any(AbortSignal),
        );
      } finally {
        await f.manager.close();
        vi.useRealTimers();
      }
    },
  );

  it('delivers once on each active device but excludes a source owned by the other device', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const a = dailyWork(f, 'a', 'work-a');
    const b = dailyWork(f, 'b', 'work-b');
    f.add('work-c');
    f.manager.sessionAdded(f.scopes.find((scope) => scope.sessionId === 'work-c')!);
    try {
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-c', feedback());
      await vi.advanceTimersByTimeAsync(0);
      expect(a.narrate).toHaveBeenCalledOnce();
      expect(b.narrate).toHaveBeenCalledOnce();
      f.options.sessionOwners.claim(
        'work-c',
        { deviceId: 'b', instanceId: 'tab-b', connectionId: 'connection-b' },
        {},
        vi.fn(),
      );
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-c', feedback('second-question'));
      await vi.advanceTimersByTimeAsync(0);
      expect(a.narrate).toHaveBeenCalledOnce();
      expect(b.narrate).toHaveBeenCalledTimes(2);
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it('seeds old attention without speaking it or admitting entries from a child session', async () => {
    vi.useFakeTimers();
    const f = await fixture({ 'work-b': { ...feedback(), parentSessionId: 'parent' } });
    const { narrate } = dailyWork(f);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
      f.emit(PO_SESSION_NOTIFICATION_EVENT, 'work-b', entry('child-entry'));
      await vi.advanceTimersByTimeAsync(0);
      expect(narrate).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
      vi.useRealTimers();
    }
  });

  it.each(['new question', 'owner transfer', 'stopped', 'detached'] as const)(
    'aborts pending Daily-work narration after %s',
    async (change) => {
      vi.useFakeTimers();
      const f = await fixture();
      const { narrate, coordinator, registration } = dailyWork(f);
      let pendingSignal: AbortSignal | undefined;
      narrate.mockImplementationOnce(
        (_text, _deviceId, signal) =>
          new Promise<void>((resolve) => {
            pendingSignal = signal;
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      );
      try {
        f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback());
        await vi.advanceTimersByTimeAsync(0);
        expect(pendingSignal?.aborted).toBe(false);
        if (change === 'new question') f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', feedback('replacement'));
        else if (change === 'owner transfer') {
          const previous = f.options.sessionOwners.get('work-a')!;
          f.options.sessionOwners.claim(
            'work-a',
            { deviceId: 'b', instanceId: 'tab-b', connectionId: 'connection-b' },
            {},
            vi.fn(),
            previous.generation,
          );
        } else if (change === 'stopped') coordinator.update('work-a', { ...registration, revision: 2, active: false });
        else
          f.manager.attach('work-a', {
            handle: f.agents.get('work-a')!.handle.bind(f.agents.get('work-a')!),
            onResult: undefined,
          });
        await vi.advanceTimersByTimeAsync(250);
        expect(pendingSignal?.aborted).toBe(true);
      } finally {
        await f.manager.close();
        vi.useRealTimers();
      }
    },
  );

  /** Holds the bound session's first agent request, so a test can act while activation is opening. */
  function gateOpening(f: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
    const agent = f.agents.get(sessionId)!;
    const handle = agent.handle.bind(agent);
    const opening = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(agent, 'handle').mockImplementationOnce(async (input) => {
      opening();
      await gate;
      return handle(input);
    });
    return { opening, release: () => release() };
  }

  it.each(['stop', 'fence'])('rejects activation when %s happens while the session opens', async (action) => {
    const f = await fixture();
    const { opening, release } = gateOpening(f, 'work-a');
    try {
      await f.manager.fetchMedia(connect('a'), f.context);
      const pending = f.manager.fetchVoice(
        request('a', '/live/control', {
          action: 'activate',
          sessionId: 'work-a',
          browser: { clientId: 'tab-a', connectionId: 'connection-a' },
        }),
      );
      await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
      if (action === 'stop') await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      else {
        const owner = f.options.sessionOwners.get('work-a')!;
        f.options.sessionOwners.claim(
          'work-a',
          {
            deviceId: 'b',
            instanceId: 'tab-b',
            connectionId: 'connection-b',
          },
          {},
          vi.fn(),
          owner.generation,
        );
      }
      release();
      expect((await pending).status).toBe(409);
      expect(await (await f.manager.fetchVoice(request('a', '/live/status'))).json()).toMatchObject({
        state: 'disabled',
      });
      expect(await (await f.manager.fetchVoice(request('a', '/live/status'))).json()).not.toHaveProperty(
        'selectedSessionId',
      );
      expect(f.options.sessionOwners.get('work-a')?.deviceId).toBe(action === 'stop' ? undefined : 'b');
      expect(f.createCall).not.toHaveBeenCalled();
    } finally {
      release();
      await f.manager.close();
    }
  });

  it('does not evict a pending activation after its media lease expires', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const { opening, release } = gateOpening(f, 'work-a');
    try {
      await f.manager.fetchMedia(connect('a'), f.context);
      const pending = f.manager.fetchVoice(
        request('a', '/live/control', {
          action: 'activate',
          sessionId: 'work-a',
          browser: { clientId: 'tab-a', connectionId: 'connection-a' },
        }),
      );
      await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(180_000);
      const channels = (f.manager as unknown as { channels: Map<string, unknown> }).channels;
      expect(channels.has('a')).toBe(true);
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      release();
      expect((await pending).status).toBe(409);
    } finally {
      release();
      vi.useRealTimers();
      await f.manager.close();
    }
  });

  it('disposes idle channels and subscriptions without touching an active device', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      await activate(f, 'a', 'work-a');
      await activate(f, 'b', 'work-b');
      await connected(f, 'b');
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      const channels = (f.manager as unknown as { channels: Map<string, { broker: VoiceMediaBroker }> }).channels;
      const broker = channels.get('a')!.broker;
      const closed = vi.spyOn(broker, 'close');
      const listenersBefore = f.listenerCount();
      const subscriptions = (
        channels.get('a') as unknown as {
          companion: { attentionSubscriptions: Map<string, unknown> };
        }
      ).companion.attentionSubscriptions.size;
      // Stop heartbeats on A, but keep B's provider active.
      for (let elapsed = 0; elapsed < 180_000; elapsed += 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(
          (
            await f.manager.fetchMedia(
              request('b', '/client/heartbeat', {
                clientId: 'tab-b',
                connectionId: 'connection-b',
              }),
              f.context,
            )
          ).status,
        ).toBe(200);
      }
      expect(channels.has('a')).toBe(false);
      expect(channels.has('b')).toBe(true);
      expect(closed).toHaveBeenCalledOnce();
      expect(f.listenerCount()).toBe(listenersBefore - subscriptions * 2);
      vi.useRealTimers();
      // A disposed device binds to the requested session again; nothing is revived or created.
      expect((await activate(f, 'a', 'work-a')).activeSessionId).toBe('work-a');
    } finally {
      vi.useRealTimers();
      await f.manager.close();
    }
  });
  it('shares work-session CAS with direct media and refuses stale takeover before any provider effects', async () => {
    const f = await fixture();
    const broker = new VoiceMediaBroker({
      directEvents: testDirectEvents,
      sessionId: 'work-a',
      sessionOwners: f.options.sessionOwners,
    });
    try {
      expect((await broker.fetch(connect('a'))).status).toBe(200);
      const generation = broker.owner!.generation;
      expect((await f.manager.fetchMedia(connect('b'), f.context)).status).toBe(200);
      const activateB = (takeoverGeneration?: number) =>
        f.manager.fetchVoice(
          request('b', '/live/control', {
            action: 'activate',
            sessionId: 'work-a',
            browser: { clientId: 'tab-b', connectionId: 'connection-b' },
            ...(takeoverGeneration === undefined ? {} : { takeoverGeneration }),
          }),
        );
      expect((await activateB()).status).toBe(409);
      expect((await activateB(generation - 1)).status).toBe(409);
      expect(broker.clientMetadata?.deviceId).toBe('a');
      expect(f.createCall).not.toHaveBeenCalled();
      expect((await activateB(generation)).status).toBe(200);
      expect(broker.clientMetadata).toBeUndefined();
      await connected(f, 'b');
      expect((await broker.fetch(connect('a'))).status).toBe(409);
      expect((await broker.fetch(connect('c', { takeoverGeneration: broker.owner!.generation }))).status).toBe(200);
      expect(f.options.sessionOwners.get('work-a')?.deviceId).toBe('c');
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        state: 'disabled',
      });
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).not.toHaveProperty(
        'selectedSessionId',
      );
      expect(f.createCall).toHaveBeenCalledOnce();
    } finally {
      broker.close();
      await f.manager.close();
    }
  });

  it('keeps a fenced same-device instance in standby instead of reclaiming from Global Live on retry', async () => {
    const f = await fixture();
    const broker = new VoiceMediaBroker({
      directEvents: testDirectEvents,
      sessionId: 'work-a',
      sessionOwners: f.options.sessionOwners,
    });
    try {
      expect((await broker.fetch(connect('a'))).status).toBe(200);
      const continuingGlobal = {},
        fenceGlobal = vi.fn();
      f.options.sessionOwners.claim(
        'work-a',
        { deviceId: 'a', instanceId: 'new-tab', connectionId: 'global-new' },
        continuingGlobal,
        fenceGlobal,
      );
      expect(broker.clientMetadata).toBeUndefined();
      expect((await broker.fetch(connect('a'))).status).toBe(409);
      expect(f.options.sessionOwners.get('work-a')?.instanceId).toBe('new-tab');
      expect((await broker.fetch(connect('a', { claimForActivation: true }))).status).toBe(200);
      expect(fenceGlobal).toHaveBeenCalledOnce();
      expect(f.options.sessionOwners.get('work-a')?.instanceId).toBe('tab-a');
    } finally {
      broker.close();
      await f.manager.close();
    }
  });

  it('isolates active providers when two devices bind different work sessions', async () => {
    const f = await fixture();
    try {
      const a = await activate(f, 'a', 'work-a');
      const b = await activate(f, 'b', 'work-b');
      expect([a.activeSessionId, b.activeSessionId]).toEqual(['work-a', 'work-b']);
      const [activationA, activationB] = await Promise.all([connected(f, 'a'), connected(f, 'b')]);
      expect(activationA).not.toBe(activationB);
      expect(f.createCall).toHaveBeenCalledTimes(2);
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        state: 'active',
        activeSessionId: 'work-b',
        media: { realtime: true },
      });
    } finally {
      await f.manager.close();
    }
  });

  it('keeps approvals, results and receipt activations isolated through one channel teardown', async () => {
    const f = await fixture();
    type Internals = {
      route: LiveAgentRoute;
      live: LiveVoiceController;
      admit(id: string, text: string, said: string[]): Promise<string>;
    };
    try {
      const a = await activate(f, 'a', 'work-a');
      const b = await activate(f, 'b', 'work-b');
      const [activationA, activationB] = await Promise.all([connected(f, 'a'), connected(f, 'b')]);
      const channels = (f.manager as unknown as { channels: Map<string, { companion: Internals }> }).channels;
      const ca = channels.get('a')!.companion,
        cb = channels.get('b')!.companion;
      const publishedA = vi.spyOn(ca.live, 'publishAgentResult');
      const publishedB = vi.spyOn(cb.live, 'publishAgentResult');
      const announceA = vi.spyOn(ca.live, 'announce');
      const announceB = vi.spyOn(cb.live, 'announce');
      const approval = {
        id: 'approval-a',
        toolCallId: 'tool-a',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow command?',
        summary: 'Run tests',
        revision: 1,
      };
      f.emit(PO_APPROVAL_VOICE_EVENT, 'work-a', approval);
      expect(announceA).toHaveBeenCalledWith('approval:work-a', expect.stringContaining('approval in the app'));
      expect(announceB).not.toHaveBeenCalledWith('approval:work-a', expect.any(String));
      const question = {
        name: 'Worker',
        phase: 'idle',
        awaitingInput: true,
        dialog: { id: 'question', title: 'Which color?', purpose: 'feedback' },
      };
      // A question in the bound session is read as its feedback; other devices never hear it.
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-a', question);
      f.emit(PO_SESSION_ATTENTION_EVENT, 'work-b', question);
      expect(announceB).not.toHaveBeenCalledWith('attention:work-a', expect.any(String));
      expect(announceA).not.toHaveBeenCalledWith('attention:work-b', expect.any(String));
      expect(await ca.admit('same-request', 'hello a', ['hello a'])).toBe('submitted');
      expect(await cb.admit('same-request', 'hello b', ['hello b'])).toBe('submitted');
      const settle = (sessionId: string) => {
        const agent = f.agents.get(sessionId)!;
        agent.onRunStart({ runId: 'same-run' });
        agent.onTurnEnd({
          runId: 'same-run',
          turnId: 'same-turn',
          message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: sessionId }] },
        });
        agent.onSettled({ runId: 'same-run' });
      };
      settle(a.activeSessionId);
      await vi.waitFor(() => expect(publishedA).toHaveBeenCalledOnce());
      expect(publishedB).not.toHaveBeenCalled();
      settle(b.activeSessionId);
      await vi.waitFor(() => expect(publishedB).toHaveBeenCalledOnce());
      const reservations = f.receipts.reserve.mock.calls as unknown as [{ activationId: string; namespace: string }][];
      expect(new Set(reservations.map(([input]) => input.activationId))).toEqual(new Set([activationA, activationB]));
      expect(reservations.filter(([input]) => input.namespace === 'voice.publication')).toHaveLength(2);
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        state: 'active',
        media: { realtime: true },
      });
    } finally {
      await f.manager.close();
    }
  });

  it('reads an approval that was pending before its session was selected, once, and never a resolved one', async () => {
    const f = await fixture();
    try {
      await activate(f, 'a', 'work-a');
      await connected(f, 'a');
      const channels = (f.manager as unknown as { channels: Map<string, { companion: { live: LiveVoiceController } }> })
        .channels;
      const announce = vi.spyOn(channels.get('a')!.companion.live, 'announce');
      const transfer = (sessionId: string) => transferred(f, 'a', sessionId);
      const read = () => announce.mock.calls.filter(([key, text]) => key === 'approval:work-b' && text);
      f.emit(PO_APPROVAL_VOICE_EVENT, 'work-b', {
        id: 'approval-b',
        toolCallId: 'tool-b',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow command?',
        summary: 'Run tests',
        revision: 1,
      });
      expect(read()).toHaveLength(0);
      expect((await transfer('work-b')).status).toBe(200);
      expect(read()).toHaveLength(1);
      expect(read()[0]![1]).toContain('approval in the app');
      await transfer('work-a');
      await transfer('work-b');
      expect(read()).toHaveLength(1);
      // New evidence on the same approval triggers a fresh app notice.
      f.emit(PO_APPROVAL_VOICE_EVENT, 'work-b', {
        id: 'approval-b',
        toolCallId: 'tool-b',
        operation: { kind: 'tool', name: 'shell' },
        requirement: 'ask',
        title: 'Allow command?',
        summary: 'Run tests',
        revision: 2,
      });
      expect(read()).toHaveLength(2);
      f.emit(PO_APPROVAL_VOICE_EVENT, 'work-b', undefined);
      await transfer('work-a');
      await transfer('work-b');
      expect(read()).toHaveLength(2);
    } finally {
      await f.manager.close();
    }
  });
  it('shares work reservations with direct media and CAS takeover fences only the affected selection', async () => {
    const f = await fixture();
    const directFence = vi.fn();
    const held = f.options.sessionOwners.claim(
      'work-a',
      { deviceId: 'direct', instanceId: 'direct-tab', connectionId: 'direct-connection' },
      {},
      directFence,
    );
    try {
      await f.manager.fetchMedia(connect('a'), f.context);
      const control = {
        action: 'activate',
        sessionId: 'work-a',
        browser: { clientId: 'tab-a', connectionId: 'connection-a' },
      };
      const refused = await f.manager.fetchVoice(request('a', '/live/control', control));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'VOICE_OWNERSHIP_CONFLICT',
        owner: { deviceId: 'direct', generation: held.owner.generation, deviceName: 'another device' },
      });
      expect(
        (
          await f.manager.fetchVoice(
            request('a', '/live/control', { ...control, takeoverGeneration: held.owner.generation }),
          )
        ).status,
      ).toBe(200);
      expect(directFence).toHaveBeenCalledOnce();
      await activate(f, 'b', 'work-b');
      await Promise.all([connected(f, 'a'), connected(f, 'b')]);
      const aOwner = f.options.sessionOwners.get('work-a')!;
      expect(
        (
          await f.manager.fetchVoice(
            request('b', '/live/control', {
              action: 'transfer',
              sessionId: 'work-a',
              takeoverGeneration: aOwner.generation - 1,
            }),
          )
        ).status,
      ).toBe(409);
      expect((await transferred(f, 'b', 'work-a', aOwner.generation)).status).toBe(200);
      // B took work-a, so A's Live, bound to work-a, ends instead of talking to a session it lost.
      expect(await (await f.manager.fetchVoice(request('a', '/live/status'))).json()).toMatchObject({
        state: 'disabled',
      });
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        state: 'active',
        activeSessionId: 'work-a',
        selectedSessionId: 'work-a',
      });
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      expect(f.options.sessionOwners.get('work-a')?.deviceId).toBe('b');
    } finally {
      await f.manager.close();
    }
  });

  it('does not allocate channels for status polls, invalid declarations or unavailable registry', async () => {
    const f = await fixture();
    try {
      expect(await (await f.manager.fetchVoice(request('a', '/live/status'))).json()).toMatchObject({
        state: 'disabled',
      });
      expect(
        (await f.manager.fetchVoice(request('a', '/live/control', { action: 'activate', sessionId: 'work-a' }))).status,
      ).toBe(409);
      expect((await f.manager.fetchMedia(connect('a', { version: 6 }), f.context)).status).toBe(400);
      expect((await f.manager.fetchMedia(connect('a', { clientId: 'wrong' }), f.context)).status).toBe(400);
      expect((await f.manager.fetchMedia(connect('a'), {} as PoApiContext)).status).toBe(503);
      expect(f.createCall).not.toHaveBeenCalled();
      expect((await f.manager.fetchMedia(request('a', '/client/events'), f.context)).status).toBe(409);
    } finally {
      await f.manager.close();
    }
  });

  it('binds concurrent devices to their own work sessions and reserves them across devices', async () => {
    const f = await fixture();
    try {
      const [a, b] = await Promise.all([activate(f, 'a', 'work-a'), activate(f, 'b', 'work-b')]);
      expect([a.activeSessionId, b.activeSessionId]).toEqual(['work-a', 'work-b']);
      expect(
        (await f.manager.fetchVoice(request('b', '/live/control', { action: 'transfer', sessionId: 'work-a' }))).status,
      ).toBe(409);
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'mute' }));
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        muted: false,
        activeSessionId: b.activeSessionId,
      });
      await f.manager.fetchVoice(request('a', '/live/control', { action: 'end' }));
      expect(await (await f.manager.fetchVoice(request('b', '/live/status'))).json()).toMatchObject({
        activeSessionId: b.activeSessionId,
      });
      expect(f.createCall).not.toHaveBeenCalled();
    } finally {
      await f.manager.close();
    }
  });
});
