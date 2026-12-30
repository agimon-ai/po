/// <reference types="@cloudflare/workers-types" />
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it, vi } from 'vitest';

import { accountStore, accountWrite, resolveAccountRows, type AccountAuthority } from '../src/composition/accountRows';
import { RoutedFileStore } from '../src/composition/computerFileStore';
import { DoFileSystem } from '../src/composition/doFileSystem';
import {
  artifactBytes,
  artifactRoutes,
  pruneRunnerLogs,
  R2FileStore,
  runnerLogRoutes,
} from '../src/composition/r2FileStore';
import { SessionObjectMutations } from '../src/composition/sessionObjectMutations';
import { DestinationTaken } from '../src/dataTypes/doFileSystemErrors';
import { fileFixture } from './support/fileFixture';

/** The slice of R2 the store uses, over a map. Lists two keys a page so paging is exercised. */
function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Date>();
  const clock = { now: 1000 };
  let version = 0;
  const attributes = new Map<string, { version: string; etag: string; customMetadata?: Record<string, string> }>();
  const bucket = {
    head: async (key: string) =>
      objects.has(key)
        ? { key, size: objects.get(key)!.byteLength, uploaded: uploads.get(key)!, ...attributes.get(key) }
        : null,
    get: async (key: string) => {
      const bytes = objects.get(key);
      return bytes
        ? {
            ...(await bucket.head(key)),
            body: new Response(bytes.slice()).body!,
            arrayBuffer: async () => bytes.slice().buffer,
          }
        : null;
    },
    put: async (key: string, value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>, options?: R2PutOptions) => {
      if (
        options?.onlyIf &&
        'etagDoesNotMatch' in options.onlyIf &&
        options.onlyIf.etagDoesNotMatch === '*' &&
        objects.has(key)
      )
        return null;
      const bytes =
        value instanceof ReadableStream
          ? new Uint8Array(await new Response(value).arrayBuffer())
          : new Uint8Array(value);
      objects.set(key, bytes);
      attributes.set(key, {
        version: String(++version),
        etag: String(bytes),
        ...(options?.customMetadata && { customMetadata: options.customMetadata }),
      });
      uploads.set(key, new Date(clock.now));
      return bucket.head(key);
    },
    delete: async (keys: string[]) => {
      for (const key of keys) objects.delete(key);
    },
    list: async (options: { prefix: string; delimiter?: string; limit?: number; cursor?: string }) => {
      const found: { key: string; size: number; uploaded: Date }[] = [];
      const folders = new Set<string>();
      for (const key of [...objects.keys()].sort()) {
        if (!key.startsWith(options.prefix)) continue;
        const rest = key.slice(options.prefix.length);
        const cut = options.delimiter ? rest.indexOf(options.delimiter) : -1;
        if (cut >= 0 && rest.length > 0) folders.add(options.prefix + rest.slice(0, cut + 1));
        else
          found.push({
            ...attributes.get(key),
            key,
            size: objects.get(key)!.byteLength,
            uploaded: uploads.get(key) ?? new Date(clock.now),
          });
      }
      const from = options.cursor ? found.filter(({ key }) => key <= options.cursor!).length : 0;
      const size = Math.min(options.limit ?? 2, 2);
      const page = found.slice(from, from + size);
      const truncated = from + size < found.length;
      return {
        objects: page,
        delimitedPrefixes: from === 0 ? [...folders] : [],
        truncated,
        ...(truncated ? { cursor: page[page.length - 1]!.key } : {}),
      };
    },
  };
  return { objects, clock, bucket: bucket as unknown as R2Bucket };
}

const ROOT = '/home/po/artifacts/s1';
const text = (value: string) => new TextEncoder().encode(value);

describe('R2 transfer', () => {
  const source = ROOT + '/a';
  const target = ROOT + '/b';
  const prefix = 'v2/orgs/acme/shared/shelf/';
  function setup(mount = prefix) {
    const { bucket, objects } = fakeBucket();
    const { storage } = fileFixture();
    const rows = new R2FileStore(bucket, ROOT, mount, storage, { exclusiveWriter: true });
    const { transfer } = rows;
    async function pin() {
      const pin = await transfer.pin(source);
      if (!pin) throw new Error('No pin');
      return {
        ...pin,
        srcAuthority: transfer.authority,
        srcKey: source,
        dstAuthority: transfer.authority,
        dstKey: target,
        opId: 'op',
        createdMs: 1,
        expiresMs: 2,
      };
    }
    return { rows, transfer, pin, bucket, objects, storage };
  }

  it.each([prefix, 'legacy/'])('streams exclusively with recovery metadata under %s', async (mount) => {
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream {
        constructor() {
          super();
        }
      },
    );
    try {
      const { rows, transfer, pin, objects } = setup(mount);
      expect(await transfer.pin(source)).toBeNull();
      await rows.put(source, 'file', text('abc'));
      const op = await pin();
      expect(op.srcSha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
      expect(await transfer.probe(op)).toBeNull();
      expect(await transfer.publishExclusive(op, await transfer.openPinned(op))).toBe(true);
      expect(await transfer.publishExclusive({ ...op, opId: 'other' }, await transfer.openPinned(op))).toBe(false);
      expect((await transfer.probe(op))?.customMetadata).toMatchObject({
        opId: 'op',
        sha256: op.srcSha256,
        mutationGen: expect.any(String),
      });
      expect(objects.get(mount + 'b')).toEqual(text('abc'));
      await transfer.deletePinned(op);
      await transfer.deletePinned(op);
      expect(await transfer.pin(source)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a lost publication response ambiguous and exposes the op id for recovery', async () => {
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream {
        constructor() {
          super();
        }
      },
    );
    try {
      const { rows, bucket, transfer, pin } = setup();
      await rows.put(source, 'file', text('abc'));
      const op = await pin();
      const put = bucket.put.bind(bucket);
      bucket.put = async (key, value, options) => {
        await put(key, value, options);
        throw new Error('Response lost');
      };
      await expect(transfer.publishExclusive(op, await transfer.openPinned(op))).rejects.toThrow('Response lost');
      expect((await transfer.probe(op))?.customMetadata?.opId).toBe(op.opId);
      expect(await pin()).toEqual(op);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects stale snapshots and retains replacements even when bytes are identical', async () => {
    const { rows, transfer, pin } = setup();
    await rows.put(source, 'file', text('abc'));
    const op = await pin();
    await rows.put(source, 'file', text('abc'));
    const next = await pin();
    for (const stale of [op, { ...next, srcVersion: op.srcVersion }, { ...next, srcMutationGen: op.srcMutationGen }]) {
      await expect(transfer.openPinned(stale)).rejects.toThrow('changed');
      await transfer.deletePinned(stale);
      expect(await pin()).toEqual(next);
    }
  });

  it('requires explicit fencing and rechecks version inside the mutation authority', async () => {
    const { bucket, storage, pin } = setup();
    const mutations = new SessionObjectMutations(storage, bucket, prefix, async () => {});
    const rows = new R2FileStore(bucket, ROOT, prefix, storage, { mutations, fencedSource: true });
    await rows.put(source, 'file', text('abc'));
    for (const options of [{ mutations }, { fencedSource: true } as const]) {
      const unproven = new R2FileStore(bucket, ROOT, prefix, storage, options);
      await expect(unproven.transfer.pin(source)).rejects.toThrow('exclusive writer');
    }
    const op = await pin();
    const physical = vi.spyOn(bucket, 'delete');
    const remove = mutations.delete.bind(mutations);
    const dispatch = vi.spyOn(mutations, 'delete');
    await expect(rows.transfer.deletePinned({ ...op, srcVersion: null })).rejects.toThrow('pin');
    await rows.transfer.deletePinned({ ...op, srcMutationGen: 'other' });
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockImplementationOnce(async (key, version) => {
      // Recreate after HEAD but before the authority takes the lock.
      await mutations.put(key, text('abc'), 3, { customMetadata: { sha256: op.srcSha256! } });
      return remove(key, version);
    });
    await expect(rows.transfer.deletePinned(op)).rejects.toThrow('changed');
    await rows.transfer.deletePinned(op);
    expect(physical).not.toHaveBeenCalled();
    const next = await pin();
    physical.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(rows.transfer.deletePinned(next)).rejects.toThrow('lost acknowledgement');
    await mutations.recover();
    await rows.transfer.deletePinned(next);
    expect(physical).toHaveBeenCalledTimes(1);
    expect(await rows.transfer.pin(source)).toBeNull();
    await expect(rows.put(source, 'file', text('abc'))).rejects.toThrow('pending recovery');
  });

  it('fails closed without writer authority and v2 generation metadata', async () => {
    const { rows, bucket, storage, pin } = setup();
    await rows.put(source, 'file', text('abc'));
    const op = await pin();
    const shared = new R2FileStore(bucket, ROOT, prefix, storage).transfer;
    await expect(shared.pin(source)).rejects.toThrow('exclusive writer');
    await expect(shared.deletePinned(op)).rejects.toThrow('exclusive writer');
    expect(await pin()).toEqual(op);
    await bucket.put(prefix + 'a', text('abc'));
    await expect(pin()).rejects.toThrow('Missing R2 transfer pin');
  });
});

describe('R2FileStore', () => {
  it('streams four copies at a time across listing pages', async () => {
    const { bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'shelf/', fileFixture().storage);
    for (let i = 0; i < 9; i++) await store.put(ROOT + '/a/' + i, 'file', text('body'));
    const put = bucket.put.bind(bucket);
    let active = 0,
      peak = 0;
    bucket.put = (async (...args: Parameters<R2Bucket['put']>) => {
      expect(args[1]).toBeInstanceOf(ReadableStream);
      peak = Math.max(peak, ++active);
      const result = await put(...args);
      active--;
      return result;
    }) as R2Bucket['put'];
    await store.move(ROOT + '/a', ROOT + '/b', true);
    expect(peak).toBe(4);
    expect(await store.children(ROOT + '/b')).toHaveLength(9);
  });

  it('probes a lost PUT response on restart and preserves an identical-byte recreation', async () => {
    const { bucket } = fakeBucket();
    const { storage } = fileFixture();
    const open = () => new R2FileStore(bucket, ROOT, 'v2/accounts/alice/spaces/', storage);
    await open().put(ROOT + '/a', 'file', text('hello'));
    const put = bucket.put.bind(bucket);
    bucket.put = (async (...args: Parameters<R2Bucket['put']>) => {
      await put(...args);
      throw new Error('response lost');
    }) as R2Bucket['put'];
    await expect(open().move(ROOT + '/a', ROOT + '/b', true)).rejects.toThrow('response lost');
    expect(storage.sql.exec('SELECT op_id FROM r2_moves').toArray()).toHaveLength(1);
    bucket.put = put;
    await open().put(ROOT + '/a', 'file', text('hello'));
    const before = await open().get(ROOT + '/a');
    const target = await open().get(ROOT + '/b');
    await open().move(ROOT + '/a', ROOT + '/b', true);
    expect(await open().get(ROOT + '/a')).toEqual(before);
    expect(await open().get(ROOT + '/b')).toEqual(target);
    expect(storage.sql.exec('SELECT op_id FROM r2_moves').toArray()).toHaveLength(0);
  });

  it('does not publish again when a failed PUT may still be in flight', async () => {
    const { bucket } = fakeBucket();
    const { storage } = fileFixture();
    const open = () => new R2FileStore(bucket, ROOT, 'shelf/', storage);
    await open().put(ROOT + '/a', 'file', text('hello'));
    const put = bucket.put;
    bucket.put = async () => {
      throw new Error('timeout');
    };
    await expect(open().move(ROOT + '/a', ROOT + '/b')).rejects.toThrow('timeout');
    bucket.put = put;
    await expect(open().move(ROOT + '/a', ROOT + '/b')).rejects.toThrow('Unresolved');
    expect(await open().get(ROOT + '/a')).toBeDefined();
    expect(await open().get(ROOT + '/b')).toBeUndefined();
  });

  it('rejects identical-byte replacements between listing and streaming', async () => {
    const { bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'shelf/', fileFixture().storage);
    await store.put(ROOT + '/a', 'file', text('hello'));
    const get = bucket.get.bind(bucket);
    bucket.get = (async (key: string) => {
      await bucket.put(key, text('hello'));
      return get(key);
    }) as R2Bucket['get'];
    await expect(store.move(ROOT + '/a', ROOT + '/b', true)).rejects.toThrow('source changed');
    expect(await store.get(ROOT + '/a')).toBeDefined();
    expect(await store.get(ROOT + '/b')).toBeUndefined();
  });

  it('serializes writes from fresh routes sharing the same DO across the HEAD/delete gap', async () => {
    const { bucket } = fakeBucket();
    const { storage } = fileFixture();
    const open = () => new R2FileStore(bucket, ROOT, 'shelf/', storage);
    await open().put(ROOT + '/a', 'file', text('hello'));
    const remove = bucket.delete.bind(bucket);
    let recreate: Promise<void> | undefined;
    bucket.delete = async (keys) => {
      recreate = open().put(ROOT + '/a', 'file', text('hello'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return remove(keys);
    };
    await open().move(ROOT + '/a', ROOT + '/b', true);
    await recreate;
    expect(await open().get(ROOT + '/a')).toBeDefined();
    expect(await open().get(ROOT + '/b')).toBeDefined();
  });

  it('allows a replacement after a definitive exclusive conflict', async () => {
    const { bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'shelf/', fileFixture().storage);
    await store.put(ROOT + '/a', 'file', text('first'));
    await store.put(ROOT + '/b', 'file', text('second'));
    await expect(store.move(ROOT + '/a', ROOT + '/b', true)).rejects.toBeInstanceOf(DestinationTaken);
    expect(await store.get(ROOT + '/a')).toBeDefined();
    await store.move(ROOT + '/a', ROOT + '/b');
    expect(await store.get(ROOT + '/a')).toBeUndefined();
  });

  it('rejects sibling mounts and noncanonical paths before accessing R2', async () => {
    const store = new R2FileStore({} as R2Bucket, ROOT, 'orgs/a/shelf/');
    for (const suffix of ['-other/file', '/../file', '/./file', '//file', '/bad\\name', '/bad\0name']) {
      await expect(store.get(ROOT + suffix)).rejects.toThrow(/R2/);
    }
  });
  it('keeps structural member directories virtual and requires an incarnation for writes', async () => {
    const { objects, bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'v2/orgs/a/members/');
    for (const target of [ROOT + '/ada', ROOT + '/ada/incarnations']) {
      await store.put(target, 'directory', null);
      expect(await store.get(target)).toMatchObject({ kind: 'directory' });
      await expect(store.put(target, 'file', text('bad'))).rejects.toThrow('Invalid R2 member scope');
    }
    expect(objects.size).toBe(0);
    await store.put(ROOT + '/ada/incarnations/2/profiles', 'directory', null);
    expect(objects.has('v2/orgs/a/members/ada/incarnations/2/profiles/')).toBe(true);
  });
  it('keeps files and folders as objects under its prefix only', async () => {
    const { objects, bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'orgs/a/sessions/s1/', fileFixture().storage);
    objects.set('orgs/b/sessions/s1/secret.txt', text('other org'));
    expect(await store.get(ROOT)).toMatchObject({ kind: 'directory' });
    expect(await store.get(`${ROOT}/notes.md`)).toBeUndefined();
    expect(await store.children(ROOT)).toEqual([]);

    await store.put(`${ROOT}/empty`, 'directory', null);
    await store.put(`${ROOT}/notes.md`, 'file', text('hello'));
    for (const name of ['a', 'b', 'c']) await store.put(`${ROOT}/reports/${name}.txt`, 'file', text(name));
    expect([...objects.keys()].filter((key) => key.startsWith('orgs/a/')).sort()).toEqual([
      'orgs/a/sessions/s1/empty/',
      'orgs/a/sessions/s1/notes.md',
      'orgs/a/sessions/s1/reports/a.txt',
      'orgs/a/sessions/s1/reports/b.txt',
      'orgs/a/sessions/s1/reports/c.txt',
    ]);

    const file = await store.get(`${ROOT}/notes.md`);
    expect(file).toMatchObject({ path: `${ROOT}/notes.md`, kind: 'file', size: 5, mtimeMs: 1000 });
    expect(new TextDecoder().decode(await store.load(file!))).toBe('hello');
    expect(await store.get(`${ROOT}/empty`)).toMatchObject({ kind: 'directory' });
    // A folder that only has objects below it is still a folder.
    expect(await store.get(`${ROOT}/reports`)).toMatchObject({ kind: 'directory' });
    expect(await store.get(`${ROOT}/report`)).toBeUndefined();
    expect((await store.children(ROOT)).map((row) => `${row.kind}:${row.path.slice(ROOT.length)}`).sort()).toEqual([
      'directory:/empty',
      'directory:/reports',
      'file:/notes.md',
    ]);
    expect((await store.children(`${ROOT}/reports`)).map((row) => row.path.slice(ROOT.length))).toEqual([
      '/reports/a.txt',
      '/reports/b.txt',
      '/reports/c.txt',
    ]);
    expect(await store.children(`${ROOT}/empty`)).toEqual([]);

    await store.move(`${ROOT}/reports`, `${ROOT}/archive`);
    expect(await store.get(`${ROOT}/reports`)).toBeUndefined();
    expect((await store.children(`${ROOT}/archive`)).map((row) => row.path.slice(ROOT.length))).toEqual([
      '/archive/a.txt',
      '/archive/b.txt',
      '/archive/c.txt',
    ]);
    await store.move(`${ROOT}/notes.md`, `${ROOT}/archive/a.txt`);
    expect(new TextDecoder().decode(await store.load((await store.get(`${ROOT}/archive/a.txt`))!))).toBe('hello');

    await store.delete(`${ROOT}/archive`);
    await store.delete(`${ROOT}/empty`);
    expect(await store.children(ROOT)).toEqual([]);
    expect([...objects.keys()]).toEqual(['orgs/b/sessions/s1/secret.txt']);
  });

  it("restores a folder when a move over it fails partway, as po-scaffold's replace does", async () => {
    const { objects, bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'scaffolds/orgs/a/', fileFixture().storage);
    for (const name of ['scaffold.yaml', 'old.md']) await store.put(`${ROOT}/set/${name}`, 'file', text(`old ${name}`));
    for (const name of ['scaffold.yaml', 'a.md', 'b.md'])
      await store.put(`${ROOT}/.staging/${name}`, 'file', text('new'));
    const keys = () => [...objects.keys()].sort();
    const before = keys().filter((key) => key.includes('/set/'));
    // The old set moves aside, then the new one fails after landing one object in its place.
    await store.move(`${ROOT}/set`, `${ROOT}/.previous`);
    const put = bucket.put.bind(bucket);
    let writes = 0;
    bucket.put = (async (...args: Parameters<R2Bucket['put']>) => {
      if (++writes > 1) throw new Error('R2 unavailable');
      return put(...args);
    }) as R2Bucket['put'];
    await expect(store.move(`${ROOT}/.staging`, `${ROOT}/set`)).rejects.toThrow('R2 unavailable');
    bucket.put = put;
    await store.move(`${ROOT}/.previous`, `${ROOT}/set`);
    expect(keys().filter((key) => key.includes('/set/'))).toEqual(before);
    expect(new TextDecoder().decode(await store.load((await store.get(`${ROOT}/set/old.md`))!))).toBe('old old.md');
    expect(keys().filter((key) => key.includes('.previous'))).toEqual([]);
    // The staged copy is intact for the caller to remove.
    expect(keys().filter((key) => key.includes('.staging'))).toHaveLength(3);
  });

  it('creates a folder only once when asked for a new one, as a template set lock needs', async () => {
    const { objects, bucket } = fakeBucket();
    const store = new R2FileStore(bucket, ROOT, 'scaffolds/orgs/a/', fileFixture().storage);
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () => store.put(`${ROOT}/.set.lock`, 'directory', null, true)),
    );
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const refused = attempts.filter((attempt) => attempt.status === 'rejected');
    expect(refused.map((attempt) => attempt.reason instanceof DestinationTaken)).toEqual(Array(4).fill(true));
    expect([...objects.keys()]).toEqual(['scaffolds/orgs/a/.set.lock/']);
  });
  it('puts what a subagent saves in its own folder into its parent session folder', async () => {
    const { objects, bucket } = fakeBucket();
    const [, child] = artifactRoutes(bucket, 'owner-1', 'run-1', 'parent-1');
    await child!.rows.put(`${child!.root}/report.md`, 'file', text('from the subagent'));
    expect(child!.root.endsWith('/run-1')).toBe(true);
    expect([...objects.keys()]).toEqual(['owner-1/sessions/parent-1/report.md']);
    const [, own] = artifactRoutes(bucket, 'owner-1', 'parent-1');
    expect((await own!.rows.children(own!.root)).map((row) => row.path)).toEqual([`${own!.root}/report.md`]);
  });

  it('keeps runner logs outside the artifact keys and prunes the ones older than the limit', async () => {
    const { objects, clock, bucket } = fakeBucket();
    const [route] = runnerLogRoutes(bucket, 'owner-1', 's1');
    expect(route!.root.endsWith('/po-runner-logs/s1')).toBe(true);
    await route!.rows.put(`${route!.root}/old.json`, 'file', text('{}'));
    clock.now = 5000;
    await route!.rows.put(`${route!.root}/new.json`, 'file', text('{}'));
    expect([...objects.keys()]).toEqual(['runner-logs/owner-1/s1/old.json', 'runner-logs/owner-1/s1/new.json']);
    expect(await pruneRunnerLogs(bucket, 'runner-logs/owner-1/s1/', 3000)).toBe(5000);
    expect([...objects.keys()]).toEqual(['runner-logs/owner-1/s1/new.json']);
    expect(await pruneRunnerLogs(bucket, 'runner-logs/owner-1/s1/', 9000)).toBeUndefined();
    expect(objects.size).toBe(0);
  });
});

describe('account rows', () => {
  it('keeps v1 roots and places hosted custom/trash beside metadata', async () => {
    const { objects, bucket } = fakeBucket();
    for (const area of ['personal', 'meta', 'scaffolds'] as const) {
      for (const layout of ['v1', 'v2'] as const) {
        const store = accountStore(bucket, layout, { personKey: 'alice', area, root: ROOT });
        await store.put(ROOT + '/test', 'file', text('owned'));
        expect((await store.children(ROOT)).map((row) => row.path)).toEqual([ROOT + '/test']);
        await expect(store.get(ROOT + '/../bob/test')).rejects.toThrow(/R2/);
      }
    }
    const meta = accountStore(bucket, 'v2', { personKey: 'alice', area: 'meta', root: ROOT }, fileFixture().storage);
    await meta.put(ROOT + '/custom/reports/a', 'file', text('report'));
    expect(objects.has('v2/accounts/alice/spaces/custom/reports/a')).toBe(true);
    await meta.move(ROOT + '/custom/reports', ROOT + '/trash/removed');
    expect([...objects.keys()].sort()).toEqual(
      [
        'space/users/alice/test',
        'space/users/.meta/alice/test',
        'scaffolds/people/alice/test',
        'v2/accounts/alice/spaces/personal/test',
        'v2/accounts/alice/spaces/meta/test',
        'v2/accounts/alice/scaffolds/test',
        'v2/accounts/alice/spaces/trash/removed/a',
      ].sort(),
    );
  });
  it('preserves onlyNew errors across the RPC boundary', async () => {
    const { bucket } = fakeBucket();
    const authority: Pick<AccountAuthority, 'accountPut'> = {
      accountPut: (mount, ...args) => accountWrite(accountStore(bucket, 'v2', mount).put(...args)),
    };
    const rows = resolveAccountRows(authority as AccountAuthority, 'alice', 'personal', ROOT);
    await rows.put(ROOT + '/file', 'file', text('a'), true);
    await expect(rows.put(ROOT + '/file', 'file', text('b'), true)).rejects.toBeInstanceOf(DestinationTaken);
  });
});

it('counts only the hosted shelf and session artifacts without v1 fallback', async () => {
  const { bucket, objects } = fakeBucket();
  objects.set('v2/orgs/org/shared/shelf/one', text('a'));
  objects.set('v2/orgs/org/workspaces/w/sessions/s/artifacts/two', text('bc'));
  objects.set('v2/orgs/org/workspaces/w/sessions/s/runner-logs/log', text('log'));
  objects.set('v2/orgs/org2/shared/shelf/three', text('other'));
  objects.set('owner/shelf/old', text('legacy'));
  expect(await artifactBytes(bucket, 'owner', 'org')).toBe(3);
  expect(await artifactBytes(bucket, 'owner')).toBe(6);
});

it('prunes expired logs across deleted page boundaries and preserves newer logs', async () => {
  const { bucket, clock, objects } = fakeBucket();
  for (const name of ['a', 'b', 'd', 'e', 'f']) await bucket.put('logs/' + name, text(name));
  clock.now = 3000;
  await bucket.put('logs/c', text('keep'));
  expect(await pruneRunnerLogs(bucket, 'logs/', 2000)).toBe(3000);
  expect([...objects.keys()]).toEqual(['logs/c']);
});

it('pins each bounded range to the original R2 version even if the ETag is reused', async () => {
  let version = 'v1';
  let reads = 0;
  const bucket = {
    head: async () => ({ version, size: 8000000, etag: 'same', uploaded: new Date(1) }),
    get: async (_key: string, options: R2GetOptions) => {
      reads++;
      expect(options).toEqual({ range: { offset: 42, length: 3 }, onlyIf: { etagMatches: 'same' } });
      return {
        version,
        size: 8000000,
        range: options.range,
        body: { cancel: async () => undefined },
        arrayBuffer: async () => text('abc').buffer,
      };
    },
  } as unknown as R2Bucket;
  const store = new R2FileStore(bucket, ROOT, 'dir/');
  const { files, database } = fileFixture();
  try {
    const fs = new DoFileSystem(new RoutedFileStore(files, [{ root: ROOT, rows: store }]), ROOT);
    const opened = await fs.openBinaryReader('video', undefined, BACKGROUND_CONTEXT);
    if (!opened.ok) throw opened.error;
    expect(reads).toBe(0);
    expect(await opened.value.read(42, 3, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: text('abc') });
    await opened.value.close(BACKGROUND_CONTEXT);
  } finally {
    database.close();
  }
  const row = (await store.get(ROOT + '/video'))!;
  expect(await store.openRange(row, 42, 3)).toEqual(text('abc'));
  version = 'v2';
  await expect(store.openRange(row, 42, 3)).rejects.toThrow(/version/);
  await expect(store.openRange(row, 0, 1048577)).rejects.toThrow(/range/);
  expect(reads).toBe(3);
});
