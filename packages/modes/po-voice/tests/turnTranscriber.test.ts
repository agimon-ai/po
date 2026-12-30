import { afterEach, describe, expect, it, vi } from 'vitest';

import { TurnTranscriber } from '../src/services/turnTranscriber';
import type { IClock } from '../src/types';

const clock: IClock = {
  now: () => Date.now(),
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clear: (handle) => clearTimeout(handle),
};

afterEach(() => vi.useRealTimers());

describe('TurnTranscriber', () => {
  it('returns one normalized successful transcript without retrying', async () => {
    const retryNormalized = vi.fn(async () => 'retry');
    const outcome = await new TurnTranscriber(clock).transcribe({
      transcribe: async () => '  exact user words  ',
      retryNormalized,
    });

    expect(outcome).toEqual({ kind: 'success', transcript: 'exact user words' });
    expect(retryNormalized).not.toHaveBeenCalled();
  });

  it('preserves generic ASR evidence from a structured adapter result', async () => {
    await expect(
      new TurnTranscriber(clock).transcribe({
        transcribe: async () => ({
          transcript: '  short command  ',
          evidence: { noSpeechProbability: 0.1, speechDurationMs: 300 },
        }),
      }),
    ).resolves.toEqual({
      kind: 'success',
      transcript: 'short command',
      evidence: { noSpeechProbability: 0.1, speechDurationMs: 300 },
    });
  });

  it('retains decoding evidence when both structured passes are empty', async () => {
    await expect(
      new TurnTranscriber(clock).transcribe({
        transcribe: async () => ({ transcript: '', evidence: { noSpeechProbability: 0.7 } }),
        retryNormalized: async () => ({ transcript: ' ', evidence: { noSpeechProbability: 0.9 } }),
      }),
    ).resolves.toEqual({ kind: 'empty', evidence: { noSpeechProbability: 0.9 } });
  });
  it('performs at most one normalized retry after an empty nonzero pass', async () => {
    const retryNormalized = vi.fn(async () => ' recovered words ');
    const outcome = await new TurnTranscriber(clock).transcribe({
      transcribe: async () => '',
      retryNormalized,
    });

    expect(outcome).toEqual({ kind: 'success', transcript: 'recovered words' });
    expect(retryNormalized).toHaveBeenCalledOnce();
  });

  it('returns empty without a configured normalized retry', async () => {
    await expect(new TurnTranscriber(clock).transcribe({ transcribe: async () => '  ' })).resolves.toEqual({
      kind: 'empty',
    });
  });

  it('aborts a hung adapter at the shared deadline', async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    const pending = new TurnTranscriber(clock).transcribe({
      timeoutMs: 15_000,
      transcribe: (signal) => {
        observedSignal = signal;
        return new Promise<string>(() => undefined);
      },
    });

    await vi.advanceTimersByTimeAsync(15_000);

    await expect(pending).resolves.toEqual({ kind: 'timeout' });
    expect(observedSignal?.aborted).toBe(true);
  });

  it('keeps one timer over a retry and clears it after every outcome', async () => {
    vi.useFakeTimers();
    const service = new TurnTranscriber(clock);
    const controller = new AbortController();
    const transcribe = vi.fn(async () => 'ok');
    controller.abort();
    await expect(service.transcribe({ signal: controller.signal, transcribe })).resolves.toMatchObject({
      code: 'transcription_aborted',
    });
    expect(transcribe).not.toHaveBeenCalled();
    await service.transcribe({ transcribe });
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      service.transcribe({
        transcribe: () => {
          throw new Error('adapter failed');
        },
      }),
    ).resolves.toMatchObject({ code: 'transcription_failed' });
    expect(vi.getTimerCount()).toBe(0);
    let signal: AbortSignal | undefined;
    const pending = service.transcribe({
      timeoutMs: 100,
      transcribe: () => new Promise<string>((resolve) => setTimeout(() => resolve(''), 75)),
      retryNormalized: (owned) => {
        signal = owned;
        return new Promise<string>(() => undefined);
      },
    });
    await vi.advanceTimersByTimeAsync(75);
    expect(signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toEqual({ kind: 'timeout' });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('distinguishes caller cancellation from timeout', async () => {
    const controller = new AbortController();
    const pending = new TurnTranscriber(clock).transcribe({
      signal: controller.signal,
      transcribe: async () => new Promise<string>(() => undefined),
    });
    controller.abort();

    await expect(pending).resolves.toEqual({ kind: 'failure', code: 'transcription_aborted' });
  });
});
