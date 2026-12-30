import {
  poHubMediaScopeKey,
  type PoDirectEventBus,
  type PoHubChannelHost,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { HostMediaProvenance, HostMediaReleaseStore } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import {
  SessionVoiceOwnership,
  SessionVoiceOwnershipBridge,
  type SessionVoiceOwnershipController,
} from '../src/services/sessionVoiceOwnership';
import {
  createVoiceMediaWakeChannel,
  createVoiceOwnershipChannel,
  createVoiceReceiptChannel,
} from '../src/services/voiceMediaHubChannel';
import { VoiceOwnershipCoordinator } from '../src/services/voiceOwnershipCoordinator';
import { createVoicePeerRelayState } from '../src/services/voicePeerRelay';
import {
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
  VOICE_MEDIA_WAKE_TYPE,
  type VoiceMediaWake,
} from '../src/types/clientMedia';
import {
  VOICE_OWNERSHIP_FRAME_TYPE,
  VOICE_OWNERSHIP_LEASE_MS,
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  VOICE_OWNERSHIP_ROUTES,
  parseBrowserVoiceOwnershipPayload,
  type VoiceOwnershipSessionSnapshot,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipActivationRequest,
  type VoiceOwnershipCommand,
  type VoiceOwnershipHandoffRequest,
  type VoiceOwnershipTarget,
} from '../src/types/voiceOwnership';
import { testClientMetadataHeaders } from './support';

const testPath = createNodePlatform().path;

// The host store is deliberately not a public package export.
const { createHostMediaReleaseStore }: { createHostMediaReleaseStore(): HostMediaReleaseStore } = await import(
  new URL('../../../core/po-core/src/services/hostMediaRelease/index.ts', import.meta.url).href
);

interface SessionState {
  deviceId?: string;
  principal?: string;
  host?: string;
  leaseId: string;
  label: string;
  active: boolean;
  eligible?: boolean;
  activation?: VoiceOwnershipActivationRequest;
  handoff?: VoiceOwnershipHandoffRequest;
  pendingTransfer?: VoiceOwnershipSessionSnapshot['pendingTransfer'];
  catalog: VoiceOwnershipTarget[];
  catalogRevision?: string;
}

const member = JSON.stringify(['member', 'issuer', 'member-a', null, 1]);
function media(deviceId: string, principal = member, host = 'host-a') {
  const id = [deviceId, principal, host].join('-');
  return {
    logicalDeviceId: deviceId,
    instanceId: 'instance',
    verifiedPrincipal: principal,
    originHostId: host,
    hubConnectionId: id,
    mediaConnectionId: 'media-' + id,
    registrationId: 'reg-' + id,
    registrationGeneration: 1,
  };
}
function deviceConnection(deviceId: string, principal = member, host = 'host-a') {
  const mediaRegistration = media(deviceId, principal, host);
  return {
    connectionId: mediaRegistration.hubConnectionId,
    mediaRegistration,
    canInteract: () => true,
    client: { version: 1 as const, deviceId, clientKind: 'web' as const, deviceName: deviceId, nameUpdatedAt: 0 },
  };
}

function scope(sessionId: string): PoHubSessionScope {
  return { sessionId, cwd: `/workspace/${sessionId}` };
}

function createDirectEvents() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const latest = new Map<string, unknown>();
  const key = (frameType: string, sessionId: string): string => `${frameType}:${sessionId}`;
  const events: PoDirectEventBus & { emit(frameType: string, sessionId: string, payload: unknown): void } = {
    publish(frameType, sessionId, payload) {
      latest.set(key(frameType, sessionId), payload);
      for (const listener of listeners.get(key(frameType, sessionId)) ?? []) listener(payload);
    },
    subscribe(frameType, sessionId, listener, options) {
      const eventKey = key(frameType, sessionId);
      const current = listeners.get(eventKey) ?? new Set<(payload: unknown) => void>();
      current.add(listener);
      listeners.set(eventKey, current);
      if (options?.replayLatest && latest.has(eventKey)) listener(latest.get(eventKey));
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(eventKey);
      };
    },
    close() {
      listeners.clear();
      latest.clear();
    },
    emit(frameType, sessionId, payload) {
      this.publish(frameType, sessionId, payload);
    },
  };
  return events;
}

function ownershipHarness(initial: Record<string, Omit<SessionState, 'catalog'>>) {
  const states = new Map<string, SessionState>(
    Object.entries(initial).map(([sessionId, state]) => [sessionId, { ...state, catalog: [] }]),
  );
  const actions: string[] = [];
  const published: Array<{ sessionId: string; payload: unknown; connectionId: string }> = [];
  const notices: string[] = [];
  const directEvents = createDirectEvents();
  const host: PoHubChannelHost = {
    sessions: () => [...states.keys()].map(scope),
    directEvents,
    publish: () => {
      throw new Error('Device-wide publish is forbidden');
    },
    mediaConnection: (r) => deviceConnection(r.logicalDeviceId, r.verifiedPrincipal, r.originHostId),
    publishToConnection: (connectionId, sessionId, payload) => {
      published.push({ connectionId, sessionId, payload });
      return true;
    },
    onNotice: (message) => notices.push(message),
    async requestSessionApi(session, request) {
      const state = states.get(session.sessionId);
      if (state === undefined) return new Response(null, { status: 404 });
      if (request.path !== VOICE_OWNERSHIP_ROUTES.command || typeof request.body !== 'string')
        return new Response(null, { status: 404 });
      const command = JSON.parse(request.body) as VoiceOwnershipCommand;
      actions.push(`${session.sessionId}:${command.action}`);
      if (command.action === 'catalog') {
        state.catalog = command.targets ?? [];
        state.catalogRevision = command.catalogRevision;
      } else if (command.action === 'activate') state.active = true;
      else if (command.action === 'deactivate' || command.action === 'fence') state.active = false;
      return Response.json({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: command.commandId,
        action: command.action,
        ok: true,
        active: state.active,
      });
    },
  };
  const emit = (sessionId: string): void => {
    const state = states.get(sessionId);
    if (state === undefined) return;
    directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, sessionId, {
      mediaRegistration: media(state.deviceId ?? 'device-a', state.principal, state.host),
      registration: {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        deviceId: state.deviceId ?? 'device-a',
        leaseId: state.leaseId,
        revision: 1,
        label: state.label,
        eligible: state.eligible ?? true,
        active: state.active,
      },
      targets: state.catalog,
      ...(state.catalogRevision === undefined ? {} : { catalogRevision: state.catalogRevision }),
      ...(state.activation === undefined ? {} : { activation: state.activation }),
      ...(state.pendingTransfer && { pendingTransfer: state.pendingTransfer }),
      ...(state.handoff === undefined ? {} : { handoff: state.handoff }),
    });
  };
  return { states, actions, published, notices, host, emit, directEvents };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('voice media hub channels', () => {
  it.each(['scope', 'lease', 'device'] as const)('ignores late delivery failure after replacing %s', async (kind) => {
    const h = ownershipHarness({ a: { label: 'A', leaseId: 'lease-a', active: false } });
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(h.host.requestSessionApi).mockReturnValueOnce(held);
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi: request });
    try {
      source.sessionAdded?.(scope('a'));
      h.emit('a');
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
      if (kind === 'scope') source.sessionAdded?.(scope('a'));
      if (kind === 'lease') h.states.get('a')!.leaseId = 'new';
      if (kind === 'device') h.states.get('a')!.deviceId = 'device-b';
      h.emit('a');
      release(new Response(null, { status: 503 }));
      await vi.waitFor(() => expect(h.actions).toEqual(['a:catalog']));
      expect(h.notices).toEqual([]);
    } finally {
      source.close();
    }
  });

  it('discovers cold peer references periodically, never lending destination-local registrations to paired commands', async () => {
    vi.useFakeTimers();
    const h = ownershipHarness({ a: { label: 'Local', leaseId: 'local', active: false } });
    const relay = createVoicePeerRelayState(testPath);
    const discoverRound = vi.fn(async () => ({
      targets: [],
      skipped: new Set<string>(),
      coldTargets: ['peer/host/target'],
    }));
    relay.ownershipClient = { discover: vi.fn(), command: vi.fn(), discoverRound };
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, undefined, undefined, relay).start(
      h.host,
    );
    try {
      source.sessionAdded?.(scope('a'));
      h.emit('a');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.states.get('a')!.catalog[0]?.sessionId).toBe('peer/host/target');
      expect(relay.ownershipEndpoint?.registration?.('a', media('device-a'))).toBeUndefined();
      await expect(
        relay.ownershipEndpoint!.command(
          'a',
          { version: 5, action: 'activate', commandId: 'attempt' },
          member,
          media('device-a'),
        ),
      ).rejects.toThrow('unavailable');
      for (let n = 0; n < 59; n++) {
        h.emit('a');
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(discoverRound).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(250);
      expect(discoverRound).toHaveBeenCalledTimes(2);
    } finally {
      source.close();
      vi.useRealTimers();
    }
  });

  it('ages skipped peer leases without renewing and removes explicit empty results immediately', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const h = ownershipHarness({ a: { label: 'A', leaseId: 'lease-a', active: true } });
    const relay = createVoicePeerRelayState(testPath);
    const id = 'peer/host/target';
    const remote = {
      sessionId: id,
      verifiedPrincipal: member,
      registration: {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        leaseId: 'remote',
        label: 'Remote',
        eligible: true,
        active: false,
        revision: 1,
      },
    } as const;
    let mode = 'found';
    relay.ownershipClient = {
      command: vi.fn(),
      discover: vi.fn(),
      discoverRound: async () => ({
        targets: mode === 'found' ? [remote] : [],
        skipped: new Set(mode === 'skipped' ? [id] : []),
      }),
    };
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, undefined, undefined, relay).start(
      h.host,
    );
    const refresh = async (time: number, result: string, count: number) => {
      mode = result;
      now = time;
      source.sessionAdded?.(scope('edge'));
      h.emit('a');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.states.get('a')!.catalog.filter((row) => row.sessionId === id)).toHaveLength(count);
      expect(h.notices).toEqual([]);
    };
    try {
      source.sessionAdded?.(scope('a'));
      await refresh(0, 'found', 1);
      await refresh(10000, 'skipped', 1);
      await refresh(15001, 'skipped', 0);
      await refresh(25002, 'found', 1);
      await refresh(35003, 'empty', 0);
    } finally {
      source.close();
    }
  });
  it('builds no catalogs for an unchanged refresh after delivery', async () => {
    const h = ownershipHarness(
      Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          String(i),
          { leaseId: 'lease-' + i, label: 'Session ' + i, active: false },
        ]),
      ),
    );
    const changed = vi.fn();
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, changed).start(h.host);
    try {
      for (const id of h.states.keys()) {
        source.sessionAdded?.(scope(id));
        h.emit(id);
      }
      await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 4000 });
      expect(h.actions).toHaveLength(200);
      const catalog = vi.spyOn(VoiceOwnershipCoordinator.prototype, 'catalog');
      const stringify = vi.spyOn(JSON, 'stringify');
      // Session snapshots carry at most 32 targets, not the entire outbound catalog.
      h.states.get('0')!.catalog = [];
      h.emit('0');
      await new Promise((resolve) => setTimeout(resolve, 0));
      const signatures = stringify.mock.calls.filter(([value]) => Array.isArray(value) && value.length === 199).length;
      stringify.mockRestore();
      expect({ builds: catalog.mock.calls.length, signatures }).toEqual({ builds: 0, signatures: 0 });
      expect(h.actions).toHaveLength(200);
    } finally {
      source.close?.();
    }
  });
  it('isolates device selection, handoffs, catalogs and filtered publications', async () => {
    const h = ownershipHarness({
      a: { deviceId: 'device-a', leaseId: 'lease-a', label: 'A', active: true },
      b: { deviceId: 'device-b', leaseId: 'lease-b', label: 'B', active: true },
      target: { deviceId: 'device-a', leaseId: 'lease-target', label: 'Target', active: false },
    });
    const owners = new Map<string, VoiceOwnershipCoordinator>();
    const closed = vi.fn();
    const changed = vi.fn();
    const live = vi.fn(() => null);
    const source = createVoiceOwnershipChannel(
      testPath,
      (owner, _key, registration) => owners.set(registration.logicalDeviceId, owner),
      closed,
      changed,
      live,
    ).start(h.host);
    expect(source.payloadFor(scope('a'))).toBeUndefined();
    expect(source.payloadFor(scope('a'), deviceConnection('bad device'))).toBeUndefined();
    expect(owners.size).toBe(0);
    for (const sessionId of h.states.keys()) source.sessionAdded?.(scope(sessionId));
    for (const sessionId of h.states.keys()) h.emit(sessionId);
    await vi.waitFor(() => expect(h.states.get('a')?.catalog).toHaveLength(1));
    await vi.waitFor(() =>
      expect(changed).toHaveBeenCalledWith(
        owners.get('device-b'),
        poHubMediaScopeKey(media('device-b')),
        media('device-b'),
      ),
    );
    expect(owners.size).toBe(2);
    const a = owners.get('device-a')!;
    const b = owners.get('device-b')!;
    expect(b.catalog('b')).toMatchObject([{ label: 'Target' }]);
    expect(a.registration('b')).toBeUndefined();
    expect(b.registration('a')).toBeUndefined();
    h.published.length = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = h.host.requestSessionApi.bind(h.host);
    h.host.requestSessionApi = async (session, req) => {
      const response = await request(session, req);
      if (JSON.parse(req.body as string).action === 'prepare') await held;
      return response;
    };
    const pending = {
      request: {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        requestId: 'move',
        deadlineMs: Date.now() + 5000,
        handle: a.catalog('a')[0]!.handle,
        catalogRevision: a.catalogRevision(),
      },
      phase: 'waiting',
      heldCount: 1,
    } as const;
    h.states.get('a')!.pendingTransfer = pending;
    h.emit('a');
    await vi.waitFor(() =>
      expect(a.payload().transfer).toMatchObject({
        transferId: 'move',
        phase: 'waiting',
        heldCount: 1,
        terminalOutcome: null,
      }),
    );
    expect(h.actions).not.toContain('a:deactivate');
    delete h.states.get('a')!.pendingTransfer;
    const transfer = a.handoff('a', pending.request.handle, pending.request.catalogRevision, 'move', pending.request);
    await vi.waitFor(() => expect(a.payload().handoff?.phase).toBe('preparing'));
    expect(b.payload()).toMatchObject({ deviceId: 'device-b', activeSessionId: 'b' });
    expect(b.payload().handoff).toBeUndefined();
    b.cancelHandoff();
    await expect(b.activate('b')).resolves.toBe(true);
    expect(live).toHaveBeenCalledWith(poHubMediaScopeKey(media('device-b')), media('device-b'));
    release();
    await expect(transfer).resolves.toBe(true);
    expect(a.payload().activeSessionId).toBe('target');
    expect(b.payload().activeSessionId).toBe('b');
    expect(h.actions).not.toContain('b:deactivate');
    const committed = h.published
      .map((entry) => parseBrowserVoiceOwnershipPayload(entry.payload))
      .find((payload) => payload?.transfer?.phase === 'committed');
    expect(committed?.transfer).toEqual({
      transferId: 'move',
      sourceSessionId: 'a',
      targetSessionId: 'target',
      targetDeviceId: 'device-a',
      mode: 'dailyWork',
      phase: 'committed',
      heldCount: 0,
      deadlineMs: pending.request.deadlineMs,
      terminalOutcome: 'committed',
    });
    expect(
      parseBrowserVoiceOwnershipPayload({ ...committed, transfer: { ...committed!.transfer, terminalOutcome: null } }),
    ).toBeUndefined();
    const liveEnvelope = {
      ...committed!.transfer!,
      mode: 'live',
      transferId: 'live',
      phase: 'held',
      heldCount: 16,
      heldBytes: 65536,
      terminalOutcome: null,
    } as const;
    a.publishLiveTransfer(liveEnvelope);
    expect(parseBrowserVoiceOwnershipPayload(h.published.at(-1)!.payload)).toMatchObject({
      activeSessionId: 'a',
      transfer: liveEnvelope,
    });
    expect(
      parseBrowserVoiceOwnershipPayload({ ...committed, transfer: { ...liveEnvelope, heldCount: 17 } }),
    ).toBeUndefined();
    for (const heldBytes of [-1, 1.5, 65537, '1']) {
      expect(
        parseBrowserVoiceOwnershipPayload({ ...committed, transfer: { ...liveEnvelope, heldBytes } }),
      ).toBeUndefined();
    }
    a.publishLiveTransfer({
      ...liveEnvelope,
      phase: 'committed',
      heldCount: 0,
      heldBytes: 0,
      terminalOutcome: 'committed',
    });
    expect(h.published.at(-1)!.payload).toMatchObject({
      activeSessionId: 'target',
      transfer: { mode: 'live', phase: 'committed' },
    });
    for (const entry of h.published) {
      const payload = entry.payload as BrowserVoiceOwnershipPayload;
      expect(entry.connectionId).toBe(media(payload.deviceId).hubConnectionId);
      if (payload.deviceId === 'device-b') expect(payload.activeSessionId).toBe('b');
    }
    expect(source.payloadFor(scope('a'), deviceConnection('device-b'))).toMatchObject({
      deviceId: 'device-b',
      activeSessionId: 'b',
    });
    source.close();
    expect(closed.mock.calls).toEqual(['device-a', 'device-b'].map((id) => [poHubMediaScopeKey(media(id)), media(id)]));
  });

  it('does not serialize another device behind a pending activation', async () => {
    const activation: VoiceOwnershipActivationRequest = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      requestId: 'same-request',
    };
    const h = ownershipHarness({
      a: { deviceId: 'device-a', leaseId: 'a', label: 'A', active: false, activation },
      b: { deviceId: 'device-b', leaseId: 'b', label: 'B', active: false, activation },
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = h.host.requestSessionApi.bind(h.host);
    h.host.requestSessionApi = async (session, req) => {
      const response = await request(session, req);
      if (session.sessionId === 'a' && JSON.parse(req.body as string).action === 'activate') await held;
      return response;
    };
    const owners = new Map<string, VoiceOwnershipCoordinator>();
    const source = createVoiceOwnershipChannel(testPath, (owner, _key, registration) =>
      owners.set(registration.logicalDeviceId, owner),
    ).start(h.host);
    for (const sessionId of h.states.keys()) source.sessionAdded?.(scope(sessionId));
    h.emit('a');
    await vi.waitFor(() => expect(h.actions).toContain('a:activate'));
    h.emit('b');
    await vi.waitFor(() => expect(h.actions).toContain('b:activate'));
    expect(owners.get('device-a')!.payload().activeSessionId).toBe('a');
    expect(owners.get('device-b')!.payload().activeSessionId).toBe('b');
    expect(h.actions).not.toContain('a:deactivate');
    expect(h.actions).not.toContain('b:deactivate');
    await vi.waitFor(() => expect(h.actions).toContain('b:catalog'));
    release();
    source.close();
  });

  it('shares only idle ownerless targets until broker ownership moves devices', async () => {
    const h = ownershipHarness({ a: { leaseId: 'a', label: 'A', active: true } });
    const owners = new Map<string, VoiceOwnershipCoordinator>();
    const source = createVoiceOwnershipChannel(testPath, (owner, _key, registration) =>
      owners.set(registration.logicalDeviceId, owner),
    ).start(h.host);
    source.sessionAdded?.(scope('a'));
    h.emit('a');
    source.payloadFor(scope('a'), deviceConnection('device-b'));
    const emit = (active: boolean, deviceId?: string) =>
      h.directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, 'idle', {
        mediaRegistration: media(deviceId ?? 'device-a'),
        registration: {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          leaseId: 'idle',
          revision: 1,
          label: 'Idle',
          eligible: true,
          active,
          ...(deviceId ? { deviceId } : {}),
        },
        targets: [],
      });
    source.sessionAdded?.(scope('idle'));
    emit(false);
    expect(
      owners
        .get('device-a')!
        .catalog('a')
        .map((target) => target.label),
    ).toEqual(['Idle']);
    expect(
      owners
        .get('device-b')!
        .catalog('b')
        .map((target) => target.label),
    ).toEqual(['Idle']);
    emit(true);
    expect(owners.get('device-a')!.registration('idle')).toBeUndefined();
    expect(owners.get('device-b')!.registration('idle')).toBeUndefined();
    emit(false, 'device-a');
    expect(owners.get('device-a')!.registration('idle')).toBeDefined();
    expect(owners.get('device-b')!.registration('idle')).toBeDefined();
    emit(true, 'device-b');
    expect(owners.get('device-a')!.registration('idle')).toBeUndefined();
    expect(owners.get('device-b')!.payload().activeSessionId).toBe('idle');
    source.close();
  });

  it('resolves only the current catalog per host, including a session-inactive source', async () => {
    const left = ownershipHarness({
      source: { leaseId: 'left-source', label: 'Source', active: true },
      target: { leaseId: 'left-target', label: 'Target', active: false },
    });
    const right = ownershipHarness({
      source: { leaseId: 'right-source', label: 'Source', active: true },
      target: { leaseId: 'right-target', label: 'Target', active: false },
    });
    let leftCoordinator: VoiceOwnershipCoordinator | undefined;
    let rightCoordinator: VoiceOwnershipCoordinator | undefined;
    const leftSource = createVoiceOwnershipChannel(testPath, (owner) => {
      leftCoordinator = owner;
    }).start(left.host);
    const rightSource = createVoiceOwnershipChannel(testPath, (owner) => {
      rightCoordinator = owner;
    }).start(right.host);
    for (const [source, harness] of [
      [leftSource, left],
      [rightSource, right],
    ] as const) {
      source.sessionAdded?.(scope('source'));
      source.sessionAdded?.(scope('target'));
      harness.emit('source');
      harness.emit('target');
      await vi.waitFor(() => expect(harness.states.get('source')?.catalog).toHaveLength(1));
    }
    const revision = left.states.get('source')!.catalogRevision!;
    expect(leftCoordinator!.resolveLiveTarget('source', 1, revision)).toBe('target');
    expect(leftCoordinator!.resolveLiveTarget('source', 2, revision)).toBeUndefined();
    expect(leftCoordinator!.resolveLiveTarget('source', 257, revision)).toBeUndefined();
    expect(leftCoordinator!.resolveLiveTarget('source', 0, revision)).toBeUndefined();
    expect(leftCoordinator!.resolveLiveTarget('source', 1, 'stale')).toBeUndefined();
    expect(rightCoordinator!.resolveLiveTarget('source', 1, 'stale')).toBeUndefined();
    left.states.get('source')!.active = false;
    left.emit('source');
    expect(leftCoordinator!.resolveLiveTarget('source', 1, revision)).toBeUndefined();
    const changedRevision = leftCoordinator!.catalogRevision();
    expect(leftCoordinator!.resolveLiveTarget('source', 1, changedRevision)).toBe('target');
    leftSource.sessionRemoved?.('source');
    expect(leftCoordinator!.resolveLiveTarget('source', 1, revision)).toBeUndefined();
    expect(rightCoordinator!.resolveLiveTarget('source', 1, right.states.get('source')!.catalogRevision!)).toBe(
      'target',
    );
    leftSource.close();
    rightSource.close();
  });

  it('includes granted paired targets and invalidates their ordinal on grant removal', () => {
    const coordinator = new VoiceOwnershipCoordinator({ send: vi.fn() }, vi.fn(), {
      now: () => Date.now(),
      createId: () => 'id',
    });
    coordinator.update('source', {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      leaseId: 'source',
      revision: 1,
      label: 'Source',
      eligible: true,
      active: false,
    });
    coordinator.update('peer/remote/target', {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      leaseId: 'peer',
      revision: 1,
      label: 'Peer',
      eligible: true,
      active: false,
    });
    const revision = coordinator.catalogRevision();
    expect(coordinator.liveCatalog('source')).toEqual({
      revision,
      targets: [{ sessionId: 'peer/remote/target', order: 1, label: 'Peer' }],
    });
    expect(coordinator.resolveLiveTarget('source', 1, revision)).toBe('peer/remote/target');
    coordinator.remove('peer/remote/target');
    expect(coordinator.resolveLiveTarget('source', 1, revision)).toBeUndefined();
    expect(coordinator.liveCatalog('source').targets).toEqual([]);
  });
  it('targets only the authorized receipt route and rechecks the Live source before replay', () => {
    const { host, directEvents, published } = ownershipHarness({});
    const session = scope('a');
    const owner = deviceConnection('device-a');
    const mediaRegistration = owner.mediaRegistration;
    const sourceRegistration = { ...mediaRegistration, registrationId: 'global' };
    const channel = createVoiceReceiptChannel();
    let live = true;
    const source = channel.start({
      ...host,
      mediaConnection: (route) =>
        route === mediaRegistration || (live && route === sourceRegistration) ? owner : undefined,
    });
    const update = { mediaRegistration, sourceRegistration, revision: 2, kind: 'waiting_for_tool' };
    const emit = (payload: unknown) => directEvents.emit(channel.frameType, 'a', payload);
    emit(update);
    source.sessionAdded?.(session);
    const payload = { revision: 2, kind: 'waiting_for_tool', registrationGeneration: 1 };
    expect(published).toEqual([{ sessionId: 'a', connectionId: owner.connectionId, payload }]);
    expect(source.payloadFor(session, owner)).toEqual(payload);
    expect(source.payloadFor(scope('b'), owner)).toBeUndefined();
    expect(source.payloadFor(session, deviceConnection('device-b'))).toBeUndefined();
    expect(source.payloadFor(session, { ...owner, mediaRegistration: sourceRegistration })).toBeUndefined();
    emit({ ...update, revision: 1, kind: null });
    emit({ ...update, revision: 3, transcript: 'private' });
    emit({ ...update, revision: 3, mediaRegistration: media('device-b') });
    live = false;
    expect(source.payloadFor(session, owner)).toBeUndefined();
    emit({ ...update, revision: 3 });
    expect(published).toHaveLength(1);
    emit({ mediaRegistration, revision: 4, kind: null });
    emit(update);
    expect(source.payloadFor(session, owner)).toMatchObject({ kind: null, revision: 4 });
    source.sessionRemoved?.('a');
    emit({ mediaRegistration, revision: 5, kind: 'queued' });
    expect(published).toHaveLength(2);
    expect(source.payloadFor(session, owner)).toBeUndefined();
    source.close();
  });

  it('delivers media wake events through the direct session bus', () => {
    const directEvents = createDirectEvents();
    const publish = vi.fn();
    const targeted = vi.fn(() => false);
    const channel = createVoiceMediaWakeChannel();
    const source = channel.start({
      sessions: () => [],
      directEvents,
      publish,
      publishToConnection: targeted,
      mediaConnection: (r) => deviceConnection(r.logicalDeviceId),
      requestSessionApi: async () => new Response(null, { status: 404 }),
      onNotice: () => undefined,
    });
    const session = scope('session-a');
    source.sessionAdded?.(session);
    const wake: VoiceMediaWake = { eventEpoch: 'event-a', sequence: 2, deviceId: 'device-a' };
    directEvents.emit(VOICE_MEDIA_WAKE_TYPE, 'session-a', { ...wake, mediaRegistration: media('device-a') });

    expect(channel.frameType).toBe(VOICE_MEDIA_WAKE_TYPE);
    expect(source.payloadFor(session, deviceConnection('device-a'))).toEqual(wake);
    expect(source.payloadFor(session)).toBeUndefined();
    expect(source.payloadFor(session, deviceConnection('device-b'))).toBeUndefined();
    expect(targeted).toHaveBeenCalledWith(media('device-a').hubConnectionId, 'session-a', wake, media('device-a'));
    expect(publish).not.toHaveBeenCalled();
    directEvents.emit(VOICE_MEDIA_WAKE_TYPE, 'session-a', { eventEpoch: 'event-a', sequence: 1 });
    expect(targeted).toHaveBeenCalledTimes(1);
    directEvents.emit(VOICE_MEDIA_WAKE_TYPE, 'session-a', {
      mediaRegistration: media('device-b'),
      eventEpoch: 'event-a',
      sequence: 3,
      deviceId: 'device-b',
    });
    expect(source.payloadFor(session, deviceConnection('device-a'))).toBeUndefined();
    expect(source.payloadFor(session, deviceConnection('device-b'))).toMatchObject({
      sequence: 3,
      deviceId: 'device-b',
    });
    expect(targeted).toHaveBeenLastCalledWith(
      media('device-b').hubConnectionId,
      'session-a',
      { eventEpoch: 'event-a', sequence: 3, deviceId: 'device-b' },
      media('device-b'),
    );
    directEvents.emit(VOICE_MEDIA_WAKE_TYPE, 'session-a', { eventEpoch: 'event-a', sequence: 4 });
    expect(targeted).toHaveBeenCalledTimes(2);
    expect(source.payloadFor(session, deviceConnection('device-b'))).toBeUndefined();
    source.sessionRemoved?.('session-a');
    expect(source.payloadFor(session)).toBeUndefined();
    source.close();
  });

  it('isolates identical device IDs by verified principal and origin host', () => {
    const h = ownershipHarness({
      one: { leaseId: 'one', label: 'One', active: true },
      two: { leaseId: 'two', label: 'Two', active: true, principal: 'other' },
      three: { leaseId: 'three', label: 'Three', active: true, host: 'other' },
    });
    const owners = new Map<string, VoiceOwnershipCoordinator>();
    const source = createVoiceOwnershipChannel(testPath, (owner, key) => owners.set(key, owner)).start(h.host);
    for (const id of h.states.keys()) {
      source.sessionAdded?.(scope(id));
      h.emit(id);
    }
    expect(owners.size).toBe(3);
    for (const [id, state] of h.states) {
      const connection = deviceConnection('device-a', state.principal, state.host);
      expect(source.payloadFor(scope(id), connection)).toMatchObject({ activeSessionId: id });
      const owner = owners.get(poHubMediaScopeKey(connection.mediaRegistration))!;
      expect(owner.liveCatalog(id).devices).toHaveLength(1);
      for (const other of h.states.keys()) if (other !== id) expect(owner.registration(other)).toBeUndefined();
    }
    h.host.mediaConnection = () => undefined;
    expect(source.payloadFor(scope('one'), deviceConnection('device-a'))).toBeUndefined();
    source.close();
  });

  it('constructs separate wake and ownership channels', () => {
    const channels = [createVoiceMediaWakeChannel(), createVoiceOwnershipChannel(testPath)];
    expect(channels.map((channel) => channel.frameType)).toEqual([VOICE_MEDIA_WAKE_TYPE, VOICE_OWNERSHIP_FRAME_TYPE]);
    expect(channels[0]?.lifecycle).toBeUndefined();
    expect(channels[1]?.lifecycle).toBe('hub');
  });

  it.each(['same', 'replacement', 'disconnect'])(
    'holds one activation through browser connect: %s',
    async (scenario) => {
      const h = ownershipHarness({});
      const initial = media('device-a');
      const browser =
        scenario === 'replacement'
          ? { ...initial, registrationId: 'browser', registrationGeneration: 2, mediaConnectionId: 'link' }
          : initial;
      let current = initial;
      h.host.mediaConnection = (r) =>
        r.registrationId === current.registrationId
          ? { ...deviceConnection('device-a'), mediaRegistration: current }
          : undefined;
      const broker = new VoiceMediaBroker({
        directEvents: h.directEvents,
        sessionId: 'a',
        requireRegistration: true,
        hubToken: 'hub',
      });
      const commands: VoiceOwnershipCommand[] = [];
      const recordEvent = vi.fn();
      broker.setTelemetry({ recordEvent });
      const results: number[] = [];
      const send = (command: VoiceOwnershipCommand) =>
        broker.fetch(
          new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
            method: 'POST',
            headers: { authorization: 'Bearer hub' },
            body: JSON.stringify(command),
          }),
        );
      h.host.requestSessionApi = async (_, request) => {
        const command = JSON.parse(String(request.body)) as VoiceOwnershipCommand;
        commands.push(command);
        const response = await send(command);
        if (command.action === 'activate') results.push(response.status);
        return response;
      };
      const source = createVoiceOwnershipChannel(testPath).start(h.host);
      const version = VOICE_OWNERSHIP_PROTOCOL_VERSION;
      const snapshot: VoiceOwnershipSessionSnapshot = {
        registration: { version, leaseId: 'lease', revision: 1, label: 'A', eligible: true, active: false },
        activation: { version, requestId: 'daily-work' },
        targets: [],
      };
      const client = (route: string, body: object) =>
        broker.fetch(
          new Request('http://voice/client/' + route, {
            method: 'POST',
            headers: testClientMetadataHeaders('instance', 'device-a'),
            body: JSON.stringify(body),
          }),
          undefined,
          { resolveMediaRegistration: () => browser },
        );
      try {
        source.sessionAdded?.(scope('a'));
        broker.requestDevice(
          'daily-work',
          {
            version: 1,
            deviceId: 'device-a',
            instanceId: 'instance',
            clientKind: 'web',
            deviceName: 'A',
            nameUpdatedAt: 0,
          },
          initial,
        );
        // An idle heartbeat can arrive while the settings switch commits.
        await broker.syncOwnership({ ...snapshot, activation: undefined });
        await broker.syncOwnership(snapshot);
        let first: VoiceOwnershipCommand | undefined;
        await vi.waitFor(async () => {
          first = await broker.syncOwnership(snapshot);
          expect(first).toMatchObject({ action: 'activate', activationRequestId: 'daily-work' });
        });
        current = browser;
        expect(
          (
            await client('connect', {
              version: VOICE_MEDIA_PROTOCOL_VERSION,
              clientId: 'instance',
              connectionId: 'attempt',
              clientKind: 'browser',
              controlLocation: 'remote',
              capabilities: { capture: true, playback: true, captureActivity: false, autonomousOrchestration: false },
            })
          ).status,
        ).toBe(200);
        const catalog =
          scenario === 'same'
            ? send({ version, commandId: 'refresh', action: 'catalog', targets: [], catalogRevision: 'v1' })
            : undefined;
        expect((await send({ version, commandId: 'competing', action: 'deactivate' })).status).toBe(409);
        expect(recordEvent).toHaveBeenCalledWith('AV-USER-006', {
          owner: 'clientMediaApi',
          stage: 'ownership_rejected',
          incoming_action: 'deactivate',
          pending_action: 'activate',
          rejection_reason: 'command_pending',
        });
        expect(await broker.syncOwnership(snapshot)).toEqual(first);
        if (scenario === 'disconnect') {
          expect(
            (await client('disconnect', { clientId: 'instance', connectionId: browser.mediaConnectionId })).status,
          ).toBe(204);
          await vi.waitFor(() => expect(results).toHaveLength(1));
          expect(results[0]).not.toBe(200);
          expect(await broker.syncOwnership(snapshot)).toBeUndefined();
        } else {
          const next = await broker.syncOwnership({
            ...snapshot,
            acknowledgement: { version, commandId: first!.commandId, action: 'activate', ok: true, active: true },
          });
          if (catalog) {
            expect(next).toMatchObject({ action: 'catalog', commandId: 'refresh' });
            await broker.syncOwnership({
              ...snapshot,
              acknowledgement: { version, commandId: 'refresh', action: 'catalog', ok: true, active: true },
            });
            expect((await catalog).status).toBe(200);
          }
          await vi.waitFor(() => expect(results).toContain(200));
          expect.soft(results).toEqual([200]);
        }
        expect.soft(commands.filter((c) => c.action === 'activate')).toEqual([first]);
        await vi.waitFor(() =>
          expect(source.payloadFor(scope('a'), h.host.mediaConnection?.(browser))).toMatchObject({
            activeSessionId: scenario === 'same' ? 'a' : null,
          }),
        );
      } finally {
        source.close();
        broker.close();
      }
    },
  );

  it('returns a definitive coordinator refusal to the originating runtime', async () => {
    const h = ownershipHarness({
      a: {
        leaseId: 'lease',
        label: 'A',
        eligible: false,
        active: false,
        activation: { version: VOICE_OWNERSHIP_PROTOCOL_VERSION, requestId: 'request' },
      },
    });
    const send = vi.spyOn(h.host, 'requestSessionApi');
    const source = createVoiceOwnershipChannel(testPath).start(h.host);
    try {
      source.sessionAdded?.(scope('a'));
      h.emit('a');
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'a' }),
          expect.objectContaining({
            path: VOICE_OWNERSHIP_ROUTES.reject,
            body: JSON.stringify({
              requestId: 'request',
              leaseId: 'lease',
              registrationId: media('device-a').registrationId,
            }),
          }),
        ),
      );
      // This harness only accepts command routes, so the refusal receives HTTP 404.
      await vi.waitFor(() =>
        expect(h.notices).toContain('Voice activation was refused but the session could not confirm the refusal.'),
      );
      expect(h.actions).not.toContain('a:activate');
    } finally {
      source.close();
    }
  });

  it('executes activation requests emitted by a session and publishes the selected id', async () => {
    const h = ownershipHarness({
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      target: {
        leaseId: 'lease-target',
        label: 'Target',
        active: false,
        activation: { version: VOICE_OWNERSHIP_PROTOCOL_VERSION, requestId: 'activate-target' },
      },
    });
    const send = vi.spyOn(h.host, 'requestSessionApi');
    const source = createVoiceOwnershipChannel(testPath).start(h.host);
    source.sessionAdded?.(scope('source'));
    source.sessionAdded?.(scope('target'));
    h.emit('source');
    h.emit('target');

    await vi.waitFor(() => expect(h.states.get('target')?.active).toBe(true));
    expect(h.actions.filter((action) => !action.endsWith(':catalog'))).toEqual([
      'source:deactivate',
      'target:activate',
    ]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'target' }),
      expect.objectContaining({ body: expect.stringContaining('"activationRequestId":"activate-target"') }),
    );
    const selections = h.published
      .map((entry) => entry.payload as Partial<BrowserVoiceOwnershipPayload>)
      .filter((payload) => payload.type === 'browser-media-session');
    expect(selections.at(-1)).toEqual({
      type: 'browser-media-session',
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      deviceId: 'device-a',
      activeSessionId: 'target',
    });
    source.close();
  });

  it.each(['warm', 'normal', 'dormant', 'unavailable', 'unreleased', 'returning', 'held'] as const)(
    'moves Daily from a capturing source to a %s session with separate browser registration and committed capture',
    async (kind) => {
      const h = ownershipHarness({});
      const relay = createVoicePeerRelayState(testPath);
      const events: string[] = [];
      let speaking = 0;
      const mediaRelease = createHostMediaReleaseStore();
      const owners = new Map<string, VoiceOwnershipCoordinator>();
      const channel = createVoiceOwnershipChannel(
        testPath,
        (owner, _key, registration) => owners.set(registration.registrationId, owner),
        undefined,
        undefined,
        undefined,
        relay,
        mediaRelease,
      ).start(h.host);
      const session = (id: string, generation: number) => {
        if (kind !== 'dormant' || id !== 'target') channel.sessionAdded?.({ ...scope(id), name: id });
        const broker = new VoiceMediaBroker({
          directEvents: h.directEvents,
          sessionId: id,
          requireRegistration: true,
          sessionOwners: relay.sessionOwners,
          hubToken: 'hub',
          mediaRelease,
        });
        const ownership = new SessionVoiceOwnership(() => (id === 'source' ? speaking : 0));
        const controller: SessionVoiceOwnershipController = {
          state: id === 'source' ? 'active' : 'disabled',
          async activateVoice() {
            events.push(id + ':activate');
            this.state = 'active';
          },
          async deactivateVoice() {
            events.push(id + ':deactivate');
            this.state = 'disabled';
          },
        };
        let lease: { acquisitionToken?: string; retirementGeneration?: number } = {};
        ownership.register({
          label: id,
          eligible: true,
          controller,
          media: {
            async releaseDevice() {
              events.push(id + ':release');
              // A legacy acknowledgement claims the stop without proof that the microphone is off.
              if (kind === 'unreleased') return;
              const released = broker.releaseDevice();
              await send(VOICE_MEDIA_ROUTES.clientDeviceReleased, { ...lease, hardwareReleased: true });
              await released;
            },
          },
        });
        const bridge = new SessionVoiceOwnershipBridge(ownership, broker, { setTimeout, clear: clearTimeout }, 10);
        let registration = {
          ...media('device-a'),
          registrationId: id + '-registration',
          mediaConnectionId: id + '-connection',
          registrationGeneration: generation,
        };
        // A browser that comes back registers again; its earlier registration is never reused.
        const renew = (next: number) => {
          registration = {
            ...registration,
            registrationId: id + '-registration-' + next,
            mediaConnectionId: id + '-connection-' + next,
            registrationGeneration: next,
          };
        };
        const transport = { resolveMediaRegistration: () => registration };
        const headers = testClientMetadataHeaders('instance', 'device-a');
        const send = (path: string, body: object) =>
          broker.fetch(
            new Request('http://voice' + path, { method: 'POST', headers, body: JSON.stringify(body) }),
            undefined,
            transport,
          );
        const connect = async () => {
          const response = await send(VOICE_MEDIA_ROUTES.clientConnect, {
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientId: 'instance',
            connectionId: 'attempt',
            clientKind: 'browser',
            controlLocation: 'remote',
            capabilities: {
              capture: true,
              playback: true,
              captureActivity: false,
              autonomousOrchestration: false,
              terminalDeviceRelease: true,
            },
          });
          expect(response.status).toBe(200);
        };
        // Both clients leave the session they were on before they connect to the next one.
        const disconnect = async () => {
          const response = await send(VOICE_MEDIA_ROUTES.clientDisconnect, {
            clientId: 'instance',
            connectionId: registration.mediaConnectionId,
          });
          expect(response.status).toBe(204);
        };
        // Production holds a device lease for as long as Voice listens.
        const capture = async () => {
          await broker.beginCapture('capture', { mode: 'autonomous', activityControl: 'host' });
          const query = new URLSearchParams({
            clientId: 'instance',
            connectionId: registration.mediaConnectionId,
            wait: '0',
            after: '0',
          });
          const response = await broker.fetch(
            new Request('http://voice' + VOICE_MEDIA_ROUTES.clientEvents + '?' + query, { headers }),
            undefined,
            transport,
          );
          const event = (await response.json()) as {
            type: string;
            acquisitionToken: string;
            retirementGeneration: number;
          };
          expect(event).toMatchObject({ type: 'capture-start' });
          lease = { acquisitionToken: event.acquisitionToken, retirementGeneration: event.retirementGeneration };
        };
        return { broker, ownership, controller, bridge, renew, connect, disconnect, capture };
      };
      const source = session('source', 1);
      const target = session('target', 2);
      // An earlier copy of the list can name the same targets under a revision the host now refuses.
      const listed = (viewer: 'source' | 'target', other: 'source' | 'target') =>
        vi.waitFor(() => {
          const catalog = (viewer === 'source' ? source : target).ownership.transferCatalog();
          expect(catalog?.targets).toEqual([{ sessionId: other, label: other, order: 1 }]);
          expect(catalog?.revision).toBe(owners.get(viewer + '-registration')?.catalogRevision());
        });
      h.host.requestSessionApi = async (scope, request) =>
        (scope.sessionId === 'source' ? source : target).broker.fetch(
          new Request('http://voice' + request.path, {
            method: 'POST',
            headers: { authorization: 'Bearer hub' },
            body: String(request.body),
            signal: request.signal,
          }),
        );
      try {
        await source.connect();
        await source.capture();
        source.bridge.start();
        const open = vi.fn(async () => {
          if (kind === 'unavailable') throw new Error('Unavailable');
          target.bridge.start();
          await target.bridge.synchronize();
        });
        target.broker.openDailyTarget = open;
        const revive = vi.fn(async () => {
          channel.sessionAdded?.({ ...scope('target'), name: 'target', workspaceId: 'w' });
        });
        if (kind === 'dormant') {
          h.host.mediaConnection = (r) => ({
            ...deviceConnection(r.logicalDeviceId),
            interactableDormantSessions: () => [{ sessionId: 'target', name: 'target', workspaceId: 'w' }],
          });
          h.host.sessionService = { revive } as unknown as NonNullable<PoHubChannelHost['sessionService']>;
        }
        const warm = kind === 'warm' || kind === 'returning' || kind === 'held';
        if (warm || kind === 'unreleased') target.bridge.start();
        await listed('source', 'target');
        expect(open).not.toHaveBeenCalled();
        expect(revive).not.toHaveBeenCalled();
        const revision = source.ownership.transferCatalog()!.revision;
        expect(source.ownership.handoff(1, 'stale')).toBeUndefined();
        if (kind === 'held') speaking = 1;
        expect(source.ownership.handoff(1, revision)).toBeDefined();
        const last = () => parseBrowserVoiceOwnershipPayload(h.published.at(-1)?.payload);
        if (kind === 'held') {
          await vi.waitFor(() => expect(last()?.transfer?.phase).toBe('waiting'));
          // Another session opens while the source still speaks, so the accepted target is no longer number 1.
          channel.sessionAdded?.({ ...scope('another'), name: 'another' });
          await vi.waitFor(() =>
            expect(source.ownership.transferCatalog()?.targets.map(({ label }) => label)).toEqual([
              'another',
              'target',
            ]),
          );
          expect(source.ownership.transferCatalog()!.revision).not.toBe(revision);
          expect(events).toEqual([]);
          speaking = 0;
        }
        if (kind === 'unavailable') {
          await vi.waitFor(() => expect(h.notices.some((message) => message.includes('rejected'))).toBe(true));
          expect(open).toHaveBeenCalledOnce();
          expect(events).toEqual([]);
          expect(source.controller.state).toBe('active');
          expect(target.controller.state).toBe('disabled');
          return;
        }
        if (kind === 'unreleased') {
          await vi.waitFor(() => expect(h.notices.some((message) => message.includes('rejected'))).toBe(true));
          expect(events).toEqual(['source:deactivate', 'source:release']);
          expect(target.controller.state).toBe('disabled');
          return;
        }
        await vi.waitFor(() => expect(last()?.handoff?.phase).toBe('rebinding'));
        expect(events).toEqual(['source:deactivate', 'source:release']);
        await source.disconnect();
        await target.connect();
        await vi.waitFor(() =>
          expect(last()).toMatchObject({ activeSessionId: 'target', transfer: { terminalOutcome: 'committed' } }),
        );
        expect(events).toEqual(['source:deactivate', 'source:release', 'target:activate']);
        expect(open).toHaveBeenCalledTimes(warm ? 0 : 1);
        expect(revive).toHaveBeenCalledTimes(kind === 'dormant' ? 1 : 0);
        expect(source.controller.state).toBe('disabled');
        expect(source.ownership.transferCatalog()).toBeUndefined();
        expect(target.controller.state).toBe('active');
        expect(h.notices).toEqual([]);
        if (kind === 'held') return;
        await target.capture();
        if (kind === 'returning') {
          // Both sessions still run, and the target now holds the device lease the source gave up.
          // Its own activation moved the revision, so it asks only once the refreshed list arrives.
          await listed('target', 'source');
          events.length = 0;
          expect(target.ownership.handoff(1, target.ownership.transferCatalog()!.revision)).toBeDefined();
          await vi.waitFor(() => expect(last()?.handoff?.phase).toBe('rebinding'));
          expect(events).toEqual(['target:deactivate', 'target:release']);
          await target.disconnect();
          source.renew(3);
          await source.connect();
          await vi.waitFor(() =>
            expect(last()).toMatchObject({ activeSessionId: 'source', transfer: { terminalOutcome: 'committed' } }),
          );
          expect(events).toEqual(['target:deactivate', 'target:release', 'source:activate']);
          expect(source.controller.state).toBe('active');
          expect(target.controller.state).toBe('disabled');
          // The store refuses this capture unless the target really released the device.
          await source.broker.beginCapture('capture-back', { mode: 'autonomous', activityControl: 'host' });
          expect(h.notices).toEqual([]);
          return;
        }
        // The previous source stops heartbeating once its Voice runtime retires. Its expired
        // binding must not hide it: the person can still ask to move back.
        source.bridge.stop();
        source.broker.close();
        const later = Date.now() + VOICE_OWNERSHIP_LEASE_MS + 1_000;
        const started = performance.now();
        vi.spyOn(Date, 'now').mockImplementation(() => later + (performance.now() - started));
        await vi.waitFor(() =>
          expect(target.ownership.transferCatalog()?.targets).toEqual([
            { sessionId: 'source', label: 'source', order: 1 },
          ]),
        );
      } finally {
        channel.close();
        for (const item of [source, target]) {
          item.bridge.stop();
          item.broker.close();
        }
      }
    },
  );

  it.each(['commit', 'wrong-instance', 'old-registration', 'replacement', 'revoked'] as const)(
    'revalidates an idle local destination before Daily activation: %s',
    async (scenario) => {
      const h = ownershipHarness({
        source: { leaseId: 'lease-source', label: 'Source', active: true },
        target: { leaseId: 'lease-target', label: 'Target', active: false },
      });
      let allowed = true;
      h.host.mediaConnection = (r) => ({
        ...deviceConnection(r.logicalDeviceId),
        canInteract: (id) => id !== 'target' || allowed,
      });
      const channel = createVoiceOwnershipChannel(testPath).start(h.host);
      const registration = {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        leaseId: 'lease-target',
        revision: 1,
        label: 'Target',
        active: false,
        eligible: true,
      };
      const emitIdle = () => h.directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, 'target', { registration, targets: [] });
      const progress = () =>
        h.published.map((row) => parseBrowserVoiceOwnershipPayload(row.payload)).filter((row) => !!row?.transfer);
      try {
        channel.sessionAdded?.(scope('source'));
        channel.sessionAdded?.(scope('target'));
        h.emit('source');
        emitIdle();
        const source = h.states.get('source')!;
        await vi.waitFor(() =>
          expect(source.catalog).toEqual([
            { sessionId: 'target', handle: 'lease-target:1', label: 'Target', order: 1 },
          ]),
        );
        expect(h.actions).not.toContain('target:catalog');
        source.handoff = {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          requestId: 'move',
          handle: 'lease-target:1',
          catalogRevision: source.catalogRevision!,
        };
        if (scenario === 'revoked') allowed = false;
        h.emit('source');
        if (scenario === 'revoked') {
          await vi.waitFor(() => expect(h.notices).toContainEqual(expect.stringContaining('rejected')));
          expect(h.actions).not.toContain('source:deactivate');
          expect(h.actions).not.toContain('target:prepare');
          return;
        }
        await vi.waitFor(() => expect(progress().some((row) => row?.handoff?.phase === 'rebinding')).toBe(true));
        expect(h.actions.filter((action) => !action.endsWith(':catalog'))).toEqual([
          'target:prepare',
          'source:deactivate',
        ]);
        expect(progress().some((row) => row?.transfer?.terminalOutcome === 'committed')).toBe(false);
        h.directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, 'target', {
          mediaRegistration: {
            ...media('device-a'),
            instanceId: scenario === 'wrong-instance' ? 'other' : 'instance',
            registrationId: 'target-reg',
            mediaConnectionId: 'target-media',
            registrationGeneration: scenario === 'old-registration' ? 1 : 2,
          },
          registration: {
            ...registration,
            deviceId: 'device-a',
            leaseId: scenario === 'replacement' ? 'replacement' : registration.leaseId,
          },
          targets: [],
        });
        await vi.waitFor(() =>
          expect(progress().at(-1)?.transfer?.terminalOutcome).toBe(scenario === 'commit' ? 'committed' : 'failed'),
        );
        if (scenario === 'commit') {
          expect(h.actions.filter((action) => !action.endsWith(':catalog'))).toEqual([
            'target:prepare',
            'source:deactivate',
            'target:activate',
            'target:readiness',
          ]);
          expect(progress().at(-1)?.activeSessionId).toBe('target');
        } else expect(h.actions).not.toContain('target:activate');
      } finally {
        channel.close();
      }
    },
  );

  it('keeps a Live-only source and refreshes its authorized catalog when the last idle session disappears', async () => {
    const h = ownershipHarness({});
    const relay = createVoicePeerRelayState(testPath);
    const endpoint = media('device-a');
    const identity = {
      deviceId: 'device-a',
      instanceId: endpoint.instanceId,
      connectionId: endpoint.hubConnectionId,
      scopeKey: JSON.stringify([endpoint.verifiedPrincipal, endpoint.originHostId]),
    };
    relay.sessionOwners.claim('source', identity, {}, () => {});
    relay.sessionOwners.claim('busy', identity, {}, () => {});
    // A Live call leases its device until it ends. Only a session's own unfinished release hides it.
    const mediaRelease = createHostMediaReleaseStore();
    const lease = (sessionId: string, provenance: HostMediaProvenance) => {
      const retirementGeneration = mediaRelease.begin({ sessionId, provenance });
      mediaRelease.require({ sessionId, retirementGeneration, obligation: 'device' });
    };
    lease('unreleased', media('device-b'));
    h.host.mediaConnection = () => ({ ...deviceConnection('device-a'), canInteract: (id) => id !== 'denied' });
    const catalogs: ReturnType<VoiceOwnershipCoordinator['liveCatalog']>[] = [];
    let owner!: VoiceOwnershipCoordinator;
    const channel = createVoiceOwnershipChannel(
      testPath,
      (c) => {
        owner = c;
      },
      undefined,
      (c) => catalogs.push(c.liveCatalog('source')),
      () => 'source',
      relay,
      mediaRelease,
    ).start(h.host);
    try {
      const report = (id: string) =>
        h.directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, id, {
          registration: {
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            leaseId: id,
            revision: 1,
            label: id,
            active: false,
            eligible: true,
          },
          targets: [],
        });
      for (const id of ['source', 'busy', 'denied', 'unreleased', 'target']) {
        channel.sessionAdded?.(scope(id));
        report(id);
      }
      channel.payloadFor(scope('source'), deviceConnection('device-a'));
      await vi.waitFor(() =>
        expect(catalogs.at(-1)?.targets).toEqual([{ sessionId: 'target', label: 'target', order: 1 }]),
      );
      const revision = catalogs.at(-1)!.revision;
      expect(owner.resolveLiveTarget('source', 1, revision)).toBe('target');
      // The microphone can start after this list was read. The choice must still resolve.
      lease('source', endpoint);
      report('target');
      expect(owner.resolveLiveTarget('source', 1, revision)).toBe('target');
      expect(owner.liveCatalog('source')).toMatchObject({
        revision,
        targets: [{ sessionId: 'target', label: 'target', order: 1 }],
      });
      h.host.mediaConnection = () => ({ ...deviceConnection('device-a'), canInteract: (id) => id === 'source' });
      expect(owner.resolveLiveTarget('source', 1, revision)).toBeUndefined();
      channel.sessionRemoved?.('target');
      await vi.waitFor(() => expect(catalogs.at(-1)?.targets).toEqual([]));
      expect(owner.resolveLiveTarget('source', 1, revision)).toBeUndefined();
      expect(h.actions).toEqual([]);
    } finally {
      channel.close();
    }
  });

  it('performs direct handoff from a session event and removes departed sessions', async () => {
    const h = ownershipHarness({
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      target: { leaseId: 'lease-target', label: 'Target', active: false },
    });
    const source = createVoiceOwnershipChannel(testPath).start(h.host);
    source.sessionAdded?.(scope('source'));
    source.sessionAdded?.(scope('target'));
    h.emit('source');
    h.emit('target');
    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'Target', order: 1 },
      ]),
    );
    h.actions.length = 0;
    h.states.get('source')!.handoff = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      requestId: 'handoff-target',
      handle: 'lease-target:1',
      catalogRevision: h.states.get('source')!.catalogRevision!,
    };
    h.emit('source');
    await vi.waitFor(() => expect(h.states.get('target')?.active).toBe(true));
    expect(h.actions.filter((action) => !action.endsWith(':catalog'))).toEqual([
      'target:prepare',
      'source:deactivate',
      'target:activate',
      'target:readiness',
    ]);

    source.sessionRemoved?.('target');
    expect(
      (source.payloadFor(scope('source'), deviceConnection('device-a')) as BrowserVoiceOwnershipPayload)
        .activeSessionId,
    ).toBeNull();
    source.close();
  });

  it('ignores malformed direct snapshots and bounds duplicate request delivery', async () => {
    const h = ownershipHarness({
      source: {
        leaseId: 'lease-source',
        label: 'Source',
        active: false,
        activation: { version: VOICE_OWNERSHIP_PROTOCOL_VERSION, requestId: 'activate-once' },
      },
    });
    const source = createVoiceOwnershipChannel(testPath).start(h.host);
    source.sessionAdded?.(scope('source'));
    h.directEvents.emit(VOICE_OWNERSHIP_FRAME_TYPE, 'source', { invalid: true });
    expect(h.actions).toEqual([]);
    h.emit('source');
    h.emit('source');
    await vi.waitFor(() => expect(h.states.get('source')?.active).toBe(true));
    expect(h.actions.filter((action) => action === 'source:activate')).toHaveLength(1);
    source.close();
  });

  it('coalesces overlapping catalog refreshes into a single publish', async () => {
    const h = ownershipHarness({
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      target: { leaseId: 'lease-target', label: 'Target', active: false },
    });
    const publishCatalogs = vi.spyOn(VoiceOwnershipCoordinator.prototype, 'publishCatalogs');
    const source = createVoiceOwnershipChannel(testPath).start(h.host);
    source.sessionAdded?.(scope('source'));
    source.sessionAdded?.(scope('target'));
    h.emit('source');
    h.emit('target');
    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'Target', order: 1 },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    publishCatalogs.mockClear();

    h.states.get('target')!.label = 'Renamed';
    h.emit('target');
    // An uncoalesced refresh publishes again synchronously here, because the first run has not stored its
    // signature yet.
    h.emit('target');
    await vi.waitFor(() => expect(publishCatalogs).toHaveBeenCalledTimes(1));

    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'Renamed', order: 1 },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(publishCatalogs).toHaveBeenCalledTimes(1);
    source.close();
  });

  it('delivers the latest state with one trailing publish after a held 200 snapshot burst', async () => {
    const publishCatalogs = vi.spyOn(VoiceOwnershipCoordinator.prototype, 'publishCatalogs');
    const h = ownershipHarness({
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      target: { leaseId: 'lease-target', label: 'Target', active: false },
    });
    let releaseCatalog = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    let holdCatalogs = false;
    const source = createVoiceOwnershipChannel(testPath).start({
      ...h.host,
      async requestSessionApi(session, request) {
        const response = await h.host.requestSessionApi(session, request);
        if (holdCatalogs) await held;
        return response;
      },
    });
    source.sessionAdded?.(scope('source'));
    source.sessionAdded?.(scope('target'));
    h.emit('source');
    h.emit('target');
    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'Target', order: 1 },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    publishCatalogs.mockClear();
    holdCatalogs = true;
    h.states.get('target')!.label = 'First';
    h.emit('target');
    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'First', order: 1 },
      ]),
    );
    for (let i = 0; i < 200; i++) {
      h.states.get('target')!.label = `Second ${i}`;
      h.emit('target');
    }
    expect(publishCatalogs).toHaveBeenCalledTimes(1);
    releaseCatalog();

    // The change landed after the in-flight run had read its targets, so the trailing re-check must republish.
    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog).toEqual([
        { sessionId: 'target', handle: 'lease-target:1', label: 'Second 199', order: 1 },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(publishCatalogs).toHaveBeenCalledTimes(2);
    source.close();
  });

  it('keeps 200 local updates independent of peer discovery and coalesces topology edges', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const relay = createVoicePeerRelayState(testPath);
    let release = (): void => undefined;
    let hold = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const discover = vi.fn(async () => {
      if (hold) await held;
      return [];
    });
    relay.ownershipClient = { discover, command: vi.fn() };
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, undefined, undefined, relay).start(
      h.host,
    );
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(h.actions).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    discover.mockClear();
    hold = true;
    now = 10_000;
    source.sessionAdded?.(scope('second'));
    h.emit('source');
    for (let i = 0; i < 200; i++) {
      h.states.get('source')!.label = `Source ${i}`;
      h.emit('source');
    }
    expect(discover).toHaveBeenCalledTimes(1);
    source.sessionAdded?.(scope('third'));
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(discover).toHaveBeenCalledTimes(1);
    now = 20_000;
    h.emit('source');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(discover).toHaveBeenCalledTimes(1);
    source.sessionRemoved?.('third');
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(relay.ownershipEndpoint?.discover(member)[0]?.registration.label).toBe('Source 199');
    source.close();
  });

  it('does not publish or report notices after closing a held refresh', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const relay = createVoicePeerRelayState(testPath);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    relay.ownershipClient = {
      discover: async () => {
        await held;
        return [];
      },
      command: vi.fn(),
    };
    const changed = vi.fn();
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, changed, undefined, relay).start(h.host);
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    source.close();
    const published = h.published.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.actions).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(h.published).toHaveLength(published);
    expect(changed).not.toHaveBeenCalled();
  });

  it('suppresses trailing publishes and failures when closed during a held publish', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requestSessionApi = vi.fn(async () => {
      await held;
      return new Response('unavailable', { status: 503 });
    });
    const changed = vi.fn();
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, changed).start({
      ...h.host,
      requestSessionApi,
    });
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(requestSessionApi).toHaveBeenCalledOnce());
    for (let i = 0; i < 200; i++) h.emit('source');
    source.close();
    const published = h.published.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestSessionApi).toHaveBeenCalledOnce();
    expect(h.notices).toEqual([]);
    expect(h.published).toHaveLength(published);
    expect(changed).not.toHaveBeenCalled();
  });

  it('rejects an acknowledgement whose body completes after close', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading = false;
    const source = createVoiceOwnershipChannel(testPath).start({
      ...h.host,
      async requestSessionApi(session, request) {
        const response = await h.host.requestSessionApi(session, request);
        const json = response.json.bind(response);
        vi.spyOn(response, 'json').mockImplementation(async () => {
          reading = true;
          await held;
          return json();
        });
        return response;
      },
    });
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(reading).toBe(true));
    source.close();
    const published = h.published.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.notices).toEqual([]);
    expect(h.published).toHaveLength(published);
    expect(h.actions).toHaveLength(1);
  });

  it('cancels a stalled error body and releases its lock when the channel closes', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const source = createVoiceOwnershipChannel(testPath).start({
      ...h.host,
      requestSessionApi: async () => new Response(body, { status: 503 }),
    });
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(body.locked).toBe(true));
    source.close();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(body.locked).toBe(false);
    expect(h.notices).toEqual([]);
  });

  it('bounds and sanitizes a streamed HTTP failure without consuming the body', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode('unavailable\n\u001b'.repeat(100_000)));
    });
    const source = createVoiceOwnershipChannel(testPath).start({
      ...h.host,
      requestSessionApi: async () => new Response(new ReadableStream({ pull, cancel }), { status: 503 }),
    });
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]).toContain('HTTP 503. unavailable');
    expect(h.notices[0]).not.toContain('\n');
    expect(h.notices[0]).not.toContain('\u001b');
    expect(h.notices[0]!.length).toBeLessThan(420);
    expect(cancel).toHaveBeenCalledOnce();
    expect(pull.mock.calls.length).toBeLessThanOrEqual(2);
    source.close();
  });

  it('omits expired registrations from paired discovery', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const relay = createVoicePeerRelayState(testPath);
    const source = createVoiceOwnershipChannel(testPath, undefined, undefined, undefined, undefined, relay).start(
      h.host,
    );
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    expect(relay.ownershipEndpoint?.discover(member)).toHaveLength(1);
    now += 60_000;
    expect(relay.ownershipEndpoint?.discover(member)).toEqual([]);
    source.close();
  });

  it('retries selection readiness without reporting a catalog failure or changing the command', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const requestSessionApi = vi
      .fn(h.host.requestSessionApi)
      .mockResolvedValueOnce(Response.json({ error: 'Session selection is not ready.' }, { status: 503 }));
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi });
    try {
      source.sessionAdded?.(scope('source'));
      h.emit('source');
      await vi.waitFor(() => expect(h.actions).toEqual(['source:catalog']));
      expect(requestSessionApi).toHaveBeenCalledTimes(2);
      expect(requestSessionApi.mock.calls[0]![1].body).toBe(requestSessionApi.mock.calls[1]![1].body);
      expect(h.notices).toEqual([]);
    } finally {
      source.close();
    }
  });

  it('bounds selection readiness retries and reports persistent failure', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const requestSessionApi = vi.fn(async () =>
      Response.json({ error: 'Session selection is not ready.' }, { status: 503 }),
    );
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi });
    try {
      source.sessionAdded?.(scope('source'));
      h.emit('source');
      await vi.waitFor(() => expect(h.notices).toHaveLength(1), { timeout: 2_000 });
      expect(requestSessionApi).toHaveBeenCalledTimes(5);
      expect(h.notices[0]).toContain('Session selection is not ready.');
    } finally {
      source.close();
    }
  });

  it.each([
    [503, 'Voice runtime is unavailable.'],
    [403, 'Session selection is not ready.'],
    [503, 'Session selection changed before dispatch.'],
  ])('does not retry HTTP %s with a different failure boundary: %s', async (status, error) => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const requestSessionApi = vi.fn(async () => Response.json({ error }, { status }));
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi });
    try {
      source.sessionAdded?.(scope('source'));
      h.emit('source');
      await vi.waitFor(() => expect(h.notices).toHaveLength(1));
      expect(requestSessionApi).toHaveBeenCalledOnce();
    } finally {
      source.close();
    }
  });

  it.each(['close', 'remove'])('stops readiness retries after session %s', async (action) => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const requestSessionApi = vi.fn(async () =>
      Response.json({ error: 'Session selection is not ready.' }, { status: 503 }),
    );
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi });
    try {
      source.sessionAdded?.(scope('source'));
      h.emit('source');
      await vi.waitFor(() => expect(requestSessionApi).toHaveBeenCalledOnce());
      if (action === 'close') source.close();
      else source.sessionRemoved?.('source');
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(requestSessionApi).toHaveBeenCalledOnce();
    } finally {
      source.close();
    }
  });

  it('reports direct catalog delivery failures', async () => {
    const h = ownershipHarness({ source: { leaseId: 'lease-source', label: 'Source', active: true } });
    const requestSessionApi = vi.fn(async () => new Response(null, { status: 503 }));
    const source = createVoiceOwnershipChannel(testPath).start({ ...h.host, requestSessionApi });
    source.sessionAdded?.(scope('source'));
    h.emit('source');
    await vi.waitFor(() => expect(h.notices.some((notice) => notice.includes('catalog update failed'))).toBe(true));
    source.close();
  });

  it('keeps delivering to healthy sessions while backing off an unavailable one', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = ownershipHarness({
      expired: { leaseId: 'lease-expired', label: 'Expired', active: false },
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      target: { leaseId: 'lease-target', label: 'Target', active: false },
    });
    let expiredAvailable = false;
    const source = createVoiceOwnershipChannel(testPath).start({
      ...h.host,
      async requestSessionApi(session, request) {
        if (session.sessionId === 'expired' && !expiredAvailable) {
          h.actions.push('expired:unavailable');
          return Response.json({ error: 'Voice runtime is unavailable.' }, { status: 503 });
        }
        return h.host.requestSessionApi(session, request);
      },
    });
    // The expired session registers first, so a fail-fast fan-out would never reach the others.
    for (const sessionId of ['expired', 'source', 'target']) source.sessionAdded?.(scope(sessionId));
    for (const sessionId of ['expired', 'source', 'target']) h.emit(sessionId);

    await vi.waitFor(() =>
      expect(h.states.get('source')?.catalog.map((target) => target.label)).toEqual(['Expired', 'Target']),
    );
    expect(h.states.get('target')?.catalog.map((target) => target.label)).toEqual(['Expired']);
    // Healthy sessions keep syncing every 250 ms; none of those snapshots may retry inside the backoff.
    for (let sync = 0; sync < 20; sync += 1) {
      h.emit('source');
      h.emit('target');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(h.actions.filter((action) => action === 'expired:unavailable')).toHaveLength(1);
    expect(h.notices.filter((notice) => notice.includes('catalog update failed'))).toHaveLength(1);
    expect(h.notices[0]).toContain('expired: Voice ownership command failed with HTTP 503.');
    expect(h.notices[0]).toContain('Voice runtime is unavailable.');

    now += 1_000;
    h.emit('source');
    await vi.waitFor(() => expect(h.actions.filter((action) => action === 'expired:unavailable')).toHaveLength(2));
    now += 1_999;
    h.emit('source');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.actions.filter((action) => action === 'expired:unavailable')).toHaveLength(2);

    expiredAvailable = true;
    now += 1;
    h.actions.length = 0;
    h.emit('source');
    await vi.waitFor(() => expect(h.states.get('expired')?.catalog.map((target) => target.label)).toEqual(['Target']));
    for (let sync = 0; sync < 5; sync += 1) {
      h.emit('source');
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(h.actions).toEqual(['expired:catalog']);
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toContain('recovered');
    source.close();
  });

  it('does not renew a stopped runtime from a replayed snapshot', async () => {
    const h = ownershipHarness({
      source: { leaseId: 'lease-source', label: 'Source', active: true },
      stopped: { leaseId: 'lease-stopped', label: 'Stopped', active: false },
    });
    const first = createVoiceOwnershipChannel(testPath).start(h.host);
    first.sessionAdded?.(scope('source'));
    first.sessionAdded?.(scope('stopped'));
    h.emit('source');
    h.emit('stopped');
    await vi.waitFor(() => expect(h.states.get('source')?.catalog.map((target) => target.label)).toEqual(['Stopped']));
    first.close();

    // The channel restarts; the stopped runtime no longer syncs, only its retained snapshot replays.
    let coordinator: VoiceOwnershipCoordinator | undefined;
    const second = createVoiceOwnershipChannel(testPath, (owner) => {
      coordinator = owner;
    }).start(h.host);
    second.sessionAdded?.(scope('source'));
    second.sessionAdded?.(scope('stopped'));
    expect(coordinator).toBeUndefined();
    h.emit('source');
    await vi.waitFor(() => expect(h.states.get('source')?.catalog[0]?.sessionId).toBe('stopped'));
    expect(coordinator!.registration('source')).toBeDefined();
    expect(coordinator!.registration('stopped')).toBeUndefined();
    second.close();
  });

  it('keeps the ownership route available for command delivery', () => {
    expect(VOICE_OWNERSHIP_ROUTES.command).toBe('/hub/ownership/command');
  });
});
