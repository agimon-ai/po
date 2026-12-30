import { createHash } from 'node:crypto';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createImageApi } from '../../../src/extensions/workspaces/sessions/(backend)/api/images/_lib/imageApi';
import { createImagePromotion } from '../../../src/services/imagePromotion';
import type { ImagePromotionBinding } from '../../../src/services/imagePromotion/type';

const runEffect = <A, E>(effect: Effect.Effect<A, E, Path.Path>, signal?: AbortSignal) =>
  Effect.runPromise(Effect.provide(effect, Path.layer), { signal });
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6cZkAAAAASUVORK5CYII=',
  'base64',
);
const hash = createHash('sha256').update(png).digest('hex').slice(0, 12);
const target = `/artifacts/generated-images/image-${hash}.png`;

function fixture() {
  const files = new Map<string, Uint8Array>([['/temp/images/call.png', png]]);
  const directories = new Set(['/artifacts', '/temp/images']);
  const symlinks = new Set<string>();
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const info = (path: string) => ({
    path,
    name: path.split('/').at(-1),
    kind: symlinks.has(path) ? 'symlink' : directories.has(path) ? 'directory' : 'file',
    size: files.get(path)?.length ?? 0,
    mtimeMs: 1,
  });
  const fs = {
    fileInfo: vi.fn(async (path: string) =>
      files.has(path) || directories.has(path) || symlinks.has(path)
        ? ok(info(path))
        : { ok: false, error: { code: 'not_found' } },
    ),
    canonicalPath: vi.fn(async (path: string) => ok(symlinks.has(path) ? '/outside' : path)),
    exists: vi.fn(async (path: string) => ok(files.has(path))),
    openBinaryReader: vi.fn(async (path: string) =>
      ok({
        info: async () => ok(info(path)),
        read: async (offset: number, length: number) => ok(files.get(path)!.slice(offset, offset + length)),
        close: vi.fn(async () => undefined),
      }),
    ),
    createDir: vi.fn(async (path: string) => {
      directories.add(path);
      return ok(undefined);
    }),
    writeFile: vi.fn(async (path: string, data: Uint8Array) => {
      files.set(path, data.slice());
      return ok(undefined);
    }),
    renameFile: vi.fn(async (source: string, destination: string) => {
      files.set(destination, files.get(source)!);
      files.delete(source);
      return ok(undefined);
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
      return ok(undefined);
    }),
  };
  const lifetime = new AbortController();
  const storage = { rootForSession: vi.fn(async () => '/artifacts') };
  let binding: ImagePromotionBinding | undefined = {
    fs: fs as unknown as FileSystem,
    storage,
    signal: lifetime.signal,
  };
  const environment = { PO_SESSION_TEMP_DIR: '/temp' };
  const program = createImagePromotion('/home', 'owner', environment, () => binding, lifetime.signal);
  return {
    fs,
    files,
    directories,
    symlinks,
    storage,
    environment,
    program,
    promote: (id: string, signal: AbortSignal) => runEffect(program(id, signal), signal),
    lifetime,
    rebind: (next: ImagePromotionBinding) => {
      binding = next;
    },
    binding: () => binding,
    unbind: () => {
      binding = undefined;
    },
  };
}

describe('image promotion', () => {
  it('copies immutable PNG bytes once, serializes concurrent retries, and uses admitted owner/environment', async () => {
    const f = fixture();
    const signal = new AbortController().signal;
    const results = await Promise.all([f.promote('call', signal), f.promote('call', signal)]);
    expect(results).toEqual([
      { sessionId: 'owner', path: `artifact:generated-images/${target.split('/').at(-1)}` },
      { sessionId: 'owner', path: `artifact:generated-images/${target.split('/').at(-1)}` },
    ]);
    expect(f.files.get(target)).toEqual(png);
    expect(f.files.get('/temp/images/call.png')).toEqual(png);
    expect(f.fs.renameFile).toHaveBeenCalledTimes(1);
    expect(f.storage.rootForSession).toHaveBeenCalledWith('owner', f.environment);
    expect([...f.files.keys()].some((path) => path.endsWith('.tmp'))).toBe(false);
  });

  it('names the copy from a valid prompt label and ignores an unsafe one', async () => {
    const f = fixture();
    f.files.set('/temp/images/call.txt', Buffer.from('a-red-fox'));
    expect(await f.promote('call', new AbortController().signal)).toMatchObject({
      path: `artifact:generated-images/a-red-fox-${hash}.png`,
    });
    const g = fixture();
    g.files.set('/temp/images/call.txt', Buffer.from('../x'));
    expect(await g.promote('call', new AbortController().signal)).toMatchObject({
      path: `artifact:generated-images/image-${hash}.png`,
    });
  });

  it.each(['/artifacts', '/artifacts/generated-images', '/temp/images', '/temp/images/call.png', target])(
    'refuses planted symlink %s',
    async (path) => {
      const f = fixture();
      f.symlinks.add(path);
      await expect(f.promote('call', new AbortController().signal)).rejects.toThrow('Unsafe');
      expect(f.fs.renameFile).not.toHaveBeenCalled();
    },
  );

  it('refuses collisions without changing the existing artifact', async () => {
    const f = fixture();
    const other = Buffer.concat([png, Buffer.from('different')]);
    f.files.set(target, other);
    await expect(f.promote('call', new AbortController().signal)).rejects.toThrow('already in use');
    expect(f.files.get(target)).toEqual(other);
    expect(f.fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects invalid identities, invalid PNGs and oversized reads', async () => {
    const f = fixture();
    await expect(f.promote('../call', new AbortController().signal)).rejects.toThrow('Invalid');
    f.files.set('/temp/images/call.png', Buffer.from('not png bytes'));
    await expect(f.promote('call', new AbortController().signal)).rejects.toThrow('not a PNG');
    f.files.set('/temp/images/call.png', new Uint8Array(21 * 1024 * 1024));
    await expect(f.promote('call', new AbortController().signal)).rejects.toThrow('size limit');
  });

  it('honors cancellation, provider disposal and mount closure, cleaning temporary writes', async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(f.promote('call', controller.signal)).rejects.toThrow();
    const write = f.fs.writeFile.getMockImplementation()!;
    f.fs.writeFile.mockImplementationOnce(async (...args) => {
      const result = await write(...args);
      f.unbind();
      return result;
    });
    await expect(f.promote('call', new AbortController().signal)).rejects.toThrow('storage changed');
    expect(f.files.has(target)).toBe(false);
    expect([...f.files.keys()].some((path) => path.endsWith('.tmp'))).toBe(false);
    const closed = fixture();
    closed.lifetime.abort();
    await expect(closed.promote('call', new AbortController().signal)).rejects.toThrow();
    expect(closed.fs.writeFile).not.toHaveBeenCalled();
  });

  it('retains legacy image resolution and cancels an in-flight write without publishing', async () => {
    const legacy = fixture();
    legacy.files.delete('/temp/images/call.png');
    legacy.directories.add('/home/generated_images/owner');
    legacy.files.set('/home/generated_images/owner/call.png', png);
    await legacy.promote('call', new AbortController().signal);
    expect(legacy.files.get(target)).toEqual(png);

    const cancelled = fixture();
    const controller = new AbortController();
    const write = cancelled.fs.writeFile.getMockImplementation()!;
    cancelled.fs.writeFile.mockImplementationOnce(async (...args) => {
      const result = await write(...args);
      controller.abort();
      return result;
    });
    await expect(cancelled.promote('call', controller.signal)).rejects.toThrow();
    expect(cancelled.fs.renameFile).not.toHaveBeenCalled();
    expect([...cancelled.files.keys()].some((path) => path.endsWith('.tmp'))).toBe(false);
  });

  it('exposes only a POST ID body at the mounted owner boundary', async () => {
    const f = fixture();
    const handler = createImageApi('/home', runEffect, f.program).start({
      scope: 'session',
      sessionId: 'owner',
      environment: f.environment,
      onNotice() {},
    });
    for (const body of [
      { id: '../call' },
      { id: 'call', sessionId: 'other' },
      { id: 'call', directory: '/outside' },
      { filename: 'call.png' },
    ]) {
      const response = await handler.fetch(
        new Request('http://test/promote', { method: 'POST', body: JSON.stringify(body) }),
      );
      expect(response.status).toBe(400);
    }
    expect((await handler.fetch(new Request('http://test/promote'))).status).toBe(405);
    const response = await handler.fetch(
      new Request('http://test/promote', { method: 'POST', body: JSON.stringify({ id: 'call' }) }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      sessionId: 'owner',
      path: expect.stringMatching(/^artifact:generated-images\//),
    });
    handler.close();
    expect(
      (await handler.fetch(new Request('http://test/promote', { method: 'POST', body: '{"id":"call"}' }))).status,
    ).toBe(409);
  });
});

it('shares the owner permit across automatic and HTTP copies, interrupting a queued caller without another write', async () => {
  const f = fixture();
  const handler = createImageApi('/home', runEffect, f.program, f.lifetime.signal, 'owner').start({
    scope: 'session',
    sessionId: 'owner',
    environment: f.environment,
    onNotice() {},
  });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = f.fs.writeFile.getMockImplementation()!;
  f.fs.writeFile.mockImplementationOnce(async (...args) => {
    await blocked;
    return write(...args);
  });
  const automatic = f.promote('call', f.lifetime.signal);
  await vi.waitFor(() => expect(f.fs.writeFile).toHaveBeenCalledOnce());
  const post = (signal?: AbortSignal) =>
    handler.fetch(new Request('http://test/promote', { method: 'POST', body: '{"id":"call"}', signal }));
  const controller = new AbortController();
  const cancelled = post(controller.signal);
  const concurrent = post();
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(cancelled).rejects.toThrow();
  expect(f.storage.rootForSession).toHaveBeenCalledOnce();
  release();
  await automatic;
  expect((await concurrent).status).toBe(200);
  expect(f.fs.renameFile).toHaveBeenCalledOnce();
  expect(f.fs.writeFile).toHaveBeenCalledOnce();
  expect(f.storage.rootForSession).toHaveBeenCalledTimes(2);
  handler.close();
});

it('closes a late reader exactly once on cancellation and never publishes it', async () => {
  const f = fixture();
  const controller = new AbortController();
  const open = f.fs.openBinaryReader.getMockImplementation()!;
  const reader = await open('/temp/images/call.png');
  f.fs.openBinaryReader.mockImplementationOnce(async () => {
    controller.abort();
    return reader;
  });
  await expect(f.promote('call', controller.signal)).rejects.toThrow();
  expect(reader.value.close).toHaveBeenCalledOnce();
  expect(f.fs.writeFile).not.toHaveBeenCalled();
});

it('cancels an unfinished identity body on mount close and rejects other owners', async () => {
  const f = fixture();
  const api = createImageApi('/home', runEffect, f.program, f.lifetime.signal, 'owner');
  const other = api.start({ scope: 'session', sessionId: 'other', onNotice() {} });
  expect(
    (await other.fetch(new Request('http://test/promote', { method: 'POST', body: '{"id":"call"}' }))).status,
  ).toBe(409);
  other.close();
  const handler = api.start({ scope: 'session', sessionId: 'owner', onNotice() {} });
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ cancel });
  const request = new Request('http://test/promote', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
  const response = handler.fetch(request);
  await vi.waitFor(() => expect(request.body?.locked).toBe(true));
  handler.close();
  expect((await response).status).toBe(409);
  expect(request.body?.locked).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
  expect(f.storage.rootForSession).not.toHaveBeenCalled();
});

it('resolves the current binding after permit acquisition, not while queued', async () => {
  const f = fixture();
  const next = fixture();
  const write = f.fs.writeFile.getMockImplementation()!;
  f.fs.writeFile.mockImplementationOnce(async (...args) => {
    const result = await write(...args);
    f.rebind(next.binding()!);
    return result;
  });
  const first = f.promote('call', f.lifetime.signal);
  const second = f.promote('call', f.lifetime.signal);
  await expect(first).rejects.toThrow('storage changed');
  await expect(second).resolves.toMatchObject({ sessionId: 'owner' });
  expect(f.fs.renameFile).not.toHaveBeenCalled();
  expect(f.fs.remove).toHaveBeenCalledOnce();
  expect(next.fs.renameFile).toHaveBeenCalledOnce();
});
