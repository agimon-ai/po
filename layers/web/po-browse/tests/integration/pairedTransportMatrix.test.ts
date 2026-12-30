import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub, type HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessProtocol, type ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';
import { poHubMediaIdentity, type PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import { createProtocolClient, poProtocol } from '@agimon-ai/po-core/protocolTransport';
import {
  createTextLink,
  isUpdateRequired,
  PoChannelsContract,
  PoChannelsSelectContract,
  PoHubContract,
  PoProtocolError,
  UPDATE_REQUIRED,
  type ProtocolClient,
  type ProtocolLink,
} from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LIVE_VIEW_CLIENT_EVENT } from '../../src/constants/poBrowse';
import {
  browseLiveFrameChannelType,
  createBrowseLiveFrameChannel,
} from '../../src/extensions/workspaces/sessions/(backend)/channel/_lib/browse-live-frame.server';
import {
  createLiveFrameRegistry,
  parseBrowseLiveFrame,
  pollFrames,
  subscribeLiveFrames,
  type BrowseLiveFrameServerPayload,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseLive';
import type { DaemonClient } from '../../src/services/daemonClient';
import type { BrowseFrameOutput } from '../../src/types/webBrowseActivity';

/**
 * Paired transport compatibility integration matrix.
 *
 * Transport boundary:
 * - REAL: OS loopback TCP sockets (127.0.0.1:0) carrying NDJSON frames into createTextLink,
 *   createHeadlessHub, createHeadlessProtocol, poProtocol, createProtocolClient,
 *   createBrowseLiveFrameChannel, poHubMediaIdentity, createLiveFrameRegistry,
 *   parseBrowseLiveFrame, and pollFrames.
 * - SIMULATED: Synthetic DaemonClient frame producer (no physical browser/Chromium/device/account).
 */

type OfferFn = (seq: number, read: () => Uint8Array | undefined) => void;

interface ActiveCapture {
  owner: string;
  pageId: string;
  signal: AbortSignal;
  offer: OfferFn;
  resolve: () => void;
  reject: (error: unknown) => void;
}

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

function makeSyntheticSessionHost() {
  let resolveExit: ((code: number) => void) | undefined;
  const runtime = {
    exited: new Promise<number>((resolve) => {
      resolveExit = resolve;
    }),
    readSessionMetadata: async () => ({}),
    customSnapshot: async () => ({ available: false }),
    readResumeStatistics: async () => undefined,
  };
  return {
    host: {
      runtime,
      host: undefined,
      toolSurface: {},
      mcpSurface: {},
      preparePackages: async () => {},
      activatePackages: async () => undefined,
      canDispatch: () => true,
      onPresentationFrame: () => () => undefined,
      respondToExtensionUi: () => false,
      dispose: vi.fn(async () => undefined),
    } as never,
    exit(code = 0) {
      resolveExit?.(code);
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

function makeFrameBytes(tag: string): Uint8Array {
  return new TextEncoder().encode('JPEG-' + tag);
}

interface TestHarness {
  readonly hub: HeadlessHub;
  readonly protocol: ReturnType<typeof createHeadlessProtocol>;
  readonly captures: ActiveCapture[];
  readonly daemon: DaemonClient;
  readonly port: number;
  readonly connectClient: (
    access: Partial<ConnectionAccess>,
    options?: { clientId?: string },
  ) => Promise<{ client: ProtocolClient; closeSocket: () => void }>;
  readonly emitLiveClient: (client: DaemonClient) => void;
  readonly cleanup: () => Promise<void>;
}

async function createLoopbackHarness(
  options: {
    sessionId?: string;
    includeLiveFrameChannel?: boolean;
    includeLegacyStatusChannel?: boolean;
    daemonOverride?: DaemonClient;
    omitSubscribeFrames?: boolean;
    ackTimeoutMs?: number;
    onNotice?: (message: string) => void;
  } = {},
): Promise<TestHarness> {
  const sessionId = options.sessionId ?? 's1';
  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-browse-matrix-'));
  const captures: ActiveCapture[] = [];
  const socketCleanups: Array<() => void> = [];
  const clientCleanups: Array<() => void> = [];
  const accessByClientId = new Map<string, Partial<ConnectionAccess>>();
  let nextClientId = 0;
  const pendingClientIds: string[] = [];
  let liveClientHost: { directEvents: { publish(type: string, sessionId: string, value: unknown): void } } | undefined;

  const syntheticSession = makeSyntheticSessionHost();
  const hub = createHeadlessHub({
    manager: { closeSession: vi.fn() } as never,
    platform: createNodePlatform({ homeDirectory: scratchDir }),
  });
  hub.register({
    id: sessionId,
    name: 'Synthetic Browse Session',
    cwd: scratchDir,
    createdAt: '2026-12-20T00:00:00.000Z',
    host: syntheticSession.host,
  });

  const daemon: DaemonClient = options.daemonOverride ?? {
    contained: false,
    listBrowsers: vi.fn(async () => []),
    fetchFrame: vi.fn(async (_owner, _pageId, _format, since) =>
      since === undefined
        ? { state: 'ok' as const, bytes: makeFrameBytes('poll-1'), contentType: 'image/jpeg', seq: 1 }
        : { state: 'unchanged' as const, seq: since },
    ),
    closePage: vi.fn(),
    interact: vi.fn(),
    ...(options.omitSubscribeFrames
      ? {}
      : {
          subscribeFrames: vi.fn((owner, pageId, signal, offer) => {
            return new Promise<void>((resolve, reject) => {
              captures.push({ owner, pageId, signal, offer, resolve, reject });
            });
          }),
        }),
  };

  if (options.includeLegacyStatusChannel !== false) {
    const legacyChannel: PoHubChannel = {
      frameType: 'legacy_status',
      start(host) {
        liveClientHost = host;
        host.directEvents.publish(LIVE_VIEW_CLIENT_EVENT, sessionId, daemon);
        return {
          payloadFor: () => ({ ok: true, mode: 'legacy' }),
          close: () => undefined,
        };
      },
    };
    hub.registerChannel(legacyChannel, { scope: 'session', sessionId });
  }

  if (options.includeLiveFrameChannel !== false) {
    hub.registerChannel(
      createBrowseLiveFrameChannel({
        client: daemon,
        idleIntervalMs: 10,
        activeIntervalMs: 5,
        ackTimeoutMs: options.ackTimeoutMs ?? 5_000,
      }),
      { scope: 'session', sessionId },
    );
  }

  const protocol = createHeadlessProtocol({
    hub,
    protocol: poProtocol,
    onNotice: options.onNotice,
  });

  const server = net.createServer((socket) => {
    const serverLink = attachNdjsonSocket(socket, true);
    socketCleanups.push(serverLink.close);
    const id = pendingClientIds.shift() ?? '';
    const access = accessByClientId.get(id) ?? {};
    protocol.accept(serverLink.link, access);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP loopback address');
  }
  const port = address.port;

  const connectClient = async (access: Partial<ConnectionAccess>, opts?: { clientId?: string }) => {
    const clientId = opts?.clientId ?? `c-${++nextClientId}`;
    accessByClientId.set(clientId, access);
    let lastClose: () => void = () => undefined;
    const client = createProtocolClient({
      openLink: async () => {
        pendingClientIds.push(clientId);
        const socket = net.connect(port, '127.0.0.1');
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('error', reject);
        });
        const clientLink = attachNdjsonSocket(socket, false);
        lastClose = clientLink.close;
        socketCleanups.push(clientLink.close);
        return clientLink.link;
      },
    });
    await client.connect();
    clientCleanups.push(() => client.dispose());
    return {
      client,
      closeSocket: () => lastClose(),
    };
  };

  return {
    hub,
    protocol,
    captures,
    daemon,
    port,
    connectClient,
    emitLiveClient: (nextDaemon) => {
      liveClientHost?.directEvents.publish(LIVE_VIEW_CLIENT_EVENT, sessionId, nextDaemon);
    },
    cleanup: async () => {
      for (const dispose of clientCleanups) dispose();
      for (const close of socketCleanups) close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await protocol.close();
      syntheticSession.exit(0);
      await hub.close();
      await fs.rm(scratchDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('paired transport compatibility integration matrix (loopback)', () => {
  it('routes targeted ephemeral frames only to the subscribed paired client and enforces 1-frame ACK credit', async () => {
    const harness = await createLoopbackHarness();
    cleanups.push(harness.cleanup);

    const actorA = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorB = { kind: 'member' as const, issuer: 'issuer', subject: 'bob', orgIncarnation: 1 };
    const clientA = makePairedClientMeta('dev-a', 'tab-a', 'web');
    const clientB = makePairedClientMeta('dev-b', 'phone-b', 'ios');
    const identityA = poHubMediaIdentity(actorA, 'host-1')!;
    const identityB = poHubMediaIdentity(actorB, 'host-1')!;

    const connA = await harness.connectClient({
      client: clientA,
      humanActor: actorA,
      mediaIdentity: identityA,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });
    const connB = await harness.connectClient({
      client: clientB,
      humanActor: actorB,
      mediaIdentity: identityB,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const refA = connA.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    const refB = connB.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    await Promise.all([refA.ready, refB.ready]);

    const regA = createLiveFrameRegistry();
    const regB = createLiveFrameRegistry();
    const receivedA: BrowseLiveFrameServerPayload[] = [];
    const receivedB: BrowseLiveFrameServerPayload[] = [];
    regA.subscribe('s1', 'viewer_a', (payload) => receivedA.push(payload));
    regB.subscribe('s1', 'viewer_b', (payload) => receivedB.push(payload));

    refA.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) regA.dispatch('s1', parsed);
    });
    refB.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) regB.dispatch('s1', parsed);
    });

    await refA.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'page-1', viewerId: 'viewer_a' },
    });
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'page-2', viewerId: 'viewer_b' },
    });

    await vi.waitFor(() => expect(harness.captures).toHaveLength(2));
    const capA = harness.captures.find((c) => c.pageId === 'page-1')!;
    const capB = harness.captures.find((c) => c.pageId === 'page-2')!;

    // Offer frame 1 and frame 2 to A; frame 2 must wait until frame 1 is ACKed.
    capA.offer(1, () => makeFrameBytes('a1'));
    capA.offer(2, () => makeFrameBytes('a2'));
    capB.offer(1, () => makeFrameBytes('b1'));

    await vi.waitFor(() => {
      expect(receivedA).toHaveLength(1);
      expect(receivedB).toHaveLength(1);
    });

    expect(receivedA[0]).toMatchObject({ kind: 'frame', viewerId: 'viewer_a', pageId: 'page-1', seq: 1 });
    expect(receivedB[0]).toMatchObject({ kind: 'frame', viewerId: 'viewer_b', pageId: 'page-2', seq: 1 });

    // Confirm no cross-client leak and no ephemeral leak into legacy PoChannelsContract snapshots.
    expect(harness.hub.channelFrames('s1').some((f) => f.type === browseLiveFrameChannelType)).toBe(false);

    // Send ACK for frame 1 from A; frame 2 should immediately flush.
    await refA.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'ack', pageId: 'page-1', viewerId: 'viewer_a', seq: 1 },
    });

    await vi.waitFor(() => expect(receivedA).toHaveLength(2));
    expect(receivedA[1]).toMatchObject({ kind: 'frame', viewerId: 'viewer_a', pageId: 'page-1', seq: 2 });
    expect(receivedB).toHaveLength(1);

    refA.release();
    refB.release();
  });

  it('supports legacy PoChannelsContract clients with bounded pollFrames fallback without ephemeral payloads', async () => {
    const harness = await createLoopbackHarness();
    cleanups.push(harness.cleanup);

    const conn = await harness.connectClient({
      authorizeInteract: () => true,
    });
    const ref = conn.client.hold(PoChannelsContract, { sessionId: 's1' });
    await ref.ready;

    expect(ref.latest.value?.legacy_status).toEqual({ ok: true, mode: 'legacy' });
    expect(ref.latest.value?.[browseLiveFrameChannelType]).toBeUndefined();

    const replies: BrowseFrameOutput[] = [];
    const fetchFrame = vi.fn(async (since: number | undefined, signal: AbortSignal): Promise<BrowseFrameOutput> => {
      expect(signal.aborted).toBe(false);
      const result = await harness.daemon.fetchFrame('po-s1', 'page-legacy', 'jpeg', since);
      if (result.state === 'ok') {
        return {
          state: 'ok',
          src: 'data:' + result.contentType + ';base64,' + Buffer.from(result.bytes).toString('base64'),
          ...(result.seq === undefined ? {} : { seq: result.seq }),
        };
      }
      return result;
    });
    const stopPoll = pollFrames(fetchFrame, (reply) => replies.push(reply));
    await vi.waitFor(() => expect(replies.length).toBeGreaterThanOrEqual(2));
    stopPoll();

    expect(replies[0]?.state).toBe('ok');
    expect(replies[1]?.state).toBe('unchanged');
    ref.release();
  });

  it('signals end cleanly when paired with a legacy server lacking subscribeFrames', async () => {
    const harness = await createLoopbackHarness({ omitSubscribeFrames: true });
    cleanups.push(harness.cleanup);

    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'legacy-srv', orgIncarnation: 1 };
    const client = makePairedClientMeta('dev-l', 'tab-l', 'web');
    const identity = poHubMediaIdentity(actor, 'host-1')!;
    const conn = await harness.connectClient({
      client,
      humanActor: actor,
      mediaIdentity: identity,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const ref = conn.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    await ref.ready;

    const seen: BrowseLiveFrameServerPayload[] = [];
    ref.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) seen.push(parsed);
    });

    await ref.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'page-legacy', viewerId: 'viewer_legacy' },
    });

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ v: 1, kind: 'end', viewerId: 'viewer_legacy', pageId: 'page-legacy' });
    expect(harness.captures).toHaveLength(0);
    ref.release();
  });

  it('stops frames immediately on permission revocation, viewer revocation, and registration rotation', async () => {
    const harness = await createLoopbackHarness();
    cleanups.push(harness.cleanup);

    let aliceInteract = true;
    const actorA = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorB = { kind: 'member' as const, issuer: 'issuer', subject: 'bob', orgIncarnation: 1 };
    const clientA = makePairedClientMeta('dev-rev-a', 'tab-a', 'web');
    const clientB = makePairedClientMeta('dev-rev-b', 'tab-b', 'ios');
    const identityA = poHubMediaIdentity(actorA, 'host-1')!;
    const identityB = poHubMediaIdentity(actorB, 'host-1')!;

    const connA = await harness.connectClient({
      client: clientA,
      humanActor: actorA,
      mediaIdentity: identityA,
      viewerIdentity: { userId: 'alice', sessionEpoch: 1 } as never,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => aliceInteract,
    });
    const connB = await harness.connectClient({
      client: clientB,
      humanActor: actorB,
      mediaIdentity: identityB,
      viewerIdentity: { userId: 'bob', sessionEpoch: 1 } as never,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const refA = connA.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    const refB = connB.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    await Promise.all([refA.ready, refB.ready]);

    const receivedA: BrowseLiveFrameServerPayload[] = [];
    const receivedB: BrowseLiveFrameServerPayload[] = [];
    refA.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) receivedA.push(parsed);
    });
    refB.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) receivedB.push(parsed);
    });

    await refA.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'page-1', viewerId: 'viewer_a' },
    });
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'page-2', viewerId: 'viewer_b' },
    });
    await vi.waitFor(() => expect(harness.captures).toHaveLength(2));

    const capA = harness.captures.find((c) => c.pageId === 'page-1')!;
    const capB = harness.captures.find((c) => c.pageId === 'page-2')!;
    capA.offer(1, () => makeFrameBytes('a1'));
    capB.offer(1, () => makeFrameBytes('b1'));
    await vi.waitFor(() => {
      expect(receivedA).toHaveLength(1);
      expect(receivedB).toHaveLength(1);
    });

    // Rotate client A's media registration and revoke Alice's interact permission.
    const oldReg = harness.protocol.resolveMediaRegistration(identityA, clientA, 's1');
    const rotated = harness.protocol.resolveMediaRegistration(identityA, clientA, 's1', true);
    expect(rotated?.registrationGeneration).toBeGreaterThan(oldReg?.registrationGeneration ?? 0);

    aliceInteract = false;
    harness.protocol.reauthorize();
    capA.offer(2, () => makeFrameBytes('a-should-drop'));
    await vi.waitFor(() => expect(capA.signal.aborted).toBe(true));
    expect(receivedA).toHaveLength(1);

    // Revoking Alice's viewer connection must not disrupt Bob's healthy stream.
    harness.protocol.revokeViewer((viewer) => (viewer as { userId?: string }).userId === 'alice', 4403, 'revoked');
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'ack', pageId: 'page-2', viewerId: 'viewer_b', seq: 1 },
    });
    capB.offer(2, () => makeFrameBytes('b2'));
    await vi.waitFor(() => expect(receivedB).toHaveLength(2));
    expect(receivedB[1]).toMatchObject({ kind: 'frame', viewerId: 'viewer_b', seq: 2 });

    refA.release();
    refB.release();
  });

  it('rejects forwarded subscribe spoofing and unsupported payload versions without starting captures', async () => {
    const harness = await createLoopbackHarness();
    cleanups.push(harness.cleanup);

    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'spoof-test', orgIncarnation: 1 };
    const client = makePairedClientMeta('dev-s', 'tab-s', 'web');
    const identity = poHubMediaIdentity(actor, 'host-1')!;
    const conn = await harness.connectClient({
      client,
      humanActor: actor,
      mediaIdentity: identity,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const ref = conn.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    await ref.ready;

    // Forwarded frame strips mediaRegistration at headlessSessionStreams.
    await ref.receive({
      type: browseLiveFrameChannelType,
      payload: {
        poProtocolForward: {
          payload: { v: 1, action: 'subscribe', pageId: 'page-spoof', viewerId: 'viewer_spoof' },
        },
      },
    });
    // Unsupported future protocol version v: 2 must be ignored.
    await ref.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 2, action: 'subscribe', pageId: 'page-v2', viewerId: 'viewer_v2' },
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.captures).toHaveLength(0);
    ref.release();
  });

  it('falls back to polling when a legacy server lacks the browse_live_frame channel', async () => {
    const harness = await createLoopbackHarness({ includeLiveFrameChannel: false });
    cleanups.push(harness.cleanup);

    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const conn = await harness.connectClient({
      client: makePairedClientMeta('dev-no-ch', 'tab-1', 'web'),
      humanActor: actor,
      mediaIdentity: poHubMediaIdentity(actor, 'host-1')!,
      viewerIdentity: { userId: 'alice', sessionEpoch: 1 } as never,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const ref = conn.client.hold(PoChannelsSelectContract, {
      sessionId: 's1',
      types: [browseLiveFrameChannelType],
    });
    await ref.ready;

    const registry = createLiveFrameRegistry();
    const sentActions: string[] = [];
    const deliveries: Promise<unknown[]>[] = [];
    const frames: Array<{ src: string; seq?: number; live: boolean }> = [];
    const pollSignals: AbortSignal[] = [];
    const unsubLatest = ref.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) registry.dispatch('s1', parsed);
    });

    const sub = subscribeLiveFrames({
      pageId: 'page-legacy-ch',
      viewerId: 'viewer_legacy_ch',
      fallbackMs: 50,
      send: (payload) => {
        sentActions.push(payload.action);
        deliveries.push(
          ref.receive({ type: browseLiveFrameChannelType, payload: { ...payload } }).then(
            () => [],
            (error: unknown) => [error],
          ),
        );
        return true;
      },
      listen: (viewerId, onPayload) => registry.subscribe('s1', viewerId, onPayload),
      fetchFrame: async (since, signal) => {
        pollSignals.push(signal);
        const reply = await harness.daemon.fetchFrame('po-s1', 'page-legacy-ch', 'jpeg', since);
        if (reply.state === 'ok') {
          return {
            state: 'ok',
            seq: reply.seq,
            src: 'data:image/jpeg;base64,' + Buffer.from(reply.bytes).toString('base64'),
          };
        }
        return { state: 'unchanged', seq: since ?? 1 };
      },
      onFrame: (frame) => frames.push(frame),
    });

    await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 2_000 });
    expect(frames[0]?.live).toBe(false);
    expect(sentActions).toEqual(['subscribe', 'unsubscribe']);
    expect(registry.size()).toBe(0);
    expect(harness.captures).toHaveLength(0);

    sub.stop();
    expect((await Promise.all(deliveries)).flat()).toEqual([]);
    expect(pollSignals.length).toBeGreaterThan(0);
    expect(pollSignals.every((signal) => signal.aborted)).toBe(true);
    unsubLatest();
    ref.release();
  });

  it('times out a slow unACKed viewer without stalling a healthy viewer on the same page', async () => {
    const harness = await createLoopbackHarness({ ackTimeoutMs: 500 });
    cleanups.push(harness.cleanup);

    const actorA = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorB = { kind: 'member' as const, issuer: 'issuer', subject: 'bob', orgIncarnation: 1 };
    const connA = await harness.connectClient({
      client: makePairedClientMeta('dev-slow', 'tab-a', 'web'),
      humanActor: actorA,
      mediaIdentity: poHubMediaIdentity(actorA, 'host-1')!,
      viewerIdentity: { userId: 'alice', sessionEpoch: 1 } as never,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });
    const connB = await harness.connectClient({
      client: makePairedClientMeta('dev-fast', 'tab-b', 'ios'),
      humanActor: actorB,
      mediaIdentity: poHubMediaIdentity(actorB, 'host-1')!,
      viewerIdentity: { userId: 'bob', sessionEpoch: 1 } as never,
      authorizeSessionOwner: async () => true,
      authorizeInteract: () => true,
    });

    const refA = connA.client.hold(PoChannelsSelectContract, { sessionId: 's1', types: [browseLiveFrameChannelType] });
    const refB = connB.client.hold(PoChannelsSelectContract, { sessionId: 's1', types: [browseLiveFrameChannelType] });
    await Promise.all([refA.ready, refB.ready]);

    const receivedA: BrowseLiveFrameServerPayload[] = [];
    const receivedB: BrowseLiveFrameServerPayload[] = [];
    refA.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) receivedA.push(parsed);
    });
    refB.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) receivedB.push(parsed);
    });

    await refA.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'shared-page', viewerId: 'viewer_slow' },
    });
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'shared-page', viewerId: 'viewer_fast' },
    });
    await vi.waitFor(() => expect(harness.captures).toHaveLength(2));

    const [capA, capB] = harness.captures;
    capA!.offer(1, () => makeFrameBytes('a1'));
    capB!.offer(1, () => makeFrameBytes('b1'));
    await vi.waitFor(() => {
      expect(receivedA.some((p) => p.kind === 'frame' && p.seq === 1)).toBe(true);
      expect(receivedB.some((p) => p.kind === 'frame' && p.seq === 1)).toBe(true);
    });

    // Viewer A pauses (never ACKs). Viewer B ACKs promptly and keeps receiving frames.
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'ack', pageId: 'shared-page', viewerId: 'viewer_fast', seq: 1 },
    });
    capA!.offer(2, () => makeFrameBytes('a2'));
    capB!.offer(2, () => makeFrameBytes('b2'));
    await vi.waitFor(() => expect(receivedB.some((p) => p.kind === 'frame' && p.seq === 2)).toBe(true));
    expect(receivedA.filter((p) => p.kind === 'frame')).toHaveLength(1);
    await refB.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'ack', pageId: 'shared-page', viewerId: 'viewer_fast', seq: 2 },
    });
    await vi.waitFor(() => expect(receivedA.some((p) => p.kind === 'end')).toBe(true), { timeout: 2_000 });
    expect(capA!.signal.aborted).toBe(true);
    expect(capB!.signal.aborted).toBe(false);

    capB!.offer(3, () => makeFrameBytes('b3'));
    await vi.waitFor(() => expect(receivedB.some((p) => p.kind === 'frame' && p.seq === 3)).toBe(true));

    refA.release();
    refB.release();
  });

  it('starts zero captures if authorization is revoked before pending authorizeSessionOwner resolves', async () => {
    const harness = await createLoopbackHarness();
    cleanups.push(harness.cleanup);

    let resolveAuth!: (allowed: boolean) => void;
    const authorizeInteract = vi.fn(() => true);
    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const conn = await harness.connectClient(
      {
        client: makePairedClientMeta('dev-race-rev', 'tab-1', 'web'),
        humanActor: actor,
        mediaIdentity: poHubMediaIdentity(actor, 'host-1')!,
        viewerIdentity: { userId: 'alice', sessionEpoch: 1 } as never,
        authorizeSessionOwner: () =>
          new Promise<boolean>((resolve) => {
            resolveAuth = resolve;
          }),
        authorizeInteract,
      },
      { clientId: 'race-rev' },
    );

    const ref = conn.client.hold(PoChannelsSelectContract, { sessionId: 's1', types: [browseLiveFrameChannelType] });
    await ref.ready;

    const received: BrowseLiveFrameServerPayload[] = [];
    ref.latest.subscribe((latest) => {
      const parsed = parseBrowseLiveFrame(latest?.[browseLiveFrameChannelType]);
      if (parsed) received.push(parsed);
    });

    await ref.receive({
      type: browseLiveFrameChannelType,
      payload: { v: 1, action: 'subscribe', pageId: 'secret-page', viewerId: 'viewer_race' },
    });
    await vi.waitFor(() => expect(resolveAuth).toBeDefined());
    expect(harness.captures).toHaveLength(0);

    // Revoke before the pending owner check resolves.
    resolveAuth(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(harness.captures).toHaveLength(0);
    expect(received).toHaveLength(0);

    // Re-subscribe under the now-revoked access also starts zero captures.
    authorizeInteract.mockClear().mockReturnValue(false);
    await expect(
      ref.receive({
        type: browseLiveFrameChannelType,
        payload: { v: 1, action: 'subscribe', pageId: 'secret-page', viewerId: 'viewer_retry' },
      }),
    ).rejects.toThrow('You can view this session, but not act in it.');
    expect(authorizeInteract).toHaveBeenCalled();
    expect(harness.captures).toHaveLength(0);
    expect(received).toHaveLength(0);

    ref.release();
  });

  it('surfaces UPDATE_REQUIRED when client and server protocol versions mismatch', async () => {
    const server = poProtocol.createServer({ name: 'version-mismatch' });
    server.serve(PoHubContract, () => {
      throw new PoProtocolError({
        code: UPDATE_REQUIRED,
        message: 'Client protocol v0 is no longer supported; update required.',
      });
    });

    const socketCleanups: Array<() => void> = [];
    const tcpServer = net.createServer((socket) => {
      const serverLink = attachNdjsonSocket(socket, true);
      socketCleanups.push(serverLink.close);
      server.accept(serverLink.link, { connectionId: 'version-mismatch' });
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', () => resolve()));
    const address = tcpServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');

    const client = createProtocolClient({
      openLink: async () => {
        const socket = net.connect(address.port, '127.0.0.1');
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('error', reject);
        });
        const clientLink = attachNdjsonSocket(socket, false);
        socketCleanups.push(clientLink.close);
        return clientLink.link;
      },
    });

    cleanups.push(async () => {
      client.dispose();
      for (const close of socketCleanups) close();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    });

    await client.connect();
    const ref = client.hold(PoHubContract, {});
    await vi.waitFor(() => expect(ref.error).toBeDefined());
    expect(isUpdateRequired(ref.error)).toBe(true);
    ref.release();
  });
});
