import { existsSync, readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hardware = vi.hoisted(() => ({ release: vi.fn(), capture: vi.fn(), peers: [] as FakePeer[] }));
vi.mock('react-native-audio-api', () => ({ AudioManager: { setAudioSessionActivity: hardware.release } }));
vi.mock('react-native-webrtc', () => ({
  RTCPeerConnection: class {
    constructor() {
      return new FakePeer();
    }
  },
  MediaStream: class {
    constructor(private tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  },
  mediaDevices: { getUserMedia: hardware.capture },
}));
import { NativeRealtimeHost } from '../src/services/nativeRealtime';

class FakeTrack {
  kind = 'audio';
  enabled = true;
  onended: (() => void) | null = null;
  stop = vi.fn();
}
class FakeChannel extends EventTarget {
  readyState = 'open';
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
}
class FakePeer extends EventTarget {
  connectionState = 'connected';
  iceGatheringState = 'complete';
  localDescription: { sdp?: string } | null = null;
  ontrack: ((event: { track: FakeTrack; streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel = new FakeChannel();
  close = vi.fn();
  constructor() {
    super();
    hardware.peers.push(this);
  }
  createDataChannel() {
    return this.channel;
  }
  addTrack() {}
  async createOffer() {
    return { type: 'offer', sdp: 'offer' };
  }
  async setLocalDescription(description: { sdp?: string }) {
    this.localDescription = description;
  }
  async setRemoteDescription() {}
}
function fixture(prepare = vi.fn(async () => {})) {
  const track = new FakeTrack();
  const release = vi.fn();
  hardware.capture.mockResolvedValue({ release, getTracks: () => [track], getAudioTracks: () => [track] });
  const host = new NativeRealtimeHost(() => 'authenticated', prepare);
  const options = { negotiate: vi.fn().mockResolvedValue('answer'), onEvent: vi.fn(), onState: vi.fn() };
  return { host, options, session: host.factory(options), track, release };
}
beforeEach(() => {
  vi.clearAllMocks();
  hardware.peers.length = 0;
  hardware.release.mockResolvedValue(undefined);
});

describe('native realtime hardware', () => {
  it('forwards a bound sideband call without opening a native data channel', async () => {
    const { host, options } = fixture();
    const channel = vi.spyOn(FakePeer.prototype, 'createDataChannel');
    try {
      await expect(host.factory({ ...options, controlTransport: 'host-sideband' }).start()).rejects.toThrow(
        'generation',
      );
      expect(hardware.capture).not.toHaveBeenCalled();
      const call = host.factory({
        ...options,
        callGenerationId: 'physical',
        protocol: 'openai-realtime',
        controlTransport: 'host-sideband',
      });
      await call.start();
      expect(channel).not.toHaveBeenCalled();
      await call.close();
    } finally {
      channel.mockRestore();
      await host.close();
    }
  });

  it('creates exactly one native peer on explicit start and stops tracks and peer on close', async () => {
    const f = fixture();
    expect(hardware.capture).not.toHaveBeenCalled();
    await f.session.start();
    await expect(f.host.factory(f.options).start()).rejects.toThrow('already has an owner');
    expect(hardware.peers).toHaveLength(1);
    expect(f.options.negotiate).toHaveBeenCalledWith('offer', expect.any(AbortSignal));
    await f.session.close();
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(hardware.peers[0].close).toHaveBeenCalledOnce();
    expect(f.host.snapshot()).toBeUndefined();
  });

  it('awaits recorder/playback handoff and audio-api deactivation before capture or peer creation', async () => {
    const order: string[] = [];
    let finalized!: () => void;
    let released!: () => void;
    const f = fixture(
      vi.fn(async () => {
        order.push('finalize recording');
        await new Promise<void>((resolve) => {
          finalized = resolve;
        });
        order.push('stop narration');
      }),
    );
    hardware.release.mockImplementation(() => {
      order.push('deactivate');
      return new Promise<void>((resolve) => {
        released = resolve;
      });
    });
    const started = f.session.start();
    expect(order).toEqual(['finalize recording']);
    expect(hardware.capture).not.toHaveBeenCalled();
    finalized();
    await vi.waitFor(() => expect(hardware.release).toHaveBeenCalledWith(false));
    expect(order).toEqual(['finalize recording', 'stop narration', 'deactivate']);
    expect(hardware.capture).not.toHaveBeenCalled();
    expect(hardware.peers).toHaveLength(0);
    released();
    await started;
    expect(hardware.peers).toHaveLength(1);
    await f.host.close();
  });

  it('does not open a peer when audio handoff fails or is cancelled', async () => {
    const f = fixture();
    hardware.release.mockRejectedValueOnce(new Error('Audio session is busy.'));
    await expect(f.session.start()).rejects.toThrow('Audio session is busy.');
    expect(f.host.snapshot()).toBeUndefined();
    expect(hardware.capture).not.toHaveBeenCalled();
    let prepared!: () => void;
    const cancelled = fixture(
      vi.fn(
        () =>
          new Promise<void>((resolve) => {
            prepared = resolve;
          }),
      ),
    );
    const starting = cancelled.session.start();
    const closed = cancelled.host.close();
    prepared();
    await closed;
    await expect(starting).rejects.toThrow('closed');
    expect(hardware.capture).not.toHaveBeenCalled();
    expect(hardware.peers).toHaveLength(0);
  });

  it('suppresses only remote tracks and never resumes on a transcript', async () => {
    const f = fixture();
    await f.session.start();
    const peer = hardware.peers[0];
    const remote = new FakeTrack();
    peer.ontrack?.({ track: remote, streams: [] });
    f.session.interruptSpeech();
    expect(remote.enabled).toBe(false);
    expect(f.track.enabled).toBe(true);
    peer.channel.onmessage?.({ data: '{"type":"response.audio.delta"}' });
    expect(remote.enabled).toBe(false);
    peer.channel.onmessage?.({ data: '{"type":"input_transcript.added"}' });
    expect(remote.enabled).toBe(false);
    expect(f.options.onState.mock.calls.every(([state]) => state.speaking === false)).toBe(true);
    f.session.mute(true);
    expect(f.track.enabled).toBe(false);
    await f.session.close();
    expect(remote.enabled).toBe(false);
  });

  it('aborts negotiation on close and prevents capture after a cancelled handoff', async () => {
    const f = fixture();
    let signal!: AbortSignal;
    f.options.negotiate.mockImplementation((_sdp: string, current: AbortSignal) => {
      signal = current;
      return new Promise(() => {});
    });
    const started = f.session.start();
    await vi.waitFor(() => expect(f.options.negotiate).toHaveBeenCalled());
    await f.host.close();
    await expect(started).rejects.toThrow('closed');
    expect(signal.aborted).toBe(true);
    expect(f.track.stop).toHaveBeenCalledOnce();
    await expect(f.host.factory(f.options).start()).rejects.toThrow('closed');
  });

  it('closes Live before legacy restart and serializes recording finalization before takeover', async () => {
    const f = fixture();
    await f.host.runVoice(
      () => f.session.start(),
      async () => {
        await f.session.close();
      },
    );
    await f.host.runVoice(
      async () => {
        expect(f.track.stop).toHaveBeenCalledOnce();
        expect(hardware.peers[0].close).toHaveBeenCalledOnce();
        expect(f.host.snapshot()).toBeUndefined();
      },
      async () => {},
    );
    let finalized!: () => void;
    const start = vi.fn(async () => {});
    await f.host.runVoice(
      async () => {},
      () =>
        new Promise<void>((resolve) => {
          finalized = resolve;
        }),
    );
    const next = f.host.runVoice(start, async () => {});
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    finalized();
    await next;
    expect(start).toHaveBeenCalledOnce();
    await f.host.close();
  });

  it('cancels an outstanding WebRTC offer on takeover before starting the next owner', async () => {
    const f = fixture();
    const offer = vi.spyOn(FakePeer.prototype, 'createOffer').mockReturnValueOnce(new Promise(() => {}));
    try {
      const start = f.host.runVoice(f.session.start, f.session.close);
      await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
      const takeover = f.host.runVoice(
        async () => {
          expect(f.release).toHaveBeenCalledOnce();
          expect(hardware.peers[0].close).toHaveBeenCalledOnce();
          expect(f.options.negotiate).not.toHaveBeenCalled();
        },
        async () => {},
      );
      await expect(start).rejects.toThrow();
      await takeover;
    } finally {
      offer.mockRestore();
      await f.host.close();
    }
  });

  it('joins a late grant before releasing native tracks and admitting another owner', async () => {
    const f = fixture();
    const controller = new AbortController();
    let grant!: (stream: unknown) => void;
    hardware.capture.mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const started = f.session.start(controller.signal);
    await vi.waitFor(() => expect(hardware.capture).toHaveBeenCalledOnce());
    controller.abort();
    await expect(started).rejects.toThrow();
    const release = f.session.close();
    expect(f.session.close()).toBe(release);
    const released = vi.fn();
    void release.then(released);
    const replacement = f.host.factory(f.options);
    const starting = replacement.start();
    await Promise.resolve();
    expect(released).not.toHaveBeenCalled();
    expect(hardware.release).toHaveBeenCalledOnce();
    const nativeRelease = vi.fn();
    grant({ getTracks: () => [f.track], release: nativeRelease });
    await release;
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(nativeRelease).toHaveBeenCalledOnce();
    await starting;
    expect(hardware.peers).toHaveLength(1);
    await replacement.close();
  });

  it('applies activation suppression before remote audio attaches, without muting the mic', async () => {
    const f = fixture();
    f.session.setOutputSuppressed(true);
    expect(f.options.onState).not.toHaveBeenCalled();
    await f.session.start();
    const remote = new FakeTrack();
    hardware.peers[0].ontrack?.({ track: remote, streams: [] });
    expect(remote.enabled).toBe(false);
    expect(f.track.enabled).toBe(true);
    f.session.setOutputSuppressed(false);
    expect(remote.enabled).toBe(true);
    f.track.onended?.();
    await f.session.close();
    expect(f.host.snapshot()).toBeUndefined();
    expect(remote.enabled).toBe(false);
    expect(f.release).toHaveBeenCalledOnce();
    expect(hardware.peers[0].close).toHaveBeenCalledOnce();
    expect(f.options.onState).toHaveBeenCalledWith(expect.objectContaining({ connection: 'failed' }));
  });

  it('keeps failed peer release visible and still releases the native microphone', async () => {
    const f = fixture();
    await f.session.start();
    hardware.peers[0].close.mockImplementation(() => {
      throw new Error('Peer failure');
    });
    await expect(f.session.close()).rejects.toThrow();
    expect(f.release).toHaveBeenCalledOnce();
    await expect(f.host.factory(f.options).start()).rejects.toThrow();
    expect(hardware.capture).toHaveBeenCalledOnce();
    await expect(f.host.close()).rejects.toThrow();
  });

  it('cancels handoff before audio deactivation and joins the owner on shutdown', async () => {
    let finish!: () => void;
    const prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const f = fixture(prepare);
    const stop = vi.fn(() => f.session.close());
    const start = f.host.runVoice(f.session.start, stop);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    const closing = f.host.close();
    expect(f.host.close()).toBe(closing);
    finish();
    await expect(start).rejects.toThrow('closed');
    await closing;
    expect(stop).toHaveBeenCalledOnce();
    expect(hardware.release).not.toHaveBeenCalled();
    expect(hardware.capture).not.toHaveBeenCalled();
  });

  it('contains no Live WebView mount, bridge, build step, or generated asset', () => {
    for (const file of [
      'App',
      'routes/shared',
      'routes/HomeRoute',
      'routes/SessionRoute',
      'routes/SessionsRoute',
      'routes/SettingsRoute',
      'routes/WorkspaceRoute',
    ]) {
      const app = readFileSync(new URL(`../src/app/${file}.tsx`, import.meta.url), 'utf8');
      expect(app).not.toContain('<NativeRealtime');
    }
    const host = readFileSync(new URL('../src/services/nativeRealtime/index.ts', import.meta.url), 'utf8');
    expect(host).not.toContain('react-native-webview');
    expect(host).not.toContain('registerGlobals');
    expect(existsSync(new URL('../generated/realtimeAsset.json', import.meta.url))).toBe(false);
  });
});
