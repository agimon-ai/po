import { MAX_NARRATION_TEXT_CHARACTERS } from '@agimon-ai/po-session/narration';
import { MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES, type VoiceSpeech } from '@agimon-ai/po-voice/voiceSpeech';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type CloudVoiceEnv,
  CloudVoiceState,
  cloudVoiceEnabled,
  createCloudVoiceSpeech,
} from '../src/composition/voiceSpeech';

const AUDIO = Buffer.from('browser recording');
const request: Parameters<VoiceSpeech['narration']['synthesize']>[0] = {
  id: 1,
  kind: 'final',
  text: 'Done.',
  config: { engine: 'macos-say' },
};
const fake = (respond: () => Promise<Response> = async () => Response.json({ text: ' hello ' })) => {
  const run = vi.fn(respond);
  return { run, ai: { run } as unknown as NonNullable<CloudVoiceEnv['AI']> };
};

function delayedResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('edge Voice gate', () => {
  it.each([undefined, 'off', 'invalid', 'ON', 'on'])('requires an AI binding as well as flag %s', (flag) => {
    const { ai } = fake();
    expect(cloudVoiceEnabled({ PO_CLOUD_VOICE: flag })).toBe(false);
    expect(cloudVoiceEnabled({ AI: ai, PO_CLOUD_VOICE: flag })).toBe(flag === 'on');
  });
});

describe('Workers AI speech adapter', () => {
  it('sends browser containers unchanged as base64 with the current session language', async () => {
    const { ai, run } = fake();
    let language = 'en';
    const speech = createCloudVoiceSpeech(ai, () => language);
    for (const mediaType of ['audio/webm', 'audio/mp4', 'audio/wav'] as const)
      expect(await speech.transcription.transcribe(AUDIO, mediaType)).toEqual({ transcript: 'hello' });
    language = 'vi';
    await speech.transcription.transcribe(AUDIO, 'audio/mp4');
    expect(run).toHaveBeenLastCalledWith(
      '@cf/openai/whisper-large-v3-turbo',
      { audio: AUDIO.toString('base64'), language: 'vi' },
      { returnRawResponse: true },
    );
  });

  it.each([
    [{ text: '' }, 'empty_transcript'],
    [{ text: 42 }, 'unavailable'],
    [{ wrong: true }, 'unavailable'],
    [{ text: 'x'.repeat(MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES + 1) }, 'output_too_large'],
  ])('rejects invalid or oversized transcripts', async (output, kind) => {
    const { ai } = fake(async () => Response.json(output));
    await expect(
      createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(AUDIO, 'audio/webm'),
    ).rejects.toMatchObject({ kind });
  });

  it('rejects empty and oversized input without a billed call', async () => {
    const { ai, run } = fake();
    const speech = createCloudVoiceSpeech(ai, () => undefined);
    await expect(speech.transcription.transcribe(Buffer.alloc(0), 'audio/webm')).rejects.toMatchObject({
      kind: 'invalid_audio',
    });
    await expect(speech.transcription.transcribe(Buffer.alloc(4 * 1024 * 1024 + 1), 'audio/mp4')).rejects.toMatchObject(
      { kind: 'invalid_audio' },
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('bounds response bytes while streaming and cancels oversize output', async () => {
    const cancel = vi.fn();
    const { ai } = fake(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024 + 1));
            },
            cancel,
          }),
        ),
    );
    await expect(
      createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(AUDIO, 'audio/webm'),
    ).rejects.toMatchObject({ kind: 'output_too_large' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('does not retry upstream failures or expose provider details', async () => {
    const { ai, run } = fake(async () => {
      throw new Error('provider secret');
    });
    await expect(
      createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(AUDIO, 'audio/webm'),
    ).rejects.toThrow('Workers AI transcription failed.');
    expect(run).toHaveBeenCalledOnce();
  });

  it('discards cancelled output and holds the lane until upstream actually settles', async () => {
    let finish!: (response: Response) => void;
    const { ai, run } = fake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const speech = createCloudVoiceSpeech(ai, () => undefined);
    const controller = new AbortController();
    const pending = speech.transcription.transcribe(AUDIO, 'audio/webm', controller.signal);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    await expect(speech.transcription.transcribe(AUDIO, 'audio/webm')).rejects.toMatchObject({ kind: 'unavailable' });
    expect(run).toHaveBeenCalledOnce();
    finish(Response.json({ text: 'late' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    run.mockResolvedValue(Response.json({ text: 'next' }));
    expect(await speech.transcription.transcribe(AUDIO, 'audio/webm')).toEqual({ transcript: 'next' });
  });

  it('returns a deadline error without automatic retries', async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const { ai, run } = fake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(AUDIO, 'audio/webm');
    const assertion = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
    expect(run).toHaveBeenCalledOnce();
    finish(Response.json({ text: 'late' }));
  });

  it('delivers complete samples before EOF, reassembling split samples in order', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const { ai, run } = fake(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
              controller.enqueue(Uint8Array.of(1, 2, 3));
            },
          }),
        ),
    );
    const { narration } = createCloudVoiceSpeech(ai, () => undefined);
    const signal = new AbortController().signal;
    const stream = narration.synthesizeStream!(request, signal)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toStrictEqual(Uint8Array.of(1, 2));
    await expect(narration.synthesize(request, signal)).rejects.toMatchObject({ kind: 'unavailable' });
    source.enqueue(Uint8Array.of(4));
    source.close();
    expect((await stream.next()).value).toStrictEqual(Uint8Array.of(3, 4));
    expect((await stream.next()).done).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('cancels a stalled PCM body without replay', async () => {
    const cancel = vi.fn();
    const { ai, run } = fake(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Uint8Array.of(1, 2));
            },
            cancel,
          }),
        ),
    );
    const controller = new AbortController();
    const { narration } = createCloudVoiceSpeech(ai, () => undefined);
    const stream = narration.synthesizeStream!(request, controller.signal)[Symbol.asyncIterator]();
    await stream.next();
    const pending = stream.next();
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(cancel).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it('requests raw mono 16 kHz PCM for existing narration playback', async () => {
    const { ai, run } = fake(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Uint8Array.of(9, 0, 255, 128, 9).subarray(1, 4));
              controller.enqueue(Uint8Array.of(3));
              controller.close();
            },
          }),
        ),
    );
    const speech = createCloudVoiceSpeech(ai, () => undefined);
    const pcm = await speech.narration.synthesize(request, new AbortController().signal);
    expect(pcm).toStrictEqual(Uint8Array.of(0, 255, 128, 3));
    expect(run).toHaveBeenCalledWith(
      '@cf/deepgram/aura-2-en',
      { text: 'Done.', encoding: 'linear16', container: 'none', sample_rate: 16_000 },
      { returnRawResponse: true },
    );
  });

  it('rejects incomplete PCM samples and oversized narration text', async () => {
    const { ai, run } = fake(async () => new Response(new Uint8Array([1])));
    const speech = createCloudVoiceSpeech(ai, () => undefined);
    await expect(speech.narration.synthesize(request, new AbortController().signal)).rejects.toThrow('invalid PCM');
    await expect(
      speech.narration.synthesize(
        { ...request, text: 'x'.repeat(MAX_NARRATION_TEXT_CHARACTERS + 1) },
        new AbortController().signal,
      ),
    ).rejects.toThrow('exceeds the limit');
    expect(run).toHaveBeenCalledOnce();
  });

  it('does not play encoded audio as raw PCM when the provider returns the wrong format', async () => {
    const { ai } = fake(
      async () => new Response(new Uint8Array([0, 1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }),
    );
    await expect(
      createCloudVoiceSpeech(ai, () => undefined).narration.synthesize(request, new AbortController().signal),
    ).rejects.toThrow('invalid PCM');
  });

  it('withdraws the service when its session lifetime ends', async () => {
    const { ai, run } = fake();
    const lifetime = new AbortController();
    const speech = createCloudVoiceSpeech(ai, () => undefined, lifetime.signal);
    lifetime.abort(new Error('session closed'));
    await expect(speech.transcription.transcribe(AUDIO, 'audio/webm')).rejects.toThrow('session closed');
    expect(run).not.toHaveBeenCalled();
  });
});

it('keeps a cancelled lane across config rebinds without blocking other sessions or owners', async () => {
  const state = new CloudVoiceState();
  const { ai, run } = fake();
  const delayed = delayedResponse();
  run.mockReturnValueOnce(delayed.promise);
  const lifetime = new AbortController();
  const old = createCloudVoiceSpeech(ai, () => undefined, lifetime.signal, state, 'one');
  const pending = old.transcription.transcribe(AUDIO, 'audio/webm');
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  lifetime.abort(new Error('config replaced'));
  await expect(pending).rejects.toThrow('config replaced');
  const transcribe = (owner: CloudVoiceState, session: string) =>
    createCloudVoiceSpeech(ai, () => undefined, undefined, owner, session).transcription.transcribe(
      AUDIO,
      'audio/webm',
    );
  await expect(transcribe(state, 'one')).rejects.toMatchObject({ kind: 'unavailable' });
  await expect(transcribe(state, 'two')).resolves.toEqual({ transcript: 'hello' });
  await expect(transcribe(new CloudVoiceState(), 'one')).resolves.toEqual({ transcript: 'hello' });
  delayed.resolve(Response.json({ text: 'late' }));
  await vi.waitFor(() => expect(state.inFlight.size).toBe(0));
  await expect(transcribe(state, 'one')).resolves.toEqual({ transcript: 'hello' });
});

it('fences active speech and old tickets synchronously and does not reopen an unsettled lane', async () => {
  const state = new CloudVoiceState();
  const { ai, run } = fake();
  const delayed = delayedResponse();
  run.mockReturnValueOnce(delayed.promise);
  const speech = createCloudVoiceSpeech(ai, () => undefined, undefined, state);
  const ticket = speech.roleSignal();
  const pending = speech.narration.synthesize(request, new AbortController().signal);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  state.fence();
  expect(ticket.aborted).toBe(true);
  await expect(pending).rejects.toThrow('role is changing');
  await expect(speech.transcription.transcribe(AUDIO, 'audio/webm')).rejects.toMatchObject({ kind: 'unavailable' });
  state.resume();
  expect(ticket.aborted).toBe(true);
  expect(speech.roleSignal().aborted).toBe(false);
  await expect(speech.narration.synthesize(request, new AbortController().signal)).rejects.toMatchObject({
    kind: 'unavailable',
  });
  expect(run).toHaveBeenCalledOnce();
  delayed.resolve(new Response(Uint8Array.of(1, 2)));
  await vi.waitFor(() => expect(state.inFlight.size).toBe(0));
});

it('redacts provider diagnostics from narration', async () => {
  const { ai } = fake(async () => {
    throw new Error('private provider response');
  });
  const speech = createCloudVoiceSpeech(ai, () => undefined);
  await expect(speech.narration.synthesize(request, new AbortController().signal)).rejects.toThrow(
    'Workers AI narration failed.',
  );
});

it('holds a fenced stream lane until provider cancellation completes', async () => {
  const state = new CloudVoiceState();
  let release!: () => void;
  const cancellation = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = vi.fn(() => cancellation);
  const pull = vi.fn();
  const { ai } = fake(async () => new Response(new ReadableStream({ cancel, pull })));
  const speech = createCloudVoiceSpeech(ai, () => undefined, undefined, state);
  const pending = speech.narration.synthesize(request, new AbortController().signal);
  await vi.waitFor(() => expect(pull).toHaveBeenCalled());
  state.fence();
  await expect(pending).rejects.toThrow('role is changing');
  state.resume();
  expect(cancel).toHaveBeenCalledOnce();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.inFlight.size).toBe(1);
  release();
  await vi.waitFor(() => expect(state.inFlight.size).toBe(0));
});

it('encodes plain Edge WAV bytes as base64', async () => {
  const { ai, run } = fake();
  const wav = Uint8Array.of(82, 73, 70, 70) as Buffer;
  await createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(wav, 'audio/wav');
  expect(run).toHaveBeenCalledWith(expect.any(String), { audio: 'UklGRg==' }, expect.anything());
});

it('cancels unsuccessful provider bodies before freeing the lane', async () => {
  const cancel = vi.fn();
  const { ai } = fake(async () => new Response(new ReadableStream({ cancel }), { status: 503 }));
  await expect(
    createCloudVoiceSpeech(ai, () => undefined).transcription.transcribe(AUDIO, 'audio/webm'),
  ).rejects.toMatchObject({ kind: 'unavailable' });
  expect(cancel).toHaveBeenCalledOnce();
});
