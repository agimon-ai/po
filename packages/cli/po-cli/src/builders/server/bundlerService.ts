import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import type { DbModelDialect, PoServerMigrationsManifest } from '@agimon-ai/po-contract/db';
import { parseApiContract, type PoApiContract } from '@agimon-ai/po-core/apiContracts';
import type { PoExpectedServiceProvidersResult } from '@agimon-ai/po-core/headless';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, FileError, getOrThrow } from '@agimon-ai/po-core/platform';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  isOwnerSelected,
  parsePoWebBrainMetadata as parseWebMetadata,
  registerBuildSource,
  type LoadedServerPackages,
  type LiveServerPackageEntry,
  type PoOwnerSelection,
  type PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { DiReactiveCell } from '@agimon-ai/po-core/serverTransaction';
import { Hex } from 'effect/encoding';

import { cliHost, fileURLToPath, pathToFileURL } from '../../bin/hostBootstrap';
import { admitDatabaseModels, hasModelBinding, type HostDatabaseModels } from './databaseModels';
import type { LiveMcpPluginEntry } from './mcpBundleLoader';
export { parsePoWebBrainMetadata as parseWebMetadata } from '@agimon-ai/po-core/serverPlugin';

import { catalogPackageNames } from '../../composition/layerPackageInstaller';
import { readTrustedWorkspaces } from '../../composition/projectTrust';
import { localBuildStamp, readLocalBuildStamps } from '../../composition/syncService/localBuilds';
import { type ExtensionComposition, isFixedHostPackage, migrationEntry } from '../cli/extensionAssembler';
import { rootCompositions, UNSELECTED_LAYERS_PRESET } from '../cli/sessionComposition';
import { compositionPackageRoots, packageRootOf } from '../web';
import { buildServerAppliedGenerationMap, type AppliedGenerationMap } from './appliedGenerations';
import { resolveExpectedServiceProviders, serverPackageBundle, type ServerProviderInventory } from './index';
import { type McpPluginCandidate, mcpPluginCandidates } from './mcpBundle';
import { createLiveModuleCache, createPackageReloadCheck, type ScopeChange } from './packageReloadCheck';
import {
  packageFence,
  PackagePublicationError,
  createPackageUrls,
  createSnapshotImporter,
  executableGraphSha256,
  effectiveBuildIdentity,
  verifyExecutableGraph,
  verifySnapshot,
  snapshotRootOf,
  type ExecutableExternals,
  type HostApprovalMeasurement,
  type PackageUrls,
} from './packageUrl';
import { preparedServerReader } from './preparedPackages';
import { preflightServerGraph, type ServerGraphResolver } from './serverGraph';
import { selectStartupPlugins, type StartupInventory } from './startupPlugins';
const { checkoutPackageEntry, checkoutWorkspaceEntry, consumerPackageEntry, optionalPackageEntry } =
  cliHost.drivers.modules;

type StorageSource = { module: string; url: string };
const participantPackages = new Set([
  '@agimon-ai/po-codemode',
  '@agimon-ai/po-mode',
  '@agimon-ai/po-space',
  // Source evidence only. Core grants media separately from transaction participation.
  '@agimon-ai/po-voice',
  '@agimon-ai/po-help',
  // Lets a workflow step name a preset; it grants no transaction cells.
  '@agimon-ai/po-workflow',
]);

// Workspace storage trust never grants access to transaction cells.
export async function participantAdmissions(
  entries: readonly LiveServerPackageEntry[],
  files: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
) {
  const admitted = new Map<string, StorageSource>();
  for (const { packageName, module, url } of entries) {
    if (!participantPackages.has(packageName)) continue;
    const specifier = packageName + '/extensions/server';
    const source =
      optionalPackageEntry(specifier, import.meta.url, environment) ??
      consumerPackageEntry(specifier, home, environment);
    const matches = async (entry: string | undefined) => {
      if (!entry) return false;
      const canonical = await files.canonicalPath(entry, BACKGROUND_CONTEXT);
      return canonical.ok && canonical.value === module;
    };
    // A separate runtime install can shadow the workflow built beside this CLI. Only the
    // executable's own checkout qualifies, never the workspace requesting a preset.
    if (
      (await matches(source)) ||
      ((!source || packageName === '@agimon-ai/po-workflow') &&
        (await matches(checkoutWorkspaceEntry(specifier, import.meta.url))))
    )
      admitted.set(packageName, { module, url });
  }
  return admitted;
}

export async function storageAdmissions(
  entries: readonly LiveServerPackageEntry[],
  files: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
  root: string,
  immutableRoot?: string,
) {
  // The bundle already checked manifest ownership, canonical containment and duplicate names.
  // The host, not a workspace manifest, decides which local roots may supply executable code.
  const trusted = await readTrustedWorkspaces(home);
  const workspace = trusted?.has(root) ? getOrThrow(await files.canonicalPath(root, BACKGROUND_CONTEXT)) : undefined;
  const admitted = new Map<string, StorageSource>();
  const payload = immutableRoot && (await files.canonicalPath(immutableRoot, BACKGROUND_CONTEXT));
  for (const { packageName, module, url } of entries) {
    if (isFixedHostPackage(packageName) || packageName === '@agimon-ai/po-mcp') {
      // Resolve fixed roots against this executable, and optional MCP from the host's own installed runtime.
      // A checkout build may also serve its own MCP copy, but never one the executable cannot reach.
      const specifier = packageName + '/extensions/server';
      const source =
        packageName === '@agimon-ai/po-mcp'
          ? (consumerPackageEntry(specifier, home, environment) ?? checkoutWorkspaceEntry(specifier, import.meta.url))
          : (optionalPackageEntry(specifier, import.meta.url, environment) ??
            checkoutPackageEntry(specifier, import.meta.url));
      const canonical = source && (await files.canonicalPath(source, BACKGROUND_CONTEXT));
      if (!canonical || !canonical.ok || canonical.value !== module) {
        // A separate immutable payload must own the exact fixed export, not just a matching name.
        if (!payload || !payload.ok || !isFixedHostPackage(packageName)) continue;
        const directory = cliHost.path.join(payload.value, 'node_modules', packageName);
        if (!module.startsWith(directory + cliHost.path.sep)) continue;
        const shipped = consumerPackageEntry(specifier, payload.value, {});
        if (!shipped) continue;
        const resolved = await files.canonicalPath(shipped, BACKGROUND_CONTEXT);
        if (!resolved.ok || resolved.value !== module) continue;
      }
      admitted.set(packageName, { module, url });
      continue;
    }
    // Bind the live import, not its build fingerprint. Environment assigns the caller's own namespace.
    if (workspace && module.startsWith(workspace + cliHost.path.sep)) {
      admitted.set(packageName, { module, url });
      continue;
    }
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(packageName)) continue;
    const installed = consumerPackageEntry(packageName + '/extensions/server', home, environment);
    if (!installed) continue;
    const canonical = await files.canonicalPath(installed, BACKGROUND_CONTEXT);
    if (canonical.ok && canonical.value === module) admitted.set(packageName, { module, url });
  }
  return admitted;
}

const textEncoder = new TextEncoder();
const sha256Hex = (value: string | Uint8Array): string => {
  const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? textEncoder.encode(value) : value);
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
};
const fingerprint = (value: string) => sha256Hex(value).slice(0, 32);
type BuildFields = Record<string, string | number>;
export interface BundlerServiceOptions {
  readonly recordBuild?: (fields: BuildFields) => void;
  readonly files?: FileSystem;
  readonly homeDirectory: string;
  readonly environment: Record<string, string | undefined>;
  /** The host database's dialect. Only its models and migrations are pinned and imported. Default `sqlite`. */
  readonly dbDialect?: DbModelDialect;
  /** Host config.yaml `database.models`, for packages that do not ship this dialect. */
  readonly databaseModels?: HostDatabaseModels;
  /** Installed host payload: import its packages in place without writing content snapshots beside them. */
  readonly immutableRoot?: string;
  /** One-shot discovery imports canonical entries in place, without publishing reload snapshots. */
  readonly readOnly?: boolean;
  /** Composes only the fixed host packages, on every load and reload, for this service's lifetime. */
  readonly safeMode?: boolean;
  /** Local builds are published by sync rather than a live package watcher. */
  readonly syncManaged?: () => boolean;
  /** Called after a root's compositions are resolved, so the caller can watch what they read. */
  readonly onCompositions?: (
    root: string,
    compositions: readonly ExtensionComposition[],
    packageRoots: readonly string[],
  ) => void | Promise<void>;
  /** Reports a package left out of a root's load, so one broken package never stops the rest. */
  readonly onNotice?: (message: string) => void;
  /** Optional custom ESM specifier resolver for server graph preflight. */
  readonly resolveServerGraphSpecifier?: ServerGraphResolver;
}

const MANIFEST_FIELDS = ['poServer', 'poWeb', 'poNative'] as const;

/** Whether any server, web or native block of a package manifest names the host scope (`global` before the rename). */
function declaresGlobalScope(manifest: Record<string, unknown>): boolean {
  return MANIFEST_FIELDS.some((field) => {
    const value = manifest[field];
    const blocks: unknown[] = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return blocks.some((block) => {
      const scopes = (block as { scopes?: unknown } | null)?.scopes;
      return Array.isArray(scopes) && (scopes.includes('host') || scopes.includes('global'));
    });
  });
}

interface SavedApiInput {
  readonly readContext?: import('@agimon-ai/po-core/serverPlugin').AdmittedSessionReadContext;
  readonly path: typeof cliHost.path;
  readonly sessionId: string;
  readonly cwd: string;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly files: FileSystem;
  readonly request: Request;
  readonly childRunSummaries?: readonly { runId: string; agent?: string; state?: 'completed' | 'failed' | 'stopped' }[];
}

type SavedApiLoader = (input: SavedApiInput) => Promise<Response>;

export interface RootSelection {
  readonly root: string;
  readonly preset: string;
  readonly activeLayers: string[];
}

interface RootMcp {
  readonly candidates: McpPluginCandidate[];
  readonly entries: LiveMcpPluginEntry[];
}

interface RootMemo {
  compositions?: Promise<ExtensionComposition[]>;
  selection?: RootSelection;
  packageEntries?: Promise<LiveServerPackageEntry[]>;
  mcp?: Promise<RootMcp>;
  sessionDiscovery?: Promise<void>;
}

/** One root's package roots per preset and per named layer, from the entries load that started last. */
interface PreparedRoots {
  readonly desktopBuild?: { home: string; original: string; install: string };
  readonly serverModules: ReadonlySet<string>;
  readonly entries: LiveServerPackageEntry[];
  readonly inventory: ServerProviderInventory;
  readonly inputs: ReadonlyMap<string, string>;
  readonly dirty: Set<string>;
  readonly roots: { preset: string | undefined; roots: string[] }[];
  /** Package roots each non-default layer selects, so a session can mount a layer its preset does not. */
  readonly layerRoots: ReadonlyMap<string, readonly string[]>;
}

/**
 * Process-level owner of what Po compiles and loads: content-addressed package URLs, the
 * live module cache, the poison set, per-scope reload tracking, and a per-root memo of the
 * compositions and entries a root selects. Every reader shares one computation until
 * `invalidate`; the caller decides when (a finished sync or a watched change).
 */
export function createBundlerService(options: BundlerServiceOptions) {
  /** Mutable packages get content-addressed URLs; the host's installed payload imports in place. */
  const packageUrls: PackageUrls = options.readOnly
    ? {
        urlFor: async (entry) => pathToFileURL(entry).href,
        contractUrls: async (contract) => ({ contract: pathToFileURL(contract).href }),
        contentRevisionFor: async () => null,
      }
    : createPackageUrls({
        immutableRoot: options.immutableRoot,
        files: options.files,
        onNotice: options.onNotice,
      });
  const pin = options.environment.PO_SERVER_PACKAGES_SHA256;
  const readPrepared =
    options.files &&
    options.immutableRoot &&
    ((options.environment.PO_IMMUTABLE_INSTALL === '1' && pin && /^[a-f0-9]{64}$/u.test(pin)) ||
      (options.environment.PO_DISTRIBUTION === 'desktop' &&
        options.environment.PO_DESKTOP_PREBUILT === cliHost.path.join(options.immutableRoot, 'prebuilt', '.po'))) &&
    !options.readOnly &&
    !options.safeMode &&
    !options.resolveServerGraphSpecifier
      ? preparedServerReader(
          options.files,
          globalPoConfigDirectory(options.homeDirectory, options.environment, cliHost.path),
          options.immutableRoot,
          options.environment.PO_IMMUTABLE_INSTALL === '1' ? (pin ?? '') : 'desktop',
        )
      : undefined;
  /** URLs whose live import timed out or threw; skipped by every loader until the content changes. */
  const poisoned = new Set<string>();
  /** Imports each content-addressed URL once, so a reload imports only what changed. */
  const importer = createLiveModuleCache(createSnapshotImporter(undefined, undefined, options.files));
  // A deferred install must never resolve a mutable migration path after admission.
  const pinDatabase = async (
    url: string,
    directory: string,
    { migrations, models, bundledData }: { migrations: string; models?: string; bundledData?: string },
  ) => {
    const files = options.files;
    // Metadata-only inventory readers have no executable migration capability.
    if (!files) return {};
    const snapshot = snapshotRootOf(url);
    const snapshotRoot = getOrThrow(await files.canonicalPath(snapshot ?? directory, BACKGROUND_CONTEXT));
    if (snapshot && snapshot !== snapshotRoot) throw new Error('Non-canonical migration snapshot');
    const pin = async (dist: string, externals: ExecutableExternals) => {
      const pinnedPath = await migrationEntry(files, snapshotRoot, dist);
      const pinnedUrl = pathToFileURL(pinnedPath).href;
      const sha256 = await executableGraphSha256(pinnedUrl, files, externals);
      const verify = async () => {
        for (const file of [fileURLToPath(url), pinnedPath]) {
          const canonical = getOrThrow(await files.canonicalPath(file, BACKGROUND_CONTEXT));
          if (canonical !== file || !canonical.startsWith(snapshotRoot + cliHost.path.sep))
            throw new Error('Executable escapes migration snapshot');
        }
        await verifyExecutableGraph(pinnedUrl, sha256, files, externals);
      };
      return {
        url: pinnedUrl,
        sha256,
        verify,
        load: async () => {
          await verify();
          return importer(pinnedUrl);
        },
      };
    };
    const history = await pin(migrations, 'host');
    const tables = models === undefined ? undefined : await pin(models, 'package');
    // Only overlapping consumers of this exact pin share verification and import.
    // Later loads must recheck the executable graph, including after a failure.
    let pendingModels: Promise<unknown> | undefined;
    return {
      migrationSnapshot: Object.freeze({
        serverUrl: url,
        migrationUrl: history.url,
        migrationSha256: history.sha256,
        snapshotRoot,
        verify: history.verify,
        ...(bundledData !== undefined && { bundledData }),
      }),
      loadMigrations: history.load,
      ...(tables && {
        loadModels: () =>
          (pendingModels ??= tables.load().finally(() => {
            pendingModels = undefined;
          })),
      }),
    };
  };
  const dbDialect = options.dbDialect ?? 'sqlite';
  /** The approved host models for a package, or why it cannot start. It never falls back to another dialect. */
  const overrideDatabase = async (
    url: string,
    { packageName, migrations }: { packageName: string; migrations?: PoServerMigrationsManifest },
  ) => {
    try {
      const admitted = await admitDatabaseModels(options.databaseModels!, packageName, migrations);
      const { digest, dialect, checksums, directory, migrationUrl, sha256, verify } = admitted;
      return {
        databaseOverride: Object.freeze({ dialect, checksums, digest }),
        migrationSnapshot: Object.freeze({
          serverUrl: url,
          migrationUrl,
          migrationSha256: sha256,
          snapshotRoot: directory,
          verify,
        }),
        loadMigrations: admitted.loadMigrations,
        loadModels: admitted.loadModels,
      };
    } catch (error) {
      return { graphError: error instanceof Error ? error.message : String(error) };
    }
  };
  /** The modules this host's dialect needs, or why the package cannot run here. */
  const databaseArtifacts = (
    { packageName, migrations }: { packageName: string; migrations?: PoServerMigrationsManifest },
    data: Readonly<Record<string, string>> = {},
  ) => {
    if (!migrations) return undefined;
    if (dbDialect === 'postgres' && hasModelBinding(options.databaseModels, packageName)) return 'override';
    if (migrations.version === 1) return { migrations: migrations.dist, bundledData: data.combined };
    const artifacts = migrations.dialects[dbDialect];
    if (artifacts) return { migrations: artifacts.migrations, models: artifacts.models, bundledData: data[dbDialect] };
    return {
      graphError: `${packageName} stores data but ships no ${dbDialect} model (it supports ${Object.keys(migrations.dialects).join(', ')}). Use one of those databases, or ask its author to support ${dbDialect}`,
    };
  };
  /** The package identities each mounted global and workspace scope last loaded. */
  const reloadCheck = createPackageReloadCheck();
  const observed = new Map<string, PoServerScope>();
  const generations = new Map<string, AppliedGenerationMap<LiveServerPackageEntry>>();
  const alternates = new Map<string, Map<string, LiveServerPackageEntry>>();
  const imports = new WeakMap<object, BuildFields>();
  const reusedBundles = new WeakSet<LoadedServerPackages>();
  let commitGeneration = 0;
  // Keep diagnostics outside the declaration itself: it may be frozen, verified, or reused across scopes.
  const recordImports = async (
    root: string,
    scope: PoApiScope,
    watchGeneration: number,
    bundle: LoadedServerPackages,
  ) => {
    const record = options.recordBuild;
    if (!record) return;
    const canonical = await options.files?.canonicalPath(root, BACKGROUND_CONTEXT).catch(() => undefined);
    const rootFingerprint = fingerprint(canonical?.ok ? canonical.value : cliHost.path.resolve(root));
    for (const { declaration, plugin } of bundle.packages) {
      const { packageName, contentRevision } = declaration;
      const url = (declaration as LiveServerPackageEntry).url;
      const snapshot = url.split(/[?#]/, 1)[0]?.match(/\/\.po-snapshots\/([a-f0-9]{32}(?:[a-f0-9]{32})?)\//)?.[1];
      const source = {
        rootFingerprint,
        urlFingerprint: fingerprint(url),
        watchGeneration,
        ...(snapshot && { snapshot }),
        ...(contentRevision && /^[a-f0-9]{64}$/.test(contentRevision) && { contentHash: contentRevision }),
      };
      const fields: BuildFields = {
        packageName: /^(?:@[\w.-]+\/)?[\w.-]+$/.test(packageName) ? packageName : fingerprint(packageName),
        scope,
        ...source,
      };
      fields.build = registerBuildSource(declaration, plugin, source, (selection) =>
        record({ ...fields, ...selection }),
      );
      imports.set(declaration, fields);
      record({ ...fields, outcome: 'imported' });
    }
  };
  const authorities = new WeakMap<LiveServerPackageEntry, number>();
  const savedLoaders = new WeakMap<PoApiContract, { root: string; load: SavedApiLoader }>();
  const participantSources = new WeakMap<readonly LiveServerPackageEntry[], ReadonlyMap<string, StorageSource>>();
  const trustedSources = new WeakMap<readonly LiveServerPackageEntry[], ReadonlyMap<string, StorageSource>>();
  const memos = new Map<string, RootMemo>();
  /**
   * Kept outside the memo, because a watched change invalidates while other scope checks are
   * between awaiting `packageEntries` and reading `packageRoots`; they keep the roots that load
   * prepared until a newer load replaces them.
   */
  const preparedRoots = new Map<string, PreparedRoots>();
  const fingerprints = new Map<string, DiReactiveCell<{ code: string; state: string }>>();
  const digest = (input: unknown) => fingerprint(JSON.stringify(input));
  const memoFor = (root: string): RootMemo => {
    let memo = memos.get(root);
    if (memo === undefined) {
      memo = {};
      memos.set(root, memo);
    }
    return memo;
  };
  const hasGraphError = (entry: LiveServerPackageEntry): boolean => entry.graphError !== undefined;
  /** A pending load shared by every reader; a failed or non-retainable one is dropped so the next reader retries. */
  const shared = <T>(
    read: () => Promise<T> | undefined,
    write: (value: Promise<T> | undefined) => void,
    load: () => Promise<T>,
    shouldRetain?: (value: T) => boolean,
  ) => {
    const existing = read();
    if (existing !== undefined) return existing;
    const loading = load();
    write(loading);
    loading.then(
      (value) => {
        if (shouldRetain && !shouldRetain(value) && read() === loading) write(undefined);
      },
      () => {
        if (read() === loading) write(undefined);
      },
    );
    return loading;
  };

  /**
   * Every composition the root's config can select, one per preset, resolved live.
   * A package sync has not prepared yet is left out with a diagnostic.
   */
  const compositions = (root: string): Promise<ExtensionComposition[]> => {
    const memo = memoFor(root);
    return shared(
      () => memo.compositions,
      (value) => (memo.compositions = value),
      () =>
        rootCompositions({
          root,
          homeDirectory: options.homeDirectory,
          environment: options.environment,
          tolerateUnsynced: true,
          discoverEmptyHome: options.readOnly === true,
          safeMode: options.safeMode === true,
        }),
    );
  };

  const defaultSelection = async (root: string): Promise<RootSelection> => {
    const memo = memoFor(root);
    if (memo.selection === undefined) {
      const config = await readPresetsConfig(cliHost.files(root), root, BACKGROUND_CONTEXT, {
        homeDirectory: options.homeDirectory,
        environment: options.environment,
        path: cliHost.path,
      });
      const preset = config.defaultPreset;
      const empty = options.readOnly && !Object.keys(config.preset).length && !Object.keys(config.layers).length;
      memo.selection = { root, preset, activeLayers: empty ? [] : resolveLayers(config, preset) };
    }
    return memo.selection;
  };

  /** The root's server package entries, each with the URL its current package content imports from. */
  // Projections are tied to the exact inventories that were compared. Never apply a
  // startup decision to a later sync or to a newly approved session selection.
  const projections = new WeakMap<Promise<LiveServerPackageEntry[]>, Promise<LiveServerPackageEntry[]>>();
  const packageEntries = (root: string, scope?: PoApiScope): Promise<LiveServerPackageEntry[]> => {
    const raw = readPackageEntries(root, true);
    return scope === 'session' ? raw : (projections.get(raw) ?? raw);
  };
  const readPackageEntries = (root: string, retryInvalidation: boolean): Promise<LiveServerPackageEntry[]> => {
    const memo = memoFor(root);
    // Cold discovery has no previous generation to serve during a build. Keep retries
    // inside the shared read and discard the entire candidate on every fence failure.
    const discover = (load: () => Promise<LiveServerPackageEntry[]>) => async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await load();
        } catch (error) {
          if (!(error instanceof PackagePublicationError) || preparedRoots.has(root) || attempt >= 5) throw error;
          await cliHost.sleep(100 * 2 ** attempt);
          if (memos.get(root) !== memo) throw error;
        }
      }
    };
    return shared(
      () => memo.packageEntries,
      (value) => (memo.packageEntries = value),
      discover(async () => {
        const prior = preparedRoots.get(root);
        let cell = fingerprints.get(root);
        if (!cell) {
          cell = new DiReactiveCell(0, { code: '', state: '' });
          fingerprints.set(root, cell);
        }
        const expected = cell.read();
        const [selected] = await Promise.all([compositions(root), defaultSelection(root)]);
        const shippedPackages = await catalogPackageNames(options.environment);
        const manifests = new Map<string, Promise<boolean>>();
        const roots = await Promise.all(
          selected.map(async (composition) => ({
            preset: composition.preset?.name,
            roots: await compositionPackageRoots([composition], options.files, manifests),
          })),
        );
        await options.onCompositions?.(root, selected, [...new Set(roots.flatMap((entry) => entry.roots))]);
        const layerRoots = new Map<string, string[]>();
        for (const selection of selected.flatMap((composition) => composition.selections)) {
          if (selection.outcome !== 'resolved' || !selection.path || selection.layer === 'default') continue;
          const packageRoot = await packageRootOf(selection.path, options.files, manifests);
          if (packageRoot === undefined) continue;
          const known = layerRoots.get(selection.layer) ?? [];
          if (!known.includes(packageRoot)) layerRoots.set(selection.layer, [...known, packageRoot]);
        }
        const directories = [...new Set(roots.flatMap((item) => item.roots))];
        const fence = () => packageFence(directories, options.readOnly ? undefined : options.files);
        const baseline = await fence();
        const synced = prior ? undefined : await readPrepared?.(root, selected, directories, baseline);
        const { candidates, inventory } =
          synced?.bundle ?? (await serverPackageBundle(selected, options.onNotice, options.files));
        if (synced) options.onNotice?.('Using prepared server packages: ' + String(candidates.length) + ' entries.');
        // A preset edit can reselect yesterday's dist before sync has even started. Check only
        // newly visible, sync-stamped packages. Existing generations and manual builds stay live.
        const previous = preparedRoots.get(root)?.serverModules;
        const deferred = new Set<string>();
        if (previous && options.syncManaged?.()) {
          const added = candidates.filter(({ module }) => !previous.has(module));
          if (added.length) {
            const home = globalPoConfigDirectory(options.homeDirectory, options.environment, cliHost.path);
            const stamps = await readLocalBuildStamps(home);
            for (const { declaration, module } of added) {
              const stamp = stamps[declaration.packageDir];
              if (typeof stamp !== 'string' || stamp === (await localBuildStamp(declaration.packageDir))) continue;
              deferred.add(module);
              options.onNotice?.(declaration.packageName + ': waiting for po sync to rebuild stale local output.');
            }
          }
        }
        const ready = candidates.filter(({ module }) => !deferred.has(module));
        const inputs = new Map(
          ready.map(({ module, declaration }) => [
            module,
            digest([declaration, shippedPackages?.has(declaration.packageName), baseline.get(declaration.packageDir)]),
          ]),
        );
        const reusable = new Map(
          prior?.entries
            .filter(
              (entry) =>
                entry.effectiveSnapshotRoot &&
                !prior.dirty.has(entry.packageName) &&
                inputs.get(entry.module) === prior.inputs.get(entry.module),
            )
            .map((entry) => [entry.module, entry]),
        );
        const prepared = await Promise.all(
          ready
            .filter(({ module }) => !reusable.has(module))
            .map(async ({ declaration, module, owners }) => {
              let apiContract: PoApiContract | undefined;
              let pairedServer: string | undefined;
              const packageManifest = await manifestOf(declaration.packageDir);
              const readBrain = (key: 'poWeb' | 'poNative') => {
                const block = packageManifest?.[key];
                if (block === null || typeof block !== 'object' || Array.isArray(block)) return undefined;
                const brain = (block as Record<string, unknown>).brain;
                const parsed = parseWebMetadata(brain);
                if (brain !== undefined && parsed === undefined)
                  options.onNotice?.(`${declaration.packageName}: invalid ${key}.brain metadata unavailable`);
                return parsed;
              };
              const webMetadata = readBrain('poWeb');
              const nativeMetadata = readBrain('poNative');
              const server = packageManifest?.poServer;
              if (options.files && server && typeof server === 'object' && 'contracts' in server) {
                const unavailable = (reason: string) =>
                  options.onNotice?.(declaration.packageName + ': API contract unavailable (' + reason + ')');
                const contracts = server.contracts;
                const entry =
                  contracts && typeof contracts === 'object' && 'dist' in contracts ? contracts.dist : undefined;
                if (typeof entry !== 'string') unavailable('Missing contract entry');
                else {
                  if (!entry.startsWith('./') || entry.includes('..') || /[\\%?#]/u.test(entry))
                    throw new Error('Invalid contract entry');
                  const built = await options.files.canonicalPath(
                    cliHost.path.join(declaration.packageDir, entry),
                    BACKGROUND_CONTEXT,
                  );
                  if (!built.ok && built.error.code === 'not_found') unavailable('Missing contract entry');
                  else {
                    const file = getOrThrow(built);
                    const canonicalRoot = getOrThrow(
                      await options.files.canonicalPath(declaration.packageDir, BACKGROUND_CONTEXT),
                    );
                    if (file !== cliHost.path.join(canonicalRoot, entry))
                      throw new Error('Contract escapes package or is not canonical');
                    // Pin before importing. Only absent contracts or unpaired entries can resolve independently.
                    const pinned = await packageUrls.contractUrls(file, canonicalRoot, module);
                    pairedServer = pinned.server;
                    const contractModule = (await importer(pinned.contract)) as {
                      default?: unknown;
                      loadSavedSessionApi?: SavedApiLoader;
                    };
                    try {
                      apiContract = parseApiContract(contractModule.default);
                      // Immutable installations import both files in place; mutable builds require a paired snapshot.
                      if (
                        (pairedServer || pinned.contract === pathToFileURL(file).href) &&
                        typeof contractModule.loadSavedSessionApi === 'function'
                      )
                        savedLoaders.set(apiContract, {
                          root: declaration.packageDir,
                          load: contractModule.loadSavedSessionApi,
                        });
                    } catch (error) {
                      unavailable(error instanceof Error ? error.message : String(error));
                    }
                  }
                }
              }
              const url = pairedServer ?? (await packageUrls.urlFor(module));
              const pinnedRoot = snapshotRootOf(url);
              if (
                options.files &&
                pinnedRoot &&
                JSON.stringify(await manifestOf(pinnedRoot)) !== JSON.stringify(packageManifest)
              )
                throw new FileError({
                  code: 'not_found',
                  message: 'Package changed during discovery',
                  path: declaration.packageDir,
                });
              const graphPreflight = options.files
                ? (synced?.graphs.get(url) ??
                  (await preflightServerGraph(url, declaration.packageDir, {
                    files: options.files,
                    expectedPackageName: declaration.packageName,
                    resolveSpecifier: options.resolveServerGraphSpecifier,
                  })))
                : undefined;
              if (graphPreflight && !graphPreflight.ok)
                options.onNotice?.(
                  `${declaration.packageName}: server graph preflight failed (${graphPreflight.graphError})`,
                );
              // The CLI supplies its required baseline directly, even without a selected preset.
              const database =
                declaration.packageName === '@agimon-ai/po-cli'
                  ? undefined
                  : databaseArtifacts(declaration, graphPreflight?.ok ? graphPreflight.migrationData : undefined);
              const pinnedMigration =
                database &&
                (database === 'override'
                  ? await overrideDatabase(url, declaration)
                  : 'graphError' in database
                    ? database
                    : await pinDatabase(url, declaration.packageDir, database));
              return {
                pinnedMigration,
                graphPreflight,
                apiContract,
                packageVersion: typeof packageManifest?.version === 'string' ? packageManifest.version : undefined,
                webMetadata,
                nativeMetadata,
                declaration,
                module,
                owners,
                url,
              };
            }),
        );
        const revisions =
          synced && prepared.every(({ url }) => synced.revisions.has(url))
            ? synced.revisions
            : await packageUrls.contentRevisionsFor?.(prepared.map((item) => item.url));
        const measured: LiveServerPackageEntry[] = await Promise.all(
          prepared.map(
            async ({
              apiContract,
              packageVersion,
              webMetadata,
              nativeMetadata,
              declaration,
              module,
              owners,
              url,
              pinnedMigration,
              graphPreflight,
            }) => {
              const contentRevision =
                revisions !== undefined ? (revisions.get(url) ?? null) : await packageUrls.contentRevisionFor(url);
              return {
                apiContract,
                ...(packageVersion === undefined ? {} : { packageVersion }),
                ...(webMetadata === undefined ? {} : { webMetadata }),
                ...(nativeMetadata === undefined ? {} : { nativeMetadata }),
                packageName: declaration.packageName,
                origin:
                  isFixedHostPackage(declaration.packageName) || shippedPackages?.has(declaration.packageName)
                    ? 'po'
                    : shippedPackages === undefined
                      ? 'unknown'
                      : 'personal',
                entry: declaration.entry,
                module,
                url,
                contentRevision,
                effectiveBuildIdentity: effectiveBuildIdentity({ contentRevision, moduleUrl: url }),
                effectiveSnapshotRoot: snapshotRootOf(url) ?? null,
                scopes: declaration.scopes,
                ...(pinnedMigration && {
                  migrations: declaration.migrations,
                  ...pinnedMigration,
                }),
                ...(declaration.provides === undefined ? {} : { provides: declaration.provides }),
                ...(graphPreflight?.ok && graphPreflight.serverGraph !== undefined
                  ? { serverGraph: graphPreflight.serverGraph }
                  : {}),
                ...(graphPreflight && !graphPreflight.ok ? { graphError: graphPreflight.graphError } : {}),
                owners,
                // A manifest alone cannot make Po fatal: only a fixed host package may be required.
                required: declaration.required === true && isFixedHostPackage(declaration.packageName),
              };
            },
          ),
        );
        const byModule = new Map(measured.map((entry) => [entry.module, entry]));
        const entries = ready.map(({ module, owners }) => byModule.get(module) ?? { ...reusable.get(module)!, owners });
        if (options.files) {
          const home = globalPoConfigDirectory(options.homeDirectory, options.environment, cliHost.path);
          participantSources.set(
            entries,
            await participantAdmissions(entries, options.files, home, options.environment),
          );
          const admissions = await storageAdmissions(
            entries,
            options.files,
            home,
            options.environment,
            root,
            options.immutableRoot,
          );
          trustedSources.set(entries, admissions);
          for (const entry of entries)
            authorities.set(
              entry,
              Number(admissions.has(entry.packageName)) |
                (participantSources.get(entries)?.has(entry.packageName) ? 2 : 0),
            );
        }
        // A package may be unchanged while its selection or trust has changed. Publish both
        // fingerprints against the same Effect cell and keep failed candidates retryable.
        const after = await fence();
        for (const [directory, stamp] of baseline)
          if (after.get(directory) !== stamp)
            throw new PackagePublicationError({
              code: 'not_found',
              message: 'Package publication changed',
              path: directory,
            });
        if (memos.get(root) !== memo || cell.read() !== expected) {
          const current = preparedRoots.get(root);
          if (current && current !== prior) return current.entries;
          // A watcher can invalidate the selection while discovery is reading it. Join the
          // new memo once, never publishing the superseded candidate or retrying a write.
          if (prior && retryInvalidation && memos.get(root) !== memo) return readPackageEntries(root, false);
          if (prior) throw new FileError({ code: 'not_found', message: 'Superseded package inventory', path: root });
          return entries;
        }
        if (!entries.some(hasGraphError)) {
          const code = digest(entries.map((e) => [e.module, e.url, e.contentRevision]));
          const state = digest([entries.map(packageIdentity), inventory, roots, [...layerRoots], [...inputs]]);
          const changed =
            code !== expected.value.code
              ? cell.replace(expected.generation, expected.generation + 1, { code, state })
              : state !== expected.value.state &&
                cell.commit(expected.generation, { code, state }, expected.dataRevision);
          if (changed)
            preparedRoots.set(root, {
              desktopBuild: synced?.desktopBuild,
              entries,
              inventory,
              inputs,
              dirty: new Set(),
              roots,
              layerRoots,
              serverModules: new Set(entries.map(({ module }) => module)),
            });
          else if (prior) {
            prior.dirty.clear();
            return prior.entries;
          }
        }
        return entries;
      }),
      (entries) => entries.every((entry) => !hasGraphError(entry)),
    );
  };

  const manifestOf = async (packageRoot: string): Promise<Record<string, unknown> | undefined> => {
    if (!options.files) return undefined;
    const text = await options.files.readTextFile(cliHost.path.join(packageRoot, 'package.json'), BACKGROUND_CONTEXT);
    if (!text.ok) return undefined;
    try {
      return JSON.parse(text.value) as Record<string, unknown>;
    } catch (error) {
      options.onNotice?.(`'${packageRoot}' manifest is not JSON: ${String(error)}`);
      return undefined;
    }
  };
  /** The root's MCP plugin candidates and their entries with current URLs. */
  const mcpEntries = (root: string): Promise<RootMcp> => {
    const memo = memoFor(root);
    return shared(
      () => memo.mcp,
      (value) => (memo.mcp = value),
      async () => {
        const candidates = await mcpPluginCandidates(await compositions(root), options.files);
        const entries: LiveMcpPluginEntry[] = [];
        for (const { declaration, module, owners } of candidates)
          entries.push({
            packageName: declaration.packageName,
            ...(declaration.ui === undefined ? {} : { widgets: declaration.ui.widgets }),
            entry: declaration.entry,
            module,
            url: await packageUrls.urlFor(module),
            owners,
          });
        return { candidates, entries };
      },
    );
  };

  /**
   * What a global or workspace scope loads: one identity per server package entry in that scope.
   * Compare effective eligibility, not preset names or layer order. A changed permission
   * still requires reconciliation even when the executable URL did not change.
   */
  const packageIdentity = (entry: LiveServerPackageEntry) => ({
    module: entry.module,
    url: entry.url,
    packageName: entry.packageName,
    authority: authorities.get(entry) ?? 0,
    contentRevision: entry.contentRevision,
    // Scope baselines only compare these identities. Do not retain a full copy of every API contract per workspace.
    structural: digest([entry.entry, entry.migrations, entry.apiContract, entry.provides]),
    election: JSON.stringify(entry.owners),
    selection: JSON.stringify([entry.required, entry.origin]),
    reactive: JSON.stringify(entry.scopes),
    presentation: digest([entry.webMetadata, entry.nativeMetadata]),
  });
  const selectedEntries = async (root: string, scope: PoApiScope, entries: readonly LiveServerPackageEntry[]) => {
    const selection = await defaultSelection(root);
    return entries.filter(
      (entry) => entry.scopes.includes(scope) && entry.owners.some((owner) => isOwnerSelected(owner, selection)),
    );
  };
  const selectedEntriesCached = (root: string, scope: PoApiScope, entries: readonly LiveServerPackageEntry[]) => {
    const selection = memoFor(root).selection;
    return entries.filter(
      (entry) =>
        entry.scopes.includes(scope) &&
        (selection === undefined || entry.owners.some((owner) => isOwnerSelected(owner, selection))),
    );
  };

  // Use the serving recipe, not the inventory candidate, even after a partial or aborted swap.
  const recordGenerations = (
    key: string,
    applied: AppliedGenerationMap<LiveServerPackageEntry>,
    packages?: ReadonlySet<string>,
  ) => {
    generations.set(key, applied);
    return reloadCheck.commit(
      key,
      [...applied.values()].flatMap((item) => (item.entry ? [packageIdentity(item.entry)] : [])),
      undefined,
      packages,
    );
  };

  return {
    packageIdentity,
    recordImports,
    recordLookup: (bundle: LoadedServerPackages, reused: boolean) => {
      if (!options.recordBuild) return;
      if (reused) {
        if (reusedBundles.has(bundle)) return;
        reusedBundles.add(bundle);
      } else reusedBundles.delete(bundle);
      for (const { declaration } of bundle.packages) {
        const fields = imports.get(declaration);
        if (fields) options.recordBuild?.({ ...fields, outcome: reused ? 'cache_reuse' : 'cache_load' });
      }
    },
    packageUrls,
    poisoned,
    importer,
    compositions,
    defaultSelection,
    trustedParticipantSources: (entries: readonly LiveServerPackageEntry[]) => participantSources.get(entries),
    trustedStorageSources: (entries: readonly LiveServerPackageEntry[]) => trustedSources.get(entries),
    desktopBuild: (root: string) => preparedRoots.get(root)?.desktopBuild,
    packageEntries,
    /** Cold start only. Compare pinned manifests before the first server plugin import. */
    async startupPlugins(globalRoot: string, workspaces: readonly { id: string; root: string }[]) {
      const pending = readPackageEntries(globalRoot, true);
      const host = await pending;
      const inventories: (StartupInventory & { pending: Promise<LiveServerPackageEntry[]> })[] = [
        { pending, entries: host, selection: await defaultSelection(globalRoot), level: 'host', ownerId: 'host' },
      ];
      const inputs = await Promise.all(
        workspaces.map(async ({ root, id }) => {
          try {
            const pending = readPackageEntries(root, true);
            return {
              pending,
              entries: await pending,
              selection: await defaultSelection(root),
              level: 'workspace' as const,
              ownerId: id,
            };
          } catch (error) {
            options.onNotice?.(`Workspace '${root}' plugin inventory unavailable: ${String(error)}`);
            return undefined;
          }
        }),
      );
      for (const input of inputs) if (input) inventories.push(input);
      // A local workspace's storage trust is not permission to replace host code.
      // Only a build independently resolved by this host can displace its selection.
      const admitted = new Set(host);
      const files = options.files;
      if (files) {
        const home = globalPoConfigDirectory(options.homeDirectory, options.environment, cliHost.path);
        const shared = [
          ...new Set(
            inventories.flatMap(({ entries }) =>
              entries
                .filter((entry) => entry.scopes.includes('host') && !isFixedHostPackage(entry.packageName))
                .map((entry) => entry.packageName),
            ),
          ),
        ];
        await Promise.all(
          shared.map(async (name) => {
            if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) return;
            const specifier = name + '/extensions/server';
            const source =
              consumerPackageEntry(specifier, home, options.environment) ??
              checkoutWorkspaceEntry(specifier, import.meta.url);
            if (!source) return;
            const canonical = await files.canonicalPath(source, BACKGROUND_CONTEXT);
            if (canonical.ok)
              for (const { entries } of inventories)
                for (const entry of entries)
                  if (entry.packageName === name && entry.module === canonical.value) admitted.add(entry);
          }),
        );
      }
      const graph = selectStartupPlugins(
        inventories,
        (entry) =>
          admitted.has(entry) &&
          !isFixedHostPackage(entry.packageName) &&
          entry.packageName !== '@agimon-ai/po-mcp' &&
          !participantPackages.has(entry.packageName),
      );
      for (const { entries, pending } of inventories) {
        const projected = entries.map((entry) => graph.project(entry));
        if (projected.every((entry, i) => entry === entries[i])) continue;
        const storage = trustedSources.get(entries);
        const participants = participantSources.get(entries);
        if (storage) trustedSources.set(projected, storage);
        if (participants) participantSources.set(projected, participants);
        for (const entry of projected) {
          const source = storage?.get(entry.packageName);
          if (source && source.module === entry.module && source.url === entry.url && !authorities.has(entry))
            authorities.set(entry, 1);
        }
        projections.set(pending, Promise.resolve(projected));
      }
      return { entries: graph.entries, registrationOwners: graph.registrationOwners };
    },
    async readDormantApi(
      root: string,
      selection: PoOwnerSelection,
      basePath: string,
      input: Omit<SavedApiInput, 'childRunSummaries'>,
      current: () => boolean,
      readRuns?: () => Promise<SavedApiInput['childRunSummaries']>,
    ): Promise<Response | undefined> {
      const { request } = input;
      if (request.method !== 'GET' || request.signal.aborted || !current()) return undefined;
      const memo = memoFor(root);
      const valid = () => !request.signal.aborted && memos.get(root) === memo && current();
      const entries = await readPackageEntries(root, true);
      const matches = entries.filter(
        (entry) =>
          entry.scopes.includes('session') &&
          entry.owners.some((owner) => isOwnerSelected(owner, selection)) &&
          entry.apiContract?.http.some((route) => route.scope === 'session' && route.basePath === basePath),
      );
      const entry = matches[0];
      if (!valid() || matches.length !== 1 || !entry?.apiContract) return undefined;
      const load = savedLoaders.get(entry.apiContract)?.load;
      if (!load) return undefined;
      const parts = new URL(request.url).pathname.split('/');
      const admitted = entry.apiContract.http.some((route) => {
        if (
          route.scope !== 'session' ||
          route.basePath !== basePath ||
          route.method !== 'GET' ||
          route.authentication !== 'owner'
        )
          return false;
        const template = route.path.split('/');
        return (
          template.length === parts.length &&
          template.every((part, i) => part === parts[i] || (/^\{\w+\}$/.test(part) && !!parts[i]))
        );
      });
      if (!admitted) return undefined;
      if (snapshotRootOf(entry.url)) await verifySnapshot(entry.url, input.files);
      if (!valid()) return undefined;
      const url = new URL(request.url);
      let payload: SavedApiInput = input;
      if (basePath === 'team' && url.pathname === '/runs' && url.search === '?preview=1') {
        if (!readRuns || entry.packageName !== '@agimon-ai/po-team') return undefined;
        const specifier = entry.packageName + '/extensions/server';
        const source =
          consumerPackageEntry(
            specifier,
            globalPoConfigDirectory(options.homeDirectory, options.environment, cliHost.path),
            options.environment,
          ) ?? checkoutWorkspaceEntry(specifier, import.meta.url);
        if (!source) return undefined;
        const canonical = await input.files.canonicalPath(source, BACKGROUND_CONTEXT);
        if (!canonical.ok || canonical.value !== entry.module || !valid()) return undefined;
        const childRunSummaries = await readRuns();
        if (!valid() || !childRunSummaries) return undefined;
        payload = { ...input, childRunSummaries };
      }
      const result = await load(payload);
      if (valid()) return result;
      await result.body?.cancel();
      return undefined;
    },
    expectedServiceProviders: (
      root: string,
      contractName: string,
      selection: PoOwnerSelection,
    ): PoExpectedServiceProvidersResult => {
      const prepared = preparedRoots.get(root);
      if (prepared === undefined) {
        return {
          status: 'unknown',
          reason: `Server bundle inventory for '${root}' has not been prepared yet.`,
        };
      }
      return resolveExpectedServiceProviders(prepared.inventory, contractName, selection);
    },
    mcpEntries,
    // Share the entire discovery budget, including a terminal failure, until invalidation.
    // Plugin loading, installation and reconciliation stay outside the retry.
    discoverSessionEntries(root: string): Promise<void> {
      const memo = memoFor(root);
      const discover = async () => {
        // Let both reads finish before replacing the memo, but fail fast on any other error.
        let missing: FileError | undefined;
        const unavailable = (error: unknown) => {
          if (!(error instanceof FileError && error.code === 'not_found')) throw error;
          missing ??= error;
        };
        await Promise.all([packageEntries(root).catch(unavailable), mcpEntries(root).catch(unavailable)]);
        return missing;
      };
      return (memo.sessionDiscovery ??= discover().then(async (missing) => {
        if (!missing) return;
        if (memos.get(root) !== memo) throw missing;
        memos.set(root, { sessionDiscovery: memo.sessionDiscovery });
        const failure = await discover();
        if (failure) throw failure;
      }));
    },
    /**
     * Every package root the root's config can select, over all its presets or only `preset`'s plus the
     * session's approved `extraLayers`, as the latest `packageEntries` load prepared them; an `invalidate`
     * keeps them until the next load.
     */
    packageRoots: (root: string, preset?: string, extraLayers: readonly string[] = []): string[] => {
      const prepared = preparedRoots.get(root);
      if (prepared === undefined)
        throw new Error(`Package roots for '${root}' have not been prepared; await packageEntries first.`);
      return [
        ...new Set([
          ...prepared.roots
            // Unselected layers mount only where a session added them, never on a shared scope.
            .filter((entry) =>
              preset === undefined ? entry.preset !== UNSELECTED_LAYERS_PRESET : entry.preset === preset,
            )
            .flatMap((entry) => entry.roots),
          ...extraLayers.flatMap((layer) => prepared.layerRoots.get(layer) ?? []),
        ]),
      ];
    },
    /**
     * How the scope's current entries differ from what it last committed; with `filterPackages`, only those packages
     * are compared, so a targeted reload never picks up another package's pending change.
     */
    diffScope: async (
      key: string,
      root: string,
      scope: PoApiScope,
      filterPackages?: ReadonlySet<string>,
    ): Promise<ScopeChange> =>
      reloadCheck.diff(
        key,
        (await selectedEntries(root, scope, await packageEntries(root))).map(packageIdentity),
        filterPackages,
      ),
    observedScopes: () => [...observed.values()],
    retainedGenerations: () => [...alternates.values()].reduce((count, entries) => count + entries.size, 0),
    /** The scope owns notification lifetime. Re-read serving generations rather than replay stale reports. */
    observeScope(key: string, live: PoServerScope, publish: (superseded: readonly string[]) => void) {
      observed.set(key, live);
      const retained = new Map<string, LiveServerPackageEntry>();
      alternates.set(key, retained);
      live.setPublicationCoordinator({
        async onScopeMutation({ outcomes }) {
          const previous = generations.get(key);
          if (!previous || alternates.get(key) !== retained) return;
          const names = outcomes.map((item) => item.packageName);
          const targets = new Set(names);
          const serving = live.outcomes(names);
          const applied = buildServerAppliedGenerationMap(previous, [...retained.values()], serving, targets);
          for (const item of serving) {
            if (item.status === 'pending_initial' || item.status === 'active_with_pending_replacement') continue;
            if (
              !applied.get(item.packageName)?.entry ||
              applied.get(item.packageName)?.entry === retained.get(item.packageName)
            )
              retained.delete(item.packageName);
          }
          publish(recordGenerations(key, applied, targets));
        },
      });
    },
    /** Only explicitly serving builds count as committed imports. */
    commitScope: (
      key: string,
      root: string,
      scope: PoApiScope,
      bundle: LoadedServerPackages,
      live: PoServerScope,
      packages?: ReadonlySet<string>,
    ): readonly string[] => {
      const { entries } = bundle;
      // Only recordGenerations needs full identities, and only for the builds actually serving.
      const names = selectedEntriesCached(root, scope, entries)
        .map(({ packageName }) => packageName)
        .filter((name) => !packages || packages.has(name));
      const previous = generations.get(key) ?? new Map<string, never>();
      const outcomes = live.outcomes(names);
      const applied = buildServerAppliedGenerationMap(previous, entries, outcomes, packages);
      const retained = alternates.get(key);
      const candidates = new Map(entries.map((entry) => [entry.packageName, entry]));
      if (retained) {
        for (const name of retained.keys()) if (!applied.has(name)) retained.delete(name);
        for (const outcome of outcomes) {
          const name = outcome.packageName;
          const prior = previous.get(name)?.entry;
          const candidate = candidates.get(name);
          if (
            candidate &&
            (outcome.status === 'pending_initial' || outcome.status === 'active_with_pending_replacement')
          )
            retained.set(name, candidate);
          else if (!applied.get(name)?.entry) retained.delete(name);
          else if (prior && prior.url !== applied.get(name)?.entry?.url) retained.set(name, prior);
        }
      }
      const committed = (name: string) => candidates.has(name) && applied.get(name)?.entry === candidates.get(name);
      const superseded = recordGenerations(key, applied, packages);
      const generation = ++commitGeneration;
      for (const { declaration } of bundle.packages) {
        const name = declaration.packageName;
        if (!committed(name) || (packages && !packages.has(name))) continue;
        const fields = imports.get(declaration);
        if (fields) options.recordBuild?.({ ...fields, outcome: 'committed', commitGeneration: generation });
      }
      return superseded;
    },
    forgetScope: (key: string): void => {
      generations.delete(key);
      observed.delete(key);
      alternates.delete(key);
      reloadCheck.forget(key);
    },
    forgetRoot: (root: string): void => {
      memos.delete(root);
      preparedRoots.delete(root);
      fingerprints.delete(root);
    },
    /**
     * Fresh, uncached host approval measurement for a content-addressed plugin snapshot.
     * Binds approval to snapshot bytes, dependency graph, and mutable Po deps without changing `contentRevision`.
     */
    measureHostApproval: (url: string): Promise<HostApprovalMeasurement | null> =>
      packageUrls.measureHostApproval?.(url) ?? Promise.resolve(null),
    /** Freshly revalidates a snapshot's host approval identity; throws if missing or changed. */
    verifyHostApproval: async (url: string, expectedApprovalId: string): Promise<HostApprovalMeasurement> => {
      if (!packageUrls.verifyHostApproval) throw new Error('Host approval measurement is unavailable');
      return packageUrls.verifyHostApproval(url, expectedApprovalId);
    },
    /** Drops every root's memo; the next reader recomputes from disk. */
    invalidate: (packages?: ReadonlySet<string>): void => {
      for (const prior of preparedRoots.values())
        for (const entry of prior.entries)
          if (!packages || packages.has(entry.packageName)) prior.dirty.add(entry.packageName);
      memos.clear();
    },
    /**
     * The packages a root's default selection offers the global scope: each that declares the global scope,
     * and whether it has a global server entry there. Fixed host packages always come from the global composition.
     */
    globalPackages: async (
      root: string,
    ): Promise<
      { readonly name: string; readonly packageRoot: string; readonly server: boolean; readonly version?: string }[]
    > => {
      const entries = await readPackageEntries(root, true);
      const { preset, activeLayers } = await defaultSelection(root);
      const selected = (preparedRoots.get(root)?.roots ?? [])
        .filter((entry) => entry.preset === preset)
        .flatMap((entry) => entry.roots);
      const packages: { name: string; packageRoot: string; server: boolean; version?: string }[] = [];
      for (const packageRoot of new Set(selected)) {
        const manifest = await manifestOf(packageRoot);
        const name = manifest?.name;
        if (manifest === undefined || typeof name !== 'string' || isFixedHostPackage(name)) continue;
        if (!declaresGlobalScope(manifest)) continue;
        const serverEntry = entries.find(
          (entry) =>
            entry.packageName === name &&
            entry.scopes.includes('host') &&
            entry.owners.some(
              (owner) => owner.preset === preset && (owner.layer === 'default' || activeLayers.includes(owner.layer)),
            ),
        );
        const version = serverEntry ? serverEntry.packageVersion : manifest.version;
        packages.push({
          name,
          packageRoot,
          server: !!serverEntry,
          ...(typeof version === 'string' ? { version } : {}),
        });
      }
      return packages;
    },
  };
}

export type BundlerService = ReturnType<typeof createBundlerService>;
