import { createHash, webcrypto } from 'node:crypto';

import { BUNDLE_MANIFEST_VERSION, canonicalManifest, type BundleManifest } from '@agimon-ai/po-web-security/browser';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createBundleCache, type BundleCacheStorage } from '../src/services/bundleCache';

vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));

beforeAll(() => {
  vi.stubGlobal('crypto', webcrypto);
});

function base64Url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString('base64url');
}

async function signer() {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = base64Url(await webcrypto.subtle.exportKey('spki', pair.publicKey));
  const sign = async (source: string, revision: number, paths = ['/a.js']) => {
    const bytes = new TextEncoder().encode(source);
    const manifest: BundleManifest = {
      version: BUNDLE_MANIFEST_VERSION,
      revision,
      builtAt: 1_700_000_000_000,
      assets: paths.map((path) => ({
        path,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        byteLength: bytes.byteLength,
        contentType: 'text/javascript',
      })),
    };
    const signature = await webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      new TextEncoder().encode(canonicalManifest(manifest)),
    );
    return { source: bytes, signed: { manifest, signature: base64Url(signature), publicKey } };
  };
  return { publicKey, sign };
}

function memoryStorage(): BundleCacheStorage & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    read: async (path) => files.get(path)?.slice(),
    write: (path, bytes) => void files.set(path, bytes.slice()),
    remove: (path) => void files.delete(path),
    clear: () => files.clear(),
  };
}

describe('bundle cache', () => {
  it('serves a verified cached entry and re-downloads a tampered one', async () => {
    const key = await signer();
    const storage = memoryStorage();
    const cache = createBundleCache({ signerPublicKey: key.publicKey, storage });
    const remote = await key.sign('module.exports = { plugins: [] };', 3);
    const fetchRemote = vi.fn(async () => remote);

    await expect(cache.load('demo', 3, '/a.js', fetchRemote)).resolves.toMatchObject({
      source: 'module.exports = { plugins: [] };',
    });
    await cache.load('demo', 3, '/a.js', fetchRemote);
    expect(fetchRemote).toHaveBeenCalledTimes(1);

    const script = [...storage.files.keys()].find((path) => path.endsWith('.js'));
    expect(script).toMatch(/^demo\/3-a\.js-[0-9a-f]{16}\.js$/u);
    storage.files.set(script ?? '', new TextEncoder().encode('globalThis.pwned = true;'));
    await cache.load('demo', 3, '/a.js', fetchRemote);
    expect(fetchRemote).toHaveBeenCalledTimes(2);

    storage.files.set(script ?? '', new TextEncoder().encode('globalThis.pwned = true;'));
    const tampered = { ...remote, source: new TextEncoder().encode('globalThis.pwned = true;') };
    await expect(cache.load('demo', 3, '/a.js', async () => tampered)).rejects.toThrow('asset refused');
    await expect(cache.load('demo', 3, '/b.js', fetchRemote)).rejects.toThrow('asset refused');
  });

  it('refuses the same revision with different content and a mismatched revision', async () => {
    const key = await signer();
    const cache = createBundleCache({ signerPublicKey: key.publicKey, storage: memoryStorage() });
    await cache.load('demo', 4, '/a.js', async () => key.sign('module.exports = { plugins: [] };', 4));
    const storage = memoryStorage();
    const conflicted = createBundleCache({ signerPublicKey: key.publicKey, storage });
    await conflicted.load('demo', 4, '/a.js', async () => key.sign('module.exports = { plugins: [] };', 4));
    for (const path of storage.files.keys()) if (path.endsWith('.js')) storage.files.delete(path);
    await expect(
      conflicted.load('demo', 4, '/a.js', async () => key.sign('module.exports = { plugins: [1] };', 4)),
    ).rejects.toThrow('changed content without a new revision');
    await expect(cache.load('demo', 5, '/a.js', async () => key.sign('module.exports = {};', 6))).rejects.toThrow(
      'does not match',
    );
  });

  it('clears every entry when the pinned signer changes', async () => {
    const first = await signer();
    const second = await signer();
    const storage = memoryStorage();
    await createBundleCache({ signerPublicKey: first.publicKey, storage }).load('demo', 1, '/a.js', async () =>
      first.sign('module.exports = {};', 1),
    );
    expect([...storage.files.keys()].some((path) => path.startsWith('demo/'))).toBe(true);

    const fetchRemote = vi.fn(async () => second.sign('module.exports = {};', 1));
    await createBundleCache({ signerPublicKey: second.publicKey, storage }).load('demo', 1, '/a.js', fetchRemote);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    await expect(
      createBundleCache({ signerPublicKey: second.publicKey, storage }).load('other', 1, '/a.js', async () =>
        first.sign('module.exports = {};', 1),
      ),
    ).rejects.toThrow('signature refused');
  });
});

describe('native startup generation policy', () => {
  const catalog = (revision: number, path = '/a.js') => ({
    nativeHost: {
      id: 'global',
      revision,
      pluginEntries: [['p', path]],
      plugins: ['p'],
      manifestUrl: '/manifest',
      rawAssetBaseUrl: '/assets',
    },
    workspaces: [],
  });
  let host = 0;
  async function setup() {
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    const key = await signer();
    const storage = memoryStorage();
    const fetchComposition = vi.fn(async (_descriptor?: { id: string }, _path?: string) => key.sign('old', 1));
    const options = {
      hostId: `policy-${++host}`,
      signerPublicKey: key.publicKey,
      storage,
      fetchComposition,
      onError: vi.fn(),
    };
    return { key, storage, options, updater: createNativeBundleUpdates(options) };
  }

  it('saves raw module files, starts from a record with inline bytes, and keeps only files a record names', async () => {
    const { updater, options, key, storage } = await setup();
    const list = async (directory: string) =>
      [...storage.files.keys()]
        .filter((path) => path.startsWith(`${directory}/`))
        .map((path) => path.slice(directory.length + 1));
    const recordOf = () =>
      JSON.parse(
        new TextDecoder().decode([...storage.files].find(([path]) => path.startsWith('native-generation'))![1]),
      );
    Object.assign(storage, { list });
    await updater.check(catalog(1));
    const record = recordOf();
    expect(record.installed.modules[0].bytes).toBeUndefined();
    expect(await list('modules')).toEqual(['global-1-%2fa.js']);

    // An installation saved before raw files still starts after the update.
    const [module] = record.installed.modules;
    const legacy = {
      ...record,
      installed: {
        ...record.installed,
        catalog: { nativeGlobal: record.installed.catalog.nativeHost, workspaces: record.installed.catalog.workspaces },
        modules: [{ ...module, file: undefined, bytes: [...new TextEncoder().encode('old')] }],
      },
    };
    storage.files.clear();
    storage.files.set('native-generation-1.json', new TextEncoder().encode(JSON.stringify(legacy)));
    updater.close();
    vi.resetModules();
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    const restarted = createNativeBundleUpdates(options);
    expect((await restarted.startup())?.nativeHost?.revision).toBe(1);
    const migrated = [...storage.files]
      .filter(([path]) => path.startsWith('native-generation'))
      .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)))
      .sort((a, b) => b.sequence - a.sequence)[0];
    expect(migrated.installed.catalog.nativeHost).toBeDefined();
    expect(migrated.installed.catalog).not.toHaveProperty('nativeGlobal');
    await expect(restarted.cache.load('global', 1, '/a.js', options.fetchComposition)).resolves.toMatchObject({
      source: 'old',
    });

    for (const revision of [2, 3, 4]) {
      options.fetchComposition.mockImplementation(async () => key.sign(`v${revision}`, revision));
      await (await restarted.check(catalog(revision))).update!.installNow();
    }
    // The newest record keeps 3 for rollback; the other record still names 2 until it is replaced.
    expect((await list('modules')).sort()).toEqual(['global-2-%2fa.js', 'global-3-%2fa.js', 'global-4-%2fa.js']);
  });

  it('refuses the old native catalog field on the wire', async () => {
    const { updater } = await setup();
    await expect(updater.check({ nativeGlobal: catalog(1).nativeHost, workspaces: [] })).rejects.toThrow(
      "The 'global' scope was renamed to 'host'. Update this client.",
    );
  });

  it('retains a verified installed generation offline and ignores revision-only publications', async () => {
    const { updater, options, key } = await setup();
    expect((await updater.check(catalog(1))).catalog).toBeDefined();
    options.fetchComposition.mockImplementation(async () => key.sign('old', 2));
    expect(await updater.check(catalog(2))).toEqual({});
    updater.close();
    vi.resetModules();
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    options.fetchComposition.mockRejectedValue(new Error('offline'));
    const restarted = createNativeBundleUpdates(options);
    expect((await restarted.startup())?.nativeHost?.revision).toBe(1);
    await expect(restarted.cache.load('global', 1, '/a.js', options.fetchComposition)).resolves.toMatchObject({
      source: 'old',
    });
    expect(options.fetchComposition).toHaveBeenCalledTimes(2);
  });

  it('refreshes translations without replacing or downloading executable modules', async () => {
    const { updater, options } = await setup();
    const initial = catalog(1);
    await updater.check(initial);
    const localeCatalogs = { vi: { 'test.message': 'Xin chào' } };
    const result = await updater.check({ ...initial, nativeHost: { ...initial.nativeHost, localeCatalogs } });
    expect(result.update).toBeUndefined();
    expect(result.catalog?.nativeHost?.localeCatalogs).toEqual(localeCatalogs);
    expect((await updater.catalog())?.nativeHost?.localeCatalogs).toEqual(localeCatalogs);
    expect(options.fetchComposition).toHaveBeenCalledTimes(1);
  });
  it('does not select a deferred update on reconnect, but promotes it on process start', async () => {
    const { updater, options, key } = await setup();
    await updater.check(catalog(1));
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const result = await updater.check(catalog(2));
    expect((await updater.catalog())?.nativeHost?.revision).toBe(1);
    await result.update!.installOnNextStart();
    updater.close();
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    const reconnect = createNativeBundleUpdates(options);
    expect((await reconnect.startup())?.nativeHost?.revision).toBe(1);
    expect(await reconnect.check(catalog(2))).toEqual({});
    reconnect.close();
    vi.resetModules();
    const { createNativeBundleUpdates: nextProcess } = await import('../src/services/bundleUpdates');
    const restarted = nextProcess(options);
    expect((await restarted.startup())?.nativeHost?.revision).toBe(2);
    await expect(restarted.cache.load('global', 2, '/a.js', options.fetchComposition)).resolves.toMatchObject({
      source: 'new',
    });
  });

  it('admits hub session descriptors without a UI entry against the installed manifest', async () => {
    const { updater, options, key } = await setup();
    const host = { ...catalog(1).nativeHost, uiEntry: '/ui.js' };
    options.fetchComposition.mockImplementation(async () => key.sign('old', 1, ['/a.js', '/ui.js']));
    await updater.check({ nativeHost: host, workspaces: [] });
    const session = {
      id: host.id,
      revision: 1,
      pluginEntries: [['p', '/a.js']] as [string, string][],
      plugins: ['p'],
    };
    await expect(updater.selectSession(session)).resolves.toEqual(session);
    await expect(updater.selectSession({ ...session, uiEntry: '/next-ui.js' })).resolves.toBeUndefined();
    await expect(updater.selectSession({ ...session, pluginEntries: [['p', '/unknown.js']] })).resolves.toBeUndefined();
    expect(options.fetchComposition).toHaveBeenCalledTimes(2);
  });

  it('keeps all installed scopes until consent and rejects a new scope from a pending UI', async () => {
    const { updater, options, key } = await setup();
    const initial = { ...catalog(1), workspaces: [{ id: 'known', nativeComposition: catalog(1).nativeHost }] };
    await updater.check(initial);
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const changed = { ...catalog(2), workspaces: [{ id: 'new', nativeComposition: catalog(2).nativeHost }] };
    const choice = (await updater.check(changed)).update!;
    expect((await updater.catalog())?.workspaces.map((w) => w.id)).toEqual(['known']);
    expect(
      await updater.selectSession({
        id: 'session',
        revision: 2,
        pluginEntries: [],
        plugins: [],
        uiEntry: '/pending-ui.js',
      }),
    ).toBeUndefined();
    await choice.installNow();
    expect((await updater.catalog())?.workspaces.map((w) => w.id)).toEqual(['new']);
  });

  it('rejects corrupt updates and failed persistence without losing installed bytes, and can retry', async () => {
    const { updater, options, key, storage } = await setup();
    await updater.check(catalog(1));
    options.fetchComposition.mockImplementation(async () => ({
      ...(await key.sign('new', 2)),
      source: new TextEncoder().encode('tampered'),
    }));
    await expect(updater.check(catalog(2))).rejects.toThrow('asset refused');
    expect((await updater.catalog())?.nativeHost?.revision).toBe(1);
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const choice = (await updater.check(catalog(2))).update!;
    const write = vi.spyOn(storage, 'write').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(choice.installNow()).rejects.toThrow('disk full');
    expect((await updater.catalog())?.nativeHost?.revision).toBe(1);
    write.mockRestore();
    await choice.installNow();
    expect((await updater.catalog())?.nativeHost?.revision).toBe(2);
  });

  it('isolates signed workspace builds across hosts through a foreign update, retry and offline restart', async () => {
    const [a, b] = await Promise.all([setup(), setup()]);
    // Both hosts publish the same IDs, revisions, plugin and path, but different executable bytes.
    const builds = (revision: number) => ({
      nativeHost: catalog(1).nativeHost,
      workspaces: ['editor', 'viewer'].map((id) => ({
        id,
        nativeComposition: { ...catalog(id === 'editor' ? revision : 1).nativeHost, id },
      })),
    });
    const source = (name: string, id: string, revision: number) =>
      `exports.nativePlugin={id:"p",build:"${name}-${id}-${revision}"}`;
    for (const { options, key } of [a, b]) {
      options.fetchComposition.mockImplementation(async (descriptor) =>
        key.sign(source(options.hostId, descriptor!.id, 1), 1),
      );
    }
    const verifyBuilds = async ({ updater, options }: typeof a, editorRevision: number) => {
      const selected = await updater.catalog();
      expect(selected?.workspaces.map((w) => w.id)).toEqual(['editor', 'viewer']);
      const offline = vi.fn();
      for (const { id, nativeComposition } of selected!.workspaces) {
        const revision = id === 'editor' ? editorRevision : 1;
        expect(nativeComposition).toMatchObject({ id, revision, plugins: ['p'] });
        await expect(updater.cache.load(id, revision, '/a.js', offline)).resolves.toMatchObject({
          source: source(options.hostId, id, revision),
        });
      }
      expect(offline).not.toHaveBeenCalled();
    };
    await Promise.all([a.updater.check(builds(1)), b.updater.check(builds(1))]);
    await Promise.all([verifyBuilds(a, 1), verifyBuilds(b, 1)]);

    const foreign = await b.key.sign(source(b.options.hostId, 'editor', 2), 2);
    a.options.fetchComposition.mockResolvedValueOnce(foreign);
    b.options.fetchComposition.mockResolvedValueOnce(foreign);
    const [, offer] = await Promise.all([
      expect(a.updater.check(builds(2))).rejects.toThrow('signature refused'),
      b.updater.check(builds(2)),
    ]);
    await offer.update!.installNow();
    await verifyBuilds(a, 1);
    await verifyBuilds(b, 2);
    await expect(a.updater.cache.load('editor', 2, '/a.js', vi.fn())).rejects.toThrow('unselected');

    a.options.fetchComposition.mockResolvedValueOnce(await a.key.sign(source(a.options.hostId, 'editor', 2), 2));
    const retry = await a.updater.check(builds(2));
    await retry.update!.installOnNextStart();
    await verifyBuilds(a, 1);
    expect(await a.updater.versions()).toMatchObject({ pending: true });
    expect(await b.updater.versions()).toMatchObject({ pending: false, previous: 'older' });

    a.updater.close();
    b.updater.close();
    vi.resetModules();
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    for (const client of [a, b]) {
      client.options.fetchComposition.mockClear().mockRejectedValue(new Error('offline'));
      const updater = createNativeBundleUpdates(client.options);
      await updater.startup();
      await verifyBuilds({ ...client, updater }, 2);
      expect(client.options.fetchComposition).not.toHaveBeenCalled();
      updater.close();
    }
  });

  it('fences a download after forgetting and isolates a changed signer', async () => {
    const { updater, options, key, storage } = await setup();
    await updater.check(catalog(1));
    let finish!: (remote: Awaited<ReturnType<typeof key.sign>>) => void;
    options.fetchComposition.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const checking = updater.check(catalog(2));
    await vi.waitFor(() => expect(finish).toBeDefined());
    const { purgeNativeBundleUpdates, createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    purgeNativeBundleUpdates(options.hostId);
    await storage.clear();
    finish(await key.sign('new', 2));
    await expect(checking).rejects.toThrow('cancelled');
    expect(storage.files.size).toBe(0);
    const other = await signer();
    expect(await createNativeBundleUpdates({ ...options, signerPublicKey: other.publicKey }).startup()).toBeUndefined();
  });
  it('refreshes new scopes from identical content without offering a bundle update', async () => {
    const { updater } = await setup();
    await updater.check(catalog(1));
    const refreshed = await updater.check({
      ...catalog(1),
      workspaces: [{ id: 'empty' }, { id: 'new', nativeComposition: catalog(1).nativeHost }],
    });
    expect(refreshed.update).toBeUndefined();
    expect(refreshed.catalog?.workspaces.map((workspace) => workspace.id)).toEqual(['empty', 'new']);
  });

  it('removes a late asynchronous disk write after forgetting before admitting a new startup', async () => {
    const { updater, options, key, storage } = await setup();
    await updater.check(catalog(1));
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const choice = (await updater.check(catalog(2))).update!;
    let finish!: () => void;
    const write = storage.write;
    vi.spyOn(storage, 'write').mockImplementationOnce(
      (path, bytes) =>
        new Promise<void>((resolve) => {
          finish = () => {
            void write(path, bytes);
            resolve();
          };
        }),
    );
    const installing = choice.installOnNextStart();
    const refused = expect(installing).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const { purgeNativeBundleUpdates, createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    purgeNativeBundleUpdates(options.hostId);
    await storage.clear();
    const next = createNativeBundleUpdates(options);
    const startup = next.startup();
    finish();
    await refused;
    expect(await startup).toBeUndefined();
    expect(storage.files.size).toBe(0);
  });

  it('serializes repeated choices and rejects a stale offer after a newer runtime check', async () => {
    const { updater, options, key } = await setup();
    await updater.check(catalog(1));
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const oldChoice = (await updater.check(catalog(2))).update!;
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    const other = createNativeBundleUpdates(options);
    options.fetchComposition.mockImplementation(async () => key.sign('latest', 3));
    const latest = (await other.check(catalog(3))).update!;
    await expect(oldChoice.installNow()).rejects.toThrow('newer native update');
    await Promise.all([latest.installNow(), latest.installOnNextStart()]);
    expect((await updater.catalog())?.nativeHost?.revision).toBe(3);
    updater.close();
    other.close();
    vi.resetModules();
    const { createNativeBundleUpdates: restart } = await import('../src/services/bundleUpdates');
    expect((await restart(options).startup())?.nativeHost?.revision).toBe(3);
  });

  it('recovers the prior verified installation if the newest disk record is torn', async () => {
    const { updater, options, key, storage } = await setup();
    await updater.check(catalog(1));
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    await (await updater.check(catalog(2))).update!.installNow();
    storage.files.set('native-generation-0.json', new TextEncoder().encode('{broken'));
    updater.close();
    vi.resetModules();
    const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
    expect((await createNativeBundleUpdates(options).startup())?.nativeHost?.revision).toBe(1);
    expect(options.onError).toHaveBeenCalled();
  });
  it('fetches each immutable module once across repeated catalogs and many workspace scopes', async () => {
    const { updater, options, key } = await setup();
    const manyScopes = (revision: number) => ({
      ...catalog(revision),
      workspaces: Array.from({ length: 100 }, (_, index) => ({
        id: `w${index}`,
        nativeComposition: catalog(revision).nativeHost,
      })),
    });
    await updater.check(manyScopes(1));
    expect(options.fetchComposition).toHaveBeenCalledTimes(1);
    expect(await updater.check(manyScopes(1))).toEqual({});
    expect(options.fetchComposition).toHaveBeenCalledTimes(1);
    options.fetchComposition.mockImplementation(async () => key.sign('new', 2));
    const choice = (await updater.check(manyScopes(2))).update!;
    expect(options.fetchComposition).toHaveBeenCalledTimes(2);
    await choice.installOnNextStart();
    expect(await updater.check(manyScopes(2))).toEqual({});
    expect(options.fetchComposition).toHaveBeenCalledTimes(2);
  });

  describe('version history, held updates and choices', () => {
    const noFetch = async (): Promise<never> => {
      throw new Error('unexpected fetch');
    };
    type Updater = ReturnType<Awaited<typeof import('../src/services/bundleUpdates')>['createNativeBundleUpdates']>;
    /** The bytes the host would run now, not just the catalog revision. */
    const selected = async (updater: Updater) => {
      const host = (await updater.catalog())!.nativeHost!;
      return (await updater.cache.load('global', host.revision, host.pluginEntries[0]![1], noFetch)).source;
    };
    async function versioned() {
      const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
      const key = await signer();
      const storage = memoryStorage();
      const fetchComposition = vi.fn(async (descriptor: { revision: number }, path: string) =>
        key.sign(`v${descriptor.revision}`, descriptor.revision, [path]),
      );
      const options = {
        hostId: `history-${++host}`,
        signerPublicKey: key.publicKey,
        storage,
        fetchComposition,
        onError: vi.fn(),
      };
      const create = () => createNativeBundleUpdates(options);
      /** A cold process start: module state is gone, only storage remains. */
      const start = async () => {
        vi.resetModules();
        return (await import('../src/services/bundleUpdates')).createNativeBundleUpdates(options);
      };
      const updater = create();
      await updater.check(catalog(1));
      /** A host republication of v1's bytes under a new revision. */
      const republishV1 = (revision: number) => {
        fetchComposition.mockImplementationOnce(async (_, path) => key.sign('v1', revision, [path]));
        return catalog(revision);
      };
      return { key, storage, options, updater, create, start, republishV1 };
    }
    /** Holds the next record write until released; module files still land. */
    function pauseRecordWrite(storage: ReturnType<typeof memoryStorage>) {
      const write = storage.write;
      const paused: { release?: () => void } = {};
      const spy = vi.spyOn(storage, 'write').mockImplementation(async (path, bytes) => {
        if (path.startsWith('native-generation')) {
          spy.mockRestore();
          await new Promise<void>((resolve) => {
            paused.release = resolve;
          });
        }
        return write(path, bytes);
      });
      return paused;
    }

    it('a: keeps the replaced version and rolls back and forward across restarts without downloading', async () => {
      const { updater, options, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      expect(await updater.versions()).toEqual({ pending: false, held: false, previous: 'older' });
      await updater.swapPrevious();
      expect(await selected(updater)).toBe('v1');
      updater.close();
      let next = await start();
      expect(await selected(next)).toBe('v1');
      expect(await next.versions()).toEqual({ pending: false, held: false, previous: 'newer' });
      await next.swapPrevious();
      expect(await selected(next)).toBe('v2');
      next.close();
      next = await start();
      expect(await selected(next)).toBe('v2');
      expect(options.fetchComposition).toHaveBeenCalledTimes(2);
    });

    it('b: keeps the old installation when a deferred update is promoted at startup', async () => {
      const { updater, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installOnNextStart();
      expect(await updater.versions()).toEqual({ pending: true, held: false });
      updater.close();
      const next = await start();
      expect(await selected(next)).toBe('v2');
      expect(await next.versions()).toEqual({ pending: false, held: false, previous: 'older' });
      await next.swapPrevious();
      expect(await selected(next)).toBe('v1');
    });

    it('c: does not offer the rolled-back-from version again after a restart, but offers a third', async () => {
      const { updater, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      await updater.swapPrevious();
      updater.close();
      const next = await start();
      expect(await next.check(catalog(2))).toEqual({});
      expect(await next.check(catalog(2), { reoffer: true })).toEqual({});
      expect(await selected(next)).toBe('v1');
      expect((await next.check(catalog(3))).update).toBeDefined();
    });

    it('d: installs a waiting update on request and refuses actions with nothing to act on', async () => {
      const { updater } = await versioned();
      await expect(updater.swapPrevious()).rejects.toThrow('No previous native version');
      await expect(updater.installPending()).rejects.toThrow('No native update is waiting');
      await (await updater.check(catalog(2))).update!.installOnNextStart();
      await updater.installPending();
      expect(await selected(updater)).toBe('v2');
      expect(await updater.versions()).toEqual({ pending: false, held: false, previous: 'older' });
    });

    it('e: keeps a held update through restarts without installing or offering it again', async () => {
      const { updater, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installLater();
      updater.close();
      const next = await start();
      expect(await selected(next)).toBe('v1');
      expect(await next.versions()).toEqual({ pending: true, held: true });
      expect(await next.check(catalog(2))).toEqual({});
      expect(await next.check(catalog(2), { reoffer: true })).toEqual({});
      await next.installPending();
      expect(await selected(next)).toBe('v2');
    });

    it('f: drops a queued update the host stopped offering', async () => {
      for (const withdraw of ['installed', 'republished', 'rolled back'] as const) {
        const { updater, start, republishV1 } = await versioned();
        if (withdraw === 'rolled back') {
          await (await updater.check(catalog(2))).update!.installNow();
          await updater.swapPrevious();
          await (await updater.check(catalog(3))).update!.installOnNextStart();
          expect(await updater.check(catalog(2))).toEqual({});
        } else {
          await (await updater.check(catalog(2))).update!.installOnNextStart();
          expect(await updater.check(withdraw === 'installed' ? catalog(1) : republishV1(5))).toEqual({});
        }
        expect((await updater.versions()).pending).toBe(false);
        updater.close();
        const next = await start();
        expect(await selected(next)).toBe('v1');
        expect((await next.versions()).pending).toBe(false);
      }
    });

    it('g: downloads a revision-only republication once across repeated checks', async () => {
      const { updater, options, republishV1 } = await versioned();
      expect(await updater.check(republishV1(5))).toEqual({});
      expect(await updater.check(catalog(5))).toEqual({});
      expect(options.fetchComposition).toHaveBeenCalledTimes(2);
    });

    it('n1: holding a newer offer replaces the queued update, and a restart keeps it held', async () => {
      const { updater, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installOnNextStart();
      await (await updater.check(catalog(3))).update!.installLater();
      updater.close();
      const next = await start();
      expect(await selected(next)).toBe('v1');
      expect(await next.versions()).toEqual({ pending: true, held: true });
      await next.installPending();
      expect(await selected(next)).toBe('v3');
    });

    it('n2: Install now after Later installs the held offer without downloading', async () => {
      const { updater, options } = await versioned();
      await (await updater.check(catalog(2))).update!.installOnNextStart();
      const choice = (await updater.check(catalog(3))).update!;
      await choice.installLater();
      await choice.installNow();
      expect(await selected(updater)).toBe('v3');
      expect(await updater.versions()).toEqual({ pending: false, held: false, previous: 'older' });
      expect(options.fetchComposition).toHaveBeenCalledTimes(3);
    });

    it('o: does not offer a queued update again on retry', async () => {
      const { updater } = await versioned();
      await (await updater.check(catalog(2))).update!.installOnNextStart();
      expect(await updater.check(catalog(2), { reoffer: true })).toEqual({});
    });

    it('h: refuses an open choice after a rollback', async () => {
      const { updater } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      const choice = (await updater.check(catalog(3))).update!;
      await updater.swapPrevious();
      await expect(choice.installNow()).rejects.toThrow('newer native update');
      expect(await selected(updater)).toBe('v1');
    });

    it('q: refuses an older held choice while a newer Later is still writing', async () => {
      const { updater, storage } = await versioned();
      const older = (await updater.check(catalog(2))).update!;
      await older.installLater();
      const newer = (await updater.check(catalog(3))).update!;
      const paused = pauseRecordWrite(storage);
      const holding = newer.installLater();
      await vi.waitFor(() => expect(paused.release).toBeDefined());
      const refused = expect(older.installNow()).rejects.toThrow('newer native update');
      paused.release!();
      await holding;
      await refused;
      expect(await updater.versions()).toEqual({ pending: true, held: true });
      await updater.installPending();
      expect(await selected(updater)).toBe('v3');
    });

    it('r: refuses an older runtime choice after the runtime with the newer offer closes', async () => {
      const { updater, create } = await versioned();
      const older = (await updater.check(catalog(2))).update!;
      const other = create();
      expect((await other.check(catalog(3))).update).toBeDefined();
      other.close();
      await expect(older.installNow()).rejects.toThrow('newer native update');
      expect(await selected(updater)).toBe('v1');
    });

    it('t: keeps an open choice valid through duplicate checks', async () => {
      const automatic = await versioned();
      const queued = (await automatic.updater.check(catalog(2))).update!;
      expect(await automatic.updater.check(catalog(2))).toEqual({});
      await queued.installOnNextStart();
      expect((await automatic.updater.versions()).pending).toBe(true);

      const manual = await versioned();
      const held = (await manual.updater.check(catalog(2))).update!;
      await held.installLater();
      expect(await manual.updater.check(catalog(2))).toEqual({});
      await held.installNow();
      expect(await selected(manual.updater)).toBe('v2');
    });

    it('u: refuses an offered choice once the host returns to the installed content', async () => {
      const { updater, start, republishV1 } = await versioned();
      const choice = (await updater.check(catalog(2))).update!;
      expect(await updater.check(republishV1(5))).toEqual({});
      await expect(choice.installNow()).rejects.toThrow('newer native update');
      updater.close();
      expect(await selected(await start())).toBe('v1');
    });

    it('i: leaves no record behind when a host is forgotten during a write that carries history', async () => {
      const { updater, options, storage } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      const choice = (await updater.check(catalog(3))).update!;
      const paused = pauseRecordWrite(storage);
      const refused = expect(choice.installNow()).rejects.toThrow('cancelled');
      await vi.waitFor(() => expect(paused.release).toBeDefined());
      const { purgeNativeBundleUpdates } = await import('../src/services/bundleUpdates');
      purgeNativeBundleUpdates(options.hostId);
      await storage.clear();
      paused.release!();
      await refused;
      expect(storage.files.size).toBe(0);
    });

    it('j: starts with the installed version when the kept version is damaged', async () => {
      const { updater, options, storage, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      storage.files.set('modules/global-1-%2fa.js', new TextEncoder().encode('tampered'));
      updater.close();
      const next = await start();
      expect(await selected(next)).toBe('v2');
      expect(await next.versions()).toEqual({ pending: false, held: false });
      expect(options.onError).toHaveBeenCalled();
    });

    it('k: ignores the history of another signer for the same host', async () => {
      const { updater, create, options } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      const other = await signer();
      const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
      const foreign = createNativeBundleUpdates({ ...options, signerPublicKey: other.publicKey });
      expect(await foreign.startup()).toBeUndefined();
      expect(await foreign.versions()).toEqual({ pending: false, held: false });
      expect(await create().versions()).toEqual({ pending: false, held: false, previous: 'older' });
    });

    it('l: refuses modules of the kept version until it is swapped in', async () => {
      const { updater } = await versioned();
      await (await updater.check(catalog(2, '/b.js'))).update!.installNow();
      const session = {
        id: 'session',
        revision: 0,
        pluginEntries: [['p', '/a.js']] as [string, string][],
        plugins: ['p'],
      };
      await expect(updater.cache.load('global', 1, '/a.js', noFetch)).rejects.toThrow('unselected');
      await expect(updater.selectSession(session)).resolves.toBeUndefined();
      await updater.swapPrevious();
      await expect(updater.cache.load('global', 1, '/a.js', noFetch)).resolves.toMatchObject({ source: 'v1' });
      await expect(updater.selectSession(session)).resolves.toBeDefined();
    });

    it('m: starts from a record saved without history fields', async () => {
      const { updater, storage, start } = await versioned();
      const [path, bytes] = [...storage.files].find(([name]) => name.startsWith('native-generation'))!;
      const saved = JSON.parse(new TextDecoder().decode(bytes));
      const { sequence, signer: signedBy, installed } = saved;
      storage.files.set(path, new TextEncoder().encode(JSON.stringify({ sequence, signer: signedBy, installed })));
      updater.close();
      const next = await start();
      expect(await selected(next)).toBe('v1');
      expect(await next.versions()).toEqual({ pending: false, held: false });
      await (await next.check(catalog(2))).update!.installNow();
      expect((await next.versions()).previous).toBe('older');
    });

    it('p: commits a swap even when cleanup fails afterwards', async () => {
      const { updater, options, storage, start } = await versioned();
      await (await updater.check(catalog(2))).update!.installNow();
      const failure = new Error('list failed');
      Object.assign(storage, {
        list: async () => {
          throw failure;
        },
      });
      await updater.swapPrevious();
      expect(options.onError).toHaveBeenCalledWith(failure);
      expect(await selected(updater)).toBe('v1');
      updater.close();
      expect(await selected(await start())).toBe('v1');
    });

    it('s: deletes nothing when the other record cannot be read, so a torn newest record still recovers', async () => {
      const { updater, options, storage, start } = await versioned();
      Object.assign(storage, {
        list: async (directory: string) =>
          [...storage.files.keys()]
            .filter((path) => path.startsWith(`${directory}/`))
            .map((path) => path.slice(directory.length + 1)),
      });
      await (await updater.check(catalog(2))).update!.installNow();
      const read = storage.read;
      const failure = new Error('read failed');
      const spy = vi.spyOn(storage, 'read').mockImplementation(async (path) => {
        if (path === 'native-generation-0.json') throw failure;
        return read(path);
      });
      await (await updater.check(catalog(3))).update!.installNow();
      spy.mockRestore();
      expect(options.onError).toHaveBeenCalledWith(failure);
      expect([...storage.files.keys()].filter((path) => path.startsWith('modules/')).sort()).toEqual([
        'modules/global-1-%2fa.js',
        'modules/global-2-%2fa.js',
        'modules/global-3-%2fa.js',
      ]);
      storage.files.set('native-generation-1.json', new TextEncoder().encode('{broken'));
      updater.close();
      expect(await selected(await start())).toBe('v2');
    });

    it('treats a descriptor-free catalog as unavailable instead of installing it, and recovers legacy empty records', async () => {
      const { key, storage, start } = await versioned();
      // Start fresh with no installed generation.
      storage.files.clear();
      const fresh = await start();
      expect(await fresh.startup()).toBeUndefined();
      // Empty catalog returns unavailable and does NOT persist an installed generation.
      const empty = await fresh.check({ workspaces: [] });
      expect(empty).toEqual({ unavailable: true });
      expect(await fresh.catalog()).toBeUndefined();
      expect(storage.files.size).toBe(0);

      // First real signed bundle auto-installs without requiring update approval.
      const firstReal = await fresh.check(catalog(1));
      expect(firstReal.catalog?.nativeHost?.revision).toBe(1);
      expect(firstReal.update).toBeUndefined();

      // A later empty catalog does NOT overwrite or withdraw the installed generation.
      expect(await fresh.check({ workspaces: [] })).toEqual({ unavailable: true });
      expect(await selected(fresh)).toBe('v1');
      fresh.close();

      // Cold start with a legacy persisted empty generation ignores it and auto-installs the real bundle.
      storage.files.clear();
      storage.files.set(
        'native-generation-1.json',
        new TextEncoder().encode(
          JSON.stringify({
            sequence: 1,
            signer: key.publicKey,
            installed: { catalog: { workspaces: [] }, modules: [] },
          }),
        ),
      );
      const recovered = await start();
      expect(await recovered.startup()).toBeUndefined();
      const installedAfterRecover = await recovered.check(catalog(1));
      expect(installedAfterRecover.catalog?.nativeHost?.revision).toBe(1);
      expect(installedAfterRecover.update).toBeUndefined();
      recovered.close();
    });
    it('enforces fail-closed wire admission, publication identity, and strict cache.load', async () => {
      const { key, options, updater } = await setup();
      const { descriptorOf } = await import('../src/services/bundleUpdates');

      // Missing/malformed plugins or pluginEntries are rejected before fetch.
      expect(descriptorOf({ id: 'h', revision: 1, pluginEntries: [['p', '/a.js']] })).toBeUndefined();
      expect(descriptorOf({ id: 'h', revision: 1, pluginEntries: [['p', 123]], plugins: ['p'] })).toBeUndefined();
      expect(descriptorOf({ id: 'h', revision: 1, pluginEntries: [['p', '/a.js']], plugins: [123] })).toBeUndefined();
      await expect(
        updater.check({
          nativeHost: {
            id: 'global',
            revision: 1,
            pluginEntries: [['p', '/a.js']],
            manifestUrl: '/manifest',
            rawAssetBaseUrl: '/assets',
          },
          workspaces: [],
        }),
      ).rejects.toThrow('Invalid native composition.');
      expect(options.fetchComposition).not.toHaveBeenCalled();

      // Valid empty allowlist plugins: [] is accepted and admits zero plugins.
      expect(descriptorOf({ id: 'h', revision: 1, pluginEntries: [['p', '/a.js']], plugins: [] })).toMatchObject({
        plugins: [],
      });

      // Install two publications with overlapping '/shared.js' path but DIFFERENT digests.
      const pubA = await key.sign('source-a', 1, ['/shared.js', '/only-a.js']);
      const pubB = await key.sign('source-b', 1, ['/shared.js', '/only-b.js', '/extra-b.js']);
      options.fetchComposition.mockImplementation(async (descriptor) => (descriptor?.id === 'pub-a' ? pubA : pubB));
      await updater.check({
        nativeHost: {
          id: 'pub-a',
          revision: 1,
          pluginEntries: [['a', '/shared.js']],
          plugins: ['a'],
          manifestUrl: '/m-a',
          rawAssetBaseUrl: '/a-a',
        },
        workspaces: [
          {
            id: 'w1',
            nativeComposition: {
              id: 'pub-b',
              revision: 1,
              pluginEntries: [['b', '/shared.js']],
              plugins: ['b'],
              manifestUrl: '/m-b',
              rawAssetBaseUrl: '/a-b',
            },
          },
        ],
      });

      // Exact (id, revision) match wins over larger coverage from pub-b.
      const exactOutcome = await updater.selectSessionOutcome({
        id: 'pub-a',
        revision: 1,
        pluginEntries: [
          ['a', '/shared.js'],
          ['b', '/extra-b.js'],
        ],
        plugins: ['a', 'b'],
      });
      expect(exactOutcome).toEqual({
        status: 'admitted',
        descriptor: {
          id: 'pub-a',
          revision: 1,
          pluginEntries: [['a', '/shared.js']],
          plugins: ['a'],
        },
        uncoveredPlugins: ['b'],
      });

      // Unknown publication referencing conflicting '/shared.js' fails closed as uncovered.
      const ambiguousOutcome = await updater.selectSessionOutcome({
        id: 'unknown-pub',
        revision: 99,
        pluginEntries: [['a', '/shared.js']],
        plugins: ['a'],
      });
      expect(ambiguousOutcome).toEqual({ status: 'uncovered', uncoveredPlugins: ['a'] });

      // Strict cross-ID cache.load refuses mismatched id even when revision and path match another manifest.
      await expect(updater.cache.load('pub-a', 1, '/only-b.js', async () => pubB)).rejects.toThrow('unselected');
      updater.close();
    });

    it('fences record writes on abort, converges partial cold starts via C1, reconciles fast-path routes, and enforces update boundaries', async () => {
      const { createNativeBundleUpdates } = await import('../src/services/bundleUpdates');
      const key = await signer();
      const storage = memoryStorage();
      const hostId = `step2c-${++host}`;

      // 1. Cold-start partial recovery across passes via C1 without offering { update }.
      const signed = await key.sign('code', 1, ['/a.js', '/b.js']);
      let failB = true;
      const fetchedPaths: string[] = [];
      const updater = createNativeBundleUpdates({
        hostId,
        signerPublicKey: key.publicKey,
        storage,
        fetchManifest: async () => signed.signed,
        fetchAsset: async (_d, path) => {
          fetchedPaths.push(path);
          if (path === '/b.js' && failB) throw new Error('timed out');
          return signed.source;
        },
        fetchComposition: async () => signed,
        onError: vi.fn(),
      });
      const twoPluginCatalog = {
        nativeHost: {
          id: 'pub-1',
          revision: 1,
          pluginEntries: [
            ['a', '/a.js'],
            ['b', '/b.js'],
          ] as [string, string][],
          plugins: ['a', 'b'],
          manifestUrl: '/m/1',
          rawAssetBaseUrl: '/a/1',
        },
        workspaces: [],
      };
      const pass1 = await updater.check(twoPluginCatalog);
      expect(pass1.catalog?.nativeHost?.plugins).toEqual(['a']);
      expect(pass1.madeProgress).toBe(true);
      expect(await updater.incomplete()).toBe(true);

      // Zero-progress retry performs no extra disk write and returns madeProgress: false.
      const writeSpy = vi.spyOn(storage, 'write');
      const passZero = await updater.check(twoPluginCatalog);
      expect(passZero.madeProgress).toBe(false);
      expect(passZero.update).toBeUndefined();
      expect(writeSpy).not.toHaveBeenCalled();

      // Completing /b.js satisfies C1 in place, clears incomplete, and never re-fetches /a.js.
      failB = false;
      const pass2 = await updater.check(twoPluginCatalog);
      expect(pass2.catalog?.nativeHost?.plugins).toEqual(['a', 'b']);
      expect(pass2.madeProgress).toBe(true);
      expect(pass2.update).toBeUndefined();
      expect(await updater.incomplete()).toBe(false);
      expect(fetchedPaths.filter((p) => p === '/a.js')).toHaveLength(1);

      // 2. Fast-path route reconciliation: A -> equivalent B -> A restores A route & bumps routeGeneration().
      const signedB = await key.sign('code', 2, ['/a.js', '/b.js']);
      const genBefore = updater.routeGeneration();
      const catB = {
        nativeHost: {
          ...twoPluginCatalog.nativeHost,
          revision: 2,
          manifestUrl: '/m/2',
          rawAssetBaseUrl: '/a/2',
        },
        workspaces: [],
      };
      const eqUpdater = createNativeBundleUpdates({
        hostId,
        signerPublicKey: key.publicKey,
        storage,
        fetchComposition: async () => signedB,
        onError: vi.fn(),
      });
      const resB = await eqUpdater.check(catB);
      expect(resB).toEqual({});
      expect(eqUpdater.publicationRoute('pub-1', 1)?.rawAssetBaseUrl).toBe('/a/2');
      expect(eqUpdater.routeGeneration()).toBeGreaterThan(genBefore);

      // Returning to A hits fast path, resets route back to /a/1, and bumps routeGeneration().
      const genAtB = eqUpdater.routeGeneration();
      const resA = await eqUpdater.check(twoPluginCatalog);
      expect(resA).toEqual({});
      expect(eqUpdater.publicationRoute('pub-1', 1)?.rawAssetBaseUrl).toBe('/a/1');
      expect(eqUpdater.routeGeneration()).toBeGreaterThan(genAtB);

      // 3. Session-only manifest asset change returns { update }.
      const signedWithExtra = await key.sign('code', 3, ['/a.js', '/b.js', '/session-only.js']);
      const extraUpdater = createNativeBundleUpdates({
        hostId,
        signerPublicKey: key.publicKey,
        storage,
        fetchComposition: async () => signedWithExtra,
        onError: vi.fn(),
      });
      const resExtra = await extraUpdater.check({
        nativeHost: { ...twoPluginCatalog.nativeHost, revision: 3, manifestUrl: '/m/3', rawAssetBaseUrl: '/a/3' },
        workspaces: [],
      });
      expect(resExtra.update).toBeDefined();

      // 4. Fenced disk commit: abort while record write is in flight removes cancelled record.
      const fencedStorage = memoryStorage();
      let releaseWrite!: () => void;
      const origWrite = fencedStorage.write.bind(fencedStorage);
      fencedStorage.write = async (p, bytes) => {
        await origWrite(p, bytes);
        if (p.startsWith('native-generation-')) {
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
        }
      };
      const fencedHost = `fenced-${++host}`;
      const fencedUpdater = createNativeBundleUpdates({
        hostId: fencedHost,
        signerPublicKey: key.publicKey,
        storage: fencedStorage,
        fetchManifest: async () => signed.signed,
        fetchAsset: async () => signed.source,
        fetchComposition: async () => signed,
        onError: vi.fn(),
      });
      const controller = new AbortController();
      const pendingWrite = fencedUpdater.check(twoPluginCatalog, { signal: controller.signal });
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf('function'));
      controller.abort(new Error('aborted-during-write'));
      releaseWrite();
      await expect(pendingWrite).rejects.toThrow('aborted-during-write');
      // Cancelled record was removed from storage.
      expect([...fencedStorage.files.keys()].filter((k) => k.startsWith('native-generation-'))).toEqual([]);

      updater.close();
      eqUpdater.close();
      extraUpdater.close();
      fencedUpdater.close();
    });
  });
});
