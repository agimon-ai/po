import {
  PoChannelsContract,
  PoChannelsSelectContract,
  PoHubAccessContract,
  PoHubAssistantSettingsContract,
  PoHubContract,
  PoHubLifecycleContract,
  type HubLifecycleSnapshot,
  PoHubRevisionsContract,
  PoProtocolError,
  PoThreadContract,
  UPDATE_REQUIRED,
  type PoRefStatus as RefStatus,
  type ProtocolClient,
} from '@agimon-ai/po-core/sessionProtocol';
import { hubRevision, workspaceRevisionTopic } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import {
  createProtocolHubSocket,
  hubReconnectPhase,
  setSelectiveActivityEnabled,
  subscribeHubAccessOwnerChange,
  subscribeNetworkDeliveries,
  watchHubAccess,
  watchHubAssistantSettings,
  watchHubLifecycle,
  type HubAssistantSettingsEntry,
  type SessionSocketHandlers,
} from '../../src/web/lib/protocolHubSocket';
import { pauseReconnects, resumeReconnects } from '../../src/web/lib/reconnectSupervisor';
import {
  applySessionAssistantSettings,
  applySessionLifecycleSnapshot,
  applySessionsSnapshot,
  applySessionUpsert,
  markSocketClosed,
  resetSessions,
  sessionsStore,
} from '../../src/web/stores/sessionsStore';

function readable<T>(initial: T) {
  let value = initial;
  const listeners = new Set<(next: T) => void>();
  return {
    get value() {
      return value;
    },
    subscribe(listener: (next: T) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: T, queued = false) {
      value = next;
      for (const listener of listeners) {
        if (queued) queueMicrotask(() => listener(next));
        else listener(next);
      }
    },
  };
}

function fakeRef<T extends object>(members: T) {
  const statusListeners = new Set<(status: RefStatus) => void>();
  return Object.assign(members, {
    error: undefined as unknown,
    onStatus(listener: (status: RefStatus) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    status(status: RefStatus) {
      for (const listener of statusListeners) listener(status);
    },
    release: vi.fn(),
  });
}

const hubRef = () =>
  fakeRef({
    sessions: readable<
      Record<string, { id: string; backgroundWorkActive?: boolean; backgroundWorkUnknown?: true }> | undefined
    >(undefined),
    workspaces: readable<Record<string, { id: string }> | undefined>(undefined),
    pending: readable<{ id: string; sessionId: string; frame: Record<string, unknown> }[] | undefined>(undefined),
    compositions: readable<Record<string, number> | undefined>(undefined),
    readHome: vi.fn(async () => ({ version: 1 })),
    invoke: vi.fn(async () => ({ accepted: true })),
    ackNotice: vi.fn(async () => undefined),
  });
const revisionsRef = () => fakeRef({ revisions: readable<Record<string, number> | undefined>(undefined) });
const lifecycleRef = () => fakeRef({ sessions: readable<Record<string, HubLifecycleSnapshot> | undefined>(undefined) });
const accessRef = () => fakeRef({ interact: readable<Record<string, boolean> | undefined>(undefined) });
const assistantSettingsRef = () =>
  fakeRef({ settings: readable<Record<string, HubAssistantSettingsEntry> | undefined>(undefined) });
const channelsRef = () =>
  fakeRef({
    latest: readable<Record<string, unknown> | undefined>(undefined),
    receive: vi.fn(async () => undefined),
  });

/** A client whose host hands out fake references and records every hold. */
function fixture(hostId?: string) {
  const hubs: ReturnType<typeof hubRef>[] = [];
  const revisions: ReturnType<typeof revisionsRef>[] = [];
  const lifecycles: ReturnType<typeof lifecycleRef>[] = [];
  const accesses: ReturnType<typeof accessRef>[] = [];
  const assistantSettings: ReturnType<typeof assistantSettingsRef>[] = [];
  const channels: Array<{ sessionId: string; ref: ReturnType<typeof channelsRef> }> = [];
  const selectedChannels: Array<{ sessionId: string; types: string[]; ref: ReturnType<typeof channelsRef> }> = [];
  const hold = vi.fn((contract: unknown, input: { sessionId?: string; types?: string[] }) => {
    if (contract === PoHubContract) {
      const ref = hubRef();
      hubs.push(ref);
      return ref;
    }
    if (contract === PoChannelsContract) {
      const ref = channelsRef();
      channels.push({ sessionId: input.sessionId!, ref });
      return ref;
    }
    if (contract === PoChannelsSelectContract) {
      const ref = channelsRef();
      selectedChannels.push({ sessionId: input.sessionId!, types: input.types ?? [], ref });
      return ref;
    }
    if (contract === PoThreadContract) return fakeRef({ frame: readable(undefined) });
    if (contract === PoHubRevisionsContract) {
      const ref = revisionsRef();
      revisions.push(ref);
      return ref;
    }
    if (contract === PoHubLifecycleContract) {
      const ref = lifecycleRef();
      lifecycles.push(ref);
      return ref;
    }
    if (contract === PoHubAccessContract) {
      const ref = accessRef();
      accesses.push(ref);
      return ref;
    }
    if (contract === PoHubAssistantSettingsContract) {
      const ref = assistantSettingsRef();
      assistantSettings.push(ref);
      return ref;
    }
    throw new Error('unexpected contract');
  });
  const states = new Set<(change: { state: string }) => void>();
  const client = {
    connected: true,
    updateRequired: false,
    hold,
    onConnectionStateChange: (listener: (change: { state: string }) => void) => {
      states.add(listener);
      return () => states.delete(listener);
    },
    // Like the real client: an update-required error is announced once, then the link closes.
    reportError: vi.fn((error: unknown) => {
      if (client.updateRequired || !(error instanceof PoProtocolError)) return;
      client.updateRequired = true;
      client.connected = false;
      for (const listener of states) listener({ state: 'update_required' });
      for (const listener of states) listener({ state: 'disconnected' });
    }),
  };
  const handlers: SessionSocketHandlers = {
    onSessions: vi.fn(),
    onWorkspaces: vi.fn(),
    onAccess: vi.fn(),
    onLifecycle: vi.fn(),
    onAssistantSettings: vi.fn(),
    onNotice: vi.fn(),
    onChannel: vi.fn(),
    onThreadFrame: vi.fn(),
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onUpdateRequired: vi.fn(),
    onCompositions: vi.fn(),
  };
  return {
    hubs,
    revisions,
    channels,
    selectedChannels,
    accesses,
    lifecycles,
    assistantSettings,
    client,
    handlers,
    socket: createProtocolHubSocket(client as unknown as ProtocolClient, handlers, hostId),
    disconnect() {
      client.connected = false;
      for (const listener of states) listener({ state: 'disconnected' });
    },
    reconnect() {
      client.connected = true;
      for (const listener of Array.from(states)) listener({ state: 'connected' });
    },
  };
}

describe('protocol hub socket', () => {
  it('qualifies live interaction rights and clears them while the feed is unavailable or closed', () => {
    const host = '11111111-1111-1111-1111-111111111111';
    const { accesses, handlers, socket } = fixture(host);
    expect(handlers.onAccess).toHaveBeenLastCalledWith({});
    accesses[0]!.status('live');
    accesses[0]!.interact.set({ s1: false });
    expect(handlers.onAccess).toHaveBeenLastCalledWith({ [`${host}/s1`]: false });
    accesses[0]!.interact.set({ s1: true });
    expect(handlers.onAccess).toHaveBeenLastCalledWith({ [`${host}/s1`]: true });
    accesses[0]!.status('loading');
    expect(handlers.onAccess).toHaveBeenLastCalledWith({});
    accesses[0]!.status('live');
    expect(handlers.onAccess).toHaveBeenLastCalledWith({ [`${host}/s1`]: true });
    socket.close();
    expect(accesses[0]!.release).toHaveBeenCalledOnce();
  });

  it('ignores a replaced feed and its cleanup without clearing its replacement or another host', () => {
    const host = '11111111-1111-1111-1111-111111111111';
    const old = fixture(host);
    const current = fixture(host);
    const other = fixture('22222222-2222-2222-2222-222222222222');
    current.accesses[0]!.status('live');
    old.accesses[0]!.status('live');
    current.accesses[0]!.interact.set({ s1: true });
    old.accesses[0]!.interact.set({ s1: false });
    old.socket.close();
    other.socket.close();
    expect(current.handlers.onAccess).toHaveBeenCalledTimes(2);
    expect(current.handlers.onAccess).toHaveBeenLastCalledWith({ [`${host}/s1`]: true });
    current.socket.close();
    expect(current.handlers.onAccess).toHaveBeenLastCalledWith({});
  });

  it('reholds fresh hub projections after link loss without waiting for stale reference status', () => {
    const { hubs, revisions, accesses, handlers, socket, disconnect, reconnect } = fixture();
    try {
      hubs[0]!.status('live');
      hubs[0]!.sessions.set({ s1: { id: 's1' } });
      accesses[0]!.status('live');
      accesses[0]!.interact.set({ s1: true });
      expect(handlers.onAccess).toHaveBeenLastCalledWith({ s1: true });
      disconnect();
      expect(handlers.onAccess).toHaveBeenLastCalledWith({});
      expect(handlers.onClose).toHaveBeenCalledOnce();
      accesses[0]!.interact.set({ s1: true });
      expect(handlers.onAccess).toHaveBeenLastCalledWith({});
      hubs[0]!.status('loading');
      expect(handlers.onClose).toHaveBeenCalledOnce();
      reconnect();
      expect(hubs).toHaveLength(2);
      expect(revisions).toHaveLength(2);
      expect(accesses).toHaveLength(2);
      expect(hubs[0]!.release).toHaveBeenCalledOnce();
      hubs[1]!.status('live');
      hubs[1]!.sessions.set({});
      expect(handlers.onSessions).toHaveBeenLastCalledWith([]);
      const delivered = vi.mocked(handlers.onSessions).mock.calls.length;
      hubs[0]!.sessions.set({ s1: { id: 's1' } });
      expect(handlers.onSessions).toHaveBeenCalledTimes(delivered);
      expect(handlers.onOpen).toHaveBeenCalledTimes(2);
    } finally {
      socket.close();
    }
    disconnect();
    reconnect();
    expect(hubs).toHaveLength(2);
  });

  it('does not publish rights until the feed is live', () => {
    const { accesses, handlers, socket } = fixture();
    try {
      accesses[0]!.interact.set({ s1: true });
      expect(handlers.onAccess).toHaveBeenLastCalledWith({});
      accesses[0]!.status('live');
      expect(handlers.onAccess).toHaveBeenLastCalledWith({ s1: true });
    } finally {
      socket.close();
    }
  });

  it.each(['loading', 'gone'] as const)('does not restore queued rights after the feed becomes %s', async (status) => {
    const { accesses, handlers, socket } = fixture();
    try {
      accesses[0]!.status('live');
      accesses[0]!.interact.set({ s1: true });
      expect(handlers.onAccess).toHaveBeenLastCalledWith({ s1: true });
      // Chord folds state deliveries into a microtask that can outlive unsubscribe.
      accesses[0]!.interact.set({ s1: true }, true);
      accesses[0]!.status(status);
      expect(handlers.onAccess).toHaveBeenLastCalledWith({});
      await Promise.resolve();
      expect(handlers.onAccess).toHaveBeenLastCalledWith({});
    } finally {
      socket.close();
    }
  });

  it('stores pushed revision topics with this host qualifying their workspace ids', () => {
    const host = '11111111-1111-1111-1111-111111111111';
    const { revisions, socket } = fixture(host);
    revisions[0]!.revisions.set({ 'workspace:w1:calendar': 7, 'host:remote': 3 });
    expect(hubRevision(workspaceRevisionTopic(`${host}/w1`, 'calendar'))).toBe(7);
    expect(hubRevision(`${host}/host:remote`)).toBe(3);
    socket.close();
    expect(revisions[0]!.release).toHaveBeenCalledOnce();
  });

  it('opens on a live hub and holds it again when the server forces it away', () => {
    const { hubs, handlers, socket } = fixture();
    hubs[0]!.status('live');
    expect(handlers.onOpen).toHaveBeenCalledOnce();

    hubs[0]!.status('gone');
    expect(handlers.onClose).toHaveBeenCalledOnce();
    expect(hubs[0]!.release).toHaveBeenCalledOnce();
    expect(hubs).toHaveLength(2);
    hubs[1]!.status('live');
    expect(handlers.onOpen).toHaveBeenCalledTimes(2);

    socket.close();
    expect(hubs[1]!.release).toHaveBeenCalledOnce();
  });

  it('retries a transient first refusal with cancellable capped backoff', async () => {
    vi.useFakeTimers();
    const { hubs, socket } = fixture();
    try {
      hubs[0]!.error = new PoProtocolError({ code: 'unavailable', message: 'starting' });
      hubs[0]!.status('gone');
      expect(hubs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(700);
      expect(hubs).toHaveLength(2);
      hubs[1]!.error = new PoProtocolError({ code: 'unavailable', message: 'starting' });
      hubs[1]!.status('gone');
      await vi.advanceTimersByTimeAsync(700);
      expect(hubs).toHaveLength(2);
      socket.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(hubs).toHaveLength(2);
    } finally {
      socket.close();
      vi.useRealTimers();
    }
  });

  it('keeps a hub the server refused outright released', () => {
    const { hubs, socket } = fixture();
    hubs[0]!.error = new PoProtocolError({ code: 'forbidden', message: 'denied' });
    hubs[0]!.status('gone');
    expect(hubs).toHaveLength(1);
    socket.close();
  });

  it('stops the client once, without holding again, when the server needs newer code', () => {
    const { hubs, channels, client, handlers, socket } = fixture();
    socket.watchSessions(['s1']);
    hubs[0]!.status('live');
    const outdated = new PoProtocolError({ code: UPDATE_REQUIRED, message: 'po.channels does not cover the consumer' });
    channels[0]!.ref.error = outdated;
    channels[0]!.ref.status('gone');
    // The closing link turns the hub back to loading; that is no second close.
    hubs[0]!.status('loading');

    expect(client.reportError).toHaveBeenCalledExactlyOnceWith(outdated);
    expect(handlers.onClose).toHaveBeenCalledOnce();
    expect(handlers.onUpdateRequired).toHaveBeenCalledOnce();
    expect(channels).toHaveLength(1);
    expect(hubs).toHaveLength(1);
    socket.close();
  });

  it('waits for the first link before holding the hub, since a hold with no route is refused for good', () => {
    const hold = vi.fn((contract: unknown) =>
      contract === PoHubLifecycleContract
        ? lifecycleRef()
        : contract === PoHubAccessContract
          ? accessRef()
          : contract === PoHubAssistantSettingsContract
            ? assistantSettingsRef()
            : contract === PoHubRevisionsContract
              ? revisionsRef()
              : hubRef(),
    );
    const listeners: Array<(change: { state: 'connected' | 'disconnected' }) => void> = [];
    const client = {
      connected: false,
      hold,
      onConnectionStateChange: (listener: (typeof listeners)[number]) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    };
    const fallback = fixture();
    fallback.socket.close();
    const socket = createProtocolHubSocket(client as unknown as ProtocolClient, fallback.handlers);
    expect(hold).not.toHaveBeenCalled();

    client.connected = true;
    // Each keep waits for its first link and observes later link loss, beside the socket's update watch.
    expect(listeners).toHaveLength(11);
    for (const listener of listeners.slice()) listener({ state: 'connected' });
    expect(hold).toHaveBeenCalledTimes(5);
    // The five keeps, socket, and live access/lifecycle/assistant-settings feeds now observe connection loss.
    expect(listeners).toHaveLength(9);
    socket.close();
    expect(listeners).toHaveLength(0);
  });

  it('publishes sessions and workspaces, and delivers each notice once with an acknowledgement', () => {
    const { hubs, handlers, socket } = fixture();
    const hub = hubs[0]!;
    hub.sessions.set({ s1: { id: 's1' } });
    hub.workspaces.set({ w1: { id: 'w1' } });
    expect(handlers.onSessions).toHaveBeenCalledWith([{ id: 's1' }]);
    expect(handlers.onWorkspaces).toHaveBeenCalledWith([{ id: 'w1' }]);

    const notice = { id: 'n1', sessionId: 's1', frame: { type: 'agent_dialog' } };
    hub.pending.set([notice]);
    hub.pending.set([notice]);
    expect(handlers.onNotice).toHaveBeenCalledExactlyOnceWith('s1', { type: 'agent_dialog' });
    expect(hub.ackNotice).toHaveBeenCalledExactlyOnceWith({ id: 'n1' });
    socket.close();
  });

  it('dispatches each visible network delivery once with qualified endpoints, without a channel hold', () => {
    const host = '01234567-89ab-cdef-0123-456789abcdef';
    const { hubs, handlers, socket } = fixture(host);
    const hub = hubs[0]!;
    const receive = vi.fn();
    const stop = subscribeNetworkDeliveries(receive);
    try {
      hub.sessions.set({ a: { id: 'a' }, b: { id: 'b' } });
      hub.pending.set([{ id: 'past', sessionId: 'b', frame: { type: 'po/network-delivery', from: 'a' } }]);
      expect(receive).not.toHaveBeenCalled();
      hub.status('live');
      const notices = ['missing', 'b', 'a', 'a'].map((from, i) => ({
        id: String(i),
        sessionId: 'b',
        frame: { type: 'po/network-delivery', from },
      }));
      hub.pending.set(notices);
      hub.pending.set(notices);
      expect(receive.mock.calls).toEqual(['2', '3'].map((id) => [{ id, from: host + '/a', to: host + '/b' }]));
      expect(handlers.onNotice).not.toHaveBeenCalled();
      expect(hub.ackNotice).toHaveBeenCalledTimes(5);
    } finally {
      stop();
      socket.close();
    }
  });

  it('hands failed acknowledgements and channel sends to the client, which stops only for an update', async () => {
    const { hubs, channels, client, handlers, socket } = fixture();
    const outdated = new PoProtocolError({ code: UPDATE_REQUIRED, message: 'newer client needed' });
    const transient = new Error('link dropped');
    hubs[0]!.ackNotice.mockRejectedValueOnce(transient);
    hubs[0]!.pending.set([{ id: 'n1', sessionId: 's1', frame: { type: 'agent_dialog' } }]);
    socket.watchSessions(['s1']);
    channels[0]!.ref.receive.mockRejectedValueOnce(outdated);
    socket.send({ type: 'demo', sessionId: 's1', payload: {} });

    await vi.waitFor(() => expect(client.reportError).toHaveBeenCalledTimes(2));
    expect(client.reportError).toHaveBeenCalledWith(transient);
    expect(client.reportError).toHaveBeenCalledWith(outdated);
    expect(handlers.onUpdateRequired).toHaveBeenCalledOnce();
    socket.close();
  });

  it('reports a composition change, but not the revisions a fresh hold opens with', () => {
    const { hubs, handlers, socket } = fixture();
    hubs[0]!.compositions.set({ host: 1 });
    hubs[0]!.compositions.set({ host: 1 });
    expect(handlers.onCompositions).not.toHaveBeenCalled();
    hubs[0]!.compositions.set({ host: 2 });
    expect(handlers.onCompositions).toHaveBeenCalledOnce();

    hubs[0]!.status('live');
    hubs[0]!.status('gone');
    hubs[1]!.compositions.set({ host: 3 });
    expect(handlers.onCompositions).toHaveBeenCalledOnce();
    socket.close();
  });

  it('sends plugin calls and Home reads to the held hub and refuses them after close', async () => {
    const { hubs, socket } = fixture();
    const call = {
      mount: { scope: 'session' as const, sessionId: 'session-a' },
      service: 'documents',
      method: 'open',
      input: { path: 'README.md' },
    };
    await expect(socket.invokePlugin(call)).resolves.toEqual({ accepted: true });
    expect(hubs[0]!.invoke).toHaveBeenCalledWith(call);
    const signal = new AbortController().signal;
    await socket.invokePlugin(call, signal);
    expect(hubs[0]!.invoke).toHaveBeenLastCalledWith(call, { signal });
    await expect(socket.invokePlugin(call, AbortSignal.abort())).rejects.toThrow();
    expect(hubs[0]!.invoke).toHaveBeenCalledTimes(2);
    await expect(socket.readHome({ limit: 10 })).resolves.toEqual({ version: 1 });
    expect(hubs[0]!.readHome).toHaveBeenCalledWith({ limit: 10 });
    const controller = new AbortController();
    controller.abort();
    await expect(socket.readHome({}, controller.signal)).rejects.toThrow();
    expect(hubs[0]!.readHome).toHaveBeenCalledOnce();

    socket.close();
    await expect(socket.invokePlugin(call)).rejects.toThrow('not connected');
  });

  it('holds channels for watched sessions only and reports changed payloads', async () => {
    const { channels, handlers, socket } = fixture();
    socket.watchSessions(['s1', 's2']);
    expect(channels.map((entry) => entry.sessionId)).toEqual(['s1', 's2']);
    const s1 = channels[0]!.ref;
    const payload = { ready: true };
    s1.latest.set({ todo: payload });
    s1.latest.set({ todo: payload, plan: { steps: 1 } });
    expect(handlers.onChannel).toHaveBeenCalledTimes(2);
    expect(handlers.onChannel).toHaveBeenNthCalledWith(1, { type: 'todo', sessionId: 's1', payload });
    expect(handlers.onChannel).toHaveBeenNthCalledWith(2, { type: 'plan', sessionId: 's1', payload: { steps: 1 } });

    s1.latest.set({ todo: payload });
    s1.latest.set({ todo: payload });
    expect(handlers.onChannel).toHaveBeenCalledTimes(3);
    expect(handlers.onChannel).toHaveBeenLastCalledWith({ type: 'plan', sessionId: 's1', payload: undefined });

    socket.watchSessions(['s2']);
    expect(s1.release).toHaveBeenCalledOnce();
    socket.send({ type: 'todo', sessionId: 's2', payload: { action: 'run' } });
    expect(channels[1]!.ref.receive).toHaveBeenCalledWith({ type: 'todo', payload: { action: 'run' } });

    // An unwatched session's channel is held for the one frame, then released.
    socket.send({ type: 'todo', sessionId: 's3', payload: {} });
    const s3 = channels[2]!;
    expect(s3.sessionId).toBe('s3');
    await vi.waitFor(() => expect(s3.ref.release).toHaveBeenCalledOnce());
    socket.close();
    expect(channels[1]!.ref.release).toHaveBeenCalledOnce();
  });
});

it('qualifies runtime callbacks and strips keys only at the owning socket boundary', async () => {
  const { socket, hubs, handlers, channels } = fixture('11111111-1111-1111-1111-111111111111');
  hubs[0]!.sessions.set({ same: { id: 'same' } });
  hubs[0]!.workspaces.set({ same: { id: 'same' } });
  expect(handlers.onSessions).toHaveBeenCalledWith([{ id: '11111111-1111-1111-1111-111111111111/same' }]);
  expect(handlers.onWorkspaces).toHaveBeenCalledWith([{ id: '11111111-1111-1111-1111-111111111111/same' }]);
  socket.watchSessions(['11111111-1111-1111-1111-111111111111/same']);
  expect(channels[0]!.sessionId).toBe('same');
  channels[0]!.ref.latest.set({ demo: { value: 1 } });
  expect(handlers.onChannel).toHaveBeenCalledWith({
    type: 'demo',
    sessionId: '11111111-1111-1111-1111-111111111111/same',
    payload: { value: 1 },
  });
  socket.send({ type: 'demo', sessionId: '11111111-1111-1111-1111-111111111111/same', payload: 1 });
  expect(channels[0]!.ref.receive).toHaveBeenCalledWith({ type: 'demo', payload: 1 });
  await socket.invokePlugin({
    mount: { scope: 'session', sessionId: '11111111-1111-1111-1111-111111111111/same' },
    service: 'demo',
    method: 'read',
    input: {},
  });
  expect(hubs[0]!.invoke).toHaveBeenCalledWith({
    mount: { scope: 'session', sessionId: 'same' },
    service: 'demo',
    method: 'read',
    input: {},
  });
  expect(() => socket.watchSessions(['22222222-2222-2222-2222-222222222222/same'])).toThrow('another host');
  socket.close();
});

it('clears optional lifecycle on disconnect, replaces on reconnect, and ignores stale owners and queued frames', async () => {
  const host = '11111111-1111-1111-1111-111111111111';
  const f = fixture(host);
  const row: HubLifecycleSnapshot = { sessionId: 's1', state: 'opening', since: 'now', attemptId: 1 };
  f.lifecycles[0]!.status('live');
  f.lifecycles[0]!.sessions.set({ s1: row });
  expect(f.handlers.onLifecycle).toHaveBeenLastCalledWith({ [`${host}/s1`]: { ...row, sessionId: `${host}/s1` } });
  f.lifecycles[0]!.sessions.set({ s1: row }, true);
  f.disconnect();
  await Promise.resolve();
  expect(f.handlers.onLifecycle).toHaveBeenLastCalledWith({});
  f.reconnect();
  f.lifecycles[1]!.status('live');
  f.lifecycles[1]!.sessions.set({});
  expect(f.handlers.onLifecycle).toHaveBeenLastCalledWith({});
  const replacement = vi.fn();
  const stop = watchHubLifecycle(f.client as unknown as ProtocolClient, replacement, host);
  f.lifecycles[2]!.status('live');
  f.lifecycles[2]!.sessions.set({ s1: row });
  f.socket.close();
  expect(replacement).toHaveBeenLastCalledWith({ [`${host}/s1`]: { ...row, sessionId: `${host}/s1` } });
  stop();
  expect(replacement).toHaveBeenLastCalledWith({});
});

it('keeps the base hub working when an older server refuses the optional lifecycle contract', () => {
  const f = fixture();
  f.lifecycles[0]!.error = new PoProtocolError({ code: 'not_found', message: 'unknown contract' });
  f.lifecycles[0]!.status('gone');
  f.hubs[0]!.status('live');
  f.hubs[0]!.sessions.set({ s1: { id: 's1' } });
  expect(f.handlers.onLifecycle).toHaveBeenLastCalledWith({});
  expect(f.handlers.onSessions).toHaveBeenLastCalledWith([{ id: 's1' }]);
  expect(f.client.reportError).not.toHaveBeenCalled();
  f.socket.close();
});

it('replaces one host lifecycle store independently of summaries and other hosts', () => {
  const row: HubLifecycleSnapshot = { sessionId: 'local', state: 'ready', since: 'now', attemptId: 1 };
  const host = '11111111-1111-1111-1111-111111111111';
  const remote = `${host}/s1`;
  const previous = sessionsStore.state;
  try {
    applySessionLifecycleSnapshot({ local: row });
    applySessionLifecycleSnapshot({ [remote]: { ...row, sessionId: remote } }, host);
    applySessionLifecycleSnapshot({}, host);
    expect(sessionsStore.state.lifecycle).toEqual({ local: row });
    applySessionLifecycleSnapshot({});
    expect(sessionsStore.state.lifecycle).toEqual({});
  } finally {
    sessionsStore.setState(() => previous);
  }
});

it('emits sessions once on first live and re-emits after live -> loading -> live', () => {
  const f = fixture();
  f.hubs[0]!.sessions.set({ s1: { id: 's1' } });
  expect(f.handlers.onSessions).toHaveBeenCalledTimes(1);
  f.hubs[0]!.status('live');
  expect(f.handlers.onSessions).toHaveBeenCalledTimes(1);
  f.hubs[0]!.status('loading');
  f.hubs[0]!.status('live');
  expect(f.handlers.onSessions).toHaveBeenCalledTimes(2);
  expect(f.handlers.onSessions).toHaveBeenLastCalledWith([{ id: 's1' }]);
  f.socket.close();
});

it('bumps host access owner changes only on watchHubAccess owner install/release, never on disconnect or rights updates', () => {
  const host = '11111111-1111-1111-1111-111111111111';
  const changed: Array<string | undefined> = [];
  const unsub = subscribeHubAccessOwnerChange((hostId) => changed.push(hostId));
  try {
    const f = fixture(host);
    // Initial fixture installed watchHubAccess once for host.
    expect(changed).toEqual([host]);
    const access = f.accesses[0]!;
    access.status('live');
    access.interact.set({ s1: true });
    access.interact.set({ s1: true, s2: false });
    // Disconnect emits access({}) without changing the access owner.
    f.disconnect();
    expect(f.handlers.onAccess).toHaveBeenLastCalledWith({});
    expect(changed).toEqual([host]);

    // Installing a replacement owner bumps the epoch; releasing the stale owner does not.
    const stopReplacement = watchHubAccess(f.client as unknown as ProtocolClient, vi.fn(), host);
    expect(changed).toEqual([host, host]);
    f.socket.close();
    expect(changed).toEqual([host, host]);
    // Releasing the active owner bumps the epoch.
    stopReplacement();
    expect(changed).toEqual([host, host, host]);
  } finally {
    unsub();
  }
});

it('watches selective channel types via po.channels.select@1 and falls back only on explicit not_found', () => {
  const f = fixture();
  f.socket.watchSelectedChannels?.(new Map([['s1', ['ios_activity', 'browse_activity', 'ios_activity']]]));
  expect(f.selectedChannels).toHaveLength(1);
  expect(f.selectedChannels[0]!.sessionId).toBe('s1');
  expect(f.selectedChannels[0]!.types).toEqual(['browse_activity', 'ios_activity']);
  f.selectedChannels[0]!.ref.latest.set({ browse_activity: { url: 'https://po.dev' } });
  expect(f.handlers.onChannel).toHaveBeenCalledWith({
    type: 'browse_activity',
    sessionId: 's1',
    payload: { url: 'https://po.dev' },
  });

  f.selectedChannels[0]!.ref.latest.set({});
  expect(f.handlers.onChannel).toHaveBeenLastCalledWith({
    type: 'browse_activity',
    sessionId: 's1',
    payload: undefined,
  });

  // Explicit not_found falls back to PoChannelsContract.
  f.selectedChannels[0]!.ref.error = new PoProtocolError({ code: 'not_found', message: 'unknown contract' });
  f.selectedChannels[0]!.ref.status('gone');
  expect(f.channels).toHaveLength(1);
  expect(f.channels[0]!.sessionId).toBe('s1');
  f.channels[0]!.ref.latest.set({ ios_activity: { active: true } });
  expect(f.handlers.onChannel).toHaveBeenCalledWith({
    type: 'ios_activity',
    sessionId: 's1',
    payload: { active: true },
  });

  // Clearing selections releases the fallback hold.
  f.socket.watchSelectedChannels?.(new Map());
  expect(f.channels[0]!.ref.release).toHaveBeenCalledOnce();
  f.socket.close();
});

it('falls back to PoChannelsContract when setSelectiveActivityEnabled(false) is active', () => {
  setSelectiveActivityEnabled(false);
  try {
    const f = fixture();
    f.socket.watchSelectedChannels?.(new Map([['s1', ['browse_activity']]]));
    expect(f.selectedChannels).toHaveLength(0);
    expect(f.channels).toHaveLength(1);
    expect(f.channels[0]!.sessionId).toBe('s1');
    f.socket.watchSelectedChannels?.(new Map());
    expect(f.channels[0]!.ref.release).toHaveBeenCalledOnce();
    f.socket.close();
  } finally {
    setSelectiveActivityEnabled(true);
  }
});

it('qualifies live assistant settings, clears them on disconnect or loss, and survives reconnects', () => {
  const host = '22222222-2222-2222-2222-222222222222';
  const { assistantSettings, handlers, socket, disconnect, reconnect } = fixture(host);
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({});
  assistantSettings[0]!.status('live');
  const bot = { enabled: true, profileId: 'po', role: 'coordinator' } as unknown as HubAssistantSettingsEntry['bot'];
  assistantSettings[0]!.settings.set({ s1: { bot, botRevision: 3 } });
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({
    [`${host}/s1`]: { bot, botRevision: 3 },
  });
  assistantSettings[0]!.settings.set(undefined);
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({});
  assistantSettings[0]!.settings.set({ s1: { bot, botRevision: 3 } });
  disconnect();
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({});
  reconnect();
  assistantSettings[1]!.status('live');
  assistantSettings[1]!.settings.set({ s1: { bot, botRevision: 4 } });
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({
    [`${host}/s1`]: { bot, botRevision: 4 },
  });
  // Role removal emits an empty map while live.
  assistantSettings[1]!.settings.set({});
  expect(handlers.onAssistantSettings).toHaveBeenLastCalledWith({});
  socket.close();
});

it('joins authorized assistant settings regardless of update order and isolates hosts in sessionsStore', () => {
  resetSessions();
  try {
    const hostA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const hostB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const botA = { enabled: true, role: 'assistant' } as unknown as HubAssistantSettingsEntry['bot'];
    const botB = { enabled: true, role: 'coordinator' } as unknown as HubAssistantSettingsEntry['bot'];
    const makeSession = (id: string) => ({
      id,
      name: id,
      attach: 'attached',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Settings arrive before snapshot on hostA.
    applySessionAssistantSettings({ [`${hostA}/s1`]: { bot: botA, botRevision: 1 } }, hostA);
    applySessionsSnapshot({ sessions: [makeSession('s1')] }, hostA);
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.bot).toEqual(botA);
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.botRevision).toBe(1);

    // Snapshot arrives before settings on hostB.
    applySessionsSnapshot({ sessions: [makeSession('s1')] }, hostB);
    expect(sessionsStore.state.byId[`${hostB}/s1`]?.summary.bot).toBeUndefined();
    applySessionAssistantSettings({ [`${hostB}/s1`]: { bot: botB, botRevision: 2 } }, hostB);
    expect(sessionsStore.state.byId[`${hostB}/s1`]?.summary.bot).toEqual(botB);
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.bot).toEqual(botA);

    // Later live hub upsert without bot preserves joined assistant settings.
    applySessionUpsert({ session: { ...makeSession('s1'), updatedAt: '2026-01-01T00:05:00.000Z' } }, hostA);
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.bot).toEqual(botA);

    // Clearing hostA settings clears hostA only, never hostB.
    markSocketClosed(hostA);
    applySessionAssistantSettings({}, hostA);
    expect(sessionsStore.state.byId[hostA + '/s1']?.attach).toBe('offline');
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.bot).toBeUndefined();
    expect(sessionsStore.state.byId[`${hostA}/s1`]?.summary.botRevision).toBeUndefined();
    expect(sessionsStore.state.byId[`${hostB}/s1`]?.summary.bot).toEqual(botB);
  } finally {
    resetSessions();
  }
});

it('replaced watchHubAssistantSettings owner does not overwrite newer owner settings', () => {
  const host = '33333333-3333-3333-3333-333333333333';
  const f = fixture(host);
  const nextSettings = vi.fn();
  const stopReplacement = watchHubAssistantSettings(f.client as unknown as ProtocolClient, nextSettings, host);
  expect(nextSettings).toHaveBeenLastCalledWith({});
  const replacementRef = f.assistantSettings.at(-1)!;
  replacementRef.status('live');
  const bot = { enabled: true } as unknown as HubAssistantSettingsEntry['bot'];
  replacementRef.settings.set({ s1: { bot, botRevision: 2 } });
  expect(nextSettings).toHaveBeenLastCalledWith({ [`${host}/s1`]: { bot, botRevision: 2 } });
  f.socket.close();
  expect(nextSettings).toHaveBeenLastCalledWith({ [`${host}/s1`]: { bot, botRevision: 2 } });
  stopReplacement();
});

it('tracks all recovery phases on the current hub and defers retries until foreground', () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    expect(hubReconnectPhase()).toBe('reconnecting');
    f.hubs[0]!.status('live');
    expect(hubReconnectPhase()).toBe('connected');
    f.hubs[0]!.error = new PoProtocolError({ code: 'unavailable', message: 'busy' });
    f.hubs[0]!.status('gone');
    expect(hubReconnectPhase()).toBe('reconnecting');
    pauseReconnects();
    vi.advanceTimersByTime(60_000);
    expect(f.hubs).toHaveLength(1);
    expect(hubReconnectPhase()).toBe('paused_background');
    resumeReconnects();
    expect(f.hubs).toHaveLength(2);
    f.hubs[1]!.error = new PoProtocolError({ code: 'unauthorized', message: 'login' });
    f.hubs[1]!.status('gone');
    expect(hubReconnectPhase()).toBe('reauth_required');
    f.socket.close();
    expect(hubReconnectPhase()).toBe('offline_needs_check');
  } finally {
    f.socket.close();
    resumeReconnects();
    vi.useRealTimers();
  }
});

it('decodes po.hub@1 backgroundWorkUnknown extension key back to backgroundWorkActive null', () => {
  const f = fixture();
  try {
    f.hubs[0]!.status('live');
    f.hubs[0]!.sessions.set({
      omitted: { id: 'omitted' },
      unknown: { id: 'unknown', backgroundWorkUnknown: true },
      active: { id: 'active', backgroundWorkActive: true },
      inactive: { id: 'inactive', backgroundWorkActive: false },
      conflict: { id: 'conflict', backgroundWorkUnknown: true, backgroundWorkActive: false },
    });
    const delivered = vi.mocked(f.handlers.onSessions).mock.calls.at(-1)?.[0] ?? [];
    const byId = new Map(delivered.map((session) => [session.id, session]));

    expect('backgroundWorkActive' in byId.get('omitted')!).toBe(false);
    expect('backgroundWorkUnknown' in byId.get('omitted')!).toBe(false);

    expect(byId.get('unknown')?.backgroundWorkActive).toBeNull();
    expect('backgroundWorkUnknown' in byId.get('unknown')!).toBe(false);

    expect(byId.get('active')?.backgroundWorkActive).toBe(true);
    expect('backgroundWorkUnknown' in byId.get('active')!).toBe(false);

    expect(byId.get('inactive')?.backgroundWorkActive).toBe(false);
    expect('backgroundWorkUnknown' in byId.get('inactive')!).toBe(false);

    expect(byId.get('conflict')?.backgroundWorkActive).toBeNull();
    expect('backgroundWorkUnknown' in byId.get('conflict')!).toBe(false);
  } finally {
    f.socket.close();
  }
});
