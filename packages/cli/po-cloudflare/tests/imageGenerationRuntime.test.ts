import { crc32 } from 'node:zlib';

import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createChatgptImageClient, validateImagePng } from '../../../../layers/web/po-image-gen/src/exports/portable';
import { cloudImageArtifacts, type CloudImageDependencies } from '../src/composition/cloudImageArtifacts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const request = { prompt: 'tree', correlationId: 'fixture' };
const mib = 1024 * 1024;

function fixture() {
  const files = new Map<string, { size: number; arrayBuffer: () => ArrayBuffer }>();
  const put = vi.fn(async (key: string, bytes: Uint8Array, options: object) => {
    const object = { ...options, size: bytes.length, arrayBuffer: () => bytes.slice().buffer };
    files.set(key, object);
    return object;
  });
  const bucket = {
    put,
    head: (key: string) => files.get(key),
    get: (key: string) => files.get(key),
    delete: (key: string) => files.delete(key),
    list: ({ prefix }: { prefix: string }) => ({
      objects: [...files]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, uploaded: new Date(0), ...value })),
      truncated: false,
    }),
  } as unknown as CloudImageDependencies['bucket'];
  const send = vi.fn(() => Effect.succeed({ ok: true, status: 200, headers: {}, json: { data: [{ b64_json: png }] } }));
  const { generatePng } = createChatgptImageClient({ available: Effect.succeed(true), request: send });
  const deps: CloudImageDependencies = {
    bucket,
    ownerId: 'org',
    sessionId: 'session',
    sessionQuotaBytes: 64 * mib,
    authorized: async () => true,
    generatePng,
    validateImagePng,
  };
  return { deps, files, put, send };
}

it('isolates hosted originals by workspace without legacy fallback', async () => {
  const { deps, files } = fixture();
  const hosted = { ...deps, hostedWorkspace: 'alpha' };
  const { name } = await cloudImageArtifacts(hosted).generate({ ...request, images: [] });
  expect([...files.keys()]).toEqual(['v2/orgs/org/workspaces/alpha/sessions/session/artifacts/' + name]);
  expect(await cloudImageArtifacts(deps).list()).toEqual([]);
  expect(await cloudImageArtifacts({ ...hosted, hostedWorkspace: 'beta' }).list()).toEqual([]);
});

it('generates and edits only in the authorized session, including after reload', async () => {
  const { deps, files, send } = fixture();
  const runtime = cloudImageArtifacts(deps);
  await expect(cloudImageArtifacts({ ...deps, authorized: async () => false }).list()).rejects.toThrow();
  for (const images of [[], [{ data: png, mimeType: 'image/png' }]]) {
    const { name } = await runtime.generate({ ...request, images });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: images.length ? 'images/edits' : 'images/generations' }),
    );
    expect(await cloudImageArtifacts(deps).list()).toContainEqual({
      name,
      width: 1,
      height: 1,
      size: Buffer.from(png, 'base64').length,
      mimeType: 'image/png',
      createdAt: new Date(0).toISOString(),
      toolCallId: 'fixture',
    });
    expect(await cloudImageArtifacts({ ...deps, sessionId: 'other' }).list()).toEqual([]);
    expect(files.has('org/sessions/session/' + name)).toBe(true);
    expect(await cloudImageArtifacts(deps).download(name)).toEqual(new Uint8Array(Buffer.from(png, 'base64')));
    for (const scope of [{ ownerId: 'other' }, { sessionId: 'child' }, { authorized: async () => false }])
      await expect(cloudImageArtifacts({ ...deps, ...scope }).download(name)).rejects.toThrow();
    await expect(runtime.download('../' + name)).rejects.toThrow();
  }
});

it.each([mib - 1, mib, mib + 1, 32 * mib - 1, 32 * mib, 32 * mib + 1])(
  'bounds R2 originals at %i bytes',
  async (size) => {
    const { deps, files } = fixture();
    const source = Buffer.from(png, 'base64');
    const bytes = Buffer.alloc(size);
    source.copy(bytes, 0, 0, 33);
    const end = size - source.length + 33;
    bytes.writeUInt32BE(size - source.length - 12, 33);
    bytes.write('paDd', 37);
    bytes.writeUInt32BE(crc32(bytes.subarray(37, end - 4)), end - 4);
    source.copy(bytes, end, 33);
    deps.generatePng = () => Effect.succeed(bytes);
    const pending = cloudImageArtifacts(deps).generate(request);
    if (size > 32 * mib) {
      await expect(pending).rejects.toThrow();
      expect(files.size).toBe(0);
      return;
    }
    const ref = await pending;
    expect(ref.size).toBe(size);
    expect(bytes.equals(await cloudImageArtifacts(deps).download(ref.name))).toBe(true);
  },
);

it('fails closed before dispatch and rejects invalid bytes', async () => {
  const { deps, send, files } = fixture();
  for (const options of [{ bucket: undefined }, { authorized: async () => false }, { sessionQuotaBytes: 0 }])
    await expect(cloudImageArtifacts({ ...deps, ...options }).generate(request)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  deps.generatePng = () => Effect.succeed(new Uint8Array(90));
  await expect(cloudImageArtifacts(deps).generate(request)).rejects.toThrow(/PNG/);
  expect(files.size).toBe(0);
});

it('cleans up ambiguous writes and cancellation, releases concurrency and charges persisted bytes', async () => {
  const { deps, put, files } = fixture();
  deps.sessionQuotaBytes = Buffer.from(png, 'base64').length;
  const controller = new AbortController();
  const write = put.getMockImplementation()!;
  put.mockImplementationOnce(async (...args) => {
    await write(...args);
    throw new Error('lost response');
  });
  const runtime = cloudImageArtifacts(deps);
  await expect(runtime.generate(request)).rejects.toThrow('lost response');
  expect(files.size).toBe(0);
  put.mockImplementationOnce(async (...args) => {
    controller.abort();
    return write(...args);
  });
  const pending = runtime.generate(request, controller.signal);
  await expect(cloudImageArtifacts(deps).generate(request)).rejects.toThrow('already running');
  await expect(pending).rejects.toThrow();
  expect(files.size).toBe(0);
  await runtime.generate(request);
  await expect(runtime.generate(request)).rejects.toThrow('quota');
  expect(files.size).toBe(1);
});
it('uses the network organization prefix without admitting arbitrary paths', async () => {
  const { deps, files } = fixture();
  const { name } = await cloudImageArtifacts({ ...deps, ownerId: 'orgs/tenant-a' }).generate(request);
  expect(files.has('orgs/tenant-a/sessions/session/' + name)).toBe(true);
  await expect(cloudImageArtifacts({ ...deps, ownerId: 'orgs/tenant-b' }).download(name)).rejects.toThrow();
  expect(() => cloudImageArtifacts({ ...deps, ownerId: 'orgs/../tenant-a' })).toThrow();
});

it('uses the session mutation quota, never scans R2 and leaves lost replies to recovery', async () => {
  const { deps, put, send } = fixture();
  const list = vi.spyOn(deps.bucket!, 'list');
  const remove = vi.fn(async () => {});
  const used = vi.fn(() => deps.sessionQuotaBytes);
  const write = vi.fn(async () => {
    throw new Error('uncertain');
  });
  const runtime = cloudImageArtifacts({
    ...deps,
    mutations: {
      ensureReady: async () => {},
      artifactBytes: used,
      hidden: () => true,
      put: write,
      delete: remove,
    },
  });
  await expect(runtime.generate(request)).rejects.toThrow('quota');
  expect(send).not.toHaveBeenCalled();
  used.mockReturnValue(0);
  await expect(runtime.generate(request)).rejects.toThrow('uncertain');
  expect(write).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});
