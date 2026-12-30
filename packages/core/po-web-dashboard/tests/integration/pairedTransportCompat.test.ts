import net from 'node:net';

import type { HeadlessHub, HeadlessHubEvent } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessProtocol, type ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';
import { poHubMediaIdentity, type PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { createProtocolClient, poProtocol } from '@agimon-ai/po-core/protocolTransport';
import {
  createLiveValue,
  createTextLink,
  isUpdateRequired,
  PoChannelsContract,
  PoHubContract,
  PoProtocolError,
  UPDATE_REQUIRED,
  type ProtocolClient,
  type ProtocolLink,
} from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createProtocolHubSocket,
  setSelectiveActivityEnabled,
  type SessionSocketHandlers,
} from '../../src/web/lib/protocolHubSocket';

/**
 * Paired dashboard socket compatibility integration matrix.
 *
 * Transport boundary:
 * - REAL: OS loopback TCP sockets (127.0.0.1:0) carrying NDJSON frames into createTextLink,
 *   poProtocol server, createHeadlessProtocol, createProtocolClient, and createProtocolHubSocket.
 * - SIMULATED: Minimal in-memory HeadlessHub facade (no physical browser/device/account).
 */

interface LoopbackSocketLink {
  readonly link: ProtocolLink;
  readonly close: () => void;
}

function attachNdjsonSocket(socket: net.Socket, waitForPeer: boolean): LoopbackSocketLink {
  let buffer = '';
  const channel = createTextLink(
    {
      send: (text) => {
        if (!socket.destroyed) socket.write(text + '\n');
      },
      close: () => {
        if (!socket.destroyed) socket.end();
      },
    },
    waitForPeer ? { waitForPeer: true } : undefined,
  );
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) channel.deliver(line);
      newline = buffer.indexOf('\n');
    }
  });
  socket.on('close', () => channel.ended('closed'));
  socket.on('error', () => channel.ended('crashed'));
  return {
    link: channel.link,
    close: () => {
      if (!socket.destroyed) socket.destroy();
    },
  };
}

function makePairedClientMeta(deviceId: string, instanceId: string, kind: 'web' | 'ios' = 'web') {
  return {
    version: 1 as const,
    deviceId,
    instanceId,
    deviceName: 'Synthetic-' + deviceId,
    clientKind: kind,
    nameUpdatedAt: 0,
  };
}

function makeHandlers(overrides: Partial<SessionSocketHandlers> = {}) {
  const channels: Array<{ type: string; sessionId: string; payload: unknown }> = [];
  const handlers: SessionSocketHandlers = {
    onOpen: () => undefined,
    onSessions: () => undefined,
    onWorkspaces: () => undefined,
    onNotice: () => undefined,
    onThreadFrame: () => undefined,
    onChannel: (frame) => {
      channels.push(frame as unknown as { type: string; sessionId: string; payload: unknown });
    },
    onClose: () => undefined,
    onUpdateRequired: () => undefined,
    ...overrides,
  };
  return { handlers, channels };
}

interface HubFixture {
  readonly hub: HeadlessHub;
  readonly emit: (event: HeadlessHubEvent) => void;
  readonly received: Array<{
    sessionId: string;
    frameType: string;
    payload: unknown;
    connectionId: string;
    mediaRegistration: PoHubMediaRegistration | undefined;
  }>;
  readonly legacyPayloads: Map<string, unknown>;
}

function makeSyntheticHub(): HubFixture {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const bindings = new Map<string, Parameters<NonNullable<HeadlessHub['bindChannelConnection']>>[1]>();
  const received: HubFixture['received'] = [];
  const legacyPayloads = new Map<string, unknown>([['legacy_status', { ok: true, mode: 'legacy' }]]);
  const session = { id: 's1', name: 'Synthetic Session', cwd: '/repo', createdAt: '2026-12-20T00:00:00.000Z' };

  const emit = (event: HeadlessHubEvent) => {
    for (const listener of listeners) listener(event);
  };

  const hub = {
    snapshot: () => [session],
    workspaces: () => [],
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: (id: string) => (id === 's1' ? session : undefined),
    bindChannelConnection: (id: string, binding: Parameters<NonNullable<HeadlessHub['bindChannelConnection']>>[1]) => {
      bindings.set(id, binding);
    },
    disconnectChannels: (connectionId: string) => {
      bindings.delete(connectionId);
    },
    channelFrames: (sessionId: string, _connection: unknown, frameTypes?: ReadonlySet<string>) => {
      if (sessionId !== 's1') return [];
      const out: Array<{ type: string; sessionId: string; payload: unknown }> = [];
      for (const [type, payload] of legacyPayloads) {
        if (frameTypes && !frameTypes.has(type)) continue;
        out.push({ type, sessionId, payload });
      }
      return out;
    },
    channelFrameFor: (sessionId: string, frameType: string) => {
      if (sessionId !== 's1') return undefined;
      if (frameType === 'browse_live_frame') {
        return { deliveryMode: 'targeted_ephemeral' as const, perConnection: true, payload: undefined };
      }
      if (legacyPayloads.has(frameType)) {
        return { perConnection: false, payload: legacyPayloads.get(frameType) };
      }
      return undefined;
    },
    receiveChannel: (
      sessionId: string,
      frameType: string,
      payload: unknown,
      connectionId: string,
      _desktopAuthorized?: boolean,
      _computerUseAuthorized?: boolean,
      _client?: unknown,
      _hostOwnerVerified?: boolean,
      _interactiveChannel?: unknown,
      mediaRegistration?: PoHubMediaRegistration,
    ) => {
      received.push({ sessionId, frameType, payload, connectionId, mediaRegistration });
    },
  } as unknown as HeadlessHub;

  return { hub, emit, received, legacyPayloads };
}

async function startLoopbackServer(accept: (link: ProtocolLink, access: Partial<ConnectionAccess>) => void) {
  const pendingAccess: Partial<ConnectionAccess>[] = [];
  const socketCleanups: Array<() => void> = [];
  const clientCleanups: Array<() => void> = [];

  const server = net.createServer((socket) => {
    const serverLink = attachNdjsonSocket(socket, true);
    socketCleanups.push(serverLink.close);
    accept(serverLink.link, pendingAccess.shift() ?? {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP loopback address');

  const connect = async (access: Partial<ConnectionAccess> = {}, reportError?: (error: unknown) => void) => {
    const client: ProtocolClient = createProtocolClient({
      openLink: async () => {
        pendingAccess.push(access);
        const socket = net.connect(address.port, '127.0.0.1');
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('error', reject);
        });
        const clientLink = attachNdjsonSocket(socket, false);
        socketCleanups.push(clientLink.close);
        return clientLink.link;
      },
      ...(reportError ? { reportError } : {}),
    });
    await client.connect();
    clientCleanups.push(() => client.dispose());
    return client;
  };

  return {
    connect,
    close: async () => {
      for (const dispose of clientCleanups) dispose();
      for (const close of socketCleanups) close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const HOST_ID = '11111111-1111-4111-8111-111111111111';
const QUALIFIED_S1 = `${HOST_ID}/s1`;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  setSelectiveActivityEnabled(true);
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('paired dashboard transport compatibility matrix (loopback)', () => {
  it('isolates targeted ephemeral frames between two paired createProtocolHubSocket clients', async () => {
    const fixture = makeSyntheticHub();
    const protocol = createHeadlessProtocol({ hub: fixture.hub, protocol: poProtocol });
    const loopback = await startLoopbackServer((link, access) => protocol.accept(link, access));
    cleanups.push(async () => {
      await loopback.close();
      await protocol.close();
    });

    const actorA = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorB = { kind: 'member' as const, issuer: 'issuer', subject: 'bob', orgIncarnation: 1 };
    const metaA = makePairedClientMeta('dev-a', 'tab-a', 'web');
    const metaB = makePairedClientMeta('dev-b', 'phone-b', 'ios');
    const identityA = poHubMediaIdentity(actorA, HOST_ID)!;
    const identityB = poHubMediaIdentity(actorB, HOST_ID)!;

    const clientA = await loopback.connect({
      client: metaA,
      humanActor: actorA,
      mediaIdentity: identityA,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });
    const clientB = await loopback.connect({
      client: metaB,
      humanActor: actorB,
      mediaIdentity: identityB,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const outA = makeHandlers();
    const outB = makeHandlers();
    const socketA = createProtocolHubSocket(clientA, outA.handlers, HOST_ID);
    const socketB = createProtocolHubSocket(clientB, outB.handlers, HOST_ID);
    cleanups.push(async () => {
      socketA.close();
      socketB.close();
    });

    socketA.watchSelectedChannels?.(new Map([[QUALIFIED_S1, ['browse_live_frame']]]));
    socketB.watchSelectedChannels?.(new Map([[QUALIFIED_S1, ['browse_live_frame']]]));

    socketA.send({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { v: 1, action: 'subscribe', pageId: 'page-1', viewerId: 'viewer_a' },
    });
    socketB.send({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { v: 1, action: 'subscribe', pageId: 'page-2', viewerId: 'viewer_b' },
    });

    await vi.waitFor(() => expect(fixture.received).toHaveLength(2));
    const regA = protocol.resolveMediaRegistration(identityA, metaA, 's1')!;
    const regB = protocol.resolveMediaRegistration(identityB, metaB, 's1')!;
    expect(regA).toBeDefined();
    expect(regB).toBeDefined();

    fixture.emit({
      kind: 'channel',
      sessionId: 's1',
      frameType: 'browse_live_frame',
      connectionId: regA.hubConnectionId,
      mediaRegistrationId: regA.registrationId,
      payload: { v: 1, kind: 'frame', viewerId: 'viewer_a', pageId: 'page-1', seq: 1, jpeg: 'QUFB' },
    });
    fixture.emit({
      kind: 'channel',
      sessionId: 's1',
      frameType: 'browse_live_frame',
      connectionId: regB.hubConnectionId,
      mediaRegistrationId: regB.registrationId,
      payload: { v: 1, kind: 'frame', viewerId: 'viewer_b', pageId: 'page-2', seq: 1, jpeg: 'QkJC' },
    });

    await vi.waitFor(() => {
      expect(outA.channels).toHaveLength(1);
      expect(outB.channels).toHaveLength(1);
    });
    expect(outA.channels[0]).toMatchObject({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { viewerId: 'viewer_a', seq: 1 },
    });
    expect(outB.channels[0]).toMatchObject({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { viewerId: 'viewer_b', seq: 1 },
    });
  });

  it('falls back automatically from PoChannelsSelectContract to legacy PoChannelsContract on not_found', async () => {
    const server = poProtocol.createServer({ name: 'legacy-fallback' });
    let legacyHolds = 0;
    server.serve(PoHubContract, () => ({
      sessions: createLiveValue({}),
      workspaces: createLiveValue({}),
      pending: createLiveValue([]),
      compositions: createLiveValue({}),
      readHome: async () => ({
        version: 1 as const,
        observedAt: '2026-12-20T00:00:00.000Z',
        sources: [],
        items: [],
        total: 0,
        counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
      }),
      invoke: async () => ({ accepted: true }),
      ackNotice: async () => undefined,
    }));
    server.serve(PoChannelsContract, () => {
      legacyHolds += 1;
      return {
        latest: createLiveValue({ legacy_status: { ok: true, fallback: true } }),
        receive: async () => undefined,
      };
    });
    // Intentionally do NOT serve PoChannelsSelectContract to simulate a legacy server.

    const loopback = await startLoopbackServer((link) => server.accept(link, { connectionId: 'legacy-fallback' }));
    cleanups.push(async () => {
      await loopback.close();
      await server.close();
    });

    const client = await loopback.connect();
    const out = makeHandlers();
    const socket = createProtocolHubSocket(client, out.handlers);
    cleanups.push(async () => socket.close());

    socket.watchSelectedChannels?.(new Map([['s1', ['browse_live_frame']]]));

    await vi.waitFor(() => {
      expect(legacyHolds).toBeGreaterThanOrEqual(1);
      expect(out.channels).toContainEqual({
        type: 'legacy_status',
        sessionId: 's1',
        payload: { ok: true, fallback: true },
      });
    });
  });

  it('uses legacy PoChannelsContract directly when selective activity rollback switch is disabled', async () => {
    const server = poProtocol.createServer({ name: 'rollback' });
    let legacyHolds = 0;
    server.serve(PoHubContract, () => ({
      sessions: createLiveValue({}),
      workspaces: createLiveValue({}),
      pending: createLiveValue([]),
      compositions: createLiveValue({}),
      readHome: async () => ({
        version: 1 as const,
        observedAt: '2026-12-20T00:00:00.000Z',
        sources: [],
        items: [],
        total: 0,
        counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
      }),
      invoke: async () => ({ accepted: true }),
      ackNotice: async () => undefined,
    }));
    server.serve(PoChannelsContract, () => {
      legacyHolds += 1;
      return {
        latest: createLiveValue({ legacy_status: { ok: true, mode: 'rollback' } }),
        receive: async () => undefined,
      };
    });

    const loopback = await startLoopbackServer((link) => server.accept(link, { connectionId: 'rollback' }));
    cleanups.push(async () => {
      await loopback.close();
      await server.close();
    });

    setSelectiveActivityEnabled(false);
    const client = await loopback.connect();
    const out = makeHandlers();
    const socket = createProtocolHubSocket(client, out.handlers);
    cleanups.push(async () => socket.close());

    socket.watchSelectedChannels?.(new Map([['s1', ['browse_live_frame']]]));

    await vi.waitFor(() => {
      expect(legacyHolds).toBe(1);
      expect(out.channels).toContainEqual({
        type: 'legacy_status',
        sessionId: 's1',
        payload: { ok: true, mode: 'rollback' },
      });
    });
  });

  it('revokes one paired dashboard client without interrupting another healthy paired client', async () => {
    const fixture = makeSyntheticHub();
    const protocol = createHeadlessProtocol({ hub: fixture.hub, protocol: poProtocol });
    const loopback = await startLoopbackServer((link, access) => protocol.accept(link, access));
    cleanups.push(async () => {
      await loopback.close();
      await protocol.close();
    });

    const actorA = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorB = { kind: 'member' as const, issuer: 'issuer', subject: 'bob', orgIncarnation: 1 };
    const metaA = makePairedClientMeta('dev-ra', 'tab-a', 'web');
    const metaB = makePairedClientMeta('dev-rb', 'phone-b', 'ios');
    const identityA = poHubMediaIdentity(actorA, HOST_ID)!;
    const identityB = poHubMediaIdentity(actorB, HOST_ID)!;

    const clientA = await loopback.connect({
      client: metaA,
      humanActor: actorA,
      mediaIdentity: identityA,
      viewerIdentity: { userId: 'alice', sessionEpoch: 1 },
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });
    const clientB = await loopback.connect({
      client: metaB,
      humanActor: actorB,
      mediaIdentity: identityB,
      viewerIdentity: { userId: 'bob', sessionEpoch: 1 },
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const outA = makeHandlers();
    const outB = makeHandlers();
    const socketA = createProtocolHubSocket(clientA, outA.handlers, HOST_ID);
    const socketB = createProtocolHubSocket(clientB, outB.handlers, HOST_ID);
    cleanups.push(async () => {
      socketA.close();
      socketB.close();
    });

    socketA.watchSelectedChannels?.(new Map([[QUALIFIED_S1, ['browse_live_frame']]]));
    socketB.watchSelectedChannels?.(new Map([[QUALIFIED_S1, ['browse_live_frame']]]));
    socketA.send({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { v: 1, action: 'subscribe', pageId: 'page-1', viewerId: 'viewer_a' },
    });
    socketB.send({
      type: 'browse_live_frame',
      sessionId: QUALIFIED_S1,
      payload: { v: 1, action: 'subscribe', pageId: 'page-2', viewerId: 'viewer_b' },
    });

    await vi.waitFor(() => {
      expect(fixture.received).toHaveLength(2);
      expect(protocol.resolveMediaRegistration(identityA, metaA, 's1')).toBeDefined();
      expect(protocol.resolveMediaRegistration(identityB, metaB, 's1')).toBeDefined();
    });

    protocol.revokeViewer((viewer) => viewer.userId === 'alice', 4403, 'revoked');
    await vi.waitFor(() => expect(protocol.resolveMediaRegistration(identityA, metaA, 's1')).toBeUndefined());

    const regB = protocol.resolveMediaRegistration(identityB, metaB, 's1')!;
    expect(regB).toBeDefined();
    fixture.emit({
      kind: 'channel',
      sessionId: 's1',
      frameType: 'browse_live_frame',
      connectionId: regB.hubConnectionId,
      mediaRegistrationId: regB.registrationId,
      payload: { v: 1, kind: 'frame', viewerId: 'viewer_b', pageId: 'page-2', seq: 2, jpeg: 'QkJC' },
    });

    await vi.waitFor(() => expect(outB.channels).toHaveLength(1));
    expect(outA.channels).toHaveLength(0);
  });

  it('halts reconnect retries on UPDATE_REQUIRED protocol version mismatch', async () => {
    const server = poProtocol.createServer({ name: 'version-mismatch' });
    let attempts = 0;
    server.serve(PoHubContract, () => {
      attempts += 1;
      throw new PoProtocolError({ code: UPDATE_REQUIRED, message: 'Client update required for protocol v2.' });
    });

    const loopback = await startLoopbackServer((link) => server.accept(link, { connectionId: 'version-mismatch' }));
    cleanups.push(async () => {
      await loopback.close();
      await server.close();
    });

    const reported: unknown[] = [];
    let updateRequiredCount = 0;
    const client = await loopback.connect({});
    const origReportError = client.reportError.bind(client);
    client.reportError = (error: unknown) => {
      reported.push(error);
      origReportError(error);
    };
    const out = makeHandlers({
      onUpdateRequired: () => {
        updateRequiredCount += 1;
      },
    });
    const socket = createProtocolHubSocket(client, out.handlers);
    cleanups.push(async () => socket.close());

    await vi.waitFor(() => {
      expect(reported.some((err) => isUpdateRequired(err)) || updateRequiredCount > 0).toBe(true);
    });
    const countAfterError = attempts;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(attempts).toBe(countAfterError);
  });
});
