import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeCall, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import type { ImagegenParamsSchema } from '../../../src/schemas/imagegen';
import { createImagegenNamespace } from '../../../src/services/imagegenNamespace';

type Generate = (prompt: unknown, options?: unknown) => Promise<unknown>;

function fixture(
  details: object = { savedPath: '/tmp/a.png' },
  emitImage: PoCodemodeRun['emitImage'] = vi.fn(() => ({ emitted: true as const })),
) {
  const execute = vi.fn(
    async (
      _toolCallId: string,
      _parameters: unknown,
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      _context?: PoHeadlessExecutionContext,
    ) => ({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }], details }),
  );
  const tool = { name: 'imagegen', execute } as unknown as PoHeadlessTool<typeof ImagegenParamsSchema>;
  const context = { sessionId: 'session' } as PoHeadlessExecutionContext;
  const namespace = createImagegenNamespace({ context, tool });
  const calls: PoCodemodeCall[] = [];
  const cleanups: Array<() => void> = [];
  const run: PoCodemodeRun = {
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: (cleanup) => void cleanups.push(cleanup as () => void),
    record: (call) => void calls.push(call),
    emitImage,
  };
  const members = namespace.bind(run);
  return { execute, context, namespace, run, calls, cleanups, generate: members.generate as Generate };
}

describe('imagegen namespace', () => {
  it('runs the imagegen tool with snake_case params and records the call for its card', async () => {
    const test = fixture();
    expect(test.namespace.declarations).toContain('  generate(');
    const result = await test.generate('A fox', { transparentBackground: true, referencedImagePaths: ['/tmp/r.png'] });
    expect(result).toEqual({ savedPath: '/tmp/a.png' });
    const params = { prompt: 'A fox', transparent_background: true, referenced_image_paths: ['/tmp/r.png'] };
    expect(test.execute).toHaveBeenCalledWith(
      expect.not.stringMatching(/^codemode-/u),
      params,
      test.run.signal,
      undefined,
      { ...test.context, invocation: { surface: 'codemode' } },
    );
    expect(test.calls).toMatchObject([{ name: 'imagegen.generate', tool: 'imagegen', args: params, ok: true }]);
    expect(test.run.emitImage).toHaveBeenCalledWith({ data: 'x', mimeType: 'image/png' });
    await test.generate('A fox', { numLastImagesToInclude: 2 });
    expect(test.execute).toHaveBeenLastCalledWith(
      expect.any(String),
      { prompt: 'A fox', num_last_images_to_include: 2 },
      test.run.signal,
      undefined,
      { ...test.context, invocation: { surface: 'codemode' } },
    );
  });

  it('returns the save warning when the image was not saved', async () => {
    const test = fixture({ saveWarning: 'not saved' });
    expect(await test.generate('A fox')).toEqual({ saveWarning: 'not saved' });
  });

  it('keeps a generated image whose display was refused, and says why', async () => {
    const full = fixture(undefined, () => ({ emitted: false, warning: 'An exec run returns at most 4 images.' }));
    expect(await full.generate('A fox')).toEqual({
      savedPath: '/tmp/a.png',
      modelVisibilityWarning: 'An exec run returns at most 4 images.',
    });
    const hostless = fixture(undefined, undefined);
    delete (hostless.run as { emitImage?: unknown }).emitImage;
    expect(await hostless.generate('A fox')).toEqual({
      savedPath: '/tmp/a.png',
      modelVisibilityWarning: 'This host does not show code-mode images to the model.',
    });
    expect(full.execute).toHaveBeenCalledOnce();
  });

  it('refuses bad arguments, another session, and a disposed run', async () => {
    const test = fixture();
    await expect(test.generate(42)).rejects.toThrow('Invalid imagegen arguments');
    await expect(test.generate({ prompt: 'A fox' })).rejects.toThrow('with the prompt string first');
    await expect(test.generate('A fox', { referencedImagePaths: ['1', '2', '3', '4', '5', '6'] })).rejects.toThrow(
      'Invalid imagegen arguments',
    );
    expect(test.execute).not.toHaveBeenCalled();
    expect(() => test.namespace.bind({ ...test.run, sessionId: 'other' })).toThrow('another session');
    for (const cleanup of test.cleanups) cleanup();
    await expect(test.generate('A fox')).rejects.toThrow('disposed');
  });

  it('records a failed generation and rethrows it', async () => {
    const test = fixture();
    test.execute.mockRejectedValueOnce(new Error('quota'));
    await expect(test.generate('A fox')).rejects.toThrow('quota');
    expect(test.calls).toMatchObject([{ ok: false, error: 'quota' }]);
  });

  it('stamps invocation.surface = codemode via code mode and leaves direct calls unstamped', async () => {
    const test = fixture();
    await test.generate('A fox');
    const codemodeContext = test.execute.mock.calls[0]?.[4] as PoHeadlessExecutionContext | undefined;
    expect(codemodeContext?.invocation).toEqual({ surface: 'codemode' });
    expect(test.context.invocation).toBeUndefined();

    await test.execute('direct-1', { prompt: 'A fox' }, test.run.signal, undefined, test.context);
    const directContext = test.execute.mock.calls[1]?.[4] as PoHeadlessExecutionContext | undefined;
    expect(directContext?.invocation).toBeUndefined();
  });
});

describe('imagegen namespace access', () => {
  it('declares member effects', () => {
    const access = fixture().namespace.access;
    expect(access?.effect).toBe('write');
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract(fixture());
});
