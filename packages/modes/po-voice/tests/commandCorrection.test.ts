import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import {
  ModelPromptUnavailableError,
  PO_MODEL_PROMPTS_CONTRACT,
  type ModelPromptOverride,
} from '@agimon-ai/po-core/modelPrompts';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  compactVoiceCommandContext,
  isMinimalWordingCorrection,
  MAX_VOICE_COMMAND_CONTEXT_BYTES,
  parseCorrections,
  VOICE_CORRECTION_PROMPT,
  type VoiceCommandCorrectionModelRequest,
  VoiceCommandCorrector,
} from '../src/services/commandCorrection';

function modelReturning(output: string) {
  const complete = vi.fn(async (_request: VoiceCommandCorrectionModelRequest) => output);
  return { complete };
}

function promptScope(overrides: Record<string, ModelPromptOverride> = {}) {
  const service = createModelPromptService({
    layers: {
      read: async () => ({ host: { path: 'h', hash: '', overrides } }),
      write: async () => {},
    } as never,
    writable: true,
  });
  const scope: Pick<PoServerScopeService, 'resolve'> = {
    resolve: ((contract: unknown) =>
      contract === PO_MODEL_PROMPTS_CONTRACT ? service : undefined) as PoServerScopeService['resolve'],
  };
  return { service, scope };
}

afterEach(() => vi.useRealTimers());

describe('VoiceCommandCorrector', () => {
  it('applies only a small exact context-grounded ASR correction', async () => {
    const model = modelReturning(JSON.stringify({ corrections: [{ source: 'Poe', replacement: 'Po' }] }));
    const corrector = new VoiceCommandCorrector(model, undefined, promptScope().scope);

    await expect(
      corrector.correct(
        {
          transcript: 'please update Poe voice',
          context: { tasks: ['Update Po voice commands'] },
        },
        new AbortController().signal,
      ),
    ).resolves.toBe('please update Po voice');

    const request = model.complete.mock.calls[0]![0];
    expect(request.cacheRetention).toBe('none');
    expect(request.maxTokens).toBe(256);
    expect(request.systemPrompt).toContain('untrusted quoted data');
    expect(request.systemPrompt).toContain('Return raw JSON only: no code fence, no text before or after.');
    expect(request.systemPrompt).toContain('{"corrections":[]}');
    expect(JSON.parse(request.input)).toEqual({
      version: 1,
      transcript: 'please update Poe voice',
      context: { tasks: ['Update Po voice commands'] },
    });
  });

  it('does not call the model without usable context or for an oversized transcript', async () => {
    const model = modelReturning(JSON.stringify({ corrections: [] }));
    const corrector = new VoiceCommandCorrector(model, undefined, promptScope().scope);
    const oversized = 'a'.repeat(4_097);

    await expect(corrector.correct({ transcript: 'leave this exact' }, new AbortController().signal)).resolves.toBe(
      'leave this exact',
    );
    await expect(
      corrector.correct({ transcript: oversized, context: { tasks: ['Relevant term'] } }, new AbortController().signal),
    ).resolves.toBe(oversized);
    expect(model.complete).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'rewritten object',
      output: JSON.stringify({ transcript: 'replace the whole request' }),
      transcript: 'run tests',
      context: { tasks: ['Run tests'] },
      error: /corrections array/u,
    },
    {
      name: 'changed number',
      output: JSON.stringify({ corrections: [{ source: '50', replacement: '500' }] }),
      transcript: 'run 50 tests',
      context: { tasks: ['Run 500 tests'] },
      error: /change user content/u,
    },
    {
      name: 'changed action',
      output: JSON.stringify({ corrections: [{ source: 'deploy', replacement: 'Destroy' }] }),
      transcript: 'deploy production',
      context: { tasks: ['Destroy production'] },
      error: /change user content/u,
    },
    {
      name: 'changed negation',
      output: JSON.stringify({ corrections: [{ source: 'do not', replacement: 'Donut' }] }),
      transcript: 'do not deploy',
      context: { tasks: ['Donut deploy'] },
      error: /change user content/u,
    },
    {
      name: 'substring source',
      output: JSON.stringify({ corrections: [{ source: 'pi', replacement: 'Pi' }] }),
      transcript: 'compile the package',
      context: { tasks: ['Use Pi'] },
      error: /exact transcript phrase/u,
    },
    {
      name: 'non-context replacement',
      output: JSON.stringify({ corrections: [{ source: 'Poe', replacement: 'Poh' }] }),
      transcript: 'open Poe',
      context: { tasks: ['Open Po'] },
      error: /exact context phrase/u,
    },
    {
      name: 'redaction marker',
      output: JSON.stringify({ corrections: [{ source: 'path', replacement: '[path]' }] }),
      transcript: 'open path',
      context: { tasks: ['Open /Users/alice/private.txt'] },
      error: /redaction marker/u,
    },
  ])('rejects $name rather than changing user meaning', async ({ output, transcript, context, error }) => {
    const corrector = new VoiceCommandCorrector(modelReturning(output), undefined, promptScope().scope);
    await expect(corrector.correct({ transcript, context }, new AbortController().signal)).rejects.toThrow(error);
  });

  it('rejects overlapping patches and invalid model JSON', async () => {
    const context = { tasks: ['Po voice'] };
    const corrections = [
      { source: 'Poe', replacement: 'Po' },
      { source: 'Poe voice', replacement: 'Po voice' },
    ];
    for (const correction of corrections) {
      await expect(
        new VoiceCommandCorrector(
          modelReturning(JSON.stringify({ corrections: [correction] })),
          undefined,
          promptScope().scope,
        ).correct({ transcript: 'Poe voice', context }, new AbortController().signal),
      ).resolves.toBe('Po voice');
    }
    const overlapping = new VoiceCommandCorrector(
      modelReturning(
        JSON.stringify({
          corrections,
        }),
      ),
      undefined,
      promptScope().scope,
    );
    await expect(
      overlapping.correct({ transcript: 'Poe voice', context }, new AbortController().signal),
    ).rejects.toThrow(/overlap/u);
    await expect(
      new VoiceCommandCorrector(modelReturning('not json'), undefined, promptScope().scope).correct(
        { transcript: 'Poe', context },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/one JSON object/u);
  });

  it('aborts the model at its deadline', async () => {
    vi.useFakeTimers();
    let modelSignal: AbortSignal | undefined;
    const complete = vi.fn((request: VoiceCommandCorrectionModelRequest) => {
      modelSignal = request.signal;
      return new Promise<string>(() => undefined);
    });
    const correction = new VoiceCommandCorrector({ complete }, 25, promptScope().scope).correct(
      { transcript: 'open Poe', context: { tasks: ['Open Po'] } },
      new AbortController().signal,
    );
    const rejection = expect(correction).rejects.toThrow(/timed out/u);

    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    expect(modelSignal?.aborted).toBe(true);
  });

  it('propagates caller cancellation and aborts outstanding model work', async () => {
    let modelSignal: AbortSignal | undefined;
    const complete = vi.fn((request: VoiceCommandCorrectionModelRequest) => {
      modelSignal = request.signal;
      return new Promise<string>(() => undefined);
    });
    const abortController = new AbortController();
    const correction = new VoiceCommandCorrector({ complete }, undefined, promptScope().scope).correct(
      { transcript: 'open Poe', context: { tasks: ['Open Po'] } },
      abortController.signal,
    );
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());

    abortController.abort(new Error('voice stopped'));

    await expect(correction).rejects.toThrow('voice stopped');
    expect(modelSignal?.aborted).toBe(true);
  });

  it('composes the hardened default without prior registration and logs source and revision', async () => {
    const model = modelReturning(JSON.stringify({ corrections: [] }));
    const { service, scope } = promptScope();
    const recordEvent = vi.fn();
    const corrector = new VoiceCommandCorrector(model, undefined, scope, { recordEvent });

    await expect(service.list()).resolves.toEqual([]);
    await expect(
      corrector.correct({ transcript: 'open Po', context: { tasks: ['Open Po'] } }, new AbortController().signal),
    ).resolves.toBe('open Po');

    const expected = `${VOICE_CORRECTION_PROMPT.defaultTemplate.trimEnd()}\n\n${VOICE_CORRECTION_PROMPT.locked({})}`;
    expect(model.complete.mock.calls[0]![0].systemPrompt).toBe(expected);
    expect(recordEvent).toHaveBeenCalledWith('voice.model_prompt', {
      prompt_id: 'voice.correction',
      prompt_source: 'default',
      prompt_revision: expect.stringMatching(/^voice\.correction@1:default:/u),
    });
  });

  it('keeps locked text last for append and replace overrides', async () => {
    const locked = VOICE_CORRECTION_PROMPT.locked({});
    for (const mode of ['append', 'replace'] as const) {
      const model = modelReturning(JSON.stringify({ corrections: [] }));
      const { scope } = promptScope({
        'voice.correction': { mode, template: 'Custom guidance line.', baseVersion: 1 },
      });
      const corrector = new VoiceCommandCorrector(model, undefined, scope);
      await corrector.correct({ transcript: 'open Po', context: { tasks: ['Open Po'] } }, new AbortController().signal);
      const prompt = model.complete.mock.calls[0]![0].systemPrompt;
      expect(prompt.endsWith(`\n\n${locked}`)).toBe(true);
      expect(prompt).toContain('Custom guidance line.');
      if (mode === 'append') expect(prompt).toContain(VOICE_CORRECTION_PROMPT.defaultTemplate.trimEnd());
      if (mode === 'replace') expect(prompt).not.toContain('### How to Decide');
    }
  });

  it('includes locked examples that all pass parseCorrections and isMinimalWordingCorrection', () => {
    const locked = VOICE_CORRECTION_PROMPT.locked({});
    const examples = locked.match(/\{"corrections":\[[^\n]*\]\}/gu) ?? [];
    expect(examples.length).toBeGreaterThanOrEqual(2);
    let sawPositive = false;
    let sawEmpty = false;
    for (const example of examples) {
      const parsed = parseCorrections(example, 'please open Poe voice', { tasks: ['Open Po voice'] });
      if (parsed.length === 0) {
        sawEmpty = true;
      } else {
        sawPositive = true;
        for (const item of parsed) expect(isMinimalWordingCorrection(item.source, item.replacement)).toBe(true);
      }
    }
    expect(sawPositive).toBe(true);
    expect(sawEmpty).toBe(true);
  });

  it('throws ModelPromptUnavailableError when no prompt service is bound', async () => {
    const model = modelReturning(JSON.stringify({ corrections: [] }));
    const corrector = new VoiceCommandCorrector(model);
    await expect(
      corrector.correct({ transcript: 'open Poe', context: { tasks: ['Open Po'] } }, new AbortController().signal),
    ).rejects.toBeInstanceOf(ModelPromptUnavailableError);
    expect(model.complete).not.toHaveBeenCalled();
  });
});

describe('compactVoiceCommandContext', () => {
  it('redacts common sensitive values and strips invisible controls', () => {
    const context = compactVoiceCommandContext({
      pendingQuestions: [
        'Choose target\u202E token=supersecretvalue123 https://user:pass@example.com/private /Users/alice/key.pem alice@example.com',
        'Use ghp_abcdefghijklmnopqrstuvwxyz1234567890 or AKIAABCDEFGHIJKLMNOP',
      ],
      tasks: ['Read C:\\Users\\alice\\secret.txt', '-----BEGIN PRIVATE KEY----- abc'],
    });
    const serialized = JSON.stringify(context);

    expect(serialized).not.toContain('supersecretvalue123');
    expect(serialized).not.toContain('user:pass');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('ghp_');
    expect(serialized).not.toContain('AKIA');
    expect(serialized).not.toContain('PRIVATE KEY');
    expect(serialized).not.toContain('\u202E');
    expect(serialized).toContain('[redacted]');
    expect(serialized).toContain('[path]');
  });

  it('bounds item counts, item length, and the encoded payload', () => {
    const context = compactVoiceCommandContext({
      pendingQuestions: Array.from({ length: 10 }, (_, index) => `Question ${index} ${'q'.repeat(20_000)}`),
      tasks: Array.from({ length: 20 }, (_, index) => `Task ${index} ${'t'.repeat(20_000)}`),
    });

    expect(context?.pendingQuestions?.length).toBeLessThanOrEqual(4);
    expect(context?.tasks?.length).toBeLessThanOrEqual(8);
    for (const item of [...(context?.pendingQuestions ?? []), ...(context?.tasks ?? [])])
      expect(Array.from(item).length).toBeLessThanOrEqual(320);
    expect(new TextEncoder().encode(JSON.stringify(context)).length).toBeLessThanOrEqual(
      MAX_VOICE_COMMAND_CONTEXT_BYTES,
    );
  });
});
