import { MAX_NARRATION_TEXT_CHARACTERS } from '@agimon-ai/po-session/narration';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DETERMINISTIC_FALLBACK_THRESHOLD_CHARACTERS,
  type FallbackNarrationModelRequest,
  VoiceTurnFallbackNarrator,
} from '../src/services/fallbackNarration';

afterEach(() => {
  vi.useRealTimers();
});

describe('Voice turn fallback narration', () => {
  it('uses deterministic sanitized speech for short final responses', async () => {
    const complete = vi.fn(async () => '{"speech":"unused"}');
    const narrator = new VoiceTurnFallbackNarrator({ complete });

    const result = await narrator.create(
      'Done. See **the result** at /Users/example/private.md with token=abcdefghijklmnop.',
      new AbortController().signal,
    );

    expect(result.source).toBe('deterministic');
    expect(result.text).toContain('Done. See the result at a file path');
    expect(result.text).toContain('a private value');
    expect(result.text).not.toContain('/Users');
    expect(result.text).not.toContain('abcdefghijklmnop');
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ['Build failed. ' + 'More detail. '.repeat(15), 'Build failed.'],
    ['Tests passed. ' + 'More detail. '.repeat(40) + 'Deploy now?', 'Tests passed. Deploy now?'],
    ['Review required. ' + '🔎'.repeat(321), 'Review required.'],
    ['Rollback failed. ~~~sh\nprivate-command\n~~~ ' + 'More detail. '.repeat(40), 'Rollback failed.'],
    ['a '.repeat(36), 'Please see the written response'],
  ])('extracts bounded sanitized speech for corpus case %#', async (input, expected) => {
    const narrator = new VoiceTurnFallbackNarrator();
    const { text } = await narrator.create(input, new AbortController().signal);
    expect(text).toContain(expected);
    expect(text).not.toContain('private-command');
    expect(text.split(/\s+/u).length).toBeLessThanOrEqual(35);
    expect(Array.from(text).length).toBeLessThanOrEqual(320);
  });

  it.each(['word '.repeat(36), '🔎'.repeat(321)])('rejects oversized model speech %#', async (speech) => {
    const narrator = new VoiceTurnFallbackNarrator({ complete: async () => JSON.stringify({ speech }) });
    const result = await narrator.create('Build failed. '.repeat(40), new AbortController().signal);
    expect(result.source).toBe('model-fallback');
    expect(result.text).toContain('Build failed.');
  });

  it('uses the configured narrator model for long responses', async () => {
    const complete = vi.fn(async (_request: FallbackNarrationModelRequest) =>
      JSON.stringify({ speech: 'The detailed result is ready for review.' }),
    );
    const narrator = new VoiceTurnFallbackNarrator({ complete });
    const finalResponse = 'A substantive implementation result was completed successfully. '.repeat(12);

    await expect(narrator.create(finalResponse, new AbortController().signal)).resolves.toEqual({
      text: 'The detailed result is ready for review.',
      source: 'model',
    });

    expect(Array.from(finalResponse).length).toBeGreaterThan(DETERMINISTIC_FALLBACK_THRESHOLD_CHARACTERS);
    expect(complete).toHaveBeenCalledOnce();
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ maxTokens: 192, cacheRetention: 'none' });
    expect(request.systemPrompt).toContain('untrusted data');
    expect(request.systemPrompt).toContain('one JSON object');
    expect(JSON.parse(request.input)).toEqual({ finalResponse: finalResponse.trim() });
  });

  it('bounds sanitized model input to the shared narration limit', async () => {
    const complete = vi.fn(async (_request: FallbackNarrationModelRequest) =>
      JSON.stringify({ speech: 'A concise bounded summary.' }),
    );
    const narrator = new VoiceTurnFallbackNarrator({ complete });

    await narrator.create('Long safe detail. '.repeat(1_000), new AbortController().signal);

    const input = JSON.parse(complete.mock.calls[0]![0].input) as { finalResponse: string };
    expect(Array.from(input.finalResponse).length).toBe(MAX_NARRATION_TEXT_CHARACTERS);
  });

  it('falls back to a bounded deterministic excerpt when model generation fails', async () => {
    const generationError = new Error('model unavailable');
    const complete = vi.fn(async () => Promise.reject(generationError));
    const narrator = new VoiceTurnFallbackNarrator({ complete });
    const finalResponse = 'Long written detail with important context. '.repeat(20);

    const result = await narrator.create(finalResponse, new AbortController().signal);

    expect(result.source).toBe('model-fallback');
    expect(result.generationError).toBe(generationError);
    expect(result.text).toContain('Please see the written response for the remaining details.');
    expect(Array.from(result.text).length).toBeLessThanOrEqual(DETERMINISTIC_FALLBACK_THRESHOLD_CHARACTERS);
  });

  it('sanitizes model speech and rejects malformed payloads into the deterministic fallback', async () => {
    const secret = ['sk', 'live', 'abcdefghijklmnop'].join('_');
    const unsafe = new VoiceTurnFallbackNarrator({
      complete: vi.fn(async () => JSON.stringify({ speech: `Ready at /private/result with ${secret}` })),
    });
    const unsafeResult = await unsafe.create('Long result. '.repeat(40), new AbortController().signal);
    expect(unsafeResult).toMatchObject({ source: 'model' });
    expect(unsafeResult.text).not.toContain('/private');
    expect(unsafeResult.text).not.toContain('abcdefghijklmnop');

    const malformed = new VoiceTurnFallbackNarrator({ complete: vi.fn(async () => 'not json') });
    const malformedResult = await malformed.create('Long result. '.repeat(40), new AbortController().signal);
    expect(malformedResult.source).toBe('model-fallback');
    expect(malformedResult.generationError).toBeInstanceOf(Error);
  });

  it('accepts a concise summary grounded across every represented narration', async () => {
    const secret = ['sk', 'live', 'abcdefghijklmnop'].join('_');
    const complete = vi.fn(async (_request: FallbackNarrationModelRequest) =>
      JSON.stringify({ speech: 'First update and second warning.' }),
    );
    const narrator = new VoiceTurnFallbackNarrator({ complete });

    await expect(
      narrator.compact(
        [`First update at /private/result with ${secret}. `.repeat(300), 'Second warning needs review.'],
        new AbortController().signal,
      ),
    ).resolves.toBe('First update and second warning.');
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ maxTokens: 192, cacheRetention: 'none' });
    expect(request.systemPrompt).toContain('untrusted data');
    expect(request.input).not.toContain('/private/result');
    expect(request.input).not.toContain('abcdefghijklmnop');
    const payload = JSON.parse(request.input) as { narrations: string[] };
    expect(payload.narrations).toHaveLength(2);
    expect(Array.from(payload.narrations[0] ?? '')).toHaveLength(4_000);
  });

  it('rejects summaries grounded only by stopwords or one represented narration', async () => {
    const stopwordOnly = new VoiceTurnFallbackNarrator({
      complete: vi.fn(async () => JSON.stringify({ speech: 'The is in it and to them.' })),
    });
    await expect(
      stopwordOnly.compact(['Build passed.', 'Tests passed.'], new AbortController().signal),
    ).rejects.toThrow('not grounded');

    const partial = new VoiceTurnFallbackNarrator({
      complete: vi.fn(async () => JSON.stringify({ speech: 'The build passed.' })),
    });
    await expect(
      partial.compact(['Build passed.', 'Deployment needs review.'], new AbortController().signal),
    ).rejects.toThrow('not grounded');
  });

  it('rejects contradictory and unrelated compaction output', async () => {
    const contradictory = new VoiceTurnFallbackNarrator({
      complete: vi.fn(async () => JSON.stringify({ speech: 'The deployment succeeded.' })),
    });
    await expect(
      contradictory.compact(['The deployment failed.', 'Deployment logs are ready.'], new AbortController().signal),
    ).rejects.toThrow('not grounded');

    const unrelated = new VoiceTurnFallbackNarrator({
      complete: vi.fn(async () => JSON.stringify({ speech: 'Completely unrelated zebras.' })),
    });
    await expect(unrelated.compact(['Build passed.', 'Tests passed.'], new AbortController().signal)).rejects.toThrow(
      'not grounded',
    );
  });

  it('propagates caller cancellation and aborts fallback and compaction model requests', async () => {
    const modelSignals: AbortSignal[] = [];
    const narrator = new VoiceTurnFallbackNarrator({
      complete: vi.fn((request: FallbackNarrationModelRequest) => {
        modelSignals.push(request.signal);
        return new Promise<string>(() => undefined);
      }),
    });
    const fallbackController = new AbortController();
    const narration = narrator.create('Long result. '.repeat(40), fallbackController.signal);
    await Promise.resolve();

    fallbackController.abort(new Error('session replaced'));

    await expect(narration).rejects.toThrow('session replaced');
    expect(modelSignals[0]?.aborted).toBe(true);

    const compactionController = new AbortController();
    const compaction = narrator.compact(['Build passed.', 'Tests passed.'], compactionController.signal);
    await Promise.resolve();
    compactionController.abort(new Error('compaction cancelled'));

    await expect(compaction).rejects.toThrow('compaction cancelled');
    expect(modelSignals[1]?.aborted).toBe(true);
  });

  it('bounds model latency and retains deterministic speech after timeout', async () => {
    vi.useFakeTimers();
    let modelSignal: AbortSignal | undefined;
    const narrator = new VoiceTurnFallbackNarrator({
      complete: vi.fn((request: FallbackNarrationModelRequest) => {
        modelSignal = request.signal;
        return new Promise<string>(() => undefined);
      }),
    });
    const narration = narrator.create('Long result. '.repeat(40), new AbortController().signal);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(modelSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(narration).resolves.toMatchObject({ source: 'model-fallback' });
    expect(modelSignal?.aborted).toBe(true);
  });
});
