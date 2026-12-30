import type { DbDialectModel, DbModelDialect } from '@agimon-ai/po-contract/db';
import { makeDiServiceBinding } from '@agimon-ai/po-di/graph';
import { Effect } from 'effect';

import { MigrationAdmissionFailure } from '../dataTypes/serverPackageErrors';
import {
  admitEffectServerPlugin,
  isPoEffectServerPlugin,
  type PoEffectServerPlugin,
} from '../extensions/effectServerPlugin';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { ServerMigrationSource } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import { isOwnerSelected, type PoServerBundleEntry } from '../schemas/serverBundle';
import type { PoServerProviderOverride } from '../schemas/serverPlugin';
import { guardedImport, withTimeout, LIVE_IMPORT_TIMEOUT_MS, type LiveImportGuard } from './liveImport';

/** One imported package: its bundle entry and the server plugin its module exports. */
export interface LoadedServerPackage {
  readonly declaration: PoServerBundleEntry;
  readonly plugin: PoEffectServerPlugin;
  readonly retained?: true;
  readonly initiallyEligible?: boolean;
}

/** One live server package: the bundle entry shape plus the URL its package module imports from. */
export interface LiveServerPackageEntry extends PoServerBundleEntry {
  /** Pinned manifest version, used for selection only, never as build or approval evidence. */
  readonly packageVersion?: string;
  /** Content-addressed import URL for `module`, see the po server's `packageUrl`. */
  readonly url: string;
  readonly effectiveBuildIdentity?: string;
  readonly effectiveSnapshotRoot?: string | null;
  readonly migrationSnapshot?: {
    readonly serverUrl: string;
    readonly migrationUrl: string;
    readonly migrationSha256: string;
    readonly snapshotRoot: string;
    readonly verify: () => Promise<void>;
    /** Data emitted by sync. Not authoritative until matched to the admitted module. */
    readonly bundledData?: string;
  };
  /** This host's dialect only. Rejects when the package does not support it. */
  readonly loadMigrations?: () => Promise<unknown>;
  readonly loadModels?: () => Promise<unknown>;
  /** Set only by the host, for a dialect the package does not ship and the host owner approved a model for. */
  readonly databaseOverride?: {
    readonly dialect: DbModelDialect;
    readonly checksums: readonly string[];
    /** Names the exact approved files, so replacing them is a different build. */
    readonly digest: string;
  };
}

/**
 * The identity a reload compares to decide whether a package changed: its verified content revision, else the
 * host-measured snapshot identity or the URL its module imports from (local workspace builds have no revision, but their snapshot
 * URL carries the content hash). Undefined when neither is known, so callers fall back to object identity.
 */
export function reloadIdentityOf(declaration: PoServerBundleEntry | undefined): string | undefined {
  if (declaration === undefined) return undefined;
  const { effectiveBuildIdentity, url, databaseOverride } = declaration as Partial<LiveServerPackageEntry>;
  if (databaseOverride !== undefined) {
    const identity = reloadIdentityOf({ ...declaration, databaseOverride: undefined } as PoServerBundleEntry);
    return `${identity ?? ''}+${databaseOverride.digest}`;
  }
  if (typeof declaration.contentRevision === 'string' && declaration.contentRevision !== '')
    return declaration.contentRevision;
  if (typeof effectiveBuildIdentity === 'string' && effectiveBuildIdentity !== '') return effectiveBuildIdentity;
  return typeof url === 'string' && url !== '' ? url : undefined;
}

/** The build a mounted generation serves, read from its declaration or its content-addressed snapshot path. */
export function servingBuild(declaration: PoServerBundleEntry | undefined, fallbackIdentity: string) {
  const { url, effectiveSnapshotRoot: root } = (declaration ?? {}) as Partial<LiveServerPackageEntry>;
  const snapshot =
    typeof url === 'string' && url.startsWith('file:')
      ? new URL(url).pathname.match(/^(.*\/\.po-snapshots\/([a-f0-9]{64})(?:-retry-[a-f0-9]+)?)\//u)
      : null;
  return {
    effectiveBuildIdentity:
      declaration?.contentRevision ?? snapshot?.[2] ?? reloadIdentityOf(declaration) ?? fallbackIdentity,
    effectiveSnapshotRoot: typeof root === 'string' ? root : snapshot?.[1] ? decodeURIComponent(snapshot[1]) : null,
  };
}

// Admission is a property of this import, not a package-controlled field or a catalog label.
const migrationImports = new WeakMap<PoServerBundleEntry, () => Promise<ServerMigrationSource>>();

type MigrationSnapshot = NonNullable<LiveServerPackageEntry['migrationSnapshot']>;
const migrationSnapshots = new WeakMap<PoServerBundleEntry, MigrationSnapshot>();

// Scope selections reuse the same frozen host pin. A replacement gets its own proxy even
// when its package name and URL are unchanged. Never share an import by name alone.
const migrationProxies = new WeakMap<MigrationSnapshot, ReturnType<typeof createMigrationProxy>>();

function admissionStep<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new MigrationAdmissionFailure({ cause, message: cause instanceof Error ? cause.message : String(cause) }),
  });
}

function createMigrationProxy(snapshot: MigrationSnapshot, load: () => Promise<unknown>, data: string) {
  let checking: Promise<void> | undefined;
  let loading: Promise<{ default: unknown }> | undefined;
  const check = () =>
    (checking ??= snapshot.verify().catch((error: unknown) => {
      checking = undefined;
      throw error;
    }));
  const readData = admissionStep(async () => {
    await check();
    return JSON.parse(data) as unknown;
  });
  const verifyData = (contributions: unknown) =>
    admissionStep(async () => {
      const module = (await load()) as { default?: unknown };
      if (JSON.stringify(structuredClone(module.default)) !== data)
        throw new Error('Bundled migration data does not match the admitted module');
      await snapshot.verify();
      return { default: contributions };
    });
  // Lease the executable only for admission. Keep the parsed data private to this pin;
  // migrationImport clones it for each consumer, including concurrent sessions.
  const admit = Effect.scoped(
    Effect.gen(function* () {
      const { proxy } = yield* makeDiServiceBinding({
        loader: readData,
        acquire: ({ loader }) => Effect.flatMap(loader, verifyData),
      });
      return yield* proxy.resource;
    }),
  );
  const open = (timeout: number) =>
    (loading ??= withTimeout(runPoBoundaryPromise(admit), timeout, 'migration import').catch((error: unknown) => {
      checking = undefined;
      loading = undefined;
      throw error;
    }));
  return { load, open, check };
}

export async function verifyMigrationSnapshot(declaration: PoServerBundleEntry): Promise<void> {
  const snapshot = migrationSnapshots.get(declaration);
  const url = (declaration as LiveServerPackageEntry).url;
  if (!snapshot) {
    if (url.startsWith('file:')) throw new Error('Missing migration snapshot');
    return;
  }
  if (snapshot.serverUrl !== url || !snapshot.migrationUrl || !snapshot.snapshotRoot || !snapshot.migrationSha256)
    throw new Error('Migration snapshot identity mismatch');
  await snapshot.verify();
}

/** Only the scope installing this exact declaration may activate its migration module. */
export function migrationImport(declaration: PoServerBundleEntry) {
  return migrationImports.get(declaration);
}

const participantImports = new WeakMap<PoServerBundleEntry, PoEffectServerPlugin>();
export function verifiedParticipantImport(plugin: PoEffectServerPlugin, declaration?: PoServerBundleEntry): boolean {
  return (
    declaration !== undefined &&
    participantImports.get(declaration) === plugin &&
    declaration.packageName === plugin.name
  );
}
const verifiedImports = new WeakMap<PoServerBundleEntry, PoEffectServerPlugin>();
const reserved = new Set([
  '@agimon-ai/po-db',
  '@agimon-ai/po-vault',
  '@agimon-ai/po-environment',
  '@agimon-ai/po-profile',
  '@agimon-ai/po-mcp',
]);

export function verifiedStorageImport(plugin: PoEffectServerPlugin, declaration?: PoServerBundleEntry): boolean {
  return (
    declaration !== undefined && verifiedImports.get(declaration) === plugin && declaration.packageName === plugin.name
  );
}

export function isAuthenticatedDbProvider(
  level: PoApiScope,
  name: string,
  plugin: PoEffectServerPlugin,
  declaration?: PoServerBundleEntry,
): boolean {
  return (
    level === 'host' &&
    name === '@agimon-ai/po-db' &&
    plugin.name === name &&
    (declaration === undefined || verifiedStorageImport(plugin, declaration))
  );
}

export function assertProviderSource(
  name: string,
  plugin: PoEffectServerPlugin,
  declaration?: PoServerBundleEntry,
): void {
  // Static roots supplied directly by the embedding host do not pass through the live loader.
  if (declaration && reserved.has(name) && !verifiedStorageImport(plugin, declaration))
    throw new Error('Unverified protected package source: ' + name);
}

export interface LoadServerPackagesOptions extends LiveImportGuard {
  /** Host-resolved package and import locations, independent of compatibility revisions. */
  readonly trustedParticipantSources?: ReadonlyMap<string, { readonly module: string; readonly url: string }>;
  readonly trustedStorageSources?: ReadonlyMap<string, { readonly module: string; readonly url: string }>;
  readonly entries: readonly LiveServerPackageEntry[];
  readonly preset: string;
  readonly activeLayers: readonly string[];
  readonly onNotice?: (message: string) => void;
  /** Reports an optional package whose import or shape failed, so the host can record it. */
  readonly onPackageFailed?: (packageName: string, reason: string) => void;
  /** Only a session host with declarative contribution gating may retain all candidates. */
  readonly retainCandidates?: boolean;
  /** Test seam; defaults to native `import()`. */
  readonly importer?: (url: string) => Promise<unknown>;
}

export interface LoadedServerPackages {
  /** Raw inventory, not admission evidence. Only packages may supply migrations. */
  readonly entries: readonly LiveServerPackageEntry[];
  readonly packages: readonly LoadedServerPackage[];
}

/** A provider override a session host can route: a trimmed name and a credential-free http(s) base URL. */
function assertProviderOverride(override: PoServerProviderOverride): void {
  if (typeof override?.name !== 'string' || !override.name.trim() || override.name !== override.name.trim())
    throw new Error('invalid provider name');
  const url = new URL(override.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('invalid provider base URL');
}

/**
 * Pure pre-model metadata from initially admitted session packages, never from retained candidates.
 * A package whose overrides throw or are malformed contributes none of them, with a notice; only a
 * required package fails the session.
 */
export function selectedServerProviderOverrides(
  packages: readonly LoadedServerPackage[],
  environment: Readonly<Record<string, string | undefined>>,
  onNotice?: (message: string) => void,
): readonly PoServerProviderOverride[] {
  return packages.flatMap(({ declaration, plugin, initiallyEligible }) => {
    if (initiallyEligible === false || !declaration.scopes.includes('session')) return [];
    try {
      const overrides = plugin.providerOverrides?.({ environment }) ?? [];
      for (const override of overrides) assertProviderOverride(override);
      return [...overrides];
    } catch (error) {
      const message = `Server package '${declaration.packageName}' provider overrides were skipped (${error instanceof Error ? error.message : String(error)})`;
      if (declaration.required) throw new Error(message, { cause: error });
      onNotice?.(message);
      return [];
    }
  });
}

async function loadPackageEntries(
  scope: PoApiScope,
  entries: readonly LiveServerPackageEntry[],
  options: Pick<
    LoadServerPackagesOptions,
    | 'preset'
    | 'activeLayers'
    | 'onNotice'
    | 'onPackageFailed'
    | 'retainCandidates'
    | 'trustedParticipantSources'
    | 'trustedStorageSources'
    | 'importTimeoutMs'
  >,
  importUrl: (url: string, preflighted: boolean) => Promise<unknown>,
): Promise<LoadedServerPackage[]> {
  const packages: LoadedServerPackage[] = [];
  // Pin the entire inventory before the first await. A later entry cannot change its source
  // or shed an ambiguous alias while an earlier package is importing.
  const inventory = entries.map((declaration) => ({
    declaration,
    packageName: declaration.packageName,
    module: declaration.module,
    url: declaration.url,
  }));
  for (const { declaration, packageName, module, url } of inventory) {
    if (!declaration.scopes.includes(scope)) continue;
    const eligible = declaration.owners.some((owner) => isOwnerSelected(owner, options));
    if (!(scope === 'session' && options.retainCandidates === true) && !eligible) continue;
    try {
      if (declaration.graphError !== undefined) throw new Error(declaration.graphError);
      const graph = declaration.serverGraph;
      if (
        graph &&
        (graph.version !== 1 ||
          graph.packageName !== declaration.packageName ||
          !Object.hasOwn(graph.modules, graph.entry))
      )
        throw new Error('Invalid server graph identity');
      const source = options.trustedStorageSources?.get(packageName);
      const participantSource = options.trustedParticipantSources?.get(packageName);
      const unique =
        (source !== undefined || participantSource !== undefined) &&
        packageName === declaration.packageName &&
        module === declaration.module &&
        url === declaration.url &&
        inventory.filter((other) => other.packageName === packageName || other.module === module || other.url === url)
          .length === 1;
      const verified = unique && source !== undefined && source.module === module && source.url === url;
      const participantVerified =
        unique &&
        participantSource !== undefined &&
        participantSource.module === module &&
        participantSource.url === url;
      if (reserved.has(declaration.packageName) && !verified) throw new Error('Unverified protected package source');
      // Retained session candidates are not admitted migration sources.
      const manifest = declaration.migrations && structuredClone(declaration.migrations);
      const load = declaration.loadMigrations;
      const { loadModels } = declaration;
      const override = declaration.databaseOverride && structuredClone(declaration.databaseOverride);
      let open = load && ((timeout: number) => withTimeout(load(), timeout, 'migration import'));
      // Keep the verified evidence detached from mutable inventory entries, including across awaits.
      const pinned = graph && structuredClone(graph);
      if (pinned) {
        for (const node of [...Object.values(pinned.modules), ...Object.values(pinned.scopes)]) {
          for (const value of Object.values(node)) if (Array.isArray(value)) Object.freeze(value);
          Object.freeze(node);
        }
        Object.freeze(pinned.modules);
        Object.freeze(pinned.scopes);
        Object.freeze(pinned);
      }
      let admitted = pinned ? Object.freeze({ ...declaration, serverGraph: pinned }) : declaration;
      if (declaration.migrations !== undefined) {
        const migrations = eligible ? structuredClone(declaration.migrations) : undefined;
        const { loadMigrations: _load, loadModels: _models, migrationSnapshot, ...metadata } = admitted;
        admitted = Object.freeze({ ...metadata, migrations });
        if (migrationSnapshot) {
          const { bundledData } = migrationSnapshot;
          if (bundledData !== undefined && load && Object.isFrozen(migrationSnapshot)) {
            let binding = migrationProxies.get(migrationSnapshot);
            if (!binding || binding.load !== load) {
              binding = createMigrationProxy(migrationSnapshot, load, bundledData);
              migrationProxies.set(migrationSnapshot, binding);
            }
            migrationSnapshots.set(admitted, { ...migrationSnapshot, verify: binding.check });
            open = binding.open;
          } else migrationSnapshots.set(admitted, Object.freeze({ ...migrationSnapshot }));
        }
      } else if (verified || participantVerified) admitted = Object.freeze({ ...admitted });
      const imported = (await importUrl(url, graph !== undefined)) as { default?: unknown } | undefined;
      if (!isPoEffectServerPlugin(imported?.default)) throw new Error('default export is not a server plugin');
      const plugin = admitEffectServerPlugin(imported.default, admitted);
      if (participantVerified && plugin.name === admitted.packageName) participantImports.set(admitted, plugin);
      if (verified) {
        if (plugin.name !== admitted.packageName) throw new Error('Verified package identity mismatch');
        verifiedImports.set(admitted, plugin);
      }
      if (manifest)
        migrationImports.set(admitted, async () => {
          admitEffectServerPlugin(plugin, { packageName: admitted.packageName, migrations: manifest });
          if (!open) throw new Error('Missing migration importer');
          const module = (await open(options.importTimeoutMs ?? LIVE_IMPORT_TIMEOUT_MS)) as { default?: unknown };
          const contributions = structuredClone(module.default);
          if (!Array.isArray(contributions) || contributions.length !== 1)
            throw new Error('Migration module does not match manifest');
          const [item] = contributions;
          if (item?.ownerPackage !== admitted.packageName || item.prefix !== manifest.namespaces[0]!.prefix)
            throw new Error('Migration module does not match manifest');
          const source = { ownerPackage: admitted.packageName, required: admitted.required === true, contributions };
          const [dialect, ...others] = Object.keys(item.migrations ?? {});
          if (manifest.version === 1) {
            if (
              others.length !== 1 ||
              !Array.isArray(item.migrations.sqlite) ||
              !Array.isArray(item.migrations.postgres)
            )
              throw new Error('Migration module does not match manifest');
            return source;
          }
          const steps = item.migrations?.[dialect!];
          const checksums =
            override?.dialect === dialect
              ? override?.checksums
              : manifest.dialects[dialect as DbModelDialect]?.checksums;
          if (
            others.length ||
            !Array.isArray(steps) ||
            steps.length !== checksums?.length ||
            steps.some((step, index) => step?.checksum !== checksums[index])
          )
            throw new Error('Migration module does not match manifest');
          if (!loadModels) throw new Error('Missing model importer');
          const loaded = (await withTimeout(
            loadModels(),
            options.importTimeoutMs ?? LIVE_IMPORT_TIMEOUT_MS,
            'model import',
          )) as { default?: Readonly<Record<string, DbDialectModel>> };
          const models = { ...loaded.default };
          if (
            Object.keys(models).length !== manifest.models.length ||
            manifest.models.some(({ name }) => {
              const model = Object.hasOwn(models, name) ? models[name] : undefined;
              return model?.dialect !== dialect || typeof model?.tables !== 'function';
            })
          )
            throw new Error('Model module does not match manifest');
          return { ...source, models };
        });
      packages.push({
        declaration: admitted,
        plugin,
        ...(scope === 'session' && options.retainCandidates
          ? { retained: true as const, initiallyEligible: eligible }
          : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const message = `Server package '${declaration.packageName}' could not load (${reason})`;
      if (declaration.required && eligible) throw new Error(message, { cause: error });
      options.onNotice?.(message);
      options.onPackageFailed?.(declaration.packageName, reason);
    }
  }
  return packages;
}

/**
 * Live reader: imports each package's built entry from its content-addressed URL.
 *
 * Applies the scope, ownership and `required` rules of each entry. Each import is bounded and a URL that
 * timed out or threw is poisoned (see `guardedImport`); a poisoned required package fails
 * exactly as a load failure does. A URL is imported once per process, so the same content is the
 * same plugin object, which is how a scope tells an unchanged package from a changed one.
 */
export async function loadServerPackages(
  scope: PoApiScope,
  options: LoadServerPackagesOptions,
): Promise<LoadedServerPackages> {
  const importer = options.importer ?? ((url: string) => import(url));
  const packages = await loadPackageEntries(scope, options.entries, options, (url, preflighted) =>
    guardedImport(url, importer, options, preflighted),
  );
  return { entries: options.entries, packages };
}
