import { afterEach, describe, expect, it, vi } from 'vitest';

import { EdgeVoiceCaptureClient } from '../src/services/edgeVoiceCaptureClient';
import { PCM_FRAME_BYTES } from '../src/services/pcm';
import type { BeginVoiceCaptureInput } from '../src/services/voiceWorkerClient/sync';
import type { VoiceWorkerEvent } from '../src/services/voiceWorkerProtocol';
import type { IVoiceMediaHostConnection, VoiceMediaAudioPoll } from '../src/types';
import type { VoiceMediaCaptureActivity } from '../src/types/clientMedia';

vi.mock('../src/services/voiceBytes/sync', () => import('../src/services/voiceBytes/sync.edge'));

const input: BeginVoiceCaptureInput = {
  sessionId: 'session',
  captureId: 'capture',
  turnId: 'turn',
  mode: 'manual',
  config: { engine: 'auto', language: 'en', recorder: { device: 'browser' }, adapters: {} },
  maxDurationMs: 300_000,
  utteranceIdleMs: 600,
  transcriptionTimeoutMs: 1_000,
};
const speechActivity: VoiceMediaCaptureActivity = {
  state: 'speech',
  levelDbfs: -12,
  elapsedMs: 300,
  classifiedSpeechMs: 300,
};
const clients: EdgeVoiceCaptureClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown('session-shutdown')));
  vi.useRealTimers();
});

function setup(
  polls: VoiceMediaAudioPoll[],
  transcribe = vi.fn(async () => ({ transcript: 'Hello Po' })),
  roleSignal?: () => AbortSignal,
) {
  const events: VoiceWorkerEvent[] = [];
  const media: IVoiceMediaHostConnection = {
    startCapture: vi.fn(async () => 'client' as const),
    readCapture: vi.fn(async () => polls.shift() ?? { pcm: Buffer.alloc(0), state: 'stopped' as const }),
    stopCapture: vi.fn(async () => undefined),
    abortCapture: vi.fn(async () => undefined),
    startPlayback: vi.fn(async () => undefined),
    readPlayback: vi.fn(async () => undefined),
    stopPlayback: vi.fn(async () => undefined),
    abortPlayback: vi.fn(async () => undefined),
  };
  const client = new EdgeVoiceCaptureClient(
    { spoolDirectory: '', onEvent: (event) => events.push(event) },
    media,
    {
      transcribe,
    },
    roleSignal,
  );
  clients.push(client);
  return { client, media, events, transcribe };
}
const recorded = () => [
  { pcm: Buffer.alloc(PCM_FRAME_BYTES, 24), state: 'stopped' as const, activity: speechActivity },
];

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('edge voice capture', () => {
  it('transcribes browser PCM as mono 16 kHz WAV, then fences candidate acknowledgement', async () => {
    const { client, events, transcribe } = setup(recorded());
    await client.start();
    client.beginCapture(input);
    await flush();
    client.finalizeCapture('session', 'capture', 'explicit-stop');
    await flush();
    expect(transcribe).toHaveBeenCalledOnce();
    const [wav, mediaType] = transcribe.mock.calls[0] as unknown as [Uint8Array, string];
    expect(Buffer.isBuffer(wav)).toBe(false);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(new DataView(wav.buffer, wav.byteOffset, wav.length).getUint32(24, true)).toBe(16_000);
    expect(mediaType).toBe('audio/wav');
    expect(events).toContainEqual(expect.objectContaining({ kind: 'drained', revision: 1 }));
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'transcript-candidate', transcript: 'Hello Po', revision: 1, final: true }),
    );
    client.acknowledgeCandidate('another', 'turn', 1, 'committed');
    client.acknowledgeCandidate('session', 'turn', 2, 'committed');
    expect(events.some((event) => event.kind === 'candidate-acknowledged')).toBe(false);
    client.acknowledgeCandidate('session', 'turn', 1, 'committed');
    expect(events.at(-1)).toMatchObject({ kind: 'candidate-acknowledged', revision: 1, outcome: 'committed' });
  });

  it('uses sustained energy and contiguous silence only for host-controlled capture', async () => {
    const loud = (frames: number) => Buffer.alloc(PCM_FRAME_BYTES * frames, 24);
    const quiet = (frames: number) => Buffer.alloc(PCM_FRAME_BYTES * frames);
    const { client, media, events } = setup([
      {
        pcm: Buffer.concat([loud(4), quiet(32), loud(5), quiet(29), loud(1), quiet(60)]),
        state: 'stopped',
      },
    ]);
    vi.mocked(media.startCapture).mockResolvedValue('host');
    client.beginCapture({ ...input, mode: 'autonomous' });
    await flush();
    expect(events.filter((event) => event.kind === 'capture-state' && event.state === 'speech')).toHaveLength(1);
    expect(events.filter((event) => event.kind === 'endpoint-reached')).toHaveLength(1);
    client.finalizeCapture('session', 'capture', 'soft-endpoint');
    await flush();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'transcript-candidate',
        evidence: expect.objectContaining({ classifier: 'energy' }),
      }),
    );
  });

  it.each([
    ['host', 4, 30, false],
    ['host', 5, 29, true],
    ['client', 5, 30, false],
  ] as const)('does not endpoint %s capture on %i loud and %i quiet frames', async (control, loud, quiet, speech) => {
    const pcm = Buffer.concat([Buffer.alloc(PCM_FRAME_BYTES * loud, 24), Buffer.alloc(PCM_FRAME_BYTES * quiet)]);
    const { client, media, events } = setup([{ pcm, state: 'stopped' }]);
    vi.mocked(media.startCapture).mockResolvedValue(control);
    client.beginCapture({ ...input, mode: 'autonomous' });
    await flush();
    expect(events.some((event) => event.kind === 'capture-state' && event.state === 'speech')).toBe(speech);
    expect(events.some((event) => event.kind === 'endpoint-reached')).toBe(false);
  });

  it('fences a pending host grant on role loss before reading any PCM', async () => {
    const role = new AbortController();
    const { client, media, events } = setup(recorded(), undefined, () => role.signal);
    vi.mocked(media.startCapture).mockResolvedValue('host');
    client.beginCapture({ ...input, mode: 'autonomous' });
    role.abort();
    await flush();
    expect(media.readCapture).not.toHaveBeenCalled();
    expect(media.abortCapture).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'capture_role_revoked' });
  });

  it('reports browser speech and endpoint without host VAD', async () => {
    const { client, events, media } = setup([
      { pcm: Buffer.alloc(PCM_FRAME_BYTES, 24), state: 'active', activity: speechActivity },
      { pcm: Buffer.alloc(PCM_FRAME_BYTES, 24), state: 'stopped', activity: { ...speechActivity, state: 'endpoint' } },
    ]);
    client.beginCapture({ ...input, mode: 'autonomous' });
    await flush();
    expect(media.startCapture).toHaveBeenCalledWith(expect.any(String), {
      mode: 'autonomous',
      activityControl: 'client',
      endpointSilenceMs: 600,
    });
    expect(events).toContainEqual(expect.objectContaining({ kind: 'capture-state', state: 'speech' }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'endpoint-reached', turnId: 'turn' }));
  });

  it('joins a cancelled recorder even when shutdown starts with no active capture', async () => {
    const { client, media } = setup(recorded());
    let release!: () => void;
    vi.mocked(media.abortCapture).mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    client.beginCapture(input);
    await flush();
    client.cancelCapture(input.sessionId, input.captureId);
    const shutdown = client.shutdown('session-shutdown');
    expect(client.shutdown('extension-dispose')).toBe(shutdown);
    const completed = vi.fn();
    void shutdown.then(completed);
    await flush();
    expect(completed).not.toHaveBeenCalled();
    release();
    await shutdown;
    expect(media.abortCapture).toHaveBeenCalledOnce();
  });

  it('keeps a failed cancellation visible and never starts a replacement recorder', async () => {
    const { client, media } = setup(recorded());
    clients.pop();
    vi.mocked(media.abortCapture).mockRejectedValue(new Error('release unconfirmed'));
    client.beginCapture(input);
    await flush();
    client.beginCapture({ ...input, captureId: 'next' });
    await flush();
    expect(media.startCapture).toHaveBeenCalledOnce();
    await expect(client.shutdown('session-shutdown')).rejects.toThrow('release unconfirmed');
  });

  it('never calls a billed model for deterministic silence', async () => {
    const { client, events, transcribe } = setup([{ pcm: Buffer.alloc(PCM_FRAME_BYTES), state: 'stopped' }]);
    client.beginCapture(input);
    await flush();
    client.finalizeCapture('session', 'capture', 'explicit-stop');
    await flush();
    expect(transcribe).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'empty_transcript', revision: 1 });
  });

  it('bounds PCM before creating a WAV or starting inference', async () => {
    const { client, events, transcribe } = setup(recorded());
    client.beginCapture({ ...input, maxDurationMs: 1 });
    await flush();
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'capture_audio_too_large' });
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('discards late inference after cancellation or session shutdown', async () => {
    let finish!: (value: { transcript: string }) => void;
    const transcribe = vi.fn(
      () =>
        new Promise<{ transcript: string }>((resolve) => {
          finish = resolve;
        }),
    );
    const { client, events } = setup(recorded(), transcribe);
    client.beginCapture(input);
    await flush();
    client.finalizeCapture('session', 'capture', 'explicit-stop');
    await flush();
    client.cancelCapture('session', 'capture');
    finish({ transcript: 'late' });
    await flush();
    expect(events.some((event) => event.kind === 'transcript-candidate')).toBe(false);
    await client.shutdown('session-shutdown');
    await expect(client.start()).rejects.toThrow('closed');
  });

  it('times out hung inference with no automatic billed retry', async () => {
    vi.useFakeTimers();
    const transcribe = vi.fn(() => new Promise<{ transcript: string }>(() => undefined));
    const { client, events } = setup(recorded(), transcribe);
    client.beginCapture(input);
    await flush();
    client.finalizeCapture('session', 'capture', 'explicit-stop');
    await flush();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'transcription_timed_out', revision: 1 });
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it('requires revision-bound authority before admitting playback overlap', async () => {
    const transcribe = vi.fn(async () => ({ transcript: 'stop' }));
    const { client, events } = setup(
      [
        {
          pcm: Buffer.alloc(PCM_FRAME_BYTES * 60, 24),
          state: 'stopped',
          activity: { ...speechActivity, echoDiscriminatedSpeechMs: 1_200 },
        },
      ],
      transcribe,
    );
    client.setPlaybackState('session', 7, true, { text: 'Po is working', stopPhrases: ['stop'] });
    client.beginCapture({ ...input, mode: 'autonomous' });
    await flush();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'barge-in-evidence',
        playbackGeneration: 7,
        evidence: expect.objectContaining({ exactStopCommand: true }),
      }),
    );
    client.confirmBargeIn('session', 'capture', 'turn', 6, 'promote');
    expect(events.filter((event) => event.kind === 'capture-state' && event.state === 'speech')).toHaveLength(0);
    client.confirmBargeIn('session', 'capture', 'turn', 7, 'promote');
    expect(events.at(-1)).toMatchObject({ kind: 'capture-state', state: 'speech' });
    client.setPlaybackState('session', 7, false);
    client.finalizeCapture('session', 'capture', 'explicit-stop');
    await flush();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'transcript-candidate',
        evidence: expect.objectContaining({ playbackOverlapMs: 1_200 }),
      }),
    );
  });

  it('does not bill ambient audio without browser-confirmed autonomous speech', async () => {
    const { client, events, transcribe } = setup([
      {
        pcm: Buffer.alloc(PCM_FRAME_BYTES, 24),
        state: 'stopped',
        activity: { ...speechActivity, state: 'listening', classifiedSpeechMs: 0 },
      },
    ]);
    client.beginCapture({ ...input, mode: 'autonomous' });
    await flush();
    client.finalizeCapture('session', 'capture', 'auto-disabled');
    await flush();
    expect(transcribe).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'empty_transcript' });
  });

  it('bounds the wait for a browser that provides no audio', async () => {
    vi.useFakeTimers();
    const { client, events, media } = setup([]);
    client.beginCapture(input);
    await flush();
    await vi.advanceTimersByTimeAsync(25_001);
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'capture_client_timeout' });
    expect(media.abortCapture).toHaveBeenCalledOnce();
  });

  it('releases both watchdogs on shutdown without a late failure or duplicate abort', async () => {
    vi.useFakeTimers();
    const { client, events, media } = setup([]);
    client.beginCapture(input);
    await flush();
    await client.shutdown('session-shutdown');
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(input.maxDurationMs + 1);
    expect(media.abortCapture).toHaveBeenCalledOnce();
    expect(events.some((event) => event.kind === 'failure')).toBe(false);
  });

  it('does not accept captures beyond the 300 second ceiling', () => {
    const { client, events, media } = setup([]);
    client.beginCapture({ ...input, maxDurationMs: 300_001 });
    expect(events.at(-1)).toMatchObject({ kind: 'failure', code: 'invalid_capture_limit' });
    expect(media.startCapture).not.toHaveBeenCalled();
  });
});
