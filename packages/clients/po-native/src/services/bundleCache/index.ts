import { verifyBundleAsset, verifySignedBundleManifest, type BundleManifest } from '@agimon-ai/po-web-security/browser';
import { Directory, File, Paths } from 'expo-file-system';

import { bundleStore } from '../../../modules/po-bundle-store';

/** At most this many plugin modules stay cached; the least recently used is dropped first. */
export const BUNDLE_CACHE_MAX_ENTRIES = 64;
const INDEX_PATH = 'index.json';

/** Byte storage rooted at one cache directory. Paths are relative and slash separated. */
export interface BundleCacheStorage {
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, bytes: Uint8Array): void | Promise<void>;
  remove(path: string): void | Promise<void>;
  clear(): void | Promise<void>;
  /** File names directly inside `directory`; absent where the storage cannot list. */
  list?(directory: string): Promise<string[]>;
}

/** A downloaded plugin module: its bytes and the signed manifest that covers them. */
export interface RemoteComposition {
  source: Uint8Array;
  signed: unknown;
}

export interface LoadedBundle {
  source: string;
  manifest: BundleManifest;
}

interface CacheEntry {
  id: string;
  revision: number;
  /** The module's manifest path, such as `/<hash>.js`. */
  path: string;
  digest: string;
}

interface CacheIndex {
  signer: string | null;
  /** Least recently used first. */
  entries: CacheEntry[];
}

/** The durable native store when the build has it, else the Expo cache folder. */
export function bundleCacheStorage(
  hostId?: string,
  legacy: BundleCacheStorage = expoBundleCacheStorage(hostId),
): BundleCacheStorage {
  const store = bundleStore(hostId === undefined ? 'default' : segment(hostId, 'host id'));
  if (store === undefined) return legacy;
  return store;
}

/** Expo File API, isolated by host so one signer's cache invalidation cannot clear another. */
export function expoBundleCacheStorage(hostId?: string): BundleCacheStorage {
  if (hostId !== undefined) segment(hostId, 'host id');
  const root = () =>
    hostId === undefined
      ? new Directory(Paths.cache, 'po', 'compositions')
      : new Directory(Paths.cache, 'po', 'hosts', hostId, 'compositions');
  const file = (path: string) => new File(root(), ...path.split('/'));
  return {
    async read(path) {
      const target = file(path);
      return target.exists ? await target.bytes() : undefined;
    },
    write(path, bytes) {
      const target = file(path);
      const parent = target.parentDirectory;
      if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
      target.writeSync(bytes);
    },
    remove(path) {
      const target = file(path);
      if (target.exists) target.delete();
    },
    clear() {
      const directory = root();
      if (directory.exists) directory.delete();
    },
    async list(directory) {
      const target = new Directory(root(), ...directory.split('/'));
      return target.exists ? target.list().map((entry) => entry.name) : [];
    },
  };
}

function segment(value: string, label: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid composition ${label}.`);
  }
  return value;
}

function entryBase(entry: CacheEntry): string {
  return `${segment(entry.id, 'id')}/${String(entry.revision)}-${segment(entry.path.slice(1), 'path')}-${entry.digest.slice(0, 16)}`;
}

const sameModule = (left: CacheEntry, right: CacheEntry): boolean => left.id === right.id && left.path === right.path;

function parseIndex(bytes: Uint8Array | undefined): CacheIndex {
  if (!bytes) return { signer: null, entries: [] };
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof value !== 'object' || value === null) throw new Error('index');
    const record = value as Record<string, unknown>;
    const entries = Array.isArray(record.entries)
      ? record.entries.filter(
          (entry: unknown): entry is CacheEntry =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as CacheEntry).id === 'string' &&
            typeof (entry as CacheEntry).path === 'string' &&
            Number.isSafeInteger((entry as CacheEntry).revision) &&
            typeof (entry as CacheEntry).digest === 'string' &&
            /^[0-9a-f]{64}$/u.test((entry as CacheEntry).digest),
        )
      : [];
    return { signer: typeof record.signer === 'string' ? record.signer : null, entries };
  } catch {
    // An unreadable index only loses recency; every load is verified independently.
    return { signer: null, entries: [] };
  }
}

/**
 * Verified plugin module cache (S12). Every load, cached or remote, checks the signed manifest
 * against the pinned signer with the native profile, the exact revision and the module's hash
 * before any code is returned. A known revision with a different hash is refused.
 */
export function createBundleCache(options: {
  signerPublicKey: string;
  hostId?: string;
  storage?: BundleCacheStorage;
  maxEntries?: number;
}) {
  const storage = options.storage ?? expoBundleCacheStorage(options.hostId);
  const maxEntries = options.maxEntries ?? BUNDLE_CACHE_MAX_ENTRIES;
  let queue: Promise<unknown> = Promise.resolve();

  const saveIndex = (index: CacheIndex) => storage.write(INDEX_PATH, new TextEncoder().encode(JSON.stringify(index)));

  const loadIndex = async (): Promise<CacheIndex> => {
    const index = parseIndex(await storage.read(INDEX_PATH));
    if (index.signer === options.signerPublicKey) return index;
    // A signer change invalidates everything signed by the previous key.
    await storage.clear();
    const fresh: CacheIndex = { signer: options.signerPublicKey, entries: [] };
    await saveIndex(fresh);
    return fresh;
  };

  const evict = async (entry: CacheEntry) => {
    const base = entryBase(entry);
    await storage.remove(`${base}.js`);
    await storage.remove(`${base}.manifest.json`);
  };

  const verify = async (
    id: string,
    revision: number,
    entryPath: string,
    source: Uint8Array,
    signed: unknown,
  ): Promise<{ manifest: BundleManifest; digest: string }> => {
    const verified = await verifySignedBundleManifest(signed, options.signerPublicKey, 0, 'native');
    if (!verified.ok) throw new Error(`Composition ${id} signature refused (${verified.failure.code}).`);
    if (verified.manifest.revision !== revision) {
      throw new Error(
        `Composition ${id} revision ${String(verified.manifest.revision)} does not match ${String(revision)}.`,
      );
    }
    const bytes = source.slice();
    const asset = await verifyBundleAsset(verified.manifest, entryPath, bytes.buffer as ArrayBuffer);
    if (!asset.ok) throw new Error(`Composition ${id} asset refused (${asset.failure.code}).`);
    const listed = verified.manifest.assets.find((item) => item.path === entryPath);
    if (!listed) throw new Error(`Composition ${id} does not list ${entryPath}.`);
    return { manifest: verified.manifest, digest: listed.sha256 };
  };

  const loadNow = async (
    id: string,
    revision: number,
    entryPath: string,
    fetchRemote: () => Promise<RemoteComposition>,
  ): Promise<LoadedBundle> => {
    segment(id, 'id');
    segment(entryPath.slice(1), 'path');
    if (!entryPath.startsWith('/')) throw new Error('Invalid composition path.');
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid composition revision.');
    const index = await loadIndex();
    const known = index.entries.find(
      (entry) => entry.id === id && entry.path === entryPath && entry.revision === revision,
    );
    const touch = async (entry: CacheEntry) => {
      index.entries = [...index.entries.filter((item) => item !== entry && !sameModule(item, entry)), entry];
      while (index.entries.length > maxEntries) {
        const oldest = index.entries.shift();
        if (oldest) await evict(oldest);
      }
      await saveIndex(index);
    };

    if (known) {
      const base = entryBase(known);
      const source = await storage.read(`${base}.js`);
      const manifestBytes = await storage.read(`${base}.manifest.json`);
      if (source && manifestBytes) {
        try {
          const signed: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
          const verified = await verify(id, revision, entryPath, source, signed);
          if (verified.digest !== known.digest) throw new Error('Cached digest mismatch.');
          await touch(known);
          return { source: new TextDecoder().decode(source), manifest: verified.manifest };
        } catch {
          // Tampered or corrupt cache entries are never run; fall through to a verified download.
        }
      }
      await evict(known);
    }

    const remote = await fetchRemote();
    const verified = await verify(id, revision, entryPath, remote.source, remote.signed);
    if (known && known.digest !== verified.digest) {
      index.entries = index.entries.filter((entry) => entry !== known);
      await saveIndex(index);
      throw new Error(`Composition ${id} revision ${String(revision)} changed content without a new revision.`);
    }
    const entry: CacheEntry = { id, revision, path: entryPath, digest: verified.digest };
    const previous = index.entries.filter((item) => sameModule(item, entry));
    for (const item of previous) await evict(item);
    const base = entryBase(entry);
    await storage.write(`${base}.js`, remote.source);
    await storage.write(`${base}.manifest.json`, new TextEncoder().encode(JSON.stringify(remote.signed)));
    await touch(entry);
    return { source: new TextDecoder().decode(remote.source), manifest: verified.manifest };
  };

  return {
    /** Serialized so concurrent loads cannot interleave index updates. */
    load(
      id: string,
      revision: number,
      entryPath: string,
      fetchRemote: () => Promise<RemoteComposition>,
    ): Promise<LoadedBundle> {
      const next = queue.then(() => loadNow(id, revision, entryPath, fetchRemote));
      queue = next.catch(() => undefined);
      return next;
    },
    async clear(): Promise<void> {
      await storage.clear();
    },
  };
}

export type BundleCache = ReturnType<typeof createBundleCache>;
