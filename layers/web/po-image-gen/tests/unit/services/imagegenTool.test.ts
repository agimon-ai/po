import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { isPoImageGenerationError, type PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MAX_REFERENCE_BYTES, MAX_TOTAL_REFERENCE_BYTES } from '../../../src/constants/imagegen';
import { ChatgptImageError } from '../../../src/dataTypes/chatgptImageErrors';
import type { ChatgptImageClient } from '../../../src/services/chatgptImages/type';
import { createImagegenNamespace } from '../../../src/services/imagegenNamespace';
import { createImagegenTool, type ImageArtifactPromoter } from '../../../src/services/imagegenTool';
import {
  readImageReferences as readImageReferencesEffect,
  recentConversationImages,
} from '../../../src/services/imageReferences';
import { runEffect, testFs } from '../../runEffect';

const readImageReferences = (...args: Parameters<typeof readImageReferencesEffect>) =>
  runEffect(readImageReferencesEffect(...args));
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=',
  'base64',
);
// A 1x1 red GIF: global table [red, black], LZW codes clear, 0, end.
const gif = Buffer.from([
  ...Buffer.from('GIF89a'),
  1,
  0,
  1,
  0,
  0x80,
  0,
  0,
  255,
  0,
  0,
  0,
  0,
  0,
  0x2c,
  0,
  0,
  0,
  0,
  1,
  0,
  1,
  0,
  0,
  2,
  2,
  0x44,
  0x01,
  0,
  0x3b,
]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let home: string;
const generate = vi.fn(async (_request: unknown) => ({
  data: png.toString('base64'),
  mimeType: 'image/png' as const,
  requestId: 'request',
}));
const makeClient =
  (available = true): (() => ChatgptImageClient) =>
  () => ({
    available: Effect.succeed(available),
    generate: (req) =>
      Effect.tryPromise({
        try: () => generate(req),
        catch: (error) =>
          isPoImageGenerationError(error) ? error : new ChatgptImageError({ message: String(error), cause: error }),
      }),
  });
const makeTool = (
  dir = home,
  temp?: string,
  promote?: ImageArtifactPromoter,
  client: () => ChatgptImageClient | undefined = makeClient(),
) => createImagegenTool(dir, temp, promote, client, runEffect);
const setStatus = vi.fn();
const context = () =>
  ({
    sessionId: '../session',
    client: { setStatus },
  }) as unknown as PoHeadlessExecutionContext;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'po-image-gen-'));
  generate.mockClear();
  setStatus.mockClear();
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it('generates, returns inline content and saves preserved bytes under sanitized identifiers', async () => {
  const result = await makeTool(home).execute('../call', { prompt: 'a fox' }, undefined, undefined, context());
  expect(result.content[0]).toEqual({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  expect(setStatus).toHaveBeenCalledWith('image-gen.images', expect.any(String));
  expect(await readFile(join(home, 'generated_images', '___session', '___call.png'))).toEqual(png);
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: 'a fox', correlationId: '../call', images: [] }),
  );
});

it('uses the admitted session directory for generated originals', async () => {
  const temporaryDirectory = join(await realpath(home), 'session-temp');
  const result = await makeTool(home, temporaryDirectory).execute(
    'call',
    { prompt: 'a fox' },
    undefined,
    undefined,
    context(),
  );
  expect(result.details).toHaveProperty('savedPath', join(temporaryDirectory, 'images', 'call.png'));
  expect(await readFile(join(temporaryDirectory, 'images', 'call.png'))).toEqual(png);
});

it('shows a code-mode generation to the model through the real tool', async () => {
  const emitImage = vi.fn(() => ({ emitted: true as const }));
  const namespace = createImagegenNamespace({ context: context(), tool: makeTool(home) });
  const members = namespace.bind({
    sessionId: '../session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
    emitImage,
  }) as { generate: (prompt: string) => Promise<object> };
  expect(await members.generate('a fox')).toEqual({ savedPath: expect.stringContaining('.png') });
  expect(emitImage).toHaveBeenCalledWith({ data: png.toString('base64'), mimeType: 'image/png' });
});

it('preserves correlated quota failures through the tool and code-mode result without saving or retrying', async () => {
  const failure = { kind: 'usage_limit_exceeded', limitId: 'imagegen_premium', resetsAt: 1786150800 };
  const error = () =>
    Object.assign(new Error('Image generation quota reached.'), {
      name: 'PoImageGenerationError',
      requestId: 'quota-request',
      failure,
    });
  generate.mockRejectedValueOnce(error());
  const result = await makeTool(home).execute('quota', { prompt: 'fox' }, undefined, undefined, context());
  expect(result).toMatchObject({ isError: true, details: { requestId: 'quota-request', failure } });
  expect(result.content).toEqual([{ type: 'text', text: 'Image generation quota reached.' }]);
  expect(setStatus).not.toHaveBeenCalled();
  const emitImage = vi.fn(() => ({ emitted: true as const }));
  const record = vi.fn();
  generate.mockRejectedValueOnce(error());
  const members = createImagegenNamespace({ context: context(), tool: makeTool(home) }).bind({
    sessionId: '../session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
    emitImage,
    record,
  }) as { generate: (prompt: string) => Promise<unknown> };
  expect(await members.generate('fox')).toEqual({ error: error().message, requestId: 'quota-request', failure });
  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({ ok: false, result: expect.objectContaining({ isError: true }) }),
  );
  expect(emitImage).not.toHaveBeenCalled();
  expect(generate).toHaveBeenCalledTimes(2);
});

it('edits original local references with verified MIME and records what was read', async () => {
  const path = join(home, 'source.png');
  await writeFile(path, png);
  const result = await makeTool(home).execute(
    'edit',
    { prompt: 'red fox', referenced_image_paths: [path], transparent_background: true },
    undefined,
    undefined,
    context(),
  );
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      images: [{ data: png.toString('base64'), mimeType: 'image/png' }],
      transparentBackground: true,
    }),
  );
  expect(result.details).toHaveProperty('inputImages', [{ path, sha256: sha256(png) }]);
});

it('sends a GIF reference as a PNG of its first frame and hashes the original file', async () => {
  const path = join(home, 'source.gif');
  await writeFile(path, gif);
  const { images, inputImages } = await readImageReferences([path]);
  expect(images).toEqual([{ data: expect.any(String), mimeType: 'image/png' }]);
  expect(Buffer.from(images[0]!.data, 'base64').subarray(1, 4).toString('latin1')).toBe('PNG');
  expect(inputImages).toEqual([{ path, sha256: sha256(gif) }]);
  await writeFile(path, gif.subarray(0, gif.length - 4));
  await expect(readImageReferences([path])).rejects.toThrow('Reference GIF is malformed');
});

it('edits the last conversation images, oldest first, and refuses mixing them with paths', async () => {
  const image = (data: string, mimeType = 'image/png') => ({ type: 'image', data, mimeType });
  const messages = [
    { role: 'user', content: [image('a'), { type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [image('ignored')] },
    { role: 'toolResult', content: [image('b'), image('c', 'image/webp')] },
    { role: 'user', content: 'plain text' },
  ];
  const withHistory = () =>
    ({ ...context(), session: { contextMessages: async () => messages } }) as unknown as PoHeadlessExecutionContext;
  const history = await makeTool(home).execute(
    'history',
    { prompt: 'merge', num_last_images_to_include: 2 },
    undefined,
    undefined,
    withHistory(),
  );
  expect(generate).toHaveBeenCalledWith(
    expect.objectContaining({
      images: [
        { data: 'b', mimeType: 'image/png' },
        { data: 'c', mimeType: 'image/webp' },
      ],
    }),
  );
  expect(history.details).not.toHaveProperty('inputImages');
  expect((await recentConversationImages(messages, 3)).map((entry) => entry.data)).toEqual(['a', 'b', 'c']);
  await expect(recentConversationImages(messages, 4)).rejects.toThrow('only 3 were available');
  expect(
    await recentConversationImages([{ role: 'user', content: [image(gif.toString('base64'), 'image/gif')] }], 1),
  ).toEqual([{ data: expect.any(String), mimeType: 'image/png' }]);
  await expect(recentConversationImages([{ role: 'user', content: [image('x', 'image/bmp')] }], 1)).rejects.toThrow(
    'PNG',
  );
  generate.mockClear();
  await expect(
    makeTool(home).execute(
      'both',
      { prompt: 'x', referenced_image_paths: ['/a.png'], num_last_images_to_include: 1 },
      undefined,
      undefined,
      withHistory(),
    ),
  ).rejects.toThrow('only one of');
  await expect(
    makeTool(home).execute('nohistory', { prompt: 'x', num_last_images_to_include: 1 }, undefined, undefined, {
      ...context(),
      session: {},
    } as unknown as PoHeadlessExecutionContext),
  ).rejects.toThrow('unavailable');
  expect(generate).not.toHaveBeenCalled();
});

it('does not overwrite existing artifacts and keeps successful inline output', async () => {
  const tool = makeTool(home);
  await tool.execute('same', { prompt: 'fox' }, undefined, undefined, context());
  const path = join(home, 'generated_images', '___session', 'same.png');
  await writeFile(path, 'original');
  setStatus.mockClear();
  const result = await tool.execute('same', { prompt: 'fox' }, undefined, undefined, context());
  expect(await readFile(path, 'utf8')).toBe('original');
  expect(result.content[0].type).toBe('image');
  expect(result.details).toHaveProperty('saveWarning');
  expect(result.details).not.toHaveProperty('savedPath');
  expect(setStatus).not.toHaveBeenCalled();
});

it('copies each saved image into artifacts once and never fails the tool when that copy fails', async () => {
  const promote = vi.fn(async () => ({ sessionId: 's', path: 'artifact:generated-images/x.png' }));
  await makeTool(home, undefined, promote).execute('call', { prompt: 'fox' }, undefined, undefined, context());
  expect(promote).toHaveBeenCalledOnce();
  expect(promote).toHaveBeenCalledWith('call', expect.any(AbortSignal));

  const failing = vi.fn(async () => {
    throw new Error('Session artifacts are unavailable.');
  });
  const result = await makeTool(home, undefined, failing).execute(
    'other',
    { prompt: 'fox' },
    undefined,
    undefined,
    context(),
  );
  expect(failing).toHaveBeenCalledOnce();
  expect(result.content[0].type).toBe('image');
  expect(result.details).toHaveProperty('savedPath');
  expect(result.details).not.toHaveProperty('saveWarning');
});

it('does not copy into artifacts when the image could not be saved', async () => {
  const promote = vi.fn(async () => undefined);
  const tool = makeTool(home, undefined, promote);
  await tool.execute('same', { prompt: 'fox' }, undefined, undefined, context());
  promote.mockClear();
  await tool.execute('same', { prompt: 'fox' }, undefined, undefined, context());
  expect(promote).not.toHaveBeenCalled();
});
it('rejects missing capabilities, blank prompts and cancellation before requesting', async () => {
  const unavailableHost = createImagegenTool(home);
  await expect(
    unavailableHost.execute('x', { prompt: 'fox' }, undefined, undefined, {
      sessionId: 's',
    } as PoHeadlessExecutionContext),
  ).resolves.toMatchObject({
    isError: true,
    details: { authFailure: { kind: 'capability_unavailable', providerId: 'openai-codex' } },
  });
  const signedOut = makeTool(home, undefined, undefined, makeClient(false));
  await expect(
    signedOut.execute('x', { prompt: 'fox' }, undefined, undefined, {
      sessionId: 's',
    } as unknown as PoHeadlessExecutionContext),
  ).resolves.toMatchObject({
    isError: true,
    details: { authFailure: { kind: 'sign_in_required', providerId: 'openai-codex' } },
  });
  const tool = makeTool(home);
  await expect(tool.execute('x', { prompt: ' ' }, undefined, undefined, context())).rejects.toThrow('blank');
  await expect(tool.execute('x', { prompt: 'fox' }, AbortSignal.abort(), undefined, context())).rejects.toThrow();
  expect(generate).not.toHaveBeenCalled();
});

it('rejects relative paths, directories, non-images, excessive count and file sizes', async () => {
  await expect(readImageReferences(['relative.png'])).rejects.toThrow('absolute');
  const directory = join(home, 'directory');
  await mkdir(directory);
  await expect(readImageReferences([directory])).rejects.toThrow('regular');
  const file = join(home, 'not.png');
  await writeFile(file, 'not an image');
  await expect(readImageReferences([file])).rejects.toThrow('PNG');
  await expect(readImageReferences(Array(6).fill(file) as string[])).rejects.toThrow('five');
  await truncate(file, MAX_REFERENCE_BYTES + 1);
  await expect(readImageReferences([file])).rejects.toThrow('size limit');
});

it('bounds aggregate input bytes before upload', async () => {
  const file = join(home, 'large.png');
  await writeFile(file, png);
  await truncate(file, MAX_REFERENCE_BYTES);
  expect(MAX_REFERENCE_BYTES * 3).toBeGreaterThan(MAX_TOTAL_REFERENCE_BYTES);
  await expect(readImageReferences([file, file, file])).rejects.toThrow('size limit');
});

it('saves long Codex call IDs with bounded distinct filenames', async () => {
  const tool = makeTool(home);
  const first = await tool.execute('x'.repeat(450), { prompt: 'fox' }, undefined, undefined, context());
  const second = await tool.execute(`${'x'.repeat(450)}y`, { prompt: 'fox' }, undefined, undefined, context());
  const firstPath = (first.details as { savedPath: string }).savedPath;
  const secondPath = (second.details as { savedPath: string }).savedPath;
  expect(basename(firstPath).length).toBeLessThan(255);
  expect(firstPath).not.toBe(secondPath);
  expect(await readFile(firstPath)).toEqual(png);
  expect(await readFile(secondPath)).toEqual(png);
});

it.skipIf(process.platform === 'win32')('rejects a FIFO without waiting for a writer', async () => {
  const fifo = join(home, 'pipe.png');
  execFileSync('mkfifo', [fifo]);
  await expect(readImageReferences([fifo])).rejects.toThrow('regular');
});

it('interrupts an in-flight paid call without replay or saving, with a single runner invocation', async () => {
  const controller = new AbortController();
  const request = vi.fn(() => Effect.never);
  let runs = 0;
  const tool = createImagegenTool(
    home,
    undefined,
    undefined,
    () => ({ available: Effect.succeed(true), generate: request }),
    (program, signal) => {
      runs++;
      return runEffect(program, signal);
    },
  );
  const result = tool.execute('cancel', { prompt: 'fox' }, controller.signal, undefined, context());
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
  expect(runs).toBe(1);
  expect(setStatus).not.toHaveBeenCalled();
});

it('keeps the paid result inline and deletes the partial original if saving the file fails', async () => {
  const write = testFs.writeFileWithOptions!.bind(testFs);
  const spy = vi.spyOn(testFs, 'writeFileWithOptions').mockImplementationOnce(async (path, content, options, ctx) => {
    await write(path, content, options, ctx);
    throw new Error('disk error');
  });
  try {
    const result = await makeTool().execute('call', { prompt: 'fox' }, undefined, undefined, context());
    expect(result.content[0].type).toBe('image');
    expect(result.details).toHaveProperty('saveWarning');
    expect(generate).toHaveBeenCalledOnce();
    expect(setStatus).not.toHaveBeenCalled();
    await expect(readFile(spy.mock.calls[0]![0])).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    spy.mockRestore();
  }
});
