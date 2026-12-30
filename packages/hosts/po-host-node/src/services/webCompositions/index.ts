import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import {
  HOST_CHANNEL_KEY_TAG,
  mountAssetPaths,
  mountStylePaths,
  type GlobalMobileBuild,
  type GlobalWebBuild,
  type GlobalWebBuildPlugin,
  type PublishedMobileComposition,
  type PublishedWebComposition,
  type WebCompositionMount,
} from '@agimon-ai/po-contract/webCompositions';
import type { BundleAsset } from '@agimon-ai/po-web-security';
import { Effect, type Scope } from 'effect';

import { createPluginBundlePublication, type PublicationOwner, type PublishedBundle } from '../bundlePublication';
import { nodeEnvironment } from '../nodePlatform/sync';

export { reapAbandonedPublications } from '../bundlePublication';
export { mountAssetPaths, mountStylePaths, type GlobalMobileBuild, type GlobalWebBuild, type GlobalWebBuildPlugin };

function slotPlugins(build: GlobalWebBuild, slots: readonly string[]): GlobalWebBuildPlugin[] {
  return slots.flatMap((slot) => build.plugins.filter((plugin) => plugin.slot === slot));
}

const absolute = (file: string): string => (file.startsWith('/') ? file : `/${file}`);

/**
 * The file a signed manifest path names below `root`. Manifest segments are percent-encoded
 * (`@` and `+` in pnpm paths); the decoded file must still resolve inside `root`.
 */
function assetFile(root: string, assetPath: string): string | undefined {
  try {
    const base = path.resolve(root);
    const file = path.resolve(base, ...assetPath.slice(1).split('/').map(decodeURIComponent));
    return file.startsWith(`${base}${path.sep}`) && !file.includes('\0') ? file : undefined;
  } catch {
    return undefined; // A malformed escape names no file.
  }
}

const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

/**
 * Each slot's fingerprint: the signed sha256 of its entry and every file it ships, so an edit
 * to any chunk one slot loads changes that slot alone. A file absent from the signed manifest
 * contributes its path only.
 */
function slotFingerprints(
  build: GlobalWebBuild,
  slots: readonly string[],
  signed: ReadonlyMap<string, string>,
): Record<string, string> {
  const fingerprints: Record<string, string> = {};
  for (const plugin of slotPlugins(build, slots)) {
    const files = [...new Set([plugin.entry, ...plugin.files, ...plugin.css].map(absolute))].sort();
    fingerprints[plugin.slot] = sha256(
      JSON.stringify(['po/web-slot/v1', plugin.slot, files.map((file) => [file, signed.get(file) ?? null])]),
    );
  }
  return fingerprints;
}

/**
 * Everything one mount's composition is built from. A build key names identical bytes and a revision names their
 * signature, so equal fingerprints give equal compositions. Slot order decides plugin and stylesheet order; channel
 * types are a set and locale catalogs are maps, so their order is ignored. A native plugin is its id and module path,
 * because one build can hold several copies of a plugin id.
 */
function mountFingerprint(
  build: { readonly key: string },
  revision: number,
  slots: readonly (string | readonly [pluginId: string, entry: string | null])[],
  channels: readonly string[],
  localeCatalogs: PublishedWebComposition['localeCatalogs'],
): string {
  const sorted = <T>(record: Readonly<Record<string, T>>): [string, T][] =>
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]);
  const locales =
    localeCatalogs === undefined ? null : sorted(localeCatalogs).map(([locale, catalog]) => [locale, sorted(catalog)]);
  return sha256(JSON.stringify(['po/mount/v1', build.key, revision, slots, [...channels].sort(), locales]));
}

/** What a publish left on its mount, and whether that differs from what the mount served before. */
interface MountPublication<T> {
  readonly composition: T;
  readonly changed: boolean;
}

interface PublishedMount<T> {
  readonly fingerprint: string;
  readonly composition: T;
}

const MAX_ASSET_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_CACHE_ENTRY_BYTES = 2 * 1024 * 1024;

interface BundleIndex {
  readonly manifestJson: string;
  readonly assetsByPath: Map<string, BundleAsset>;
}

/**
 * Signs the global build once and hands each mount a composition naming its own plugins.
 *
 * Every mount of one build shares a publication id, so the bytes are counted per mount and
 * released only when the last mount leaves or moves to another build.
 */
export function createWebCompositions(
  stateDirectory: string,
  onNotice: (message: string) => void,
  owner?: PublicationOwner,
  workerUrl?: URL,
  minimumLogLevel?: PoLogLevel,
) {
  const publication = createPluginBundlePublication(stateDirectory, onNotice, owner, workerUrl, minimumLogLevel);
  const bundleIndexes = new WeakMap<PublishedBundle, BundleIndex>();
  const indexOf = (bundle: PublishedBundle): BundleIndex => {
    let cached = bundleIndexes.get(bundle);
    if (cached === undefined) {
      const assetsByPath = new Map<string, BundleAsset>();
      for (const asset of bundle.signed.manifest.assets) assetsByPath.set(asset.path, asset);
      cached = { manifestJson: JSON.stringify(bundle.signed), assetsByPath };
      bundleIndexes.set(bundle, cached);
    }
    return cached;
  };
  let shell: PublishedBundle | undefined;
  let shellId: string | undefined;
  const mounts = new Map<string, PublishedMount<PublishedWebComposition>>();
  const nativeMounts = new Map<string, PublishedMount<PublishedMobileComposition>>();
  const references = new Map<string, number>();
  const keyOf = (mount: WebCompositionMount): string =>
    mount.scope === 'host'
      ? 'host'
      : mount.scope === 'workspace'
        ? `workspace:${mount.workspaceId}`
        : `session:${mount.sessionId}`;
  const release = (id: string): void => {
    const count = (references.get(id) ?? 0) - 1;
    if (count > 0) {
      references.set(id, count);
      return;
    }
    references.delete(id);
    publication.release(id);
  };
  let generation = 0;
  let closed = false;
  let preparation = Promise.resolve();
  const assetCacheEnabled = nodeEnvironment().PO_DISABLE_PRESEAL_CACHE !== '1';
  const assetByteCache = new Map<string, Buffer>();
  let assetCacheBytes = 0;
  const readAssetBytes = async (bundle: PublishedBundle, asset: BundleAsset, file: string): Promise<Buffer> => {
    if (!assetCacheEnabled || asset.byteLength > MAX_ASSET_CACHE_ENTRY_BYTES) {
      return fs.readFile(file);
    }
    const cacheKey = `${String(bundle.signed.manifest.revision)}:${asset.path}:${asset.sha256}`;
    const hit = assetByteCache.get(cacheKey);
    if (hit !== undefined) {
      // Refresh LRU position.
      assetByteCache.delete(cacheKey);
      assetByteCache.set(cacheKey, hit);
      return hit;
    }
    const bytes = await fs.readFile(file);
    if (bytes.byteLength <= MAX_ASSET_CACHE_ENTRY_BYTES) {
      while (assetCacheBytes + bytes.byteLength > MAX_ASSET_CACHE_BYTES && assetByteCache.size > 0) {
        const oldestKey = assetByteCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = assetByteCache.get(oldestKey);
        assetByteCache.delete(oldestKey);
        if (oldest !== undefined) assetCacheBytes -= oldest.byteLength;
      }
      assetByteCache.set(cacheKey, bytes);
      assetCacheBytes += bytes.byteLength;
    }
    return bytes;
  };
  return {
    /** Prepares every immutable build part before advancing the visible shell. Mount publication is cache-only. */
    prepare(
      build: GlobalWebBuild | undefined,
      native?: GlobalMobileBuild,
      isCurrent: () => boolean = () => true,
    ): Promise<boolean> {
      const requested = ++generation;
      const parts = [
        ...(build === undefined
          ? []
          : [
              {
                id: sha256(`shell:${build.key}`),
                directory: build.webDirectory,
                profile: 'web' as const,
                slot: 'shell',
              },
              {
                id: sha256(`plugins:${build.key}`),
                directory: build.pluginsDirectory,
                profile: 'web' as const,
                slot: 'plugins',
              },
            ]),
        ...(native === undefined
          ? []
          : [
              {
                id: sha256(`native:${native.key}`),
                directory: native.pluginsDirectory,
                profile: 'native' as const,
                slot: 'native',
              },
            ]),
      ];
      const job = preparation.then(async () => {
        if (closed || requested !== generation || !isCurrent()) return false;
        const ready = await Promise.all(
          parts.map((part) => publication.prepare(part.id, part.directory, part.profile, part.slot)),
        );
        if (closed || requested !== generation || !isCurrent() || ready.some((part) => part === undefined)) {
          for (const part of parts) {
            if (part.id !== shellId && !references.has(part.id)) publication.release(part.id);
          }
          if (!closed && requested === generation && isCurrent())
            throw new Error('Could not publish the global build.');
          return false;
        }
        if (build !== undefined) {
          const id = parts[0].id;
          if (shellId !== undefined && shellId !== id) publication.release(shellId);
          shell = ready[0];
          shellId = id;
        }
        return true;
      });
      preparation = job.then(
        () => {},
        () => {},
      );
      return job;
    },
    publishShell(build: GlobalWebBuild): void {
      const id = sha256(`shell:${build.key}`);
      const next = publication.published(id);
      if (!next) throw new Error('Could not publish the global web shell.');
      // A build that comes back must be signed again: pages refuse a revision below the one they hold.
      if (shellId !== undefined && shellId !== id) publication.release(shellId);
      shell = next;
      shellId = id;
    },
    shellTrust: () =>
      shell === undefined ? undefined : { publicKey: shell.signed.publicKey, revision: shell.signed.manifest.revision },
    /** Publishes one mount's web composition. Unchanged inputs keep the composition the mount already serves. */
    publish(
      mount: WebCompositionMount,
      build: GlobalWebBuild,
      channels: readonly string[],
      slots: readonly string[],
      localeCatalogs?: PublishedWebComposition['localeCatalogs'],
    ): MountPublication<PublishedWebComposition> {
      const id = sha256(`plugins:${build.key}`);
      const published = publication.published(id);
      if (!published) throw new Error(`Could not publish ${keyOf(mount)} web composition.`);
      const revision = published.signed.manifest.revision;
      const fingerprint = mountFingerprint(build, revision, slots, channels, localeCatalogs);
      const current = mounts.get(keyOf(mount));
      if (current?.fingerprint === fingerprint) return { composition: current.composition, changed: false };
      const previous = current?.composition;
      if (previous?.id !== id) references.set(id, (references.get(id) ?? 0) + 1);
      const base = `/api/web-plugins/${id}/${String(revision)}`;
      const signedHashes = new Map(published.signed.manifest.assets.map((asset) => [asset.path, asset.sha256]));
      const signedPaths = new Set(signedHashes.keys());
      const composition: PublishedWebComposition = {
        id,
        scope: mount.scope,
        revision,
        manifestUrl: `${base}/manifest`,
        rawAssetBaseUrl: `${base}/assets`,
        verifiedAssetBaseUrl: `/verified-plugins/${id}/${String(revision)}`,
        ...(localeCatalogs === undefined ? {} : { localeCatalogs }),
        pluginEntries: slotPlugins(build, slots).map((plugin): [string, string] => [
          plugin.slot,
          absolute(plugin.entry),
        ]),
        assetPaths: mountAssetPaths(build, slots).filter((file) => signedPaths.has(file)),
        stylePaths: mountStylePaths(build, slots).filter((style) => signedPaths.has(style)),
        channels: [...channels],
        plugins: [...slots],
        pluginFingerprints: slotFingerprints(build, slots, signedHashes),
      };
      mounts.set(keyOf(mount), { fingerprint, composition });
      if (previous !== undefined && previous.id !== id) release(previous.id);
      return { composition, changed: true };
    },
    get: (mount: WebCompositionMount) => mounts.get(keyOf(mount))?.composition,
    remove: (mount: WebCompositionMount) => {
      const previous = mounts.get(keyOf(mount));
      mounts.delete(keyOf(mount));
      if (previous) release(previous.composition.id);
    },
    /**
     * Publishes the native composition for one mount. Signed under the `native` profile, so it can
     * never be served or verified as a web bundle. Shares reference counting with web publications.
     * Unchanged inputs keep the composition the mount already serves. `build.pluginEntries` names the module of each
     * plugin id for this mount, which another mount of the same build can map to a different copy.
     */
    publishNative(
      mount: WebCompositionMount,
      build: GlobalMobileBuild,
      channels: readonly string[],
      pluginIds: readonly string[],
      localeCatalogs?: PublishedMobileComposition['localeCatalogs'],
    ): MountPublication<PublishedMobileComposition> {
      const id = sha256(`native:${build.key}`);
      const published = publication.published(id);
      if (!published) throw new Error(`Could not publish ${keyOf(mount)} native composition.`);
      const revision = published.signed.manifest.revision;
      const fingerprint = mountFingerprint(
        build,
        revision,
        pluginIds.map((pluginId) => [pluginId, build.pluginEntries[pluginId] ?? null] as const),
        channels,
        localeCatalogs,
      );
      const current = nativeMounts.get(keyOf(mount));
      if (current?.fingerprint === fingerprint) return { composition: current.composition, changed: false };
      const previous = current?.composition;
      if (previous?.id !== id) references.set(id, (references.get(id) ?? 0) + 1);
      const base = `/api/web-plugins/${id}/${String(revision)}`;
      const signedHashes = new Map(published.signed.manifest.assets.map((asset) => [asset.path, asset.sha256]));
      const pluginEntries = pluginIds.flatMap((pluginId): [string, string][] => {
        const entry = build.pluginEntries[pluginId];
        return entry === undefined ? [] : [[pluginId, absolute(entry)]];
      });
      const composition: PublishedMobileComposition = {
        id,
        scope: mount.scope,
        revision,
        manifestUrl: `${base}/manifest`,
        rawAssetBaseUrl: `${base}/assets`,
        ...(localeCatalogs === undefined ? {} : { localeCatalogs }),
        ...(build.uiEntry === undefined ? {} : { uiEntry: absolute(build.uiEntry) }),
        pluginEntries,
        channels: [...channels],
        plugins: [...pluginIds],
        pluginFingerprints: Object.fromEntries(
          pluginEntries.map(([pluginId, entry]) => [
            pluginId,
            sha256(JSON.stringify(['po/native-slot/v1', pluginId, entry, signedHashes.get(entry) ?? null])),
          ]),
        ),
      };
      nativeMounts.set(keyOf(mount), { fingerprint, composition });
      if (previous !== undefined && previous.id !== id) release(previous.id);
      return { composition, changed: true };
    },
    getNative: (mount: WebCompositionMount) => nativeMounts.get(keyOf(mount))?.composition,
    removeNative: (mount: WebCompositionMount) => {
      const previous = nativeMounts.get(keyOf(mount));
      nativeMounts.delete(keyOf(mount));
      if (previous) release(previous.composition.id);
    },
    /**
     * Signs `po/host-channel-key/v1` with the shell publication's signer, the key the pairing QR pins
     * as `s`. Undefined until the shell is published.
     */
    attestHost: (fields: readonly string[]): string | undefined =>
      shell === undefined ? undefined : publication.attest(HOST_CHANNEL_KEY_TAG, fields),
    /** Federation proofs use the same physically pinned host key, not an account device key. */
    attestFederation: (
      tag:
        | 'po/identity-mint/v1'
        | 'po/hub-enrollment/v1'
        | 'po/host-request/v1'
        | 'po/private-relay-host/v1'
        | 'po/private-relay-channel/v1'
        | 'po/private-relay-link/v1'
        | 'po/vote/v1'
        | 'po/capabilities/v1'
        | 'po/roster-promise/v1'
        | 'po/roster-vote/v1',
      fields: readonly string[],
    ): string | undefined => publication.attest(tag, fields),
    publicKey: () => publication.publicKey(),
    async request(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (
        (url.pathname === '/bundle-manifest.json' || url.pathname.startsWith('/bundle-assets/')) &&
        request.method !== 'GET' &&
        request.method !== 'HEAD'
      )
        return new Response(null, { status: 405 });
      if (url.pathname === '/bundle-manifest.json') {
        if (!shell) return new Response(null, { status: 404 });
        const { manifestJson } = indexOf(shell);
        return new Response(request.method === 'HEAD' ? null : manifestJson, {
          headers: { 'content-type': 'application/json' },
        });
      }
      const shellAsset = /^\/bundle-assets\/(\d+)(\/.*)$/u.exec(url.pathname);
      if (shellAsset) {
        if (!shell || Number(shellAsset[1]) !== shell.signed.manifest.revision)
          return new Response(null, { status: 404 });
        const asset = indexOf(shell).assetsByPath.get(shellAsset[2]);
        if (!asset) return new Response(null, { status: 404 });
        const file = assetFile(shell.assetsDir, asset.path);
        if (!file) return new Response(null, { status: 404 });
        const headers = {
          'content-type': asset.contentType,
          'content-length': String(asset.byteLength),
          'x-content-type-options': 'nosniff',
        };
        if (request.method === 'HEAD') return new Response(null, { headers });
        const bytes = await readAssetBytes(shell, asset, file);
        return new Response(new Uint8Array(bytes), { headers });
      }
      const match = /^\/api\/web-plugins\/([a-f0-9]{64})\/(\d+)\/(manifest|assets(?:\/.*)?)$/u.exec(url.pathname);
      if (!match) return undefined;
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      const bundle = publication.get(match[1], Number(match[2]));
      if (!bundle) return Response.json({ error: 'Plugin generation not found.' }, { status: 404 });
      const bundleIndex = indexOf(bundle);
      if (match[3] === 'manifest') {
        return new Response(request.method === 'HEAD' ? null : bundleIndex.manifestJson, {
          headers: { 'content-type': 'application/json' },
        });
      }
      const assetPath = match[3].slice('assets'.length);
      const asset = bundleIndex.assetsByPath.get(assetPath);
      if (!asset) return Response.json({ error: 'Plugin asset not found.' }, { status: 404 });
      const file = assetFile(bundle.assetsDir, asset.path);
      if (!file) return Response.json({ error: 'Plugin asset not found.' }, { status: 404 });
      const headers = {
        'content-type': asset.contentType,
        'content-length': String(asset.byteLength),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      };
      if (request.method === 'HEAD') return new Response(null, { headers });
      const bytes = await readAssetBytes(bundle, asset, file);
      return new Response(new Uint8Array(bytes), { headers });
    },
    async close() {
      closed = true;
      generation++;
      mounts.clear();
      nativeMounts.clear();
      references.clear();
      assetByteCache.clear();
      assetCacheBytes = 0;
      await publication.close();
    },
  };
}

/** Scoped Effect lifecycle wrapper for host-owned ManagedRuntime acquisition. */
export function acquireWebCompositions(
  stateDirectory: string,
  onNotice: (message: string) => void,
  owner?: PublicationOwner,
  workerUrl?: URL,
): Effect.Effect<ReturnType<typeof createWebCompositions>, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => createWebCompositions(stateDirectory, onNotice, owner, workerUrl)),
    (compositions) => Effect.promise(() => compositions.close()),
  );
}
