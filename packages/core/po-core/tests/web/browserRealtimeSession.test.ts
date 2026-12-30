import { afterEach, expect, it, vi } from 'vitest';

import type {
  BrowserAudio,
  BrowserRealtimeOptions,
  RealtimeMicLease,
  BrowserDataChannel,
  BrowserPeerConnection,
  RealtimeRemoteOutput,
} from '../../src/web/services/browserRealtimeDefinitions';
import { BrowserRealtimeSession, CLIENT_DEFAULT_MICROPHONE } from '../../src/web/services/browserRealtimeSession';

const identity = { activationId: 'live', approvalId: 'ask', revision: 1, readbackCorrelationId: 'nonce' };
const envelope = { kind: 'approval_readback', ...identity, text: 'Review this action.' };
const receipt = { type: 'approval_readback.completed', ...identity, suppressOutput: false, uninterrupted: true };

function fixture(
  exactReadbackCorrelation?: boolean,
  audio?: BrowserAudio,
  options: Partial<BrowserRealtimeOptions> = {},
  lease?: RealtimeMicLease,
) {
  const events: unknown[] = [];
  const sent: unknown[] = [];
  const channel: BrowserDataChannel = Object.assign(new EventTarget(), {
    readyState: 'open',
    onmessage: null,
    onerror: null,
    onclose: null,
    close: vi.fn(),
    send: (data: string) => sent.push(JSON.parse(data)),
  });
  const track = { kind: 'audio', enabled: true, onended: null, stop: vi.fn() };
  class Stream {
    getTracks() {
      return [track];
    }
    getAudioTracks() {
      return [track];
    }
  }
  const peers: BrowserPeerConnection[] = [];
  class Peer extends EventTarget {
    connectionState = 'connected';
    static ice = 'complete';
    iceGatheringState = Peer.ice;
    localDescription = { sdp: 'offer' };
    ontrack = null;
    onconnectionstatechange = null;
    constructor() {
      super();
      peers.push(this);
    }
    createDataChannel() {
      return channel;
    }
    addTrack = vi.fn();
    createOffer = async () => this.localDescription;
    setLocalDescription = vi.fn(async () => undefined);
    setRemoteDescription = vi.fn(async () => undefined);
    close = vi.fn();
  }
  const output: RealtimeRemoteOutput = { attach: vi.fn(), dispose: vi.fn(), suppress: vi.fn() };
  const getUserMedia = vi.fn(async () => new Stream());
  const constraints = vi.fn(async () => CLIENT_DEFAULT_MICROPHONE);
  const session = new BrowserRealtimeSession(
    {
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
      exactReadbackCorrelation,
      negotiate: async () => 'answer',
      onState: vi.fn(),
      onEvent: (data) => events.push(JSON.parse(data)),
      ...options,
    },
    constraints,
    {
      navigator: { mediaDevices: { getUserMedia } },
      MediaStream: Stream,
      RTCPeerConnection: Peer,
      document: audio && { createElement: () => audio },
    },
    audio ? undefined : output,
    lease && (() => lease),
  );
  const route = () => peers[0]!.ontrack?.({ track: { ...track }, streams: [] });

  return {
    session,
    track,
    getUserMedia,
    constraints,
    Stream,
    Peer,
    peers,
    output,
    route,
    events,
    sent,
    receive: (event: unknown) => channel.onmessage?.({ data: JSON.stringify(event) }),
  };
}

async function setup(exactReadbackCorrelation?: boolean, audio?: BrowserAudio) {
  const test = fixture(exactReadbackCorrelation, audio);
  await test.session.start();
  test.route();
  test.output.onPlaybackState?.(true);
  return test;
}

afterEach(() => {
  vi.useRealTimers();
});

it('sends a standalone readback outside announcement batching and relays just one exact completion', async () => {
  const { session, sent, events, receive } = await setup(true);
  session.send(JSON.stringify({ type: 'po.announce', key: 'notice', text: 'ordinary' }));
  session.send(JSON.stringify(envelope));
  expect(sent).toEqual([envelope]);
  await Promise.resolve();
  expect(sent[1]).toMatchObject({ type: 'session.context.append' });
  receive({ type: 'turn.done' });
  receive({ type: 'response.audio.delta', delta: 'partial' });
  receive({ ...receipt, readbackCorrelationId: 'old' });
  expect(events).toEqual([{ type: 'turn.done' }]);
  receive(receipt);
  receive(receipt);
  expect(events).toEqual([{ type: 'turn.done' }, receipt]);
  await session.close();
});

it('requires an explicit provider capability and rejects batched envelopes', async () => {
  for (const capable of [undefined, true]) {
    const { session, sent, receive, events } = await setup(capable);
    session.send(JSON.stringify(capable ? { ...envelope, batched: true } : envelope));
    receive(receipt);
    expect(sent).toEqual([]);
    expect(events).toEqual([]);
    await session.close();
  }
});

it.each(['pause', 'interrupt', 'route', 'timeout', 'revision', 'batch', 'partial', 'suppressed'])(
  'rejects completion after %s',
  async (reason) => {
    vi.useFakeTimers();
    const { session, output, route, events, receive } = await setup(true);
    session.send(JSON.stringify(envelope));
    if (reason === 'pause') output.onPlaybackState?.(false);
    if (reason === 'interrupt') session.interruptSpeech();
    if (reason === 'route') route();
    if (reason === 'timeout') vi.advanceTimersByTime(30_000);
    if (reason === 'revision') receive({ ...receipt, revision: 2 });
    if (reason === 'batch') receive({ ...receipt, batched: true });
    if (reason === 'partial') receive({ ...receipt, uninterrupted: false });
    if (reason === 'suppressed') receive({ ...receipt, suppressOutput: true });
    output.onPlaybackState?.(true);
    receive(receipt);
    expect(events).toEqual([]);
    await session.close();
  },
);

it('requires continuous browser audio, not playback that starts or resumes partway through', async () => {
  const audio: BrowserAudio = {
    autoplay: false,
    muted: false,
    srcObject: null,
    onplaying: null,
    onpause: null,
    onwaiting: null,
    onended: null,
    play: async () => undefined,
    pause: vi.fn(),
  };
  const { session, sent, events, receive } = await setup(true, audio);
  session.send(JSON.stringify(envelope));
  audio.onplaying?.();
  receive(receipt);
  expect(sent).toEqual([]);
  session.send(JSON.stringify(envelope));
  expect(sent).toEqual([envelope]);
  audio.onwaiting?.();
  audio.onplaying?.();
  receive(receipt);
  expect(events).toEqual([]);
  await session.close();
});

it('never opens a microphone after a cancelled selection', async () => {
  const { session, getUserMedia } = fixture();
  const controller = new AbortController();
  const started = session.start(controller.signal);
  controller.abort();
  await expect(started).rejects.toThrow();
  await session.close();
  expect(getUserMedia).not.toHaveBeenCalled();
});

it('joins a late grant and the shared microphone lease exactly once', async () => {
  const controller = new AbortController();
  const lease: RealtimeMicLease = {
    owner: 'live',
    open: (grant) => grant(),
    probe: async (_, read) => read(),
    release: vi.fn(async () => undefined),
  };
  const { session, track, Stream, constraints, getUserMedia, peers } = fixture(
    false,
    undefined,
    { signal: controller.signal },
    lease,
  );
  let grant!: () => void;
  getUserMedia.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = () => resolve(new Stream());
      }),
  );
  const started = session.start();
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  expect(constraints).toHaveBeenCalledWith(expect.any(AbortSignal), lease);
  controller.abort();
  const release = session.close();
  expect(session.close()).toBe(release);
  await expect(started).rejects.toThrow('closed');
  expect(lease.release).not.toHaveBeenCalled();
  grant();
  await release;
  expect(track.stop).toHaveBeenCalledOnce();
  expect(lease.release).toHaveBeenCalledOnce();
  expect(peers).toHaveLength(0);
});

it('cancels ICE, removes listeners and joins asynchronous peer close', async () => {
  const negotiate = vi.fn(async () => 'answer');
  const { session, track, Peer, peers } = fixture(false, undefined, { negotiate });
  const listener = vi.spyOn(Peer.prototype, 'addEventListener');
  const removed = vi.spyOn(Peer.prototype, 'removeEventListener');
  Peer.ice = 'gathering';
  const started = session.start();
  await vi.waitFor(() => expect(listener).toHaveBeenCalled());
  let finish!: () => void;
  const peer = peers[0]!;
  const close = vi.spyOn(peer, 'close').mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const released = vi.fn();
  const release = session.close().then(released);
  await expect(started).rejects.toThrow('closed');
  expect(removed).toHaveBeenCalledWith('icegatheringstatechange', expect.any(Function));
  expect(track.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(released).not.toHaveBeenCalled();
  finish();
  await release;
  expect(negotiate).not.toHaveBeenCalled();
});

it('drops queued and suppressed announcements, leaving microphone and later announcements live', async () => {
  const { session, output, track, sent } = await setup();
  const announce = (text: string) => session.send(JSON.stringify({ type: 'po.announce', key: text, text }));
  announce('queued');
  session.setOutputSuppressed(true);
  announce('suppressed');
  expect(output.suppress).toHaveBeenLastCalledWith(true);
  expect(track.enabled).toBe(true);
  session.setOutputSuppressed(false);
  expect(output.suppress).toHaveBeenLastCalledWith(false);
  await Promise.resolve();
  expect(sent).toEqual([]);
  announce('new');
  await Promise.resolve();
  expect(sent).toHaveLength(1);
  await session.close();
});

it('resumes blocked autoplay on the same sink without lifting activation suppression', async () => {
  const play = vi.fn(async () => undefined).mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
  const audio: BrowserAudio = {
    autoplay: false,
    muted: false,
    srcObject: null,
    onplaying: null,
    onpause: null,
    onwaiting: null,
    onended: null,
    play,
    pause: vi.fn(),
  };
  const onAutoplayBlocked = vi.fn();
  const { session, route, track } = fixture(false, audio, { outputSuppressed: true, onAutoplayBlocked });
  await session.start();
  route();
  await Promise.resolve();
  expect(onAutoplayBlocked).toHaveBeenCalledWith(true);
  expect(track.stop).not.toHaveBeenCalled();
  play.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
  await expect(session.resumeAudio()).rejects.toThrow('blocked');
  expect(onAutoplayBlocked).toHaveBeenLastCalledWith(true);
  await session.resumeAudio();
  expect(play).toHaveBeenCalledTimes(3);
  expect(onAutoplayBlocked).toHaveBeenLastCalledWith(false);
  expect(audio.muted).toBe(true);
  session.setOutputSuppressed(false);
  expect(audio.muted).toBe(false);
  await session.close();
});

it('retains failed peer release without skipping microphone and output teardown', async () => {
  const { session, peers, track, output } = await setup();
  const close = vi.spyOn(peers[0]!, 'close').mockImplementation(() => {
    throw new Error('close failed');
  });
  const release = session.close();
  await expect(release).rejects.toThrow('Realtime media release failed');
  expect(session.close()).toBe(release);
  expect(close).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(output.dispose).toHaveBeenCalledOnce();
});

it('applies pre-start suppression without publishing a terminal state', async () => {
  const onState = vi.fn();
  const { session, track, output, route } = fixture(false, undefined, { onState });
  session.setOutputSuppressed(true);
  expect(onState).not.toHaveBeenCalled();
  await session.start();
  route();
  expect(output.suppress).toHaveBeenLastCalledWith(true);
  expect(onState).toHaveBeenLastCalledWith(
    expect.objectContaining({ connection: 'connected', listening: true, speaking: false }),
  );
  expect(track.enabled).toBe(true);
  await session.close();
});

it('reports speaking only while the remote voice is audible', async () => {
  vi.useFakeTimers();
  const audio = {
    autoplay: false,
    muted: false,
    srcObject: null,
    onplaying: null,
    onpause: null,
    onended: null,
    onwaiting: null,
    play: vi.fn(async () => undefined),
    pause: vi.fn(),
  } as BrowserAudio;
  const onState = vi.fn();
  const test = fixture(undefined, audio, { onState });
  await test.session.start();
  let gained = 0.000001;
  let totalAudioEnergy = 0;
  const getStats = async () => {
    totalAudioEnergy += gained;
    return new Map([['in', { type: 'inbound-rtp', totalAudioEnergy }]]);
  };
  test.peers[0]!.ontrack?.({ track: { ...test.track }, streams: [], receiver: { getStats } });
  const speaking = () => onState.mock.calls.at(-1)?.[0].speaking;
  audio.onplaying?.();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(speaking()).toBe(false);
  gained = 0.01;
  await vi.advanceTimersByTimeAsync(500);
  expect(speaking()).toBe(true);
  gained = 0;
  await vi.advanceTimersByTimeAsync(500);
  expect(speaking()).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(speaking()).toBe(false);
  await test.session.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the call when the provider refuses one message, and still ends it on any other error', async () => {
  const onState = vi.fn();
  const { session, events, receive } = fixture(undefined, undefined, { onState });
  await session.start();
  const refusal = { type: 'error', error: { code: 'too_many_pending_appends', message: 'Too many pending appends.' } };
  receive(refusal);
  receive({ type: 'turn.done' });
  expect(events).toEqual([refusal, { type: 'turn.done' }]);
  expect(onState).not.toHaveBeenCalledWith(expect.objectContaining({ connection: 'failed' }));
  receive({ type: 'error', error: { code: 'server_error' } });
  receive({ type: 'turn.done' });
  expect(events).toHaveLength(2);
  expect(onState).toHaveBeenCalledWith(expect.objectContaining({ connection: 'failed' }));
  await session.close();
});
