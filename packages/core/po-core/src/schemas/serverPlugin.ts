/**
 * The server half of a package: what each server scope level (host, workspace, session) registers
 * through its host service, as an Effect server plugin the level mounts (see `effectServerPlugin`).
 *
 * Registrations belong to the plugin generation that made them, so a reload or an uninstall
 * withdraws them with it.
 */
import {
  type DbModelDialect,
  type PoServerDialectArtifacts,
  type PoServerMigrationsManifest,
  sanitizePluginDbPrefix,
} from '@agimon-ai/po-contract/db';
import type { Static, TSchema } from 'typebox';

import { PoServerManifestError } from '../dataTypes/serverPluginErrors';
import { requireCurrentScope } from '../services/scopeInput';
import type { PoHeadlessHostService, PoHeadlessToolRestriction } from './headless';
import type { PoHeadlessTool, PoHeadlessCommand } from './headless';
import type { PoHubChannel } from './hubChannel';
import type { PoApi, PoApiContext, PoApiScope } from './packageApi';
import type { PoPluginTool, PoPluginCommand } from './pluginContributions';
import type { PoPluginCaller, PoPluginMethod } from './pluginProtocol';
import { defineServiceContract } from './serverScope';
import type { PoToolRestrictionDefinition } from './toolSurface';

/** The host service each scope level publishes for the packages installed into it. */
export const PO_SERVER_HOST_SERVICE = 'po/server-host';

export interface PoServerRegistration {
  /** Whether the API was mounted. A refused registration is a no-op handle. */
  readonly mounted?: boolean;
  /** Unmount the surface and close its handler. Idempotent. */
  dispose(): void;
}

/**
 * What a package registers through at its level.
 *
 * `scope` is fixed for the life of the host: a session server never becomes a
 * hub. A package that only makes sense in one scope returns early in the other
 * rather than declaring itself twice.
 */
export interface PoServerHostService {
  readonly scope: PoApiScope;
  /** Identity and host-lent capabilities, the same record an API is started with. */
  readonly context: PoApiContext;
  /**
   * Mount an API under its own base path. A base path already claimed by an
   * earlier package is refused with a notice and a no-op handle. The same
   * failure posture applies when the API cannot start or the host is disposed.
   */
  registerApi(api: PoApi): PoServerRegistration;
  /** Register a live event source under this host's lifecycle. */
  registerChannel(channel: PoHubChannel): PoServerRegistration;
  /** Mount a typed call at this host's exact scope. */
  registerMethod<TInput extends TSchema, TOutput extends TSchema>(
    definition: PoPluginMethod<TInput, TOutput>,
    handler: (input: Static<TInput>, caller: PoPluginCaller) => Static<TOutput> | Promise<Static<TOutput>>,
  ): PoServerRegistration;
  /** Base paths currently mounted, in mount order. */
  mounted(): readonly string[];
  /** Channel frame types currently mounted, in mount order. */
  mountedChannels(): readonly string[];
}

/** The level's own server host; an Effect plugin reads it as `yield* PO_SERVER_HOST_CONTRACT`. */
export const PO_SERVER_HOST_CONTRACT = defineServiceContract<PoServerHostService>()(PO_SERVER_HOST_SERVICE, {
  scope: 'host',
  description: 'Register APIs, channels and methods at the level this plugin runs in.',
});

/** The package.json field a package declares its server plugin under. */
export const PO_SERVER_MANIFEST_FIELD = 'poServer';

export interface PoServerProviderOverride {
  readonly name: string;
  readonly baseUrl: string;
}
export type PoServerProviderOverrides = (context: {
  readonly environment: Readonly<Record<string, string | undefined>>;
}) => readonly PoServerProviderOverride[];
export interface PoServerMethod {
  register(host: PoServerHostService): PoServerRegistration;
}

/** Capture schema inference before heterogeneous methods enter a contribution array. */
export function defineServerMethod<TInput extends TSchema, TOutput extends TSchema>(
  definition: PoPluginMethod<TInput, TOutput>,
  handler: (input: Static<TInput>, caller: PoPluginCaller) => Static<TOutput> | Promise<Static<TOutput>>,
): PoServerMethod {
  return { register: (host) => host.registerMethod(definition, handler) };
}

/** What a level registers through its host, by host field; session fields reach the session's agent. */
export interface PoServerSurfaces {
  readonly channels?: readonly PoHubChannel[];
  readonly api?: readonly PoApi[];
  readonly methods?: readonly PoServerMethod[];
  readonly tools?: readonly (PoHeadlessTool | PoPluginTool)[];
  readonly commands?: readonly (PoHeadlessCommand | PoPluginCommand)[];
  readonly resources?: readonly Parameters<PoHeadlessHostService['registerResource']>[0][];
  readonly hooks?: readonly Parameters<PoHeadlessHostService['registerHook']>[0][];
  readonly toolRestrictions?: readonly (
    | PoHeadlessToolRestriction
    | PoToolRestrictionDefinition<() => PoHeadlessToolRestriction>
  )[];
  readonly activities?: readonly Parameters<PoHeadlessHostService['registerActivity']>[0][];
}

/** One package's validated declaration. */
export interface DeclaredServerPackage {
  packageName: string;
  packageDir: string;
  /** Package-relative ./path to the source entry. */
  entry: string;
  /** Package-relative ./path to the built entry, which is what a host imports. */
  dist: string;
  /** Scopes this package is installed into. */
  scopes: readonly PoApiScope[];
  readonly migrations?: PoServerMigrationsManifest;
  /** Service contracts declared in `poServer.provides` across the package's scopes. */
  provides?: readonly string[];
  /** A selected host cannot be ready without this package's runtime capability. */
  required?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePath(packageDir: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('..')) {
    throw new PoServerManifestError({ packageDir, detail: `${field} must be a package-relative ./path with no '..'.` });
  }
  return value;
}

function migrationPath(packageDir: string, field: string, value: unknown): string {
  const dist = normalizePath(packageDir, field, value);
  if (
    /[\\%?#:\s\0]/u.test(dist) ||
    dist
      .slice(2)
      .split('/')
      .some((part) => !part || part === '.')
  )
    throw new PoServerManifestError({ packageDir, detail: `${field} must be a package-relative file path.` });
  return dist;
}

const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);

/** Never take an owner from the migration module or its metadata. */
export function normalizeServerMigrations(
  packageName: unknown,
  value: unknown,
  packageDir = String(packageName),
): PoServerMigrationsManifest {
  const invalid = (detail: string) => new PoServerManifestError({ packageDir, detail });
  if (typeof packageName !== 'string' || !packageName || packageName.trim() !== packageName)
    throw invalid('migrations require a package name.');
  if (!isRecord(value) || !Array.isArray(value.namespaces) || value.namespaces.length !== 1)
    throw invalid('invalid migrations manifest.');
  const item: unknown = value.namespaces[0];
  if (!isRecord(item) || !hasOnly(item, ['prefix', 'dialects'])) throw invalid('invalid migrations namespace.');
  const namespace = (dialects: readonly DbModelDialect[]) => {
    if (typeof item.prefix !== 'string' || item.prefix !== sanitizePluginDbPrefix(packageName))
      throw invalid('invalid migrations prefix for package.');
    if (
      !Array.isArray(item.dialects) ||
      item.dialects.length !== dialects.length ||
      !dialects.every((dialect) => (item.dialects as unknown[]).includes(dialect))
    )
      throw invalid('invalid migrations dialects.');
    return [{ prefix: item.prefix, dialects: [...item.dialects] as DbModelDialect[] }];
  };
  if (value.version === 1 && hasOnly(value, ['version', 'dist', 'namespaces'])) {
    const dist = migrationPath(packageDir, 'migrations.dist', value.dist);
    return { version: 1, dist, namespaces: namespace(['sqlite', 'postgres']) };
  }
  if (
    value.version !== 2 ||
    !hasOnly(value, ['version', 'namespaces', 'models', 'dialects']) ||
    !isRecord(value.dialects) ||
    !hasOnly(value.dialects, ['sqlite', 'postgres']) ||
    !Array.isArray(value.models) ||
    !value.models.length
  )
    throw invalid('invalid migrations manifest.');
  const models = value.models.map((model: unknown) => {
    if (
      !isRecord(model) ||
      !hasOnly(model, ['name', 'contract']) ||
      typeof model.name !== 'string' ||
      !model.name.trim()
    )
      throw invalid('invalid migrations model.');
    if (!isSha256(model.contract)) throw invalid('invalid migrations model contract.');
    return { name: model.name, contract: model.contract };
  });
  if (new Set(models.map(({ name }) => name)).size !== models.length) throw invalid('duplicate migrations model.');
  const dialects: { [D in DbModelDialect]?: PoServerDialectArtifacts } = {};
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const declared = value.dialects[dialect];
    if (declared === undefined) continue;
    if (!isRecord(declared) || !hasOnly(declared, ['models', 'migrations', 'checksums']))
      throw invalid(`invalid ${dialect} migrations artifacts.`);
    const { checksums } = declared;
    if (!Array.isArray(checksums) || !checksums.length || !checksums.every(isSha256))
      throw invalid(`invalid ${dialect} migrations checksums.`);
    dialects[dialect] = {
      models: migrationPath(packageDir, `migrations.dialects.${dialect}.models`, declared.models),
      migrations: migrationPath(packageDir, `migrations.dialects.${dialect}.migrations`, declared.migrations),
      checksums: [...checksums],
    };
  }
  // SQLite is canonical. Another dialect ships the same revisions, or a database could not move between hosts.
  if (!dialects.sqlite) throw invalid('migrations require SQLite artifacts.');
  if (dialects.postgres && dialects.postgres.checksums.length !== dialects.sqlite.checksums.length)
    throw invalid('unpaired migrations revision counts.');
  return { version: 2, namespaces: namespace(Object.keys(dialects) as DbModelDialect[]), models, dialects };
}

function normalizeScopes(packageDir: string, value: unknown): readonly PoApiScope[] {
  if (value === undefined)
    throw new PoServerManifestError({ packageDir, detail: 'scopes must be declared explicitly.' });
  if (!Array.isArray(value) || value.length === 0) {
    throw new PoServerManifestError({ packageDir, detail: "scopes must name 'host', 'workspace', or 'session'." });
  }
  const scopes: PoApiScope[] = [];
  for (const declared of value) {
    // A manifest synced before the rename still lists 'global'.
    const scope = requireCurrentScope(declared);
    if (scope !== 'session' && scope !== 'host' && scope !== 'workspace') {
      throw new PoServerManifestError({
        packageDir,
        detail: `Unknown scope '${String(scope)}'; resync for the three-level host.`,
      });
    }
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes;
}

/**
 * Validates one package.json's `poServer` block.
 *
 * `dist` is required because a host imports the built entry the package ships,
 * never its source.
 */
export function declaredServerPackagesOf(
  packageDir: string,
  manifest: Record<string, unknown>,
): DeclaredServerPackage[] {
  const declared = manifest[PO_SERVER_MANIFEST_FIELD];
  if (declared === undefined) return [];
  if (!isRecord(declared)) {
    throw new PoServerManifestError({ packageDir, detail: 'the block must be an object naming entry and dist.' });
  }
  const entry = normalizePath(packageDir, 'entry', declared.entry);
  if (declared.dist === undefined) {
    throw new PoServerManifestError({
      packageDir,
      detail: 'dist is required: a host imports the built entry the package ships, never its source.',
    });
  }
  const dist = normalizePath(packageDir, 'dist', declared.dist);
  if (declared.required !== undefined && typeof declared.required !== 'boolean') {
    throw new PoServerManifestError({ packageDir, detail: 'required must be a boolean.' });
  }
  const provides = normalizeProvides(declared.provides);
  return [
    {
      packageName: typeof manifest.name === 'string' ? manifest.name : packageDir,
      packageDir,
      ...(declared.migrations === undefined
        ? {}
        : { migrations: normalizeServerMigrations(manifest.name, declared.migrations, packageDir) }),
      entry,
      dist,
      scopes: normalizeScopes(packageDir, declared.scopes),
      ...(provides.length > 0 ? { provides } : {}),
      ...(typeof declared.required === 'boolean' ? { required: declared.required } : {}),
    },
  ];
}

function normalizeProvides(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))];
  }
  if (!isRecord(value)) return [];
  const contracts: string[] = [];
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      if (typeof item === 'string' && item.length > 0 && !contracts.includes(item)) contracts.push(item);
    }
  }
  return contracts;
}

/**
 * The deterministic order hosts install in. A package appears once: the first
 * directory claiming a package name keeps it and the later one is dropped with
 * a notice, so a duplicated install never installs a package twice.
 */
export function orderServerPackages(
  packages: readonly DeclaredServerPackage[],
  onNotice: (message: string) => void = () => undefined,
): DeclaredServerPackage[] {
  const sorted = [...packages].sort(
    (left, right) =>
      left.packageName.localeCompare(right.packageName) || left.packageDir.localeCompare(right.packageDir),
  );
  const owners = new Map<string, DeclaredServerPackage>();
  const kept: DeclaredServerPackage[] = [];
  for (const declared of sorted) {
    const holder = owners.get(declared.packageName);
    if (holder !== undefined) {
      onNotice(
        `server package '${declared.packageName}' from ${declared.packageDir} is skipped: ${holder.packageDir} already claims it.`,
      );
      continue;
    }
    owners.set(declared.packageName, declared);
    kept.push(declared);
  }
  return kept;
}
