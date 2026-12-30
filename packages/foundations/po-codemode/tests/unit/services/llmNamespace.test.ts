import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeCall, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createLlmNamespace } from '../../../src/services/llmNamespace';
import type { LlmNamespace } from '../../../src/services/llmNamespace/type';

const schema = {
  type: 'object',
  properties: { category: { type: 'string' } },
  required: ['category'],
  additionalProperties: false,
};
const parameters = { prompt: 'Classify the input', input: { title: 'Dinner' }, schema };

function setup() {
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const calls: PoCodemodeCall[] = [];
  const text = vi.fn(async () => 'food');
  const tools = vi.fn(async () => ({
    toolCalls: [{ id: '1', name: 'return_result', arguments: { category: 'food' } }],
    usage: { totalTokens: 12 },
  }));
  const available = vi.fn(() => true);
  const readModelSettings = vi.fn(async () => ({ model: { provider: 'session', id: 'live' } }));
  const config = vi.fn(async (): Promise<{ llmModel?: string }> => ({}));
  const context = {
    sessionId: 'session',
    model: { provider: 'context', id: 'fallback' },
    session: { readModelSettings },
    textCompletion: { complete: text, available },
    toolCompletion: { complete: tools },
  } as unknown as PoHeadlessExecutionContext;
  const namespace = createLlmNamespace({ run: Effect.runPromise, context, config });
  const run: PoCodemodeRun = {
    sessionId: 'session',
    signal: controller.signal,
    onDispose: (cleanup) => void cleanups.push(cleanup),
    record: (call) => void calls.push(call),
  };
  const llm = namespace.bind(run) as unknown as LlmNamespace;
  return {
    llm,
    namespace,
    context,
    run,
    controller,
    cleanups,
    calls,
    text,
    tools,
    available,
    config,
    readModelSettings,
  };
}

describe('llm namespace', () => {
  it('shares the last dispatch across competing text and JSON requests', async () => {
    const s = setup();
    for (let i = 0; i < 7; i++) await s.llm.complete({ prompt: 'a' });
    const results = await Promise.allSettled([s.llm.complete({ prompt: 'last' }), s.llm.json(parameters)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'At most 8 LLM calls per exec.' }),
    });
    expect(s.text.mock.calls.length + s.tools.mock.calls.length).toBe(8);
  });

  it('transforms explicit text with the live model, accounting and run signal', async () => {
    const s = setup();
    await expect(s.llm.complete({ prompt: 'Classify', input: ['dinner'] })).resolves.toEqual({
      text: 'food',
      model: 'session/live',
    });
    expect(s.text).toHaveBeenCalledWith(
      'session/live',
      expect.objectContaining({
        input: 'Classify\n\nInput (JSON):\n["dinner"]',
        maxTokens: 1024,
        signal: s.controller.signal,
        recordUsage: true,
      }),
    );
    expect(s.calls[0]).toMatchObject({
      name: 'llm.complete',
      ok: true,
      args: { model: 'session/live', maxTokens: 1024 },
    });
    expect(JSON.stringify(s.calls)).not.toContain('dinner');
  });

  it('resolves per-call override before config, then current settings, then context model', async () => {
    const s = setup();
    s.config.mockResolvedValue({ llmModel: 'cheap/default' });
    expect((await s.llm.complete({ prompt: 'a', model: 'explicit/model' })).model).toBe('explicit/model');
    expect((await s.llm.complete({ prompt: 'a' })).model).toBe('cheap/default');
    expect(s.readModelSettings).not.toHaveBeenCalled();
    s.config.mockResolvedValue({});
    expect((await s.llm.complete({ prompt: 'a' })).model).toBe('session/live');
    s.readModelSettings.mockResolvedValue({} as Awaited<ReturnType<typeof s.readModelSettings>>);
    expect((await s.llm.complete({ prompt: 'a' })).model).toBe('context/fallback');
  });

  it('rejects unavailable models and config failures without dispatching', async () => {
    const s = setup();
    s.available.mockReturnValue(false);
    await expect(s.llm.complete({ prompt: 'a', model: 'missing/model' })).rejects.toThrow('unavailable');
    expect(s.text).not.toHaveBeenCalled();
    s.config.mockRejectedValue(new Error('Invalid llmModel config'));
    await expect(s.llm.complete({ prompt: 'a' })).rejects.toThrow('Invalid llmModel');
  });

  it('accepts structured output and returns a detached value', async () => {
    const s = setup();
    const result = await s.llm.json(parameters);
    expect(result).toEqual({ value: { category: 'food' }, model: 'session/live' });
    expect(s.tools).toHaveBeenCalledWith(
      'session/live',
      expect.objectContaining({
        tools: [expect.objectContaining({ name: 'return_result', parameters: schema })],
        signal: s.controller.signal,
        recordUsage: true,
      }),
    );
    expect(result.value).not.toBe((await s.tools.mock.results[0]?.value)?.toolCalls[0]?.arguments);
    expect(s.calls[0]?.result?.details).toEqual({ totalTokens: 12 });
  });

  it.each(
    [
      [],
      [{ id: '1', name: 'wrong', arguments: { category: 'food' } }],
      [
        { id: '1', name: 'return_result', arguments: {} },
        { id: '2', name: 'return_result', arguments: {} },
      ],
      [{ id: '1', name: 'return_result', arguments: { category: 3 } }],
      [{ id: '1', name: 'return_result', arguments: { category: 'food', extra: 'bad' } }],
    ].map((toolCalls) => ({ toolCalls })),
  )('rejects invalid tool output without retry: %j', async ({ toolCalls }) => {
    const s = setup();
    s.tools.mockResolvedValue({ toolCalls, usage: { totalTokens: 9 } } as Awaited<ReturnType<typeof s.tools>>);
    await expect(s.llm.json(parameters)).rejects.toThrow();
    expect(s.tools).toHaveBeenCalledTimes(1);
    expect(s.calls[0]?.ok).toBe(false);
  });

  it.each([
    { type: 'array', items: { type: 'string' } },
    { type: 'object', properties: { a: { type: 'not-a-type' } } },
    { type: 'object', properties: { a: { $ref: 'https://example.com/schema' } } },
    { type: 'object', properties: { a: { $ref: '#/missing' } } },
    { type: 'object', properties: { a: { $ref: '#/definitions/a' } }, definitions: { a: { $ref: '#/definitions/a' } } },
  ])('rejects invalid or unsupported schemas before dispatch: %j', async (schema) => {
    const s = setup();
    await expect(s.llm.json({ ...parameters, schema })).rejects.toThrow();
    expect(s.tools).not.toHaveBeenCalled();
  });

  it('accepts local JSON pointers through schema arrays', async () => {
    const s = setup();
    const schema = {
      type: 'object',
      allOf: [{ type: 'object', properties: { category: { type: 'string' } } }],
      properties: { category: { $ref: '#/allOf/0/properties/category' } },
    };
    expect((await s.llm.json({ ...parameters, schema })).value).toEqual({ category: 'food' });
    expect(s.tools).toHaveBeenCalledOnce();
  });

  it('rejects exponential reference expansion before model dispatch or result validation', async () => {
    const s = setup();
    const definitions: Record<string, unknown> = { d9: { type: 'string' } };
    for (let level = 8; level >= 0; level -= 1) {
      definitions[`d${level}`] = { allOf: Array.from({ length: 5 }, () => ({ $ref: `#/definitions/d${level + 1}` })) };
    }
    const schema = { type: 'object', properties: { category: { $ref: '#/definitions/d0' } }, definitions };
    await expect(s.llm.json({ ...parameters, schema })).rejects.toThrow('1024 expanded schema nodes');
    expect(s.tools).not.toHaveBeenCalled();
  });

  it('accepts nonrecursive local references', async () => {
    const s = setup();
    await expect(
      s.llm.json({
        ...parameters,
        schema: {
          type: 'object',
          properties: { category: { $ref: '#/definitions/category' } },
          definitions: { category: { type: 'string' } },
          required: ['category'],
        },
      }),
    ).resolves.toMatchObject({ value: { category: 'food' } });
  });

  it.each([
    { prompt: '' },
    { prompt: 'a', maxTokens: 0 },
    { prompt: 'a', maxTokens: 4097 },
    { prompt: 'a', maxTokens: 1.5 },
    { prompt: 'a', model: 'no-provider' },
    { prompt: 'a', system: 123 },
    { prompt: 'a', unknown: true },
    { prompt: 'a', input: { bad: undefined } },
    { prompt: 'a', input: [Infinity] },
    { prompt: '界'.repeat(22000) },
  ])('validates bounded request input: %j', async (request) => {
    const s = setup();
    await expect(s.llm.complete(request as Parameters<LlmNamespace['complete']>[0])).rejects.toThrow();
    expect(s.text).not.toHaveBeenCalled();
  });

  it('rejects circular input and oversized output', async () => {
    const s = setup();
    const input: Record<string, unknown> = {};
    input.self = input;
    await expect(s.llm.complete({ prompt: 'a', input })).rejects.toThrow();
    s.text.mockResolvedValue('x'.repeat(65537));
    await expect(s.llm.complete({ prompt: 'a' })).rejects.toThrow('exceeds');
  });

  it('bounds attempts even if providers reject', async () => {
    const s = setup();
    s.text.mockRejectedValue(new Error('provider failed'));
    for (let i = 0; i < 8; i++) await expect(s.llm.complete({ prompt: 'a' })).rejects.toThrow('provider failed');
    await expect(s.llm.complete({ prompt: 'a' })).rejects.toThrow('At most 8');
    expect(s.text).toHaveBeenCalledTimes(8);
  });

  it('bounds concurrent calls and releases slots after failure', async () => {
    const s = setup();
    const releases: ((value: string) => void)[] = [];
    s.text.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releases.push(resolve);
        }),
    );
    const first = s.llm.complete({ prompt: 'a' });
    const second = s.llm.complete({ prompt: 'b' });
    await expect(s.llm.complete({ prompt: 'c' })).rejects.toThrow('At most 2 concurrent');
    await vi.waitFor(() => expect(s.text).toHaveBeenCalledTimes(2));
    s.controller.abort();
    for (const release of releases) release('done');
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
  });

  it('refuses other sessions, disposed runs, and responses arriving after abort', async () => {
    const s = setup();
    expect(() => s.namespace.bind({ ...s.run, sessionId: 'other' })).toThrow('another session');
    for (const cleanup of s.cleanups) await cleanup();
    await expect(s.llm.complete({ prompt: 'a' })).rejects.toThrow('disposed');
    const pending = setup();
    pending.text.mockImplementation(async () => {
      pending.controller.abort();
      return 'late';
    });
    await expect(pending.llm.complete({ prompt: 'a' })).rejects.toThrow();
    expect(pending.calls[0]?.ok).toBe(false);
  });
});

it('checks discovery against the bound namespace', () => {
  const { namespace, run } = setup();
  assertCodemodeContract({
    namespace,
    run,
    exceptions: [
      {
        member: 'json',
        fieldPath: '$.value.*',
        reason: 'The caller supplies the JSON schema for the returned object.',
      },
    ],
    examples: `llm.json({ prompt: 'classify', schema: { type: 'object', properties: {} } });
    // @ts-expect-error only object-root schemas are admitted
    llm.json({ prompt: 'classify', schema: { type: 'array' } });`,
  });
});
