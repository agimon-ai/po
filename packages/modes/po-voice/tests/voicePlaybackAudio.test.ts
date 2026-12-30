import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { bufferVoicePlayback, readVoicePlaybackStream } from '../src/dataTypes/voicePlaybackAudio';
import { VOICE_MEDIA_CONTENT_TYPE, VOICE_MEDIA_PLAYBACK_STATE_HEADER } from '../src/types/clientMedia';

function pcmResponse(bytes: number[]) {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
  });
}

function sealedResponse() {
  return new Response(null, {
    status: 204,
    headers: { [VOICE_MEDIA_PLAYBACK_STATE_HEADER]: 'sealed' },
  });
}

describe('voicePlaybackAudio', () => {
  it('streams ordered chunks, retries unsealed 204 responses, and stops cleanly when sealed', async () => {
    const poll = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(pcmResponse([1, 2]))
      .mockResolvedValueOnce(pcmResponse([3, 4, 5, 6]))
      .mockResolvedValueOnce(sealedResponse());

    const stream = readVoicePlaybackStream(new AbortController().signal, poll, 0);
    const bytes = await bufferVoicePlayback(stream);

    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(poll).toHaveBeenCalledTimes(4);
    const iterator = stream[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it('rejects with AbortError when aborted before or during playback', async () => {
    const controller = new AbortController();
    controller.abort();
    const poll = vi.fn<() => Promise<Response>>();
    const stream = readVoicePlaybackStream(controller.signal, poll, 0);

    await expect(bufferVoicePlayback(stream)).rejects.toMatchObject({ name: 'AbortError' });
    expect(poll).not.toHaveBeenCalled();

    const active = new AbortController();
    const inFlight = readVoicePlaybackStream(
      active.signal,
      async () => {
        active.abort();
        return new Response(null, { status: 204 });
      },
      0,
    );
    await expect(bufferVoicePlayback(inFlight)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('surfaces custom responseError and rejects invalid odd-byte PCM payloads', async () => {
    const customError = new Error('playback expired');
    const failing = readVoicePlaybackStream(
      new AbortController().signal,
      async () => new Response('gone', { status: 410 }),
      0,
      async () => customError,
    );
    await expect(bufferVoicePlayback(failing)).rejects.toBe(customError);

    const odd = readVoicePlaybackStream(new AbortController().signal, async () => pcmResponse([1, 2, 3]), 0);
    await expect(bufferVoicePlayback(odd)).rejects.toThrow('Voice playback response is invalid.');
  });

  it('does not call return() when iterator.next() rejects, and calls return() on abrupt body failure', async () => {
    const nextFailure = new Error('network failed');
    const onReturnNext = vi.fn(async () => ({ value: undefined, done: true as const }));
    await expect(
      bufferVoicePlayback({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw nextFailure;
          },
          return: onReturnNext,
        }),
      }),
    ).rejects.toBe(nextFailure);
    expect(onReturnNext).not.toHaveBeenCalled();

    const onReturnBody = vi.fn(async () => ({ value: undefined, done: true as const }));
    const badChunk = {} as Uint8Array;
    Object.defineProperty(badChunk, 'byteLength', {
      get() {
        throw new Error('bad length');
      },
    });
    let emitted = false;
    await expect(
      bufferVoicePlayback({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (emitted) return { value: undefined, done: true as const };
            emitted = true;
            return { value: badChunk, done: false as const };
          },
          return: onReturnBody,
        }),
      }),
    ).rejects.toThrow('bad length');
    expect(onReturnBody).toHaveBeenCalledTimes(1);
  });

  it('avoids async generators and for-await syntax for Hermes native bundle compatibility', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/dataTypes/voicePlaybackAudio.ts'), 'utf8');
    expect(source).not.toMatch(/\basync\s+function\s*\*/u);
    expect(source).not.toMatch(/\bfor\s+await\s*\(/u);
  });
});
