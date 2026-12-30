import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ResolvedVoiceConfig, VoiceAdapterConfig } from '@agimon-ai/po-config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { ManualTranscriptionError } from '../src/dataTypes/ManualTranscriptionError';
import { FfmpegEncodedAudioDecoder } from '../src/services/encodedAudio/sync';
import { SystemClock } from '../src/services/infrastructure';
import { ManualTranscriptionService } from '../src/services/manualTranscription';
import { ManualTranscriptionApi, normalizeManualTranscriptionMediaType } from '../src/services/manualTranscriptionApi';
import { encodePcm16Wav } from '../src/services/pcm';
import type {
  IClock,
  IExecutableResolver,
  IProcessSpawner,
  ITemporaryWorkspace,
  ITranscriberAdapter,
  ITranscriberRegistry,
  ProcessResult,
  RunningProcess,
  TimerHandle,
  TranscriptionAdapterOutput,
} from '../src/types';
import {
  MANUAL_TRANSCRIPTION_DURATION_HEADER,
  MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES,
  MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES,
  MANUAL_TRANSCRIPTION_ROUTE,
  MANUAL_TRANSCRIPTION_TIMEOUT_MS,
  type IManualTranscriptionService,
} from '../src/types/manualTranscription';
import { testClientMetadataHeaders } from './support';
import { createTestVoiceSessionApi as createVoiceSessionApi } from './support';

const adapterConfig: VoiceAdapterConfig = { model: { id: 'test' } };
const voiceConfig: ResolvedVoiceConfig = {
  mode: 'legacy',
  engine: 'mlx-whisper',
  language: 'en',
  recorder: { device: ':0' },
  adapters: { 'mlx-whisper': adapterConfig },
};

function webmAudio(size = 16): Buffer {
  const audio = Buffer.alloc(size);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(audio);
  return audio;
}

function wavChunk(id: string, body: Buffer, declaredSize = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'ascii');
  header.writeUInt32LE(declaredSize, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

function wavFormat({
  format = 1,
  channels = 1,
  sampleRate = 16_000,
  bits = 16,
  blockAlign = (channels * bits) / 8,
  byteRate = sampleRate * blockAlign,
}: {
  format?: number;
  channels?: number;
  sampleRate?: number;
  bits?: number;
  blockAlign?: number;
  byteRate?: number;
} = {}): Buffer {
  const body = Buffer.alloc(16);
  body.writeUInt16LE(format, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(byteRate, 8);
  body.writeUInt16LE(blockAlign, 12);
  body.writeUInt16LE(bits, 14);
  return wavChunk('fmt ', body);
}

function extensibleFormat({
  subFormat = 1,
  cbSize = 22,
  validBits = 24,
  guidTail = Buffer.from('000000001000800000aa00389b71', 'hex'),
}: { subFormat?: number; cbSize?: number; validBits?: number; guidTail?: Buffer } = {}): Buffer {
  const body = Buffer.alloc(40);
  wavFormat({ format: 0xfffe, channels: 2, sampleRate: 48_000, bits: 24 }).copy(body, 0, 8);
  body.writeUInt16LE(cbSize, 16);
  body.writeUInt16LE(validBits, 18);
  body.writeUInt16LE(subFormat, 24);
  guidTail.copy(body, 26);
  return wavChunk('fmt ', body);
}

function riffWav(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...chunks]);
  return Buffer.concat([wavChunk('RIFF', body).subarray(0, 8), body]);
}

function request(body: Uint8Array, contentType = 'audio/webm; codecs=opus'): Request {
  return new Request(`http://voice.test${MANUAL_TRANSCRIPTION_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': contentType, [MANUAL_TRANSCRIPTION_DURATION_HEADER]: '125' },
    body,
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('manual transcription protocol and API', () => {
  it('normalizes supported MediaRecorder MIME values', () => {
    expect(normalizeManualTranscriptionMediaType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(normalizeManualTranscriptionMediaType('audio/mp4; codecs="mp4a.40.2"')).toBe('audio/mp4');
    expect(normalizeManualTranscriptionMediaType('audio/webm;codecs=vorbis')).toBeUndefined();
    expect(normalizeManualTranscriptionMediaType('audio/wav')).toBe('audio/wav');
    expect(normalizeManualTranscriptionMediaType('audio/wav; codecs=1')).toBeUndefined();
    expect(normalizeManualTranscriptionMediaType('audio/x-wav')).toBeUndefined();
  });

  it('accepts a bounded WAV recording with the WAV media type', async () => {
    const transcribe = vi.fn(async () => ({ transcript: 'hello' }));
    const api = new ManualTranscriptionApi({ transcribe });
    const wav = encodePcm16Wav(Buffer.alloc(320));
    expect((await api.fetch(request(wav, 'audio/wav'))).status).toBe(200);
    expect(transcribe).toHaveBeenCalledWith(wav, 'audio/wav', expect.any(AbortSignal));
    expect((await api.fetch(request(Buffer.alloc(MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES + 1), 'audio/wav'))).status).toBe(
      413,
    );
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it('accepts one bounded blob and returns the transcript', async () => {
    const transcribe = vi.fn(async () => ({ transcript: 'hello' }));
    const api = new ManualTranscriptionApi({ transcribe });
    const response = await api.fetch(request(webmAudio()));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ transcript: 'hello' });
    expect(transcribe).toHaveBeenCalledWith(new Uint8Array(webmAudio()), 'audio/webm', expect.any(AbortSignal));
  });

  it('rejects unsupported and oversized uploads before transcription', async () => {
    const transcribe = vi.fn(async () => ({ transcript: 'unused' }));
    const api = new ManualTranscriptionApi({ transcribe });
    expect((await api.fetch(request(webmAudio(), 'audio/ogg'))).status).toBe(415);
    expect((await api.fetch(request(webmAudio(MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES + 1)))).status).toBe(413);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('rejects empty bodies and other methods', async () => {
    const api = new ManualTranscriptionApi({ transcribe: async () => ({ transcript: 'unused' }) });
    expect((await api.fetch(request(Buffer.alloc(0)))).status).toBe(400);
    expect(
      (
        await api.fetch(
          new Request(`http://voice.test${MANUAL_TRANSCRIPTION_ROUTE}`, {
            headers: { 'content-type': 'audio/webm' },
          }),
        )
      ).status,
    ).toBe(405);
  });

  it('rejects a missing or excessive claimed duration before reading audio', async () => {
    const transcribe = vi.fn(async () => ({ transcript: 'unused' }));
    const api = new ManualTranscriptionApi({ transcribe });
    const missing = new Request(`http://voice.test${MANUAL_TRANSCRIPTION_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/webm' },
      body: webmAudio(),
    });
    const excessive = request(webmAudio());
    excessive.headers.set(MANUAL_TRANSCRIPTION_DURATION_HEADER, '300001');

    expect((await api.fetch(missing)).status).toBe(400);
    expect((await api.fetch(excessive)).status).toBe(400);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it.each([
    [
      new ManualTranscriptionError({ kind: 'timeout', message: 'private timeout detail' }),
      504,
      'timeout',
      'Voice transcription timed out.',
    ],
    [
      new ManualTranscriptionError({ kind: 'unavailable', message: 'private config path' }),
      503,
      'unavailable',
      'Voice transcription is not configured.',
    ],
    [
      new ManualTranscriptionError({ kind: 'empty_transcript', message: 'private output' }),
      422,
      'empty_transcript',
      'Voice transcription was empty.',
    ],
    [
      new ManualTranscriptionError({ kind: 'invalid_audio', message: 'private decoder detail' }),
      400,
      'invalid_audio',
      'Audio recording is invalid.',
    ],
    [
      new ManualTranscriptionError({ kind: 'output_too_large', message: 'private output' }),
      502,
      'output_too_large',
      'Voice transcription output is too large.',
    ],
    [
      new Error('adapter failed at /private/workspace with token=secret'),
      500,
      'transcription_failed',
      'Voice transcription failed.',
    ],
  ])('maps service failures without exposing internal details', async (error, status, code, publicMessage) => {
    const api = new ManualTranscriptionApi({
      transcribe: async () => {
        throw error;
      },
    });
    const response = await api.fetch(request(webmAudio()));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code, error: publicMessage });
  });

  it('rejects a parallel request while one transcription is active', async () => {
    const pending = deferred<{ transcript: string }>();
    const transcribe = vi.fn(async () => await pending.promise);
    const api = new ManualTranscriptionApi({ transcribe });

    const first = api.fetch(request(webmAudio()));
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    const parallel = await api.fetch(request(webmAudio()));
    expect(parallel.status).toBe(409);
    expect(await parallel.json()).toEqual({
      code: 'transcription_busy',
      error: 'Voice transcription is already in progress.',
    });

    pending.resolve({ transcript: 'complete' });
    expect(await (await first).json()).toEqual({ transcript: 'complete' });
    expect((await api.fetch(request(webmAudio()))).status).toBe(200);
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it('aborts the active service request when the session API closes', async () => {
    let signal: AbortSignal | undefined;
    const api = new ManualTranscriptionApi({
      transcribe: async (_audio, _mediaType, activeSignal) => {
        signal = activeSignal;
        return await new Promise((_resolve, reject) => {
          activeSignal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
      },
    });

    const pending = api.fetch(request(webmAudio()));
    await vi.waitFor(() => expect(signal).toBeDefined());
    api.close();
    const response = await pending;

    expect(signal?.aborted).toBe(true);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ code: 'transcription_failed', error: 'Voice transcription failed.' });
  });

  it('cancels a stalled upload when the role is fenced and refuses new media until clearance', async () => {
    let role = new AbortController();
    const cancel = vi.fn();
    const transcribe = vi.fn(async () => ({ transcript: 'fresh' }));
    const media = { fetch: vi.fn(() => new Response()), close: vi.fn() };
    const api = createVoiceSessionApi({ roleSignal: () => role.signal, manualTranscription: { transcribe }, media });
    const upload = new Request(request(webmAudio()), {
      body: new ReadableStream({ cancel }),
      duplex: 'half',
    } as RequestInit);
    const pending = api.fetch(upload);
    role.abort();
    expect((await pending).status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
    expect((await api.fetch(request(webmAudio()))).status).toBe(503);
    expect((await api.fetch(new Request('http://voice.test/client/connect'))).status).toBe(503);
    expect(media.fetch).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    role = new AbortController();
    expect((await api.fetch(request(webmAudio()))).status).toBe(200);
    api.close();
  });

  it('aborts active transcription and discards a late success even after role clearance', async () => {
    let role = new AbortController();
    const started = deferred<AbortSignal | undefined>();
    const pending = deferred<{ transcript: string }>();
    const api = createVoiceSessionApi({
      roleSignal: () => role.signal,
      manualTranscription: {
        transcribe: (_audio, _media, signal) => {
          started.resolve(signal);
          return pending.promise;
        },
      },
    });
    const response = api.fetch(request(webmAudio()));
    const signal = await started.promise;
    role.abort();
    expect(signal?.aborted).toBe(true);
    role = new AbortController();
    pending.resolve({ transcript: 'stale' });
    const result = await response;
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain('stale');
    api.close();
  });

  it('rejects stale media responses and dictation acknowledgements across a role change', async () => {
    let role = new AbortController();
    const reply = deferred<Response>();
    const api = createVoiceSessionApi({
      roleSignal: () => role.signal,
      manualTranscription: { transcribe: vi.fn() },
      media: { fetch: () => reply.promise, close: vi.fn() },
    });
    const media = api.fetch(new Request('http://voice.test/client/connect'));
    const ack = api.fetch(new Request('http://voice.test/client/dictation-ack', { method: 'POST', body: '{}' }));
    role.abort();
    role = new AbortController();
    reply.resolve(new Response('stale'));
    expect((await media).status).toBe(503);
    expect((await ack).status).toBe(503);
    api.close();
  });

  it('forwards the admitted member to session media without reconstructing identity from the request', async () => {
    const media = { fetch: vi.fn(() => new Response()), close: vi.fn() };
    const api = createVoiceSessionApi({
      media,
      manualTranscription: { transcribe: async () => ({ transcript: 'unused' }) },
    });
    const request = new Request('http://voice.test/client/connect');
    const member = { issuer: 'issuer', subject: 'user', org: 'org', incarnation: 3 };
    const transport = { resolveMediaRegistration: vi.fn() };
    await api.fetch(request, member, transport);
    expect(media.fetch).toHaveBeenCalledWith(request, member, transport);
    api.close();
  });

  it('composes the manual route without changing existing route delegation', async () => {
    const manualTranscription: IManualTranscriptionService = { transcribe: async () => ({ transcript: 'composite' }) };
    const api = createVoiceSessionApi({ manualTranscription, clientConnectWaitMs: 0 });
    const manual = await api.fetch(request(webmAudio()));
    expect(await manual.json()).toEqual({ transcript: 'composite' });
    const existing = await api.fetch(
      new Request('http://voice.test/client/connect', {
        method: 'POST',
        headers: testClientMetadataHeaders('browser'),
        body: '{}',
      }),
    );
    expect(existing.status).toBe(400);
    api.close();
  });
});

describe('encoded audio decoder', () => {
  it('validates the container and invokes FFmpeg with private fixed-format output', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-decoder-test-'));
    const run = vi.fn(async (_executable: string, args: readonly string[]): Promise<ProcessResult> => {
      fs.writeFileSync(args.at(-1)!, encodePcm16Wav(Buffer.alloc(320)));
      return { code: 0, stdout: '', stderr: '' };
    });
    const resolver: IExecutableResolver = { resolve: () => '/usr/bin/ffmpeg' };
    const spawner: IProcessSpawner = {
      run,
      start: (): RunningProcess => {
        throw new Error('unused');
      },
    };
    try {
      const fileSystem = createNodePlatform().env(workspace);
      const output = await new FfmpegEncodedAudioDecoder(resolver, spawner, fileSystem).decode(
        webmAudio(),
        'audio/webm',
        workspace,
      );
      expect(output).toBe(path.join(workspace, 'recording.wav'));
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]![1]).toContain('pcm_s16le');
      expect(fs.statSync(output).mode & 0o777).toBe(0o600);
      await expect(
        new FfmpegEncodedAudioDecoder(resolver, spawner, fileSystem).decode(
          Buffer.from('not webm'),
          'audio/webm',
          workspace,
        ),
      ).rejects.toThrow('container');
      expect(run).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('WAV recording decoder', () => {
  function decoderFixture() {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-wav-decoder-test-'));
    const run = vi.fn(async (_executable: string, args: readonly string[]): Promise<ProcessResult> => {
      fs.writeFileSync(args.at(-1)!, encodePcm16Wav(Buffer.alloc(320)));
      return { code: 0, stdout: '', stderr: '' };
    });
    const decoder = new FfmpegEncodedAudioDecoder(
      { resolve: () => '/usr/bin/ffmpeg' },
      {
        run,
        start: (): RunningProcess => {
          throw new Error('unused');
        },
      },
      createNodePlatform().env(workspace),
    );
    return { workspace, run, decoder };
  }

  it('decodes a native recorder WAV from a distinct private input file', async () => {
    const { workspace, run, decoder } = decoderFixture();
    try {
      const wav = encodePcm16Wav(new Uint8Array(32_000));
      const input = new Uint8Array(wav.length + 2).subarray(1, -1);
      input.set(wav);
      const output = await decoder.decode(input, 'audio/wav', workspace);
      const args = run.mock.calls[0]![1];
      const inputPath = args[args.indexOf('-i') + 1]!;
      expect(output).toBe(path.join(workspace, 'recording.wav'));
      expect(inputPath).toBe(path.join(workspace, 'recording-input.wav'));
      expect(fs.readFileSync(inputPath)).toEqual(Buffer.from(input));
      expect(fs.statSync(inputPath).mode & 0o777).toBe(0o600);
      expect(args).toContain('pcm_s16le');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('accepts float, extensible, stereo, and metadata-bearing WAV layouts', async () => {
    const { workspace, run, decoder } = decoderFixture();
    try {
      await decoder.decode(
        riffWav(wavFormat({ format: 3, sampleRate: 44_100, bits: 32 }), wavChunk('data', Buffer.alloc(8))),
        'audio/wav',
        workspace,
      );
      await decoder.decode(
        riffWav(wavChunk('JUNK', Buffer.alloc(3)), extensibleFormat(), wavChunk('data', Buffer.alloc(12))),
        'audio/wav',
        workspace,
      );
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  const valid = encodePcm16Wav(Buffer.alloc(320));
  const oversizedRiff = Buffer.from(valid);
  oversizedRiff.writeUInt32LE(valid.length, 4);
  const overDuration = riffWav(wavFormat({ sampleRate: 8_000 }), wavChunk('data', Buffer.alloc(8_000 * 2 * 301)));
  it.each([
    ['a WebM body', webmAudio(), 'RIFF/WAVE'],
    ['a header-only fragment', valid.subarray(0, 8), 'RIFF/WAVE'],
    ['a truncated body', valid.subarray(0, valid.length - 2), 'truncated'],
    ['a RIFF size beyond the body', oversizedRiff, 'truncated'],
    ['a chunk size beyond the body', riffWav(wavFormat(), wavChunk('data', Buffer.alloc(4), 0xffff_ffff)), 'truncated'],
    ['data before format', riffWav(wavChunk('data', Buffer.alloc(4)), wavFormat()), 'out of order'],
    [
      'duplicate data',
      riffWav(wavFormat(), wavChunk('data', Buffer.alloc(2)), wavChunk('data', Buffer.alloc(2))),
      'out of order',
    ],
    ['duplicate format', riffWav(wavFormat(), wavFormat({ channels: 2 }), wavChunk('data', Buffer.alloc(4))), 'format'],
    ['a short format chunk', riffWav(wavChunk('fmt ', Buffer.alloc(14)), wavChunk('data', Buffer.alloc(2))), 'format'],
    ['no data chunk', riffWav(wavFormat()), 'no audio data'],
    [
      'a truncated trailing chunk header',
      riffWav(wavFormat(), wavChunk('data', Buffer.alloc(4)), Buffer.from('LIST')),
      'truncated',
    ],
    [
      'a missing final pad byte',
      riffWav(wavFormat(), wavChunk('data', Buffer.alloc(4)), wavChunk('JUNK', Buffer.alloc(3)).subarray(0, 11)),
      'truncated',
    ],
    [
      'an extensible GUID matching only its first bits',
      riffWav(extensibleFormat({ guidTail: Buffer.alloc(14) }), wavChunk('data', Buffer.alloc(12))),
      'format',
    ],
    [
      'a short extensible cbSize',
      riffWav(extensibleFormat({ cbSize: 0 }), wavChunk('data', Buffer.alloc(12))),
      'format',
    ],
    [
      'mismatched extensible valid bits',
      riffWav(extensibleFormat({ validBits: 0 }), wavChunk('data', Buffer.alloc(12))),
      'format',
    ],
    ['compressed audio', riffWav(wavFormat({ format: 0x55 }), wavChunk('data', Buffer.alloc(4))), 'uncompressed'],
    ['8-bit audio', riffWav(wavFormat({ bits: 8 }), wavChunk('data', Buffer.alloc(4))), 'uncompressed'],
    ['six channels', riffWav(wavFormat({ channels: 6 }), wavChunk('data', Buffer.alloc(12))), 'uncompressed'],
    [
      'zero channels',
      riffWav(wavFormat({ channels: 0, blockAlign: 0 }), wavChunk('data', Buffer.alloc(2))),
      'uncompressed',
    ],
    [
      'an excessive sample rate',
      riffWav(wavFormat({ sampleRate: 192_000 }), wavChunk('data', Buffer.alloc(4))),
      'uncompressed',
    ],
    ['a forged byte rate', riffWav(wavFormat({ byteRate: 1 }), wavChunk('data', Buffer.alloc(4))), 'uncompressed'],
    ['a partial frame', riffWav(wavFormat({ channels: 2 }), wavChunk('data', Buffer.alloc(6))), 'uncompressed'],
    ['audio longer than 300 seconds', overDuration, '300 seconds'],
  ])('rejects %s before FFmpeg runs', async (_name, audio, message) => {
    const { workspace, run, decoder } = decoderFixture();
    try {
      const decoded = decoder.decode(audio, 'audio/wav', workspace);
      await expect(decoded).rejects.toBeInstanceOf(ManualTranscriptionError);
      await expect(decoded).rejects.toThrow(message);
      await expect(decoded).rejects.toMatchObject({ kind: 'invalid_audio' });
      expect(run).not.toHaveBeenCalled();
      expect(fs.readdirSync(workspace)).toEqual([]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('manual transcription service', () => {
  it('selects one adapter and always cleans its workspace', async () => {
    const transcribe = vi.fn(async () => ({ transcript: '  decoded text  ' }));
    const adapter: ITranscriberAdapter = {
      engine: 'mlx-whisper',
      preflight: () => undefined,
      transcribe,
    };
    const select = vi.fn(() => ({ adapter, config: adapterConfig }));
    const registry: ITranscriberRegistry = { select };
    const remove = vi.fn();
    const workspaces: ITemporaryWorkspace = {
      create: () => '/private/workspace',
      writeFile: () => '/private/workspace/input',
      remove,
    };
    const decode = vi.fn(async () => '/private/workspace/recording.wav');
    const service = new ManualTranscriptionService(
      { load: () => voiceConfig },
      { decode },
      registry,
      workspaces,
      new SystemClock(),
    );

    await expect(service.transcribe(webmAudio(), 'audio/webm')).resolves.toEqual({ transcript: 'decoded text' });
    expect(select).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('/private/workspace');

    decode.mockRejectedValueOnce(new Error('decode failed'));
    await expect(service.transcribe(webmAudio(), 'audio/webm')).rejects.toThrow('decode failed');
    expect(remove).toHaveBeenCalledTimes(2);

    transcribe.mockResolvedValueOnce({ transcript: '   ' });
    await expect(service.transcribe(webmAudio(), 'audio/webm')).rejects.toThrow('transcription was empty');
    transcribe.mockResolvedValueOnce({ transcript: 'x'.repeat(MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES + 1) });
    await expect(service.transcribe(webmAudio(), 'audio/webm')).rejects.toThrow('output exceeded');
    expect(remove).toHaveBeenCalledTimes(4);
  });

  it('does not allocate private files or submit a model request after cancellation during config load', async () => {
    const controller = new AbortController();
    const create = vi.fn(() => '/private/workspace');
    const decode = vi.fn(async () => '/private/workspace/recording.wav');
    const select = vi.fn(() => {
      throw new Error('selection must not run');
    });
    const load = vi.fn(async () => {
      controller.abort();
      return voiceConfig;
    });
    const service = new ManualTranscriptionService(
      { load },
      { decode },
      { select },
      { create, writeFile: () => '/private/workspace/input', remove: vi.fn() },
      new SystemClock(),
    );
    await expect(service.transcribe(webmAudio(), 'audio/webm', controller.signal)).rejects.toThrow('cancelled');
    await expect(service.transcribe(webmAudio(), 'audio/webm', controller.signal)).rejects.toThrow('cancelled');
    expect(load).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it('reports a missing transcription adapter as unavailable before creating a workspace', async () => {
    const create = vi.fn(() => '/private/workspace');
    const service = new ManualTranscriptionService(
      { load: () => voiceConfig },
      { decode: async () => '/private/workspace/recording.wav' },
      {
        select: () => {
          throw new Error('No usable voice transcription adapter. mlx-whisper: not configured');
        },
      },
      { create, writeFile: () => '/private/workspace/input', remove: vi.fn() },
      new SystemClock(),
    );

    await expect(service.transcribe(webmAudio(), 'audio/webm')).rejects.toMatchObject({ kind: 'unavailable' });
    expect(create).not.toHaveBeenCalled();
  });
  it('aborts the adapter and defers cleanup when the caller cancels', async () => {
    const pending = deferred<TranscriptionAdapterOutput>();
    let signal: AbortSignal | undefined;
    const adapter: ITranscriberAdapter = {
      engine: 'mlx-whisper',
      preflight: () => undefined,
      transcribe: async (request) => {
        signal = request.signal;
        return await pending.promise;
      },
    };
    const remove = vi.fn();
    const service = new ManualTranscriptionService(
      { load: () => voiceConfig },
      { decode: async () => '/private/workspace/recording.wav' },
      { select: () => ({ adapter, config: adapterConfig }) },
      {
        create: () => '/private/workspace',
        writeFile: () => '/private/workspace/input',
        remove,
      },
      new SystemClock(),
    );
    const controller = new AbortController();

    const result = service.transcribe(webmAudio(), 'audio/webm', controller.signal);
    const cancelled = expect(result).rejects.toThrow('Voice transcription was cancelled.');
    await vi.waitFor(() => expect(signal).toBeDefined());
    controller.abort();
    await cancelled;

    expect(signal?.aborted).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    pending.reject(new Error('adapter stopped'));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('/private/workspace'));
  });

  it('returns a timeout before deferring workspace cleanup until the aborted adapter settles', async () => {
    const pending = deferred<TranscriptionAdapterOutput>();
    let timeoutCallback = (): void => undefined;
    let signal: AbortSignal | undefined;
    const clear = vi.fn();
    const clock: IClock = {
      now: () => 0,
      setInterval: () => ({}) as TimerHandle,
      setTimeout: (callback, milliseconds) => {
        expect(milliseconds).toBe(MANUAL_TRANSCRIPTION_TIMEOUT_MS);
        timeoutCallback = callback;
        return {} as TimerHandle;
      },
      clear,
    };
    const adapter: ITranscriberAdapter = {
      engine: 'mlx-whisper',
      preflight: () => undefined,
      transcribe: async (request) => {
        signal = request.signal;
        return await pending.promise;
      },
    };
    const remove = vi.fn();
    const service = new ManualTranscriptionService(
      { load: () => voiceConfig },
      { decode: async () => '/private/workspace/recording.wav' },
      { select: () => ({ adapter, config: adapterConfig }) },
      {
        create: () => '/private/workspace',
        writeFile: () => '/private/workspace/input',
        remove,
      },
      clock,
    );

    const result = service.transcribe(webmAudio(), 'audio/webm');
    const timedOut = expect(result).rejects.toThrow('Voice transcription timed out.');
    await vi.waitFor(() => expect(signal).toBeDefined());
    timeoutCallback();
    await timedOut;

    expect(signal?.aborted).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    pending.reject(new Error('adapter stopped'));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('/private/workspace'));
    expect(clear).toHaveBeenCalledOnce();
  });
});
