import { diffPluginFingerprints, type PluginFingerprintDiff } from '@agimon-ai/po-contract/webCompositions';
import { verifyBundleAsset, verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import {
  bundleCacheStorage,
  type BundleCache,
  type BundleCacheStorage,
  type LoadedBundle,
  type RemoteComposition,
} from '../bundleCache';
import type { NativeCompositionDescriptor } from '../pluginRuntime';

export interface NativeBundleUpdateChoice {
  installNow: () => Promise<void>;
  installOnNextStart: () => Promise<void>;
  /** Keeps the update on disk without installing it, even at the next start. */
  installLater: () => Promise<void>;
}

/** What Settings shows for one host: a waiting update and the kept version, if any. */
export interface NativeBundleVersions {
  pending: boolean;
  held: boolean;
  previous?: 'older' | 'newer';
}

type Composition = NativeCompositionDescriptor & { manifestUrl: string; rawAssetBaseUrl: string };
export interface NativeBundleCatalog {
  nativeHost?: Composition;
  workspaces: { id: string; nativeComposition?: Composition }[];
}
interface StoredModule {
  id: string;
  revision: number;
  path: string;
  signed: unknown;
  /** Saved as its own raw file under MODULES_DIR, named by `file`. */
  file?: string;
  /** Inline bytes of an installation saved before raw files; read, never written again. */
  bytes?: number[];
  /** The bytes once read or downloaded. In memory only. */
  data?: Uint8Array;
  /** Privately owned verified source memoized strictly for the exact verified in-memory bytes and signer/revision. */
  verified?: {
    signerPublicKey: string;
    revision: number;
    path: string;
    source: string;
    manifest: LoadedBundle['manifest'];
  };
}
export interface IncompleteEntry {
  owner: string;
  role: 'ui' | 'plugin';
  pluginId: string | null;
  path: string;
  sha256: string | null;
}
export type SessionSelectionOutcome =
  | { status: 'no-generation' }
  | { status: 'admitted'; descriptor: NativeCompositionDescriptor; uncoveredPlugins?: readonly string[] }
  | { status: 'uncovered'; uncoveredPlugins: readonly string[] };
interface StoredManifest {
  id: string;
  revision: number;
  signed: unknown;
}
interface Generation {
  catalog: NativeBundleCatalog;
  modules: StoredModule[];
  manifests?: StoredManifest[];
  incomplete?: boolean;
  incompleteEntries?: readonly IncompleteEntry[];
}
interface Persisted {
  generation?: Generation;
  identity?: string;
  pending?: Generation;
  pendingIdentity?: string;
  /** The pending update waits for the person instead of installing at the next start. */
  held?: boolean;
  previous?: Generation;
  previousIdentity?: string;
  /** The kept version is newer than the installed one. */
  rolledBack?: boolean;
}
interface RouteEntry {
  manifestUrl: string;
  rawAssetBaseUrl: string;
}
interface EquivalentCatalogCache {
  catalogKey: string;
  routes: Map<string, RouteEntry>;
  sessionMap: Map<string, { id: string; revision: number }>;
}
interface Offer {
  identity: string;
  owner: object;
  failed?: boolean;
  candidate: Generation;
}
interface Selected extends Persisted {
  checkEpoch?: number;
  offer?: Offer;
  equivalentCatalog?: EquivalentCatalogCache;
}
/** Every saved field, so a transition assigns all of them and leaves none stale. */
const persistedOf = (state: Persisted): Persisted => ({
  generation: state.generation,
  identity: state.identity,
  pending: state.pending,
  pendingIdentity: state.pendingIdentity,
  held: state.held,
  previous: state.previous,
  previousIdentity: state.previousIdentity,
  rolledBack: state.rolledBack,
});
const withoutPending = (state: Persisted): Persisted => ({
  ...persistedOf(state),
  pending: undefined,
  pendingIdentity: undefined,
  held: undefined,
});
/** Installs the waiting update and keeps the replaced installation for rollback. */
function promote(state: Persisted, expected?: string): Persisted {
  if (!state.pending || (expected !== undefined && state.pendingIdentity !== expected))
    throw new Error('No native update is waiting to install.');
  return {
    ...withoutPending(state),
    generation: state.pending,
    identity: state.pendingIdentity,
    previous: state.generation,
    previousIdentity: state.identity,
    rolledBack: false,
  };
}
const selections = new Map<string, Promise<Selected>>();
const sequences = new Map<string, number>();
const generationKeys = new Map<string, number>();
const routeMaps = new Map<string, Map<string, RouteEntry>>();
const sessionMaps = new Map<string, Map<string, { id: string; revision: number }>>();
const routeGenerations = new Map<string, number>();
const writes = new Map<string | undefined, Promise<void>>();
const fences = new Map<string | undefined, number>();
const STATE_PATHS = ['native-generation-0.json', 'native-generation-1.json'];
const MODULES_DIR = 'modules';
const COLD_START_BUDGET_MS = 20_000;
const COLD_START_MAX_CONSECUTIVE_TIMEOUTS = 2;

const pubKey = (id: string, revision: number) => `${id}\0${String(revision)}`;

const toError = (error: unknown, fallback = 'The operation was aborted.'): Error =>
  error instanceof Error ? error : new Error(typeof error === 'string' ? error : fallback);

const assertNotAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw toError(signal.reason);
};

const routesEqual = (left: Map<string, RouteEntry> | undefined, right: Map<string, RouteEntry>): boolean => {
  if (!left || left.size !== right.size) return false;
  for (const [k, v] of right) {
    const prev = left.get(k);
    if (!prev || prev.manifestUrl !== v.manifestUrl || prev.rawAssetBaseUrl !== v.rawAssetBaseUrl) return false;
  }
  return true;
};

const defaultRoutesFor = (catalog: NativeBundleCatalog): Map<string, RouteEntry> => {
  const routes = new Map<string, RouteEntry>();
  for (const d of descriptors(catalog)) {
    const k = pubKey(d.id, d.revision);
    if (!routes.has(k)) routes.set(k, { manifestUrl: d.manifestUrl, rawAssetBaseUrl: d.rawAssetBaseUrl });
  }
  return routes;
};

const isCryptoOrIntegrityError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return /signature refused|revision mismatch|asset refused|changed content without a new revision|Invalid native/iu.test(
    msg,
  );
};

const isTimeoutOrStallError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return /took too long|timed out|timeout|aborted|stall|budget/iu.test(msg);
};

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(toError(signal.reason));
  return Effect.runPromise(
    Effect.callback<T, unknown>((resume) => {
      let settled = false;
      const finish = (effect: Effect.Effect<T, unknown>) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resume(effect);
      };
      const onAbort = () => finish(Effect.fail(toError(signal.reason)));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      } else {
        promise.then(
          (value) => finish(Effect.succeed(value)),
          (error) => finish(Effect.fail(error)),
        );
      }
      return Effect.sync(() => signal.removeEventListener('abort', onAbort));
    }),
  );
}

/** A file name for any id or path: characters outside the safe set become %xx escapes. */
const fileSafe = (value: string) =>
  value.replace(/[^A-Za-z0-9._-]/gu, (char) => `%${char.codePointAt(0)!.toString(16).padStart(2, '0')}`);

/** Revisions are immutable, so one id, revision and path always name the same bytes. */
const moduleFile = (module: Pick<StoredModule, 'id' | 'revision' | 'path'>) =>
  `${fileSafe(module.id)}-${String(module.revision)}-${fileSafe(module.path)}`;

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

/** Call before clearing the host's bundle directory, including account forgetting. */
export function purgeNativeBundleUpdates(hostId?: string): void {
  fences.set(hostId, (fences.get(hostId) ?? 0) + 1);
  for (const key of selections.keys())
    if (JSON.parse(key)[0] === (hostId ?? null)) {
      selections.delete(key);
      sequences.delete(key);
      generationKeys.delete(key);
      routeMaps.delete(key);
      sessionMaps.delete(key);
      routeGenerations.delete(key);
    }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Module files a saved record names; an unreadable record names none. */
function referencedFiles(bytes: Uint8Array | undefined): string[] {
  if (!bytes) return [];
  try {
    const saved: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!record(saved)) return [];
    return [saved.installed, saved.pending, saved.previous].flatMap((generation) =>
      record(generation) && Array.isArray(generation.modules)
        ? generation.modules.flatMap((module: unknown) =>
            record(module) && typeof module.file === 'string' ? [module.file] : [],
          )
        : [],
    );
  } catch {
    return [];
  }
}

export function descriptorOf(value: unknown): NativeCompositionDescriptor | undefined {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0
  )
    return undefined;
  if (
    !Array.isArray(value.pluginEntries) ||
    !value.pluginEntries.every(
      (entry): entry is [string, string] =>
        Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string',
    )
  )
    return undefined;
  if (!Array.isArray(value.plugins) || !value.plugins.every((id): id is string => typeof id === 'string'))
    return undefined;
  if (
    value.uiEntry !== undefined &&
    (typeof value.uiEntry !== 'string' || !/^\/(?!\/)[^?#\\]+\.js$/u.test(value.uiEntry))
  )
    return undefined;
  const localeCatalogs = value.localeCatalogs;
  if (
    localeCatalogs !== undefined &&
    (!record(localeCatalogs) ||
      !Object.values(localeCatalogs).every(
        (catalog) => record(catalog) && Object.values(catalog).every((message) => typeof message === 'string'),
      ))
  )
    return undefined;
  const pluginFingerprints = value.pluginFingerprints;
  if (
    pluginFingerprints !== undefined &&
    (!record(pluginFingerprints) || !Object.values(pluginFingerprints).every((print) => typeof print === 'string'))
  )
    return undefined;
  return {
    id: value.id,
    revision: value.revision as number,
    pluginEntries: value.pluginEntries as [string, string][],
    plugins: value.plugins as string[],
    ...(typeof value.uiEntry === 'string' ? { uiEntry: value.uiEntry } : {}),
    ...(localeCatalogs === undefined
      ? {}
      : { localeCatalogs: localeCatalogs as NonNullable<NativeCompositionDescriptor['localeCatalogs']> }),
    ...(pluginFingerprints === undefined
      ? {}
      : { pluginFingerprints: pluginFingerprints as Readonly<Record<string, string>> }),
  };
}

/**
 * Which admitted plugins of a mount changed between two descriptors, by module fingerprint.
 * Undefined when either side lacks fingerprints (a legacy host) or the shared UI entry moved,
 * so the shell remounts the whole composition as before.
 */
export function nativeSlotChanges(
  previous: NativeCompositionDescriptor,
  next: NativeCompositionDescriptor,
): PluginFingerprintDiff | undefined {
  if (previous.uiEntry !== next.uiEntry) return undefined;
  if (JSON.stringify(previous.localeCatalogs) !== JSON.stringify(next.localeCatalogs)) return undefined;
  return diffPluginFingerprints(
    previous.pluginFingerprints,
    admittedPluginEntries(previous).map(([pluginId]) => pluginId),
    next.pluginFingerprints,
    admittedPluginEntries(next).map(([pluginId]) => pluginId),
  );
}

/**
 * Counts mounted plugins per composition generation, so a generation's verified assets are
 * released only when the last plugin loaded from it unmounts. A plugin kept across a refresh
 * keeps its old generation alive while siblings move to the new one.
 */
export function createSlotAssetReferences(release: (compositionKey: string) => void) {
  const holders = new Map<string, Set<string>>();
  const owners = new Map<string, string>();
  const drop = (slot: string) => {
    const key = owners.get(slot);
    if (key === undefined) return;
    owners.delete(slot);
    const slots = holders.get(key)!;
    slots.delete(slot);
    if (slots.size > 0) return;
    holders.delete(key);
    release(key);
  };
  return {
    /** Records that `slot` is now mounted from `compositionKey`, releasing its previous generation's hold. */
    mount(slot: string, compositionKey: string): void {
      if (owners.get(slot) === compositionKey) return;
      let slots = holders.get(compositionKey);
      if (slots === undefined) holders.set(compositionKey, (slots = new Set()));
      slots.add(slot);
      const before = owners.get(slot);
      owners.set(slot, compositionKey);
      if (before !== undefined) {
        const previous = holders.get(before)!;
        previous.delete(slot);
        if (previous.size === 0) {
          holders.delete(before);
          release(before);
        }
      }
    },
    unmount: drop,
    holders: (compositionKey: string): number => holders.get(compositionKey)?.size ?? 0,
  };
}

function compositionOf(value: unknown): Composition | undefined {
  if (value === undefined || value === null) return undefined;
  const descriptor = descriptorOf(value);
  if (
    !descriptor ||
    !record(value) ||
    typeof value.manifestUrl !== 'string' ||
    typeof value.rawAssetBaseUrl !== 'string'
  )
    throw new Error('Invalid native composition.');
  return { ...descriptor, manifestUrl: value.manifestUrl, rawAssetBaseUrl: value.rawAssetBaseUrl };
}
function catalogOf(value: unknown): NativeBundleCatalog {
  if (!record(value)) throw new Error('Invalid native catalog.');
  if ('nativeGlobal' in value) throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  return {
    nativeHost: compositionOf(value.nativeHost),
    workspaces: Array.isArray(value.workspaces)
      ? value.workspaces
          .map((workspace: unknown) => {
            if (!record(workspace) || typeof workspace.id !== 'string') throw new Error('Invalid native workspace.');
            return { id: workspace.id, nativeComposition: compositionOf(workspace.nativeComposition) };
          })
          .sort((a, b) => a.id.localeCompare(b.id))
      : [],
  };
}
const descriptors = (catalog: NativeBundleCatalog) =>
  [catalog.nativeHost, ...catalog.workspaces.map((w) => w.nativeComposition)].filter(
    (d): d is Composition => d !== undefined,
  );
const hasNativeDescriptors = (catalog: NativeBundleCatalog) => descriptors(catalog).length > 0;
export function admittedPluginEntries(descriptor: NativeCompositionDescriptor): readonly (readonly [string, string])[] {
  if (descriptor.plugins === undefined) return descriptor.pluginEntries;
  const admitted = new Set(descriptor.plugins);
  return descriptor.pluginEntries.filter(([pluginId]) => admitted.has(pluginId));
}
const ownerPaths = (descriptor: NativeCompositionDescriptor, isHost: boolean) => [
  ...new Set([
    ...admittedPluginEntries(descriptor).map(([, path]) => path),
    ...(isHost && descriptor.uiEntry ? [descriptor.uiEntry] : []),
  ]),
];

const sortedAssetTableKey = (manifest: LoadedBundle['manifest']): string =>
  JSON.stringify([...manifest.assets].map((a) => [a.path, a.sha256] as const).sort((a, b) => a[0].localeCompare(b[0])));

/** One process-lifetime selection per host/signer. Staging never evaluates downloaded JavaScript. */
export function createNativeBundleUpdates(options: {
  hostId?: string;
  signerPublicKey: string;
  storage?: BundleCacheStorage;
  fetchComposition(descriptor: Composition, path: string, signal?: AbortSignal): Promise<RemoteComposition>;
  fetchManifest?(descriptor: Composition, signal?: AbortSignal): Promise<unknown>;
  fetchAsset?(descriptor: Composition, path: string, signal?: AbortSignal): Promise<Uint8Array>;
  coldStartBudgetMs?: number;
  onError(error: unknown): void;
}) {
  const storage = options.storage ?? bundleCacheStorage(options.hostId);
  const key = JSON.stringify([options.hostId ?? null, options.signerPublicKey]);
  const fence = fences.get(options.hostId) ?? 0;
  const owner = {};
  let closed = false;
  let epoch = 0;
  const retained = () => fence === (fences.get(options.hostId) ?? 0);
  const active = () => !closed && retained();
  const assertRetained = () => {
    if (!retained()) throw new Error('Native bundle operation was cancelled.');
  };
  const assertActive = () => {
    if (!active()) throw new Error('Native bundle operation was cancelled.');
  };
  const moduleBytes = async (module: StoredModule): Promise<Uint8Array> => {
    if (module.data) return module.data;
    if (module.file !== undefined) {
      const read = await storage.read(`${MODULES_DIR}/${module.file}`);
      if (!read) throw new Error('Cached native module is missing.');
      module.data = read;
      return read;
    }
    if (
      !Array.isArray(module.bytes) ||
      !module.bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    )
      throw new Error('Invalid cached native bytes.');
    module.data = new Uint8Array(module.bytes);
    return module.data;
  };
  const verifiedManifestMemo = new WeakMap<
    object,
    { signerPublicKey: string; revision: number; manifest: LoadedBundle['manifest'] }
  >();
  const verifyManifestEnvelope = async (
    signedEnvelope: unknown,
    id: string,
    revision: number,
  ): Promise<LoadedBundle['manifest']> => {
    if (typeof signedEnvelope === 'object' && signedEnvelope !== null) {
      const hit = verifiedManifestMemo.get(signedEnvelope);
      if (hit !== undefined && hit.signerPublicKey === options.signerPublicKey && hit.revision === revision) {
        assertRetained();
        return hit.manifest;
      }
    }
    const signed = await verifySignedBundleManifest(signedEnvelope, options.signerPublicKey, 0, 'native');
    if (!signed.ok) throw new Error(`Composition ${id} signature refused (${signed.failure.code}).`);
    if (signed.manifest.revision !== revision) throw new Error('Native composition revision mismatch.');
    assertRetained();
    if (typeof signedEnvelope === 'object' && signedEnvelope !== null) {
      verifiedManifestMemo.set(signedEnvelope, {
        signerPublicKey: options.signerPublicKey,
        revision,
        manifest: signed.manifest,
      });
    }
    return signed.manifest;
  };
  const verify = async (module: StoredModule): Promise<LoadedBundle> => {
    if (
      module.data !== undefined &&
      module.verified !== undefined &&
      module.verified.signerPublicKey === options.signerPublicKey &&
      module.verified.revision === module.revision &&
      module.verified.path === module.path
    ) {
      assertRetained();
      return { source: module.verified.source, manifest: module.verified.manifest };
    }
    const manifest = await verifyManifestEnvelope(module.signed, module.id, module.revision);
    // Read bytes are re-verified on every load: a file on disk is never trusted on its own.
    const bytes = await moduleBytes(module);
    // Exactly these bytes: a view into a larger buffer would hash its neighbours too.
    const exact =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer
        : bytes.slice().buffer;
    const asset = await verifyBundleAsset(manifest, module.path, exact);
    if (!asset.ok) throw new Error(`Composition ${module.id} asset refused (${asset.failure.code}).`);
    assertRetained();
    const source = new TextDecoder().decode(bytes);
    module.verified = {
      signerPublicKey: options.signerPublicKey,
      revision: module.revision,
      path: module.path,
      source,
      manifest,
    };
    return { source, manifest };
  };
  const setEffectiveRoutes = (
    routes: Map<string, RouteEntry>,
    sessionMap: Map<string, { id: string; revision: number }>,
  ) => {
    const prev = routeMaps.get(key);
    if (!routesEqual(prev, routes)) {
      routeMaps.set(key, routes);
      routeGenerations.set(key, (routeGenerations.get(key) ?? 0) + 1);
    }
    sessionMaps.set(key, sessionMap);
  };
  const resetRoutesForGeneration = (generation?: Generation) => {
    setEffectiveRoutes(generation ? defaultRoutesFor(generation.catalog) : new Map(), new Map());
  };
  const verifyManifest = async (entry: StoredManifest): Promise<LoadedBundle['manifest']> => {
    return verifyManifestEnvelope(entry.signed, entry.id, entry.revision);
  };
  const verifiedManifestsOf = async (
    generation: Generation,
  ): Promise<{ id: string; revision: number; signed: unknown; manifest: LoadedBundle['manifest'] }[]> => {
    const entries: StoredManifest[] = generation.manifests?.length
      ? [...generation.manifests]
      : [
          ...new Map(
            generation.modules.map((m) => [
              pubKey(m.id, m.revision),
              { id: m.id, revision: m.revision, signed: m.signed },
            ]),
          ).values(),
        ];
    const verified: { id: string; revision: number; signed: unknown; manifest: LoadedBundle['manifest'] }[] = [];
    for (const entry of entries) {
      const manifest = await verifyManifest(entry);
      verified.push({ id: entry.id, revision: entry.revision, signed: entry.signed, manifest });
    }
    return verified;
  };
  const identity = async (generation: Generation): Promise<string> => {
    generation.catalog = catalogOf(generation.catalog);
    const manifests = await verifiedManifestsOf(generation);
    const manifestByKey = new Map(manifests.map((m) => [pubKey(m.id, m.revision), m]));
    const verified = new Map<StoredModule, LoadedBundle>();
    const verifyModule = async (descriptor: Composition, path: string): Promise<string> => {
      const module = generation.modules.find(
        (m) => m.id === descriptor.id && m.revision === descriptor.revision && m.path === path,
      );
      if (!module) throw new Error('Cached native generation is incomplete.');
      let loaded = verified.get(module);
      if (!loaded) {
        loaded = await verify(module);
        verified.set(module, loaded);
      }
      return loaded.manifest.assets.find((asset) => asset.path === path)!.sha256;
    };
    let hostUiSha256: string | null = null;
    const hostAdmitted: [string, string][] = [];
    const allAdmittedSet = new Set<string>();
    const hostDesc = generation.catalog.nativeHost;
    if (hostDesc) {
      if (hostDesc.uiEntry) hostUiSha256 = await verifyModule(hostDesc, hostDesc.uiEntry);
      for (const [pluginId, path] of admittedPluginEntries(hostDesc)) {
        const sha = await verifyModule(hostDesc, path);
        hostAdmitted.push([pluginId, sha]);
        allAdmittedSet.add(JSON.stringify([pluginId, sha]));
      }
      hostAdmitted.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    }
    for (const ws of generation.catalog.workspaces) {
      if (!ws.nativeComposition) continue;
      for (const [pluginId, path] of admittedPluginEntries(ws.nativeComposition)) {
        const sha = await verifyModule(ws.nativeComposition, path);
        allAdmittedSet.add(JSON.stringify([pluginId, sha]));
      }
    }
    for (const mod of generation.modules) {
      if (!verified.has(mod)) verified.set(mod, await verify(mod));
      if (!manifestByKey.has(pubKey(mod.id, mod.revision))) {
        manifestByKey.set(pubKey(mod.id, mod.revision), {
          id: mod.id,
          revision: mod.revision,
          signed: mod.signed,
          manifest: verified.get(mod)!.manifest,
        });
      }
    }
    const manifestTables = [...new Set([...manifestByKey.values()].map((m) => sortedAssetTableKey(m.manifest)))].sort();
    return JSON.stringify([hostUiSha256, hostAdmitted, [...allAdmittedSet].sort(), manifestTables]);
  };
  const mountSignatureOf = async (generation: Generation): Promise<string> => {
    const manifests = await verifiedManifestsOf(generation);
    const byKey = new Map(manifests.map((m) => [pubKey(m.id, m.revision), m.manifest]));
    const shaFor = (d: Composition, path: string): string | null =>
      byKey.get(pubKey(d.id, d.revision))?.assets.find((a) => a.path === path)?.sha256 ?? null;
    const hostDesc = generation.catalog.nativeHost;
    const hostSig = hostDesc
      ? [
          hostDesc.uiEntry ? [hostDesc.uiEntry, shaFor(hostDesc, hostDesc.uiEntry)] : null,
          admittedPluginEntries(hostDesc).map(([id, p]) => [id, p, shaFor(hostDesc, p)]),
          hostDesc.plugins ?? null,
          hostDesc.localeCatalogs ?? null,
        ]
      : null;
    const wsSig = generation.catalog.workspaces.map((w) => [
      w.id,
      w.nativeComposition
        ? [
            admittedPluginEntries(w.nativeComposition).map(([id, p]) => [id, p, shaFor(w.nativeComposition!, p)]),
            w.nativeComposition.plugins ?? null,
            w.nativeComposition.localeCatalogs ?? null,
          ]
        : null,
    ]);
    return JSON.stringify([hostSig, wsSig]);
  };
  const buildRouteMapping = (
    installedManifests: { id: string; revision: number; manifest: LoadedBundle['manifest'] }[],
    candidateCatalog: NativeBundleCatalog,
    candidateManifests: { id: string; revision: number; manifest: LoadedBundle['manifest'] }[],
  ): { routes: Map<string, RouteEntry>; sessionMap: Map<string, { id: string; revision: number }> } => {
    const liveRoutesByPub = defaultRoutesFor(candidateCatalog);
    const candidateByTable = new Map<string, typeof candidateManifests>();
    for (const cm of candidateManifests) {
      const tKey = sortedAssetTableKey(cm.manifest);
      const list = candidateByTable.get(tKey) ?? [];
      list.push(cm);
      candidateByTable.set(tKey, list);
    }
    const routes = new Map<string, RouteEntry>();
    const sessionMap = new Map<string, { id: string; revision: number }>();
    for (const im of installedManifests) {
      const tKey = sortedAssetTableKey(im.manifest);
      const matches = candidateByTable.get(tKey) ?? [];
      const chosen = matches.find((m) => m.id === im.id) ?? matches[0];
      const liveRoute = chosen ? liveRoutesByPub.get(pubKey(chosen.id, chosen.revision)) : undefined;
      if (liveRoute && chosen) {
        routes.set(pubKey(im.id, im.revision), liveRoute);
        sessionMap.set(pubKey(chosen.id, chosen.revision), { id: im.id, revision: im.revision });
      }
    }
    return { routes, sessionMap };
  };
  /**
   * The only writer of saved state. `build` runs inside the host's write queue against live state:
   * undefined means no change and a throw refuses. Once the record is written the transition has committed.
   */
  const transition = (
    state: Selected,
    build: (live: Selected) => Persisted | undefined,
    guard: () => void = assertRetained,
  ): Promise<void> => {
    const queued = writes.get(options.hostId) ?? Promise.resolve();
    const saving = queued
      .catch(() => undefined)
      .then(async () => {
        guard();
        const built = build(state);
        if (!built) return;
        const next = persistedOf(built);
        const nextSequence = (sequences.get(key) ?? 0) + 1;
        const path = STATE_PATHS[nextSequence % 2]!;
        const otherPath = STATE_PATHS[(nextSequence + 1) % 2]!;
        // Module files land before the record naming them, so a record never points at a missing file.
        const kept = new Set<string>();
        const writtenModules: string[] = [];
        const cleanupWrittenModules = async () => {
          if (writtenModules.length === 0) return;
          let keepOther = new Set<string>();
          if (retained()) {
            try {
              keepOther = new Set(referencedFiles(await storage.read(otherPath)));
            } catch (error) {
              options.onError(error);
              return;
            }
          }
          for (const file of writtenModules) {
            if (!retained() || !keepOther.has(file)) {
              try {
                await storage.remove(`${MODULES_DIR}/${file}`);
              } catch (error) {
                options.onError(error);
              }
            }
          }
        };
        const stored = async (generation?: Generation) => {
          if (!generation) return undefined;
          const storedModules = [];
          for (const module of generation.modules) {
            guard();
            const file = moduleFile(module);
            if (module.file !== file) {
              await storage.write(`${MODULES_DIR}/${file}`, await moduleBytes(module));
              writtenModules.push(file);
              try {
                guard();
              } catch (error) {
                await cleanupWrittenModules();
                throw toError(error);
              }
              module.file = file;
            }
            kept.add(file);
            storedModules.push({
              id: module.id,
              revision: module.revision,
              path: module.path,
              signed: module.signed,
              file,
            });
          }
          return {
            catalog: generation.catalog,
            modules: storedModules,
            ...(generation.manifests?.length ? { manifests: generation.manifests } : {}),
            ...(generation.incomplete ? { incomplete: true } : {}),
            ...(generation.incompleteEntries?.length ? { incompleteEntries: generation.incompleteEntries } : {}),
          };
        };
        let installed: Awaited<ReturnType<typeof stored>>;
        let pending: Awaited<ReturnType<typeof stored>>;
        let previous: Awaited<ReturnType<typeof stored>>;
        try {
          installed = await stored(next.generation);
          pending = await stored(next.pending);
          previous = await stored(next.previous);
          guard();
        } catch (error) {
          await cleanupWrittenModules();
          throw toError(error);
        }
        // Alternating complete records preserve the last installation through interrupted writes.
        await storage.write(
          path,
          new TextEncoder().encode(
            JSON.stringify({
              sequence: nextSequence,
              signer: options.signerPublicKey,
              installed,
              pending,
              held: next.held,
              previous,
              rolledBack: next.rolledBack,
            }),
          ),
        );
        try {
          guard();
        } catch (error) {
          await storage.remove(path);
          await cleanupWrittenModules();
          throw toError(error);
        }
        sequences.set(key, nextSequence);
        if (next.generation !== state.generation) {
          state.equivalentCatalog = undefined;
          generationKeys.set(key, (generationKeys.get(key) ?? 0) + 1);
          resetRoutesForGeneration(next.generation);
        }
        Object.assign(state, next);
        // Committed: a cleanup failure is reported, never a failed transition.
        try {
          // The other record may still name files of the previous installation; keep those until it is replaced.
          // An unreadable record could hide references, so a failed read deletes nothing.
          const other = await storage.read(otherPath);
          for (const file of referencedFiles(other)) kept.add(file);
          for (const file of (await storage.list?.(MODULES_DIR)) ?? [])
            if (!kept.has(file)) await storage.remove(`${MODULES_DIR}/${file}`);
        } catch (error) {
          options.onError(error);
        }
      });
    writes.set(options.hostId, saving);
    return saving;
  };
  let selected = selections.get(key);
  if (!selected) {
    selected = (async (): Promise<Selected> => {
      await writes.get(options.hostId)?.catch(() => undefined);
      const records: {
        sequence: number;
        installed?: Generation;
        pending?: Generation;
        held?: boolean;
        previous?: Generation;
        rolledBack?: boolean;
      }[] = [];
      for (const path of STATE_PATHS) {
        try {
          const bytes = await storage.read(path);
          assertRetained();
          if (!bytes) continue;
          const stored = JSON.parse(new TextDecoder().decode(bytes));
          if (stored.signer === options.signerPublicKey && Number.isSafeInteger(stored.sequence)) records.push(stored);
        } catch (error) {
          options.onError(error);
        }
      }
      records.sort((a, b) => b.sequence - a.sequence);
      sequences.set(key, records[0]?.sequence ?? 0);
      for (const stored of records) {
        let dirty = false;
        for (const generation of [stored.installed, stored.pending, stored.previous]) {
          if (!generation || !record(generation.catalog) || !('nativeGlobal' in generation.catalog)) continue;
          const { nativeGlobal, ...catalog } = generation.catalog;
          generation.catalog = { ...catalog, nativeHost: catalog.nativeHost ?? nativeGlobal } as NativeBundleCatalog;
          dirty = true;
        }
        const state: Selected = {};
        if (stored.installed) {
          if (hasNativeDescriptors(stored.installed.catalog)) {
            try {
              state.identity = await identity(stored.installed);
              state.generation = stored.installed;
              generationKeys.set(key, (generationKeys.get(key) ?? 0) + 1);
              resetRoutesForGeneration(stored.installed);
            } catch (error) {
              options.onError(error);
            }
          } else {
            dirty = true;
          }
        }
        if (state.generation && stored.previous) {
          if (hasNativeDescriptors(stored.previous.catalog)) {
            try {
              state.previousIdentity = await identity(stored.previous);
              state.previous = stored.previous;
              state.rolledBack = Boolean(stored.rolledBack);
            } catch (error) {
              // A damaged rollback copy never blocks startup; only the rollback is lost.
              state.previousIdentity = undefined;
              options.onError(error);
              dirty = true;
            }
          } else {
            dirty = true;
          }
        }
        if (stored.pending) {
          if (hasNativeDescriptors(stored.pending.catalog)) {
            try {
              const pendingIdentity = await identity(stored.pending);
              if (stored.held) Object.assign(state, { pending: stored.pending, pendingIdentity, held: true });
              else {
                await transition(state, (live) => promote({ ...live, pending: stored.pending, pendingIdentity }));
                return state;
              }
            } catch (error) {
              options.onError(error);
              dirty = true;
            }
          } else {
            dirty = true;
          }
        }
        if (state.generation) {
          if (dirty) await transition(state, persistedOf);
          return state;
        }
      }
      return {};
    })();
    selections.set(key, selected);
  }
  const selection = selected;
  const cache: BundleCache = {
    async load(id, revision, path, fetchRemote) {
      const current = await selection;
      assertActive();
      const cached = current.generation?.modules.find((m) => m.id === id && m.revision === revision && m.path === path);
      if (cached) return verify(cached);
      if (current.generation) {
        for (const entry of await verifiedManifestsOf(current.generation)) {
          if (entry.id !== id || entry.manifest.revision !== revision) continue;
          if (!entry.manifest.assets.some((asset) => asset.path === path)) continue;
          const remote = await fetchRemote();
          // Only the selected generation's manifest for this exact (id, revision) can admit a not-yet-loaded session module.
          return verify({ id, revision, path, data: remote.source, signed: entry.signed });
        }
        throw new Error('This activity belongs to an unselected native generation.');
      }
      throw new Error('No verified native generation is selected.');
    },
    async clear() {
      purgeNativeBundleUpdates(options.hostId);
      await storage.clear();
    },
  };
  /** A person's Settings action: it replaces the installed version, so open choices and checks are refused. */
  const act = async (build: (live: Selected) => Persisted) => {
    const state = await selection;
    assertActive();
    epoch++;
    state.checkEpoch = (state.checkEpoch ?? 0) + 1;
    state.offer = undefined;
    state.equivalentCatalog = undefined;
    await transition(state, build, assertActive);
  };
  return {
    cache,
    async startup() {
      const state = await selection;
      assertActive();
      return state.generation?.catalog;
    },
    async check(
      body: unknown,
      { signal, reoffer = false }: { signal?: AbortSignal; reoffer?: boolean } = {},
    ): Promise<{
      catalog?: NativeBundleCatalog;
      update?: NativeBundleUpdateChoice;
      unavailable?: true;
      madeProgress?: boolean;
      partialError?: unknown;
    }> {
      const state = await selection;
      assertNotAborted(signal);
      const localEpoch = ++epoch;
      const admitted = (state.checkEpoch ?? 0) + 1;
      state.checkEpoch = admitted;
      const current = () => {
        assertActive();
        assertNotAborted(signal);
        if (epoch !== localEpoch || state.checkEpoch !== admitted)
          throw new Error('Native catalog check was replaced.');
      };
      const candidateCatalog = catalogOf(body);
      if (!hasNativeDescriptors(candidateCatalog)) {
        current();
        return { unavailable: true };
      }
      const catalogKey = JSON.stringify(candidateCatalog);
      // The host no longer offers what is waiting: drop it and refuse every open choice.
      const withdraw = (equivalentTo?: Generation, cacheEntry?: EquivalentCatalogCache) =>
        transition(
          state,
          (live) => {
            live.offer = undefined;
            if (equivalentTo && live.generation === equivalentTo && cacheEntry) live.equivalentCatalog = cacheEntry;
            return live.pending ? withoutPending(live) : undefined;
          },
          current,
        );
      // Fast-path hit ONLY when installed generation is complete.
      if (state.generation && !state.generation.incomplete) {
        if (JSON.stringify(state.generation.catalog) === catalogKey) {
          current();
          resetRoutesForGeneration(state.generation);
          await withdraw();
          return {};
        }
        if (state.equivalentCatalog?.catalogKey === catalogKey) {
          current();
          setEffectiveRoutes(state.equivalentCatalog.routes, state.equivalentCatalog.sessionMap);
          await withdraw();
          return {};
        }
      }

      const isPartialMode = !state.generation || state.generation.incomplete === true;
      const reusedManifests = new Map<string, StoredManifest>();
      const collectStoredManifests = (gen?: Generation) => {
        if (!gen) return;
        for (const m of gen.manifests ?? []) reusedManifests.set(pubKey(m.id, m.revision), m);
        for (const m of gen.modules) {
          const k = pubKey(m.id, m.revision);
          if (!reusedManifests.has(k)) reusedManifests.set(k, { id: m.id, revision: m.revision, signed: m.signed });
        }
      };
      collectStoredManifests(state.generation);
      collectStoredManifests(state.pending);
      collectStoredManifests(state.previous);

      const candidate: Generation = { catalog: candidateCatalog, modules: [], manifests: [] };
      const verifiedManifestByPub = new Map<
        string,
        { id: string; revision: number; signed: unknown; manifest: LoadedBundle['manifest'] }
      >();
      const incompleteEntries: IncompleteEntry[] = [];
      let firstError: unknown;

      if (isPartialMode) {
        const budget = new AbortController();
        const budgetTimer = setTimeout(
          () => budget.abort(new Error('Cold start budget exhausted.')),
          options.coldStartBudgetMs ?? COLD_START_BUDGET_MS,
        );
        const fetchSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
        let consecutiveTimeouts = 0;
        const budgetStopped = () => budget.signal.aborted || consecutiveTimeouts >= COLD_START_MAX_CONSECUTIVE_TIMEOUTS;
        const handleIsolatedError = (error: unknown) => {
          current();
          if (isCryptoOrIntegrityError(error)) throw toError(error);
          if (firstError === undefined) firstError = error;
          if (isTimeoutOrStallError(error)) consecutiveTimeouts += 1;
          else consecutiveTimeouts = 0;
        };
        const prefetchedModules = new Map<string, StoredModule>();
        try {
          // 1. Manifests first: one signed manifest per unique publication (id, revision).
          const uniquePubs = new Map<string, Composition>();
          for (const d of descriptors(candidateCatalog)) {
            const k = pubKey(d.id, d.revision);
            if (!uniquePubs.has(k)) uniquePubs.set(k, d);
          }
          for (const [k, d] of uniquePubs) {
            current();
            const cachedManifest = reusedManifests.get(k);
            if (cachedManifest) {
              const manifest = await verifyManifest(cachedManifest);
              verifiedManifestByPub.set(k, { id: d.id, revision: d.revision, signed: cachedManifest.signed, manifest });
              candidate.manifests!.push(cachedManifest);
              continue;
            }
            if (budgetStopped()) continue;
            try {
              let signed: unknown;
              if (options.fetchManifest) {
                signed = await raceWithSignal(options.fetchManifest(d, fetchSignal), fetchSignal);
              } else {
                const isHost =
                  candidateCatalog.nativeHost?.id === d.id && candidateCatalog.nativeHost?.revision === d.revision;
                const firstPath = ownerPaths(d, isHost)[0];
                if (!firstPath) continue;
                const remote = await raceWithSignal(options.fetchComposition(d, firstPath, fetchSignal), fetchSignal);
                signed = remote.signed;
                prefetchedModules.set(`${k}\0${firstPath}`, {
                  id: d.id,
                  revision: d.revision,
                  path: firstPath,
                  data: remote.source,
                  signed: remote.signed,
                });
              }
              const manifest = await verifyManifest({ id: d.id, revision: d.revision, signed });
              consecutiveTimeouts = 0;
              verifiedManifestByPub.set(k, { id: d.id, revision: d.revision, signed, manifest });
              candidate.manifests!.push({ id: d.id, revision: d.revision, signed });
            } catch (error) {
              handleIsolatedError(error);
            }
          }

          // 2. Assets second: host UI + admitted plugins for host and each workspace.
          const ownerTasks: {
            owner: string;
            descriptor: Composition;
            role: 'ui' | 'plugin';
            pluginId: string | null;
            path: string;
          }[] = [];
          if (candidateCatalog.nativeHost) {
            const d = candidateCatalog.nativeHost;
            if (d.uiEntry)
              ownerTasks.push({ owner: 'host', descriptor: d, role: 'ui', pluginId: null, path: d.uiEntry });
            for (const [pluginId, path] of admittedPluginEntries(d)) {
              ownerTasks.push({ owner: 'host', descriptor: d, role: 'plugin', pluginId, path });
            }
          }
          for (const ws of candidateCatalog.workspaces) {
            if (!ws.nativeComposition) continue;
            for (const [pluginId, path] of admittedPluginEntries(ws.nativeComposition)) {
              ownerTasks.push({
                owner: `workspace:${ws.id}`,
                descriptor: ws.nativeComposition,
                role: 'plugin',
                pluginId,
                path,
              });
            }
          }

          const verifiedModuleKeys = new Set<string>();
          for (const task of ownerTasks) {
            current();
            const k = pubKey(task.descriptor.id, task.descriptor.revision);
            const mEntry = verifiedManifestByPub.get(k);
            if (!mEntry) {
              incompleteEntries.push({
                owner: task.owner,
                role: task.role,
                pluginId: task.pluginId,
                path: task.path,
                sha256: null,
              });
              continue;
            }
            const assetMeta = mEntry.manifest.assets.find((a) => a.path === task.path);
            const expectedSha = assetMeta?.sha256 ?? null;
            const modKey = `${k}\0${task.path}`;
            if (verifiedModuleKeys.has(modKey)) continue;
            const matches = (module: StoredModule) =>
              module.id === task.descriptor.id &&
              module.revision === task.descriptor.revision &&
              module.path === task.path;
            const existing =
              candidate.modules.find(matches) ??
              state.generation?.modules.find(matches) ??
              state.pending?.modules.find(matches) ??
              state.previous?.modules.find(matches) ??
              prefetchedModules.get(modKey);
            if (existing) {
              await verify(existing);
              if (!candidate.modules.some(matches)) candidate.modules.push(existing);
              verifiedModuleKeys.add(modKey);
              continue;
            }
            if (budgetStopped()) {
              incompleteEntries.push({
                owner: task.owner,
                role: task.role,
                pluginId: task.pluginId,
                path: task.path,
                sha256: expectedSha,
              });
              continue;
            }
            try {
              const source = options.fetchAsset
                ? await raceWithSignal(options.fetchAsset(task.descriptor, task.path, fetchSignal), fetchSignal)
                : (await raceWithSignal(options.fetchComposition(task.descriptor, task.path, fetchSignal), fetchSignal))
                    .source;
              const mod: StoredModule = {
                id: task.descriptor.id,
                revision: task.descriptor.revision,
                path: task.path,
                data: source,
                signed: mEntry.signed,
              };
              await verify(mod);
              consecutiveTimeouts = 0;
              candidate.modules.push(mod);
              verifiedModuleKeys.add(modKey);
            } catch (error) {
              handleIsolatedError(error);
              incompleteEntries.push({
                owner: task.owner,
                role: task.role,
                pluginId: task.pluginId,
                path: task.path,
                sha256: expectedSha,
              });
            }
          }
        } finally {
          clearTimeout(budgetTimer);
        }

        const pruneDescriptor = (d: Composition | undefined, isHost: boolean): Composition | undefined => {
          if (!d) return undefined;
          const hasMod = (p: string) =>
            candidate.modules.some((m) => m.id === d.id && m.revision === d.revision && m.path === p);
          const keptEntries = admittedPluginEntries(d).filter(([, p]) => hasMod(p));
          const keptUi = isHost && d.uiEntry && hasMod(d.uiEntry) ? d.uiEntry : undefined;
          return {
            ...d,
            pluginEntries: keptEntries as [string, string][],
            plugins: keptEntries.map(([id]) => id),
            ...(keptUi ? { uiEntry: keptUi } : { uiEntry: undefined }),
          };
        };
        const prunedCatalog: NativeBundleCatalog = {
          nativeHost: pruneDescriptor(candidateCatalog.nativeHost, true),
          workspaces: candidateCatalog.workspaces.map((w) => ({
            id: w.id,
            nativeComposition: pruneDescriptor(w.nativeComposition, false),
          })),
        };

        // Cold start (!state.generation)
        if (!state.generation) {
          if (candidate.manifests!.length === 0) {
            throw firstError instanceof Error ? firstError : new Error('Activity extensions are unavailable.');
          }
          const isIncomplete = incompleteEntries.length > 0;
          const nextGen: Generation = {
            catalog: prunedCatalog,
            modules: candidate.modules,
            manifests: candidate.manifests,
            ...(isIncomplete ? { incomplete: true, incompleteEntries } : {}),
          };
          const nextId = await identity(nextGen);
          current();
          await transition(
            state,
            (live) => {
              if (live.generation !== undefined) throw new Error('Native catalog check was replaced.');
              live.offer = undefined;
              return { ...withoutPending(live), generation: nextGen, identity: nextId };
            },
            current,
          );
          return {
            catalog: nextGen.catalog,
            ...(isIncomplete ? { madeProgress: true, ...(firstError ? { partialError: firstError } : {}) } : {}),
          };
        }

        // Incomplete retry (state.generation.incomplete === true)
        const installed = state.generation;
        const installedManifests = await verifiedManifestsOf(installed);
        const candidateManifests = [...verifiedManifestByPub.values()];
        const installedTables = JSON.stringify(
          [...new Set(installedManifests.map((m) => sortedAssetTableKey(m.manifest)))].sort(),
        );
        const candidateTables = JSON.stringify(
          [...new Set(candidateManifests.map((m) => sortedAssetTableKey(m.manifest)))].sort(),
        );
        const bindingKey = (b: IncompleteEntry) => JSON.stringify([b.owner, b.role, b.pluginId, b.path, b.sha256]);
        const installedBindingSet = new Set<string>();
        const addInstalledBindings = (owner: string, d: Composition | undefined, isHost: boolean) => {
          if (!d) return;
          const m = installedManifests.find((x) => x.id === d.id && x.revision === d.revision);
          if (!m) return;
          if (isHost && d.uiEntry) {
            const sha = m.manifest.assets.find((a) => a.path === d.uiEntry)?.sha256 ?? null;
            if (sha)
              installedBindingSet.add(bindingKey({ owner, role: 'ui', pluginId: null, path: d.uiEntry, sha256: sha }));
          }
          for (const [pluginId, path] of admittedPluginEntries(d)) {
            const sha = m.manifest.assets.find((a) => a.path === path)?.sha256 ?? null;
            if (sha) installedBindingSet.add(bindingKey({ owner, role: 'plugin', pluginId, path, sha256: sha }));
          }
        };
        addInstalledBindings('host', installed.catalog.nativeHost, true);
        for (const ws of installed.catalog.workspaces)
          addInstalledBindings(`workspace:${ws.id}`, ws.nativeComposition, false);
        for (const inc of installed.incompleteEntries ?? []) {
          if (inc.sha256 !== null) installedBindingSet.add(bindingKey(inc));
        }

        let c1Passes = installedTables === candidateTables && candidateManifests.length > 0;
        if (c1Passes) {
          const checkCandidateBindings = (owner: string, d: Composition | undefined, isHost: boolean) => {
            if (!d) return;
            const m = verifiedManifestByPub.get(pubKey(d.id, d.revision));
            if (!m) {
              c1Passes = false;
              return;
            }
            if (isHost && d.uiEntry) {
              const sha = m.manifest.assets.find((a) => a.path === d.uiEntry)?.sha256 ?? null;
              if (
                !sha ||
                !installedBindingSet.has(
                  bindingKey({ owner, role: 'ui', pluginId: null, path: d.uiEntry, sha256: sha }),
                )
              )
                c1Passes = false;
            }
            for (const [pluginId, path] of admittedPluginEntries(d)) {
              const sha = m.manifest.assets.find((a) => a.path === path)?.sha256 ?? null;
              if (!sha || !installedBindingSet.has(bindingKey({ owner, role: 'plugin', pluginId, path, sha256: sha })))
                c1Passes = false;
            }
          };
          checkCandidateBindings('host', candidateCatalog.nativeHost, true);
          for (const ws of candidateCatalog.workspaces)
            checkCandidateBindings(`workspace:${ws.id}`, ws.nativeComposition, false);
        }

        if (c1Passes) {
          const nextIncomplete = incompleteEntries.length > 0;
          const nextGen: Generation = {
            catalog: prunedCatalog,
            modules: candidate.modules,
            manifests: candidate.manifests,
            ...(nextIncomplete ? { incomplete: true, incompleteEntries } : {}),
          };
          const nextId = await identity(nextGen);
          const mapping = buildRouteMapping(installedManifests, candidateCatalog, candidateManifests);
          setEffectiveRoutes(mapping.routes, mapping.sessionMap);
          const madeProgress =
            nextGen.modules.length > installed.modules.length ||
            incompleteEntries.length < (installed.incompleteEntries?.length ?? 0) ||
            !nextIncomplete;
          const changed =
            madeProgress ||
            JSON.stringify(nextGen.catalog) !== JSON.stringify(installed.catalog) ||
            Boolean(state.offer) ||
            Boolean(state.pending);
          current();
          if (changed) {
            await transition(
              state,
              (live) => {
                if (live.generation !== installed) throw new Error('Native catalog check was replaced.');
                live.offer = undefined;
                return { ...withoutPending(live), generation: nextGen, identity: nextId };
              },
              current,
            );
            return {
              catalog: nextGen.catalog,
              madeProgress,
              ...(firstError ? { partialError: firstError } : {}),
            };
          }
          return { madeProgress: false, ...(firstError ? { partialError: firstError } : {}) };
        }

        // C1 failed: offer { update } ONLY when completely fetched & verified.
        if (incompleteEntries.length > 0) {
          return { madeProgress: false, ...(firstError ? { partialError: firstError } : {}) };
        }
      } else {
        // Warm complete update: NO pass budget, all-or-nothing.
        const ownerPairs: { descriptor: Composition; isHost: boolean }[] = [
          ...(candidateCatalog.nativeHost ? [{ descriptor: candidateCatalog.nativeHost, isHost: true }] : []),
          ...candidateCatalog.workspaces
            .filter((w): w is { id: string; nativeComposition: Composition } => w.nativeComposition !== undefined)
            .map((w) => ({ descriptor: w.nativeComposition, isHost: false })),
        ];
        for (const { descriptor, isHost } of ownerPairs) {
          for (const path of ownerPaths(descriptor, isHost)) {
            current();
            const matches = (module: StoredModule) =>
              module.id === descriptor.id && module.revision === descriptor.revision && module.path === path;
            if (candidate.modules.some(matches)) continue;
            const cached =
              state.generation?.modules.find(matches) ??
              state.pending?.modules.find(matches) ??
              state.previous?.modules.find(matches);
            if (cached) {
              candidate.modules.push(cached);
              continue;
            }
            const remote = await raceWithSignal(options.fetchComposition(descriptor, path, signal), signal);
            candidate.modules.push({
              id: descriptor.id,
              revision: descriptor.revision,
              path,
              data: remote.source,
              signed: remote.signed,
            });
          }
        }
        candidate.manifests = [
          ...new Map(
            candidate.modules.map((m) => [
              pubKey(m.id, m.revision),
              { id: m.id, revision: m.revision, signed: m.signed },
            ]),
          ).values(),
        ];
      }

      const nextIdentity = await identity(candidate);
      for (const module of candidate.modules) {
        const known = state.generation?.modules.find(
          (m) => m.id === module.id && m.revision === module.revision && m.path === module.path,
        );
        if (known && known !== module && !sameBytes(await moduleBytes(known), await moduleBytes(module)))
          throw new Error('Native composition changed content without a new revision.');
      }
      current();

      if (state.identity === nextIdentity && state.generation && !state.generation.incomplete) {
        const installed = state.generation;
        const installedManifests = await verifiedManifestsOf(installed);
        const candidateManifests = await verifiedManifestsOf(candidate);
        const mapping = buildRouteMapping(installedManifests, candidateCatalog, candidateManifests);
        setEffectiveRoutes(mapping.routes, mapping.sessionMap);
        const [installedSig, candidateSig] = await Promise.all([
          mountSignatureOf(installed),
          mountSignatureOf(candidate),
        ]);
        if (installedSig === candidateSig) {
          await withdraw(installed, { catalogKey, routes: mapping.routes, sessionMap: mapping.sessionMap });
          return {};
        }
        // Rebind each owner to the matching verified publication/modules and metadata without offering { update }.
        const rebound: Generation = {
          catalog: candidate.catalog,
          modules: candidate.modules,
          manifests: candidate.manifests,
        };
        await transition(
          state,
          (live) => {
            if (live.generation !== installed) throw new Error('Native catalog check was replaced.');
            live.offer = undefined;
            return { ...withoutPending(live), generation: rebound };
          },
          current,
        );
        return { catalog: rebound.catalog };
      }
      // A version the person rolled back from is not offered again, whatever `reoffer` says.
      if (state.rolledBack && nextIdentity === state.previousIdentity) {
        await withdraw();
        return {};
      }
      // Held/pending equivalent: reconcile pending metadata and keep equivalent open offer valid.
      if (state.pending && state.pendingIdentity === nextIdentity) {
        if (state.offer && state.offer.identity !== nextIdentity) state.offer = undefined;
        if (state.offer && state.offer.identity === nextIdentity) state.offer.candidate = candidate;
        const [pendingSig, candidateSig] = await Promise.all([
          mountSignatureOf(state.pending),
          mountSignatureOf(candidate),
        ]);
        if (pendingSig !== candidateSig) {
          await transition(
            state,
            (live) =>
              live.pendingIdentity === nextIdentity ? { ...persistedOf(live), pending: candidate } : undefined,
            current,
          );
        }
        return {};
      }
      // Open offer equivalent: update mutable candidate in place.
      const alreadyOffered = state.offer?.identity === nextIdentity && !state.offer.failed;
      if (alreadyOffered && !reoffer) {
        state.offer!.candidate = candidate;
        return {};
      }
      const offer: Offer = { identity: nextIdentity, owner, candidate };
      state.offer = offer;
      const owns = () => {
        assertActive();
        if (state.offer !== offer) throw new Error('A newer native update is available. Retry the update check.');
      };
      let decision: Promise<void> | undefined;
      let chosen: 'now' | 'next' | 'later' | undefined;
      const commit = async (mode: 'now' | 'next' | 'later') => {
        try {
          await transition(
            state,
            (live) =>
              mode === 'now'
                ? promote({ ...live, pending: offer.candidate, pendingIdentity: nextIdentity })
                : {
                    ...persistedOf(live),
                    pending: offer.candidate,
                    pendingIdentity: nextIdentity,
                    held: mode === 'later',
                  },
            owns,
          );
        } catch (error) {
          // This choice stays retryable, and a later check may offer the update again.
          offer.failed = true;
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
      };
      const install = (mode: 'now' | 'next' | 'later') => {
        if (!decision) {
          chosen = mode;
          decision = commit(mode).catch((error: unknown) => {
            decision = undefined;
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          });
        }
        return decision;
      };
      const installNow = async () => {
        if (chosen !== 'later' || !decision) return install('now');
        await decision;
        await transition(state, (live) => promote(live, nextIdentity), owns);
      };
      return {
        update: { installNow, installOnNextStart: () => install('next'), installLater: () => install('later') },
      };
    },
    async selectSessionOutcome(descriptor: NativeCompositionDescriptor): Promise<SessionSelectionOutcome> {
      const valid = descriptorOf(descriptor);
      if (!valid) return { status: 'uncovered', uncoveredPlugins: [] };
      const state = await selection;
      assertActive();
      if (!state.generation) return { status: 'no-generation' };
      const admitted = admittedPluginEntries(valid);
      // A new scope may use only modules already selected by this generation. In particular,
      // a pending UI entry must never be fetched or evaluated through the session path.
      // The pinned hub session contract omits uiEntry. Only the host mount selects the UI in that case.
      if (valid.uiEntry !== undefined && valid.uiEntry !== state.generation.catalog.nativeHost?.uiEntry)
        return { status: 'uncovered', uncoveredPlugins: admitted.map(([id]) => id) };
      const manifests = await verifiedManifestsOf(state.generation);
      if (admitted.length === 0) {
        const exact = manifests.find((m) => m.id === valid.id && m.revision === valid.revision) ?? manifests[0];
        return {
          status: 'admitted',
          descriptor: {
            ...valid,
            id: exact?.id ?? valid.id,
            revision: exact?.revision ?? valid.revision,
            pluginEntries: [],
            plugins: [],
          },
        };
      }
      // 1. Exact (id, revision) match, or 2. Verified table-equivalence mapping from check().
      const mapped = sessionMaps.get(key)?.get(pubKey(valid.id, valid.revision));
      const exact =
        manifests.find((m) => m.id === valid.id && m.revision === valid.revision) ??
        (mapped ? manifests.find((m) => m.id === mapped.id && m.revision === mapped.revision) : undefined);
      if (exact) {
        const covered: [string, string][] = [];
        const uncovered: string[] = [];
        for (const [pluginId, path] of admitted) {
          if (exact.manifest.assets.some((asset) => asset.path === path)) covered.push([pluginId, path]);
          else uncovered.push(pluginId);
        }
        if (covered.length === 0) return { status: 'uncovered', uncoveredPlugins: uncovered };
        return {
          status: 'admitted',
          descriptor: {
            ...valid,
            id: exact.id,
            revision: exact.revision,
            pluginEntries: covered,
            plugins: covered.map(([id]) => id),
          },
          ...(uncovered.length > 0 ? { uncoveredPlugins: uncovered } : {}),
        };
      }
      // 2. Fallback: unknown publication. Only bind paths where all matching verified manifests agree on (sha256, byteLength).
      const unambiguous: { pluginId: string; path: string; providers: typeof manifests }[] = [];
      for (const [pluginId, path] of admitted) {
        const providers = manifests.filter((m) => m.manifest.assets.some((asset) => asset.path === path));
        if (providers.length === 0) continue;
        const first = providers[0]!.manifest.assets.find((asset) => asset.path === path)!;
        const consistent = providers.every((m) => {
          const asset = m.manifest.assets.find((a) => a.path === path)!;
          return asset.sha256 === first.sha256 && asset.byteLength === first.byteLength;
        });
        if (!consistent) continue;
        unambiguous.push({ pluginId, path, providers });
      }
      if (unambiguous.length === 0) return { status: 'uncovered', uncoveredPlugins: admitted.map(([id]) => id) };
      let best: (typeof manifests)[number] | undefined;
      let bestCount = 0;
      for (const candidate of manifests) {
        const count = unambiguous.filter((entry) => entry.providers.includes(candidate)).length;
        if (
          count > bestCount ||
          (count === bestCount && count > 0 && candidate.id === valid.id && best?.id !== valid.id)
        ) {
          best = candidate;
          bestCount = count;
        }
      }
      if (!best || bestCount === 0) return { status: 'uncovered', uncoveredPlugins: admitted.map(([id]) => id) };
      const covered: [string, string][] = [];
      const uncovered: string[] = [];
      const unambiguousPaths = new Set(
        unambiguous
          .filter((entry) => entry.providers.includes(best))
          .map((entry) => `${entry.pluginId}\0${entry.path}`),
      );
      for (const [pluginId, path] of admitted) {
        if (unambiguousPaths.has(`${pluginId}\0${path}`)) covered.push([pluginId, path]);
        else uncovered.push(pluginId);
      }
      if (covered.length === 0) return { status: 'uncovered', uncoveredPlugins: uncovered };
      return {
        status: 'admitted',
        descriptor: {
          ...valid,
          id: best.id,
          revision: best.revision,
          pluginEntries: covered,
          plugins: covered.map(([id]) => id),
        },
        ...(uncovered.length > 0 ? { uncoveredPlugins: uncovered } : {}),
      };
    },
    async selectSession(descriptor: NativeCompositionDescriptor): Promise<NativeCompositionDescriptor | undefined> {
      const outcome = await this.selectSessionOutcome(descriptor);
      return outcome.status === 'admitted' && !outcome.uncoveredPlugins?.length ? outcome.descriptor : undefined;
    },
    async incomplete(): Promise<boolean> {
      const state = await selection;
      assertActive();
      return Boolean(state.generation?.incomplete);
    },
    generationKey(): string {
      return String(generationKeys.get(key) ?? 0);
    },
    publicationRoute(id: string, revision: number): { manifestUrl: string; rawAssetBaseUrl: string } | undefined {
      return routeMaps.get(key)?.get(pubKey(id, revision));
    },
    routeGeneration(): number {
      return routeGenerations.get(key) ?? 0;
    },
    async catalog() {
      const state = await selection;
      assertActive();
      return state.generation?.catalog;
    },
    async versions(): Promise<NativeBundleVersions> {
      const state = await selection;
      assertActive();
      return {
        pending: state.pending !== undefined,
        held: Boolean(state.held),
        ...(state.previous ? { previous: state.rolledBack ? ('newer' as const) : ('older' as const) } : {}),
      };
    },
    /** Installs the waiting update now, held or not. */
    installPending: () => act((live) => promote(live)),
    /** Rolls back to the kept version, or forward again after a rollback. */
    swapPrevious: () =>
      act((live) => {
        if (!live.previous) throw new Error('No previous native version is kept.');
        return {
          ...withoutPending(live),
          generation: live.previous,
          identity: live.previousIdentity,
          previous: live.generation,
          previousIdentity: live.identity,
          rolledBack: !live.rolledBack,
        };
      }),
    close() {
      closed = true;
      epoch++;
      void selection.then((state) => {
        if (state.offer?.owner === owner) state.offer = undefined;
      });
    },
  };
}
