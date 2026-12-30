import type { ResolvedVoiceConfig } from '@agimon-ai/po-config';
import { describe, expect, it, vi } from 'vitest';

import { ClientPcmAudioRecorder, ClientTtsAdapter } from '../src/services/clientMedia';
import { PCM_FRAME_BYTES } from '../src/services/pcm';
import type { IClock, IVoiceMediaHostConnection, TimerHandle, VoiceMediaAudioPoll } from '../src/types';
import type { VoiceMediaPlaybackResult } from '../src/types/clientMedia';

const config: ResolvedVoiceConfig = {
  mode: 'legacy',
  engine: 'whisper-cpp',
  language: 'auto',
  recorder: { device: 'unused' },
  adapters: { 'whisper-cpp': { model: { path: '/model.bin' } } },
};

class MediaConnection implements IVoiceMediaHostConnection {
  public readonly startedCaptures: string[] = [];
  public readonly stoppedCaptures: string[] = [];
  public readonly playbacks: { playbackId: string; text: string; voice?: string; rate?: number }[] = [];
  public readonly stoppedPlaybacks: string[] = [];
  public capturePolls: VoiceMediaAudioPoll[] = [];
  public playbackResult: VoiceMediaPlaybackResult | undefined;
  public playbackDelivery: 'client' | 'streamed' = 'client';
  public readonly playbackAudio: Uint8Array[] = [];
  public playbackAudioError: string | undefined;

  public async startCapture(captureId: string): Promise<'host' | 'client'> {
    this.startedCaptures.push(captureId);
    return 'host';
  }
  public async readCapture(): Promise<VoiceMediaAudioPoll> {
    return this.capturePolls.shift() ?? { pcm: Buffer.alloc(0), state: 'stopped' };
  }
  public async stopCapture(captureId: string): Promise<void> {
    this.stoppedCaptures.push(captureId);
  }
  public async abortCapture(): Promise<void> {}
  public async startPlayback(request: {
    playbackId: string;
    text: string;
    voice?: string;
    rate?: number;
  }): Promise<'client' | 'streamed'> {
    this.playbacks.push(request);
    return this.playbackDelivery;
  }
  public async sendPlaybackAudio(_playbackId: string, pcm: Uint8Array): Promise<void> {
    this.playbackAudio.push(pcm);
  }
  public async sealPlaybackAudio(_playbackId: string, error?: string): Promise<void> {
    this.playbackAudioError = error;
  }
  public async readPlayback(): Promise<VoiceMediaPlaybackResult | undefined> {
    return this.playbackResult;
  }
  public async stopPlayback(playbackId: string): Promise<void> {
    this.stoppedPlaybacks.push(playbackId);
  }
  public async abortPlayback(): Promise<void> {}
}

const clock: IClock = {
  now: vi.fn(() => 100),
  setInterval: vi.fn(() => ({}) as TimerHandle),
  setTimeout: vi.fn(() => ({}) as TimerHandle),
  clear: vi.fn(),
};

describe('agent-side client media adapters', () => {
  it('frames client PCM identically for one-shot and autonomous worker captures', async () => {
    const connection = new MediaConnection();
    const input = new Uint8Array(PCM_FRAME_BYTES + 10).subarray(1, -1).fill(0x4a);
    connection.capturePolls = [
      { pcm: input.subarray(0, 111), state: 'active' },
      { pcm: input.subarray(111), state: 'stopped' },
    ];
    const frames: Uint8Array[] = [];
    const recording = new ClientPcmAudioRecorder(connection).start(config, (frame) => frames.push(frame));

    expect((await recording.completion).code).toBe(0);
    expect(frames).toEqual([new Uint8Array(PCM_FRAME_BYTES).fill(0x4a)]);
    expect(await recording.stop()).toEqual(new Uint8Array(8).fill(0x4a));
    expect(connection.stoppedCaptures).toEqual(connection.startedCaptures);
  });

  it('waits for effective control before polling and rejects client activity on host fallback', async () => {
    const connection = new MediaConnection();
    let grant!: (value: 'host') => void;
    vi.spyOn(connection, 'startCapture').mockImplementation(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    vi.spyOn(connection, 'readCapture').mockResolvedValue({
      pcm: Buffer.alloc(PCM_FRAME_BYTES),
      state: 'stopped',
      activity: { state: 'speech', elapsedMs: 20, levelDbfs: -20 },
    });
    const order: string[] = [];
    const recording = new ClientPcmAudioRecorder(connection).start(config, () => order.push('pcm'), {
      capture: { mode: 'autonomous', activityControl: 'client' },
      onActivityControl: (control) => order.push(control),
      onClientActivity: () => order.push('activity'),
    });
    expect(connection.readCapture).not.toHaveBeenCalled();
    grant('host');
    expect((await recording.completion).code).toBe(0);
    expect(order).toEqual(['host', 'pcm']);
  });

  it('interrupts stalled capture consumption on abort without accepting late frames', async () => {
    const connection = new MediaConnection();
    let release!: (batch: VoiceMediaAudioPoll) => void;
    const poll = vi.spyOn(connection, 'readCapture').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const frame = vi.fn();
    const handle = new ClientPcmAudioRecorder(connection).start(config, frame);
    await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce());
    await handle.abort();
    release({ pcm: Buffer.alloc(PCM_FRAME_BYTES), state: 'stopped' });
    await handle.completion;
    expect(frame).not.toHaveBeenCalled();
  });

  it('cancels stalled synthesis and never sends its late PCM after stop', async () => {
    const connection = new MediaConnection();
    connection.playbackDelivery = 'streamed';
    connection.playbackResult = { playbackId: 'placeholder', outcome: 'stopped' };
    let release!: (pcm: Buffer) => void;
    let signal: AbortSignal | undefined;
    const playback = new ClientTtsAdapter(connection, clock, {
      synthesize: (_request, s) =>
        new Promise((resolve) => {
          signal = s;
          release = resolve;
        }),
    }).speak({ id: 1, kind: 'final', text: 'hello', config: { engine: 'macos-say' } });
    await vi.waitFor(() => expect(signal).toBeDefined());
    await playback.stop();
    expect(signal?.aborted).toBe(true);
    release(Buffer.alloc(100));
    await playback.completion;
    expect(connection.playbackAudio).toHaveLength(0);
  });

  it('settles narration only after the client reports browser playback completion', async () => {
    const connection = new MediaConnection();
    connection.playbackResult = { playbackId: 'placeholder', outcome: 'completed' };
    const playback = new ClientTtsAdapter(connection, clock).speak({
      id: 4,
      kind: 'final',
      text: '  Browser narration.  ',
      config: { engine: 'macos-say', voice: 'Samantha', rate: 190 },
    });
    const result = await playback.completion;

    expect(connection.playbacks[0]).toMatchObject({ text: 'Browser narration.', voice: 'Samantha', rate: 190 });
    expect(result.outcome).toBe('completed');
    expect(result.process.code).toBe(0);
  });

  it.each(['success', 'failure', 'cancel'])('uploads before EOF and seals once on %s without replay', async (mode) => {
    const connection = new MediaConnection();
    connection.playbackDelivery = 'streamed';
    connection.playbackResult = {
      playbackId: 'placeholder',
      outcome: mode === 'success' ? 'completed' : mode === 'cancel' ? 'stopped' : 'failed',
    };
    const seal = vi.spyOn(connection, 'sealPlaybackAudio');
    const synthesize = vi.fn(async () => Buffer.alloc(8));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const playback = new ClientTtsAdapter(connection, clock, {
      synthesize,
      async *synthesizeStream() {
        yield Uint8Array.of(0, 1, 2, 0).subarray(1, 3);
        await gate;
        if (mode === 'failure') throw new Error('stream failed');
        yield Uint8Array.of(3, 4);
      },
    }).speak({ id: 1, kind: 'final', text: 'hello', config: { engine: 'macos-say' } });
    await vi.waitFor(() => expect(connection.playbackAudio).toHaveLength(1));
    expect(seal).not.toHaveBeenCalled();
    if (mode === 'cancel') await playback.stop();
    release();
    await playback.completion;
    expect(seal).toHaveBeenCalledOnce();
    expect(Boolean(connection.playbackAudioError)).toBe(mode !== 'success');
    if (mode === 'cancel') expect(connection.playbackAudioError).toBe('Voice playback was cancelled.');
    expect(Buffer.concat(connection.playbackAudio)).toEqual(Buffer.from(mode === 'success' ? [1, 2, 3, 4] : [1, 2]));
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('applies the 32 MiB cap cumulatively before sending the offending chunk', async () => {
    const connection = new MediaConnection();
    connection.playbackDelivery = 'streamed';
    connection.playbackResult = { playbackId: 'placeholder', outcome: 'failed' };
    const seal = vi.spyOn(connection, 'sealPlaybackAudio');
    const playback = new ClientTtsAdapter(connection, clock, {
      synthesize: vi.fn(),
      async *synthesizeStream() {
        const block = Buffer.alloc(64 * 1024);
        for (let i = 0; i < 512; i++) yield block;
        yield Buffer.alloc(2);
      },
    }).speak({ id: 1, kind: 'final', text: 'hello', config: { engine: 'macos-say' } });
    await playback.completion;
    expect(connection.playbackAudio).toHaveLength(512);
    expect(seal).toHaveBeenCalledOnce();
    expect(connection.playbackAudioError).toContain('too large');
  });

  it('does not retry a failed seal', async () => {
    const connection = new MediaConnection();
    connection.playbackDelivery = 'streamed';
    const seal = vi.spyOn(connection, 'sealPlaybackAudio').mockRejectedValue(new Error('seal failed'));
    const playback = new ClientTtsAdapter(connection, clock, {
      synthesize: async () => Buffer.alloc(2),
    }).speak({ id: 1, kind: 'final', text: 'hello', config: { engine: 'macos-say' } });
    await expect(playback.completion).resolves.toMatchObject({ outcome: 'failed' });
    expect(seal).toHaveBeenCalledOnce();
  });

  it('synthesizes and uploads PCM before awaiting remote physical playback settlement', async () => {
    const connection = new MediaConnection();
    connection.playbackDelivery = 'streamed';
    connection.playbackResult = { playbackId: 'placeholder', outcome: 'completed' };
    const pcm = Buffer.alloc(70_000, 0x4a);
    const synthesizer = { synthesize: vi.fn(async () => pcm) };
    const playback = new ClientTtsAdapter(connection, clock, synthesizer).speak({
      id: 5,
      kind: 'final',
      text: 'Remote narration.',
      config: { engine: 'macos-say' },
    });

    await expect(playback.completion).resolves.toMatchObject({ outcome: 'completed' });
    expect(synthesizer.synthesize).toHaveBeenCalledOnce();
    expect(connection.playbackAudio.map((chunk) => chunk.byteLength)).toEqual([65_536, 4_464]);
    expect(Buffer.concat(connection.playbackAudio)).toEqual(pcm);
    expect(connection.playbackAudioError).toBeUndefined();
  });
});
