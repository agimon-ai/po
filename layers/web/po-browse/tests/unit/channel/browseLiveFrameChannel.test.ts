import type {
  PoHubChannelConnection,
  PoHubChannelHost,
  PoHubMediaRegistration,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIVE_VIEW_CLIENT_EVENT } from '../../../src/constants/poBrowse';
import {
  ACK_TIMEOUT_MS,
  ACTIVE_INTERVAL_MS,
  browseLiveFrameChannelType,
  createBrowseLiveFrameChannel,
  IDLE_INTERVAL_MS,
  INTERACT_BOOST_MS,
  MAX_VIEWERS_PER_HOST,
  MAX_VIEWERS_PER_PAGE,
  type BrowseLiveFrameChannelOptions,
} from '../../../src/extensions/workspaces/sessions/(backend)/channel/_lib/browse-live-frame.server';
import {
  createLiveFrameRegistry,
  parseBrowseLiveFrame,
  subscribeLiveFrames,
} from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/browseLive';
import type { DaemonClient } from '../../../src/services/daemonClient';

const scope = { sessionId: 's1', cwd: '/repo' } as PoHubSessionScope;

type OfferFn = (seq: number, read: () => Uint8Array | undefined) => void;

interface ActiveCapture {
  owner: string;
  pageId: string;
  signal: AbortSignal;
  offer: OfferFn;
  resolve: () => void;
  reject: (err: unknown) => void;
}

function makeRegistration(connId: string, overrides: Partial<PoHubMediaRegistration> = {}): PoHubMediaRegistration {
  return {
    verifiedPrincipal: JSON.stringify(['host_owner', 'h1']),
    originHostId: 'h1',
    registrationId: 'reg-' + connId,
    registrationGeneration: 1,
    logicalDeviceId: 'dev-' + connId,
    instanceId: 'inst-' + connId,
    hubConnectionId: connId,
    mediaConnectionId: 'media-' + connId,
    ...overrides,
  };
}

function makeConnection(
  connId: string,
  opts: { registration?: PoHubMediaRegistration | null; canInteract?: boolean } = {},
): PoHubChannelConnection {
  const registration = opts.registration === null ? undefined : (opts.registration ?? makeRegistration(connId));
  return {
    connectionId: connId,
    mediaRegistration: registration,
    canInteract: () => opts.canInteract ?? true,
  };
}

function setup(
  options: {
    client?: DaemonClient | null;
    channelOptions?: Omit<BrowseLiveFrameChannelOptions, 'client' | 'now'>;
    publishOk?: boolean;
  } = {},
) {
  let clock = 1_000_000;
  const captures: ActiveCapture[] = [];
  const connections = new Map<string, PoHubChannelConnection>();
  const eventListeners = new Map<string, (value: unknown) => void>();

  const defaultClient: DaemonClient = {
    contained: false,
    listBrowsers: vi.fn(async () => []),
    fetchFrame: vi.fn(),
    closePage: vi.fn(),
    interact: vi.fn(),
    subscribeFrames: vi.fn((owner, pageId, signal, offer) => {
      return new Promise<void>((resolve, reject) => {
        captures.push({ owner, pageId, signal, offer, resolve, reject });
      });
    }),
  };

  const publish = vi.fn();
  const publishState = { ok: options.publishOk ?? true };
  const publishToConnection = vi.fn(
    (_connectionId: string, _sessionId: string, _payload: unknown, _registration?: PoHubMediaRegistration) =>
      publishState.ok,
  );
  const onNotice = vi.fn();

  const host = {
    publish,
    publishToConnection,
    onNotice,
    mediaConnection: (registration: PoHubMediaRegistration) => {
      const conn = connections.get(registration.hubConnectionId);
      if (!conn?.mediaRegistration) return undefined;
      if (conn.mediaRegistration.registrationId !== registration.registrationId) return undefined;
      if (conn.mediaRegistration.registrationGeneration !== registration.registrationGeneration) return undefined;
      return conn;
    },
    directEvents: {
      subscribe: (type: string, sessionId: string, listener: (value: unknown) => void) => {
        const key = type + ':' + sessionId;
        eventListeners.set(key, listener);
        return () => {
          if (eventListeners.get(key) === listener) eventListeners.delete(key);
        };
      },
    },
  } as unknown as PoHubChannelHost;

  const channel = createBrowseLiveFrameChannel({
    ...(options.client === null ? {} : { client: options.client ?? defaultClient }),
    now: () => clock,
    ...options.channelOptions,
  });
  const source = channel.start(host);
  source.sessionAdded!(scope);

  const registerConn = (
    connId: string,
    opts?: { registration?: PoHubMediaRegistration | null; canInteract?: boolean },
  ) => {
    const conn = makeConnection(connId, opts);
    connections.set(connId, conn);
    return conn;
  };

  const emitClient = (sessionId: string, client: DaemonClient) => {
    eventListeners.get(LIVE_VIEW_CLIENT_EVENT + ':' + sessionId)?.(client);
  };

  const advance = async (ms: number) => {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };

  return {
    channel,
    source,
    host,
    defaultClient,
    captures,
    connections,
    publish,
    publishToConnection,
    publishState,
    onNotice,
    registerConn,
    emitClient,
    advance,
    setNow: (t: number) => {
      clock = t;
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('browse_live_frame targeted channel', () => {
  it('round trips decoded credit and resumes polling after the transport drops', async () => {
    const ctx = setup();
    const conn = ctx.registerConn('c1');
    const registry = createLiveFrameRegistry();
    const fetchFrame = vi.fn(async () => ({ state: 'unchanged' as const, seq: 1 }));
    const onFrame = vi.fn();
    ctx.publishToConnection.mockImplementation((_connectionId, sessionId, payload) => {
      const parsed = parseBrowseLiveFrame(payload);
      if (!parsed) throw new Error('Invalid live payload');
      registry.dispatch(sessionId, parsed);
      return true;
    });
    const viewer = subscribeLiveFrames({
      pageId: 'p1',
      fetchFrame,
      onFrame,
      listen: (id, handler) => registry.subscribe('s1', id, handler),
      send: (payload) => {
        ctx.channel.receive!(scope, payload, conn);
        return true;
      },
    });
    const capture = ctx.captures[0]!;
    capture.offer(1, () => Uint8Array.of(1));
    capture.offer(2, () => Uint8Array.of(2));
    capture.offer(3, () => Uint8Array.of(3));
    await ctx.advance(2100);
    expect(onFrame).toHaveBeenCalledOnce();
    expect(fetchFrame).not.toHaveBeenCalled();
    viewer.ack();
    expect(onFrame.mock.calls.map(([frame]) => frame.seq)).toEqual([1, 3]);
    registry.drop('s1');
    expect(fetchFrame).toHaveBeenCalledOnce();
    viewer.stop();
    ctx.source.close();
    await ctx.advance(3000);
    expect(fetchFrame).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps synchronous push active until its decode credit cannot be sent', async () => {
    const registry = createLiveFrameRegistry();
    const fetchFrame = vi.fn(async () => ({ state: 'unchanged' as const, seq: 1 }));
    const viewer = subscribeLiveFrames({
      pageId: 'p1',
      listen: (id, listener) => registry.subscribe('s', id, listener),
      send: ({ viewerId, pageId, action }) => {
        if (action === 'subscribe') {
          registry.dispatch('s', { v: 1, kind: 'frame', viewerId, pageId, seq: 1, jpeg: 'AA==' });
        }
        return action !== 'ack';
      },
      fetchFrame,
      onFrame: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(2100);
    expect(fetchFrame).not.toHaveBeenCalled();
    viewer.ack();
    expect(fetchFrame).toHaveBeenCalledOnce();
    viewer.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('unsubscribes an unanswered capability probe before polling an older server', async () => {
    const send = vi.fn(() => true);
    const detach = vi.fn();
    const fetchFrame = vi.fn(async () => ({ state: 'unchanged' as const, seq: 1 }));
    const viewer = subscribeLiveFrames({ pageId: 'p1', send, listen: () => detach, fetchFrame, onFrame: vi.fn() });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchFrame).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'unsubscribe' }));
    expect(detach).toHaveBeenCalledOnce();
    expect(fetchFrame).toHaveBeenCalledOnce();
    viewer.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('ends a failed read without exposing the frame or error details', () => {
    const ctx = setup();
    const conn = ctx.registerConn('c1');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, conn);
    ctx.captures[0]!.offer(1, () => {
      throw new Error('private detail');
    });
    expect(ctx.captures[0]!.signal.aborted).toBe(true);
    expect(ctx.onNotice).toHaveBeenCalledWith('Browse live frame read failed; returning to polling.');
    expect(ctx.publishToConnection.mock.calls.map((call) => call[2])).toEqual([
      { v: 1, kind: 'end', pageId: 'p1', viewerId: 'v1' },
    ]);
    ctx.source.close();
  });
  it('configures targeted_ephemeral mode with no initial payload and never broadcasts', () => {
    const ctx = setup();
    expect(ctx.channel.frameType).toBe(browseLiveFrameChannelType);
    expect(ctx.channel.frameType).toBe('browse_live_frame');
    expect(ctx.channel.deliveryMode).toBe('targeted_ephemeral');
    expect(ctx.channel.perConnection).toBe(true);
    expect(ctx.source.payloadFor(scope)).toBeUndefined();

    const conn = ctx.registerConn('c1');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, conn);
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    ctx.captures[0]!.offer(1, () => bytes);

    expect(ctx.publish).not.toHaveBeenCalled();
    expect(ctx.publishToConnection).toHaveBeenCalledOnce();
    expect(ctx.publishToConnection).toHaveBeenCalledWith(
      'c1',
      's1',
      {
        v: 1,
        kind: 'frame',
        viewerId: 'v1',
        pageId: 'p1',
        seq: 1,
        jpeg: Buffer.from(bytes).toString('base64'),
      },
      conn.mediaRegistration,
    );
    expect(ctx.captures[0]!.owner).toBe('po-s1');
    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects untrusted registrations and unauthorized connections', async () => {
    const ctx = setup();
    const noReg = makeConnection('c-none', { registration: null });
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, noReg);

    const mismatched = makeConnection('c-mis', { registration: makeRegistration('other') });
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v2' }, mismatched);

    const denied = ctx.registerConn('c-denied', { canInteract: false });
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v3' }, denied);

    const ownerDenied = ctx.registerConn('c-owner-denied', {
      registration: makeRegistration('c-owner-denied', {
        authorizeSessionOwner: async () => false,
      }),
    });
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v4' }, ownerDenied);
    await Promise.resolve();

    expect(ctx.defaultClient.subscribeFrames).not.toHaveBeenCalled();
    expect(ctx.publishToConnection).not.toHaveBeenCalled();
    ctx.source.close();
  });

  it('rejects invalid client payloads', () => {
    const ctx = setup();
    const conn = ctx.registerConn('c1');

    const badPayloads = [
      null,
      { v: 2, action: 'subscribe', pageId: 'p1', viewerId: 'v1' },
      { v: 1, action: 'unknown', pageId: 'p1', viewerId: 'v1' },
      { v: 1, action: 'subscribe', pageId: '', viewerId: 'v1' },
      { v: 1, action: 'subscribe', pageId: 'p1\n', viewerId: 'v1' },
      { v: 1, action: 'subscribe', pageId: 'p1', viewerId: '' },
      { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'a'.repeat(81) },
      { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'bad id!' },
      { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1' },
      { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: -1 },
      { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 1.5 },
    ];
    for (const payload of badPayloads) {
      ctx.channel.receive!(scope, payload, conn);
    }
    expect(ctx.defaultClient.subscribeFrames).not.toHaveBeenCalled();
    ctx.source.close();
  });

  it('reads bytes lazily immediately before publish and keeps only the latest pending offer', async () => {
    const ctx = setup();
    const conn = ctx.registerConn('c1');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, conn);

    const read1 = vi.fn(() => new Uint8Array([1]));
    const read2 = vi.fn(() => new Uint8Array([2]));
    const read3 = vi.fn(() => new Uint8Array([3]));

    ctx.captures[0]!.offer(1, read1);
    expect(read1).toHaveBeenCalledOnce();
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(1);

    // While seq 1 is in-flight, offer seq 2 and seq 3: neither should be read yet.
    ctx.captures[0]!.offer(2, read2);
    ctx.captures[0]!.offer(3, read3);
    expect(read2).not.toHaveBeenCalled();
    expect(read3).not.toHaveBeenCalled();

    // ACK seq 1 immediately: still within idle interval (500ms), so seq 3 waits.
    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 1 }, conn);
    expect(read3).not.toHaveBeenCalled();

    await ctx.advance(IDLE_INTERVAL_MS);
    expect(read2).not.toHaveBeenCalled();
    expect(read3).toHaveBeenCalledOnce();
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(2);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      expect.objectContaining({ kind: 'frame', seq: 3, jpeg: Buffer.from([3]).toString('base64') }),
      conn.mediaRegistration,
    );
    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ramps from 2 FPS idle to 10 FPS on interact and falls back after boost window', async () => {
    const ctx = setup();
    const conn = ctx.registerConn('c1');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, conn);

    ctx.captures[0]!.offer(1, () => new Uint8Array([1]));
    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 1 }, conn);

    // Pending frame waits on 500ms idle timer; interact boosts immediately after 100ms.
    ctx.captures[0]!.offer(2, () => new Uint8Array([2]));
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(1);

    await ctx.advance(ACTIVE_INTERVAL_MS);
    ctx.channel.receive!(scope, { v: 1, action: 'interact', pageId: 'p1', viewerId: 'v1' }, conn);
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(2);

    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 2 }, conn);
    ctx.captures[0]!.offer(3, () => new Uint8Array([3]));
    await ctx.advance(ACTIVE_INTERVAL_MS);
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(3);

    // After boost expires, pacing drops back to IDLE_INTERVAL_MS.
    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 3 }, conn);
    await ctx.advance(INTERACT_BOOST_MS);
    ctx.captures[0]!.offer(4, () => new Uint8Array([4]));
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(4);

    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 4 }, conn);
    ctx.captures[0]!.offer(5, () => new Uint8Array([5]));
    await ctx.advance(ACTIVE_INTERVAL_MS);
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(4);
    await ctx.advance(IDLE_INTERVAL_MS - ACTIVE_INTERVAL_MS);
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(5);

    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends end immediately when subscribeFrames is absent or resolves on invalidation', async () => {
    const noPushClient: DaemonClient = {
      contained: false,
      listBrowsers: vi.fn(async () => []),
      fetchFrame: vi.fn(),
      closePage: vi.fn(),
      interact: vi.fn(),
    };
    const ctx = setup({ client: null });
    const conn = ctx.registerConn('c1');

    // No client bound yet
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v0' }, conn);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'v0', pageId: 'p1' },
      conn.mediaRegistration,
    );

    // Push disabled client
    ctx.emitClient('s1', noPushClient);
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, conn);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'v1', pageId: 'p1' },
      conn.mediaRegistration,
    );

    // Push enabled client that resolves on invalidation
    ctx.emitClient('s1', ctx.defaultClient);
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v2' }, conn);
    expect(ctx.captures).toHaveLength(1);
    ctx.captures[0]!.resolve();
    await Promise.resolve();
    expect(ctx.captures[0]!.signal.aborted).toBe(true);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'v2', pageId: 'p1' },
      conn.mediaRegistration,
    );
    ctx.source.close();
  });

  it('prevents cross-connection control and revokes immediately when access drops', () => {
    const ctx = setup();
    const connA = ctx.registerConn('cA');
    const connB = ctx.registerConn('cB');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, connA);
    ctx.captures[0]!.offer(1, () => new Uint8Array([1]));

    // Connection B cannot ACK or unsubscribe connection A's viewer
    ctx.channel.receive!(scope, { v: 1, action: 'ack', pageId: 'p1', viewerId: 'v1', seq: 1 }, connB);
    ctx.channel.receive!(scope, { v: 1, action: 'unsubscribe', pageId: 'p1', viewerId: 'v1' }, connB);
    expect(ctx.captures[0]!.signal.aborted).toBe(false);

    // Revoke A's access; next offer aborts and does not read bytes
    ctx.connections.set('cA', makeConnection('cA', { registration: connA.mediaRegistration, canInteract: false }));
    const lateRead = vi.fn(() => new Uint8Array([2]));
    ctx.captures[0]!.offer(2, lateRead);
    expect(lateRead).not.toHaveBeenCalled();
    expect(ctx.captures[0]!.signal.aborted).toBe(true);
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(1);
    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces ACK timeout, per-page/host viewer limits, and byte budgets', async () => {
    const ctx = setup({
      channelOptions: { maxJpegBytes: 4, maxInFlightBytes: 8 },
    });

    // Oversized frame is dropped without ending subscription
    const c1 = ctx.registerConn('c1');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-big', viewerId: 'v-big' }, c1);
    ctx.captures[0]!.offer(1, () => new Uint8Array([1, 2, 3, 4, 5]));
    expect(ctx.publishToConnection).not.toHaveBeenCalled();
    expect(ctx.onNotice).toHaveBeenCalledOnce();
    expect(ctx.captures[0]!.signal.aborted).toBe(false);

    // Valid frame times out after ACK_TIMEOUT_MS
    ctx.captures[0]!.offer(2, () => new Uint8Array([1, 2, 3, 4]));
    expect(ctx.publishToConnection).toHaveBeenCalledTimes(1);
    await ctx.advance(ACK_TIMEOUT_MS);
    expect(ctx.captures[0]!.signal.aborted).toBe(true);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'v-big', pageId: 'p-big' },
      c1.mediaRegistration,
    );

    // Per-page limit (MAX_VIEWERS_PER_PAGE = 4)
    ctx.publishToConnection.mockClear();
    for (let i = 0; i < MAX_VIEWERS_PER_PAGE; i += 1) {
      ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-limit', viewerId: 'vp-' + i }, c1);
    }
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-limit', viewerId: 'vp-overflow' }, c1);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'vp-overflow', pageId: 'p-limit' },
      c1.mediaRegistration,
    );

    // Duplicate viewerId on same connection is rejected
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-other', viewerId: 'vp-0' }, c1);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c1',
      's1',
      { v: 1, kind: 'end', viewerId: 'vp-0', pageId: 'p-other' },
      c1.mediaRegistration,
    );

    // Per-host limit (MAX_VIEWERS_PER_HOST = 32)
    let created = MAX_VIEWERS_PER_PAGE;
    let pageIdx = 0;
    while (created < MAX_VIEWERS_PER_HOST) {
      const conn = ctx.registerConn('ch-' + created);
      ctx.channel.receive!(
        scope,
        { v: 1, action: 'subscribe', pageId: 'ph-' + pageIdx, viewerId: 'vh-' + created },
        conn,
      );
      created += 1;
      if (created % MAX_VIEWERS_PER_PAGE === 0) pageIdx += 1;
    }
    const extra = ctx.registerConn('ch-extra');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'ph-extra', viewerId: 'vh-extra' }, extra);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'ch-extra',
      's1',
      { v: 1, kind: 'end', viewerId: 'vh-extra', pageId: 'ph-extra' },
      extra.mediaRegistration,
    );

    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts on disconnect, session removal, and publishToConnection returning false', () => {
    const ctx = setup();
    const c1 = ctx.registerConn('c1');
    const c2 = ctx.registerConn('c2');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p1', viewerId: 'v1' }, c1);
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p2', viewerId: 'v2' }, c2);

    ctx.channel.disconnected!(c1);
    expect(ctx.captures[0]!.signal.aborted).toBe(true);
    expect(ctx.captures[1]!.signal.aborted).toBe(false);

    ctx.publishState.ok = false;
    ctx.captures[1]!.offer(1, () => new Uint8Array([9]));
    expect(ctx.captures[1]!.signal.aborted).toBe(true);

    ctx.source.sessionRemoved!('s1');
    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a paused subscriber from buffering or slowing a healthy viewer on the same page', async () => {
    const ctx = setup();
    const pausedConn = ctx.registerConn('c-paused');
    const healthyConn = ctx.registerConn('c-healthy');
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-shared', viewerId: 'v-paused' }, pausedConn);
    ctx.channel.receive!(scope, { v: 1, action: 'subscribe', pageId: 'p-shared', viewerId: 'v-healthy' }, healthyConn);

    const pausedCapture = ctx.captures[0]!;
    const healthyCapture = ctx.captures[1]!;
    const pausedReads: number[] = [];
    const healthyReads: number[] = [];

    // Initial frame delivered to both viewers
    pausedCapture.offer(1, () => {
      pausedReads.push(1);
      return new Uint8Array([1]);
    });
    healthyCapture.offer(1, () => {
      healthyReads.push(1);
      return new Uint8Array([1]);
    });
    expect(pausedReads).toEqual([1]);
    expect(healthyReads).toEqual([1]);

    // Paused viewer never ACKs; healthy viewer keeps advancing at normal pace
    for (let seq = 2; seq <= 4; seq += 1) {
      await ctx.advance(IDLE_INTERVAL_MS);
      pausedCapture.offer(seq, () => {
        pausedReads.push(seq);
        return new Uint8Array([seq]);
      });
      healthyCapture.offer(seq, () => {
        healthyReads.push(seq);
        return new Uint8Array([seq]);
      });
      ctx.channel.receive!(
        scope,
        { v: 1, action: 'ack', pageId: 'p-shared', viewerId: 'v-healthy', seq: seq - 1 },
        healthyConn,
      );
    }

    // Overwritten offers for the paused viewer were never materialized or buffered
    expect(pausedReads).toEqual([1]);
    expect(healthyReads).toEqual([1, 2, 3, 4]);
    expect(pausedCapture.signal.aborted).toBe(false);
    expect(healthyCapture.signal.aborted).toBe(false);

    // Paused viewer times out and ends; healthy viewer continues receiving frames unaffected
    ctx.channel.receive!(
      scope,
      { v: 1, action: 'ack', pageId: 'p-shared', viewerId: 'v-healthy', seq: 4 },
      healthyConn,
    );
    await ctx.advance(ACK_TIMEOUT_MS);
    expect(pausedCapture.signal.aborted).toBe(true);
    expect(healthyCapture.signal.aborted).toBe(false);

    healthyCapture.offer(5, () => {
      healthyReads.push(5);
      return new Uint8Array([5]);
    });
    expect(healthyReads).toEqual([1, 2, 3, 4, 5]);
    expect(ctx.publishToConnection).toHaveBeenLastCalledWith(
      'c-healthy',
      's1',
      expect.objectContaining({ kind: 'frame', viewerId: 'v-healthy', pageId: 'p-shared', seq: 5 }),
      healthyConn.mediaRegistration,
    );

    ctx.source.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
