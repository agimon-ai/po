import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { createApiClient } from '@agimon-ai/po-core/web';
import { MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION } from '@agimon-ai/po-style-system-tooling';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_RENDER_IMAGE_BYTES, RENDER_IMAGE_CHUNK_BYTES } from '../../../src/constants/renderImages';
import { readRenderImage } from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/renderImages';
import { createPreviewApi } from '../../../src/services/previewApi';
import { RenderImagesStore } from '../../../src/services/renderImages';
import { routes } from '../../../src/types/apiRoutes';
import { createNodeStoryPreviewService } from '../../helpers/nodeHost';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXYAAAAASUVORK5CYII=';
const image = { data: png, mimeType: 'image/png' };
const source = { componentName: 'Components/Button', appPath: 'packages/ui', storyName: 'Playground' };
const signal = new AbortController().signal;
let root: string;

async function result<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    return {
      ok: false as const,
      error: new FileError({
        code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not_found' : 'invalid',
        message: String(error),
      }),
    };
  }
}

/** Real disk adapter for the capabilities the store uses, including no-follow reads. */
function filesystem(): FileSystem {
  const info = (location: string, stat: Awaited<ReturnType<typeof fs.lstat>>) => ({
    path: location,
    name: path.basename(location),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    kind: stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file',
  });
  return {
    canonicalPath: (location: string) => result(() => fs.realpath(location)),
    fileInfo: (location: string) => result(async () => info(location, await fs.lstat(location))),
    createDir: (location: string) =>
      result(async () => {
        await fs.mkdir(location, { recursive: true });
      }),
    writeFile: (location: string, data: Uint8Array | string) => result(() => fs.writeFile(location, data)),
    renameFile: (from: string, to: string) => result(() => fs.rename(from, to)),
    remove: (location: string) => result(() => fs.rm(location, { force: true })),
    openBinaryReader: (location: string, options: { noFollow?: boolean }) =>
      result(async () => {
        const file = await fs.open(location, constants.O_RDONLY | (options.noFollow ? constants.O_NOFOLLOW : 0));
        return {
          info: () => result(async () => info(location, await file.stat())),
          read: (offset: number, length: number) =>
            result(async () => {
              const data = Buffer.alloc(length);
              const read = await file.read(data, 0, length, offset);
              return data.subarray(0, read.bytesRead);
            }),
          close: () => file.close(),
        };
      }),
    openDirReader: (location: string) =>
      result(async () => {
        const dir = await fs.opendir(location);
        return {
          next: (limit: number) =>
            result(async () => {
              const entries = [];
              let done = false;
              for (let i = 0; i < limit; i++) {
                const entry = await dir.read();
                if (!entry) {
                  done = true;
                  break;
                }
                const file = path.join(location, entry.name);
                entries.push(info(file, await fs.lstat(file)));
              }
              return { entries, done };
            }),
          close: () => dir.close(),
        };
      }),
  } as unknown as FileSystem;
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-render-images-')));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
const store = (temporaryDirectory: string | undefined = root, sessionId = 'session') =>
  new RenderImagesStore({ fs: filesystem(), path, sessionId, temporaryDirectory });

describe('session render images', () => {
  it('matches standalone pages and closes every reader when interrupted during acquisition', async () => {
    const files = filesystem();
    const mounted = new RenderImagesStore(
      { fs: files, path, sessionId: 'session', temporaryDirectory: root },
      {
        runExit: (program, options) => Effect.runPromiseExit(program, { signal: options?.signal }),
      },
    );
    const saved = await mounted.save(source, Array(24).fill(image), signal);
    for (let batch = 0; batch < 2; batch++) await mounted.save(source, Array(24).fill(image), signal);
    await fs.writeFile(path.join(root, 'style-system-renders', `${saved[0]!.id}.json`), '{');
    expect(await mounted.list(3, '2', signal)).toEqual(await store().list(3, '2', signal));
    const controller = new AbortController();
    const open = files.openBinaryReader.bind(files);
    let opened = 0;
    let closed = 0;
    files.openBinaryReader = async (...args) => {
      const result = await open(...args);
      if (result.ok) {
        opened++;
        const close = result.value.close.bind(result.value);
        result.value.close = async (...closeArgs) => {
          const outcome = await close(...closeArgs);
          closed++;
          return outcome;
        };
        controller.abort();
      }
      return result;
    };
    await expect(mounted.list(6, '0', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(opened).toBeGreaterThan(0);
    expect(opened).toBeLessThanOrEqual(4);
    expect(closed).toBe(opened);
  });
  it('publishes unique images once and restores exact bytes and metadata through a fresh store', async () => {
    const captures = await Promise.all([store().save(source, [image], signal), store().save(source, [image], signal)]);
    expect(captures[0]![0]!.id).not.toBe(captures[1]![0]!.id);
    const page = await store().list(1, '0', signal);
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe('1');
    expect(page.sessionId).toBe('session');
    const saved = await store().read(page.items[0]!.id, signal);
    expect(saved).toMatchObject({
      ...source,
      label: 'Components/Button / Playground',
      data: png,
      width: 1,
      height: 1,
      sessionId: 'session',
    });
    expect(await store().list(1, page.nextCursor!, signal)).toMatchObject({
      items: [expect.any(Object)],
      nextCursor: null,
    });
  });

  it('promotes exact capture bytes once to its owner artifact root, including repeat clicks', async () => {
    const artifacts = path.join(root, 'artifacts');
    await fs.mkdir(artifacts);
    const adapter = filesystem();
    const artifactRoot = vi.fn(async () => artifacts);
    const renders = new RenderImagesStore({
      fs: adapter,
      path,
      sessionId: 'owner',
      temporaryDirectory: root,
      artifactRoot,
    });
    const [capture] = await renders.save(source, [image], signal);
    const write = vi.spyOn(adapter, 'writeFile');
    const name = `components-button-playground-${capture!.id.slice(0, 8)}.png`;
    const target = path.join(artifacts, 'style-system-renders', name);
    const expected = { sessionId: 'owner', path: `artifact:style-system-renders/${name}` };
    expect(await renders.promote(capture!.id, signal)).toEqual(expected);
    expect(await renders.promote(capture!.id, signal)).toEqual(expected);
    expect(write).toHaveBeenCalledOnce();
    expect((await fs.readFile(target)).toString('base64')).toBe(png);
    expect(await fs.readdir(path.dirname(target))).toEqual([name]);
    await expect(renders.promote('../outside', signal)).rejects.toThrow('identity');
  });

  it('serializes simultaneous promotions and refuses collisions without overwriting', async () => {
    const artifacts = path.join(root, 'artifacts');
    await fs.mkdir(artifacts);
    const adapter = filesystem();
    const renders = new RenderImagesStore({
      fs: adapter,
      path,
      sessionId: 'owner',
      temporaryDirectory: root,
      artifactRoot: async () => artifacts,
    });
    const [capture] = await renders.save(source, [image], signal);
    const write = vi.spyOn(adapter, 'writeFile');
    await Promise.all([renders.promote(capture!.id, signal), renders.promote(capture!.id, signal)]);
    expect(write).toHaveBeenCalledOnce();
    const target = path.join(
      artifacts,
      'style-system-renders',
      `components-button-playground-${capture!.id.slice(0, 8)}.png`,
    );
    await fs.writeFile(target, 'collision');
    await expect(renders.promote(capture!.id, signal)).rejects.toThrow('match capture');
    expect(await fs.readFile(target, 'utf8')).toBe('collision');
  });

  it('cleans temporary copies without publishing after cancellation during a write', async () => {
    const artifacts = path.join(root, 'artifacts');
    await fs.mkdir(artifacts);
    const adapter = filesystem();
    const controller = new AbortController();
    const renders = new RenderImagesStore({
      fs: adapter,
      path,
      sessionId: 'owner',
      temporaryDirectory: root,
      artifactRoot: async () => artifacts,
    });
    const [capture] = await renders.save(source, [image], signal);
    const write = adapter.writeFile.bind(adapter);
    vi.spyOn(adapter, 'writeFile').mockImplementation(async (...args) => {
      const result = await write(...args);
      controller.abort(new Error('Stopped'));
      return result;
    });
    const rename = vi.spyOn(adapter, 'renameFile');
    await expect(renders.promote(capture!.id, controller.signal)).rejects.toThrow('Stopped');
    expect(rename).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(artifacts, 'style-system-renders'))).toEqual([]);
  });

  it('rejects artifact symlinks, unavailable storage, and abort before copying', async () => {
    const artifacts = path.join(root, 'artifacts');
    const outside = path.join(root, 'outside');
    await fs.mkdir(artifacts);
    await fs.mkdir(outside);
    const [capture] = await store().save(source, [image], signal);
    const controller = new AbortController();
    const renders = new RenderImagesStore({
      fs: filesystem(),
      path,
      sessionId: 'owner',
      temporaryDirectory: root,
      artifactRoot: async () => artifacts,
    });
    await fs.symlink(outside, path.join(artifacts, 'style-system-renders'));
    await expect(renders.promote(capture!.id, signal)).rejects.toThrow('Unsafe');
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.unlink(path.join(artifacts, 'style-system-renders'));
    await fs.mkdir(path.join(artifacts, 'style-system-renders'));
    const target = path.join(
      artifacts,
      'style-system-renders',
      `components-button-playground-${capture!.id.slice(0, 8)}.png`,
    );
    await fs.symlink(path.join(root, 'style-system-renders', `${capture!.id}.png`), target);
    await expect(renders.promote(capture!.id, signal)).rejects.toThrow('Unsafe');
    await expect(store().promote(capture!.id, signal)).rejects.toMatchObject({ status: 503 });
    const stopped = new RenderImagesStore({
      fs: filesystem(),
      path,
      sessionId: 'owner',
      temporaryDirectory: root,
      artifactRoot: async () => {
        controller.abort(new Error('Stopped'));
        return artifacts;
      },
    });
    await expect(stopped.promote(capture!.id, controller.signal)).rejects.toThrow('Stopped');
  });

  it('admits the same PNG viewport bounds as the renderer', async () => {
    const bytes = Buffer.from(png, 'base64');
    bytes.writeUInt32BE(MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION, 16);
    const [saved] = await store().save(source, [{ ...image, data: bytes.toString('base64') }], signal);
    expect((await store().read(saved!.id, signal)).width).toBe(MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION);
    bytes.writeUInt32BE(MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION + 1, 16);
    await expect(store().save(source, [{ ...image, data: bytes.toString('base64') }], signal)).rejects.toThrow(
      'dimensions',
    );
  });

  it('does not advertise a partially written capture after publication fails', async () => {
    const adapter = filesystem();
    const rename = adapter.renameFile.bind(adapter);
    vi.spyOn(adapter, 'renameFile').mockImplementation((from, to, context) =>
      to.endsWith('.json')
        ? Promise.resolve({
            ok: false,
            error: new FileError({ code: 'permission_denied', message: 'Read only metadata' }),
          })
        : rename(from, to, context),
    );
    const failing = new RenderImagesStore({ fs: adapter, path, sessionId: 'session', temporaryDirectory: root });
    await expect(failing.save(source, [image], signal)).rejects.toThrow('Read only metadata');
    expect((await store().list(6, '0', signal)).items).toEqual([]);
    expect(await fs.readdir(path.join(root, 'style-system-renders'))).toEqual([]);
  });

  it('rejects traversal, invalid pages, invalid PNGs and cancellation', async () => {
    await expect(store().read('../outside', signal)).rejects.toThrow('identity');
    await expect(store().list(25, '0', signal)).rejects.toThrow('page');
    await expect(store().list(6, '-1', signal)).rejects.toThrow('page');
    await expect(store().save(source, [{ ...image, data: 'AAAA' }], signal)).rejects.toThrow('PNG');
    const controller = new AbortController();
    controller.abort(new Error('Stopped'));
    await expect(store().save(source, [image], controller.signal)).rejects.toThrow('Stopped');
    expect((await store().list(6, '0', signal)).items).toEqual([]);
  });

  it('does not follow screenshot directory or image symlinks', async () => {
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await fs.symlink(other, path.join(root, 'style-system-renders'));
    await expect(store().save(source, [image], signal)).rejects.toThrow('Unsafe');
    await fs.unlink(path.join(root, 'style-system-renders'));
    const [saved] = await store().save(source, [image], signal);
    const pngPath = path.join(root, 'style-system-renders', `${saved!.id}.png`);
    await fs.unlink(pngPath);
    await fs.writeFile(path.join(other, 'secret.png'), Buffer.from(png, 'base64'));
    await fs.symlink(path.join(other, 'secret.png'), pngPath);
    await expect(store().read(saved!.id, signal)).rejects.toThrow('Unsafe');
    expect((await store().list(6, '0', signal)).items).toEqual([]);
  });

  it('uses only the admitted session directory and reports unavailable storage', async () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await fs.mkdir(first);
    await fs.mkdir(second);
    const [saved] = await store(first, 'one').save(source, [image], signal);
    expect((await store(second, 'two').list(6, '0', signal)).items).toEqual([]);
    await expect(store(second, 'two').read(saved!.id, signal)).rejects.toMatchObject({ status: 404 });
    const unavailable = new RenderImagesStore({ fs: filesystem(), path, sessionId: 'session' });
    expect((await unavailable.list(6, '0', signal)).items).toEqual([]);
    await expect(unavailable.save(source, [image], signal)).rejects.toMatchObject({ status: 503 });
  });
});

function nativeClient(renders: RenderImagesStore, after?: (response: Response) => Promise<Response>) {
  const handler = createPreviewApi(createNodeStoryPreviewService(root), renders);
  const transport = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test');
    url.pathname = url.pathname.slice(url.pathname.lastIndexOf('/'));
    let response = await handler.request(url.toString(), init);
    if (after) response = await after(response);
    const bytes = Buffer.from(await response.arrayBuffer());
    const plaintext = JSON.stringify({
      v: 1,
      status: response.status,
      headers: [...response.headers],
      body: bytes.toString('base64'),
    });
    // Body Base64, sealed plaintext Base64, AEAD tag and envelope overhead.
    expect(4 * Math.ceil((Buffer.byteLength(plaintext) + 16) / 3) + 256).toBeLessThan(8 * 1024 * 1024);
    return new Response(bytes, { status: response.status, headers: [...response.headers] });
  });
  const client = createApiClient(routes, {
    scopes: ['session'],
    basePath: 'style-system-preview',
    transport,
    sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: 'workspace', sessionId }),
  }).session('session');
  return { client, transport, handler };
}

it('reads an admitted 20 MiB saved story PNG over bounded native JSON replies and retains legacy JSON', async () => {
  const bytes = Buffer.alloc(MAX_RENDER_IMAGE_BYTES, 123);
  Buffer.from(png, 'base64').copy(bytes);
  const renders = store();
  const [saved] = await renders.save(source, [{ ...image, data: bytes.toString('base64') }], signal);
  const { client, transport, handler } = nativeClient(renders);
  const loaded = await readRenderImage(client, 'session', saved!.id, signal, true);
  expect(Buffer.from(loaded!.data, 'base64').equals(bytes)).toBe(true);
  expect(transport).toHaveBeenCalledTimes(Math.ceil(bytes.length / RENDER_IMAGE_CHUNK_BYTES));
  const full = (await (await handler.request(`http://test/render?id=${saved!.id}`)).json()) as Record<string, unknown>;
  expect(full.data).toBe(bytes.toString('base64'));
  expect(full.offset).toBeUndefined();
  expect(4 * Math.ceil((4 * Math.ceil(JSON.stringify(full).length / 3)) / 3)).toBeGreaterThan(8 * 1024 * 1024);
});

it('requires valid screenshot ranges and validators and rejects a changed capture between chunks', async () => {
  const bytes = Buffer.alloc(RENDER_IMAGE_CHUNK_BYTES + 1, 123);
  Buffer.from(png, 'base64').copy(bytes);
  const renders = store();
  const [saved] = await renders.save(source, [{ ...image, data: bytes.toString('base64') }], signal);
  const file = path.join(root, 'style-system-renders', `${saved!.id}.png`);
  const timestamp = new Date('2025-01-01T00:00:00Z');
  await fs.utimes(file, timestamp, timestamp);
  const before = await fs.stat(file);
  let requests = 0;
  const { client, transport, handler } = nativeClient(renders, async (response) => {
    if (++requests === 1) {
      bytes[100] = 42;
      await fs.writeFile(file, bytes);
      await fs.utimes(file, timestamp, timestamp);
      expect(await fs.stat(file)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
    }
    return response;
  });
  // Query validation is independent of the client and cannot select another root or session.
  for (const query of [
    'offset=0',
    'count=3',
    'offset=-1&count=3',
    'offset=1&count=3',
    'offset=0&count=4',
    `offset=0&count=${RENDER_IMAGE_CHUNK_BYTES + 3}`,
    `offset=${RENDER_IMAGE_CHUNK_BYTES}&count=3`,
    'offset=0&count=3&sourceSha256=wrong',
    'offset=Infinity&count=3',
    'sessionId=other',
  ])
    expect((await handler.request(`http://test/render?id=${saved!.id}&${query}`)).status).toBe(400);
  await expect(readRenderImage(client, 'session', saved!.id, signal, true)).rejects.toThrow(
    'This story image could not be loaded.',
  );
  expect(transport).toHaveBeenCalledTimes(2);
});

it('stops native capture transfers on cancellation and refuses malformed chunks without further reads', async () => {
  const bytes = Buffer.alloc(RENDER_IMAGE_CHUNK_BYTES + 1, 123);
  Buffer.from(png, 'base64').copy(bytes);
  const renders = store();
  const [saved] = await renders.save(source, [{ ...image, data: bytes.toString('base64') }], signal);
  const controller = new AbortController();
  const cancelled = nativeClient(renders, async (response) => {
    controller.abort();
    return response;
  });
  await expect(readRenderImage(cancelled.client, 'session', saved!.id, controller.signal, true)).rejects.toThrow(
    'cancelled',
  );
  expect(cancelled.transport).toHaveBeenCalledTimes(1);
  const preCancelled = nativeClient(renders);
  await expect(readRenderImage(preCancelled.client, 'session', saved!.id, controller.signal, true)).rejects.toThrow(
    'cancelled',
  );
  expect(preCancelled.transport).not.toHaveBeenCalled();
  for (const patch of [
    { sessionId: 'other' },
    { id: 'other' },
    { mimeType: 'text/html' },
    { sourceSha256: 'invalid' },
    { byteLength: MAX_RENDER_IMAGE_BYTES + 1 },
    { byteLength: 0 },
    { offset: 3 },
    { data: 'AQ==' },
  ]) {
    const invalid = nativeClient(renders, async (response) =>
      Response.json({ ...((await response.json()) as Record<string, unknown>), ...patch }),
    );
    await expect(readRenderImage(invalid.client, 'session', saved!.id, signal, true)).rejects.toThrow();
    expect(invalid.transport).toHaveBeenCalledTimes(1);
  }
  expect(
    await readRenderImage(
      nativeClient(renders).client,
      'session',
      '00000000-0000-0000-0000-000000000000',
      signal,
      true,
    ),
  ).toBeNull();
});
