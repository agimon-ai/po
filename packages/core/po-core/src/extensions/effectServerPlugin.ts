import { Effect, Layer, Result, Schema } from 'effect';

import type { PoApiScope } from '../schemas/packageApi';
import { PO_PLUGIN_ABI_VERSION } from '../schemas/pluginAbi';
import { checkServerGraph, type PoServerBundleEntry } from '../schemas/serverBundle';
import { normalizeServerMigrations, type PoServerProviderOverrides } from '../schemas/serverPlugin';
import { isPoServiceTag, type AnyPoServiceTag } from '../schemas/serviceTag';
import {
  isPoEffectContribution,
  isPoEffectRoot,
  isPoLazyServiceLayer,
  isPoReadinessContract,
  PO_LAZY_SERVICE_DESCRIPTOR,
  type AnyPoReadinessEntry,
  type PoEffectContribution,
  type PoEffectSurface,
} from './effectExtensionFile';
import type { AnyRoot, AnySurface } from './effectServerGates';
import { collectOptionalHostCapabilities, validateOptionalHostCapabilities } from './optionalHostCapabilities';

/**
 * The Effect server plugin `po-build` emits as `generated/server.ts`.
 *
 * It is plain data the host mounts: per level, the roots outermost first and the surfaces grouped by
 * the host field they join. The type helpers below are the compile gate: the generated entry passes
 * every root and surface through `gateRoot`/`gateAt`, so `tsc` rejects a requirement the folder's
 * scope or its roots' `inject` lists do not grant, and a surface that leaves a typed failure unhandled.
 */
export const PO_EFFECT_SERVER_PLUGIN = 'po/effect-server-plugin';

export interface PoEffectServerLevel {
  readonly roots: readonly AnyRoot[];
  /** Host field (`tools`, `hooks`, `api`, ...) to the surfaces that join it. */
  readonly contributions: Readonly<Record<string, readonly AnySurface[]>>;
}

export interface PoEffectServerPluginDefinition {
  readonly name: string;
  /** Pre-model provider routes; defaults to every root's `providerOverrides`. */
  readonly providerOverrides?: PoServerProviderOverrides;
  readonly provides?: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>>;
  readonly host?: PoEffectServerLevel;
  readonly workspace?: PoEffectServerLevel;
  readonly session?: PoEffectServerLevel;
}

export interface PoEffectServerPlugin extends PoEffectServerPluginDefinition {
  readonly _tag: typeof PO_EFFECT_SERVER_PLUGIN;
  readonly abi: typeof PO_PLUGIN_ABI_VERSION;
  /** What each level's roots inject, read by `po-build` into the manifest and by the host to wait. */
  readonly injects: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>>;
  /** Optional host capabilities declared by each level and enclosing roots; admitted only when available at mount. */
  readonly optionalHostCapabilities?: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>>;
  /** What each level's roots publish lazily, read by `po-build` into the manifest only. */
  readonly publishes: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>>;
}

const LEVELS: readonly PoApiScope[] = ['host', 'workspace', 'session'];

export function defineEffectServerPlugin(definition: PoEffectServerPluginDefinition): PoEffectServerPlugin {
  // Cumulative: a session mount waits for what every enclosing root injects.
  const injects: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>> = {};
  const enclosing = new Set<AnyPoServiceTag>();
  for (const level of LEVELS) {
    for (const tag of definition[level]?.roots.flatMap((root) => root.inject) ?? []) enclosing.add(tag);
    if (definition[level] !== undefined && enclosing.size > 0) injects[level] = [...enclosing];
  }
  const optionalHostCapabilities = collectOptionalHostCapabilities(definition, LEVELS);
  const publishes: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>> = {};
  for (const level of LEVELS) {
    const tags = definition[level]?.roots.flatMap((root) => root.publishes ?? []) ?? [];
    if (tags.length > 0) publishes[level] = tags;
  }
  const overrides = LEVELS.flatMap((level) => definition[level]?.roots ?? []).flatMap((root) =>
    root.providerOverrides === undefined ? [] : [root.providerOverrides],
  );
  return {
    ...(overrides.length === 0
      ? {}
      : { providerOverrides: (context) => overrides.flatMap((override) => override(context)) }),
    ...definition,
    _tag: PO_EFFECT_SERVER_PLUGIN,
    abi: PO_PLUGIN_ABI_VERSION,
    injects,
    ...(Object.keys(optionalHostCapabilities).length === 0 ? {} : { optionalHostCapabilities }),
    publishes,
  };
}

export function isPoEffectServerPlugin(value: unknown): value is PoEffectServerPlugin {
  return typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === PO_EFFECT_SERVER_PLUGIN;
}

// Service tags are Effect keys (functions), so each entry is checked by `isPoServiceTag` below.
const TagList = Schema.Array(Schema.Unknown);
const ScopedTags = Schema.Struct({
  host: Schema.optional(TagList),
  workspace: Schema.optional(TagList),
  session: Schema.optional(TagList),
});
const Level = Schema.Struct({
  roots: Schema.Array(Schema.Unknown),
  contributions: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
});
/** Shallow, declarative shape only; functions, layers and effects are checked by `admitEffectServerPlugin`. */
const PluginMetadata = Schema.Struct({
  _tag: Schema.Literal(PO_EFFECT_SERVER_PLUGIN),
  abi: Schema.Literal(PO_PLUGIN_ABI_VERSION),
  name: Schema.NonEmptyString,
  injects: ScopedTags,
  optionalHostCapabilities: Schema.optional(ScopedTags),
  publishes: ScopedTags,
  provides: Schema.optional(ScopedTags),
  host: Schema.optional(Level),
  workspace: Schema.optional(Level),
  session: Schema.optional(Level),
});

function admissionError(name: unknown, reason: string): Error {
  return new Error(`Server plugin '${String(name)}' is not admissible: ${reason}`);
}

function assertReadiness(name: unknown, readiness: unknown, label: string): void {
  if (readiness !== undefined && (!Array.isArray(readiness) || !readiness.every(isValidReadinessEntry)))
    throw admissionError(name, `${label} has malformed readiness declarations`);
}

function isValidReadinessEntry(entry: unknown): boolean {
  if (isPoServiceTag(entry)) return true;
  if (isPoReadinessContract(entry)) {
    return (
      ['host', 'workspace', 'session'].includes(entry.scope) &&
      ['none', 'degraded'].includes(entry.degradation) &&
      ['loader', 'execution'].includes(entry.mode) &&
      entry.prerequisites.every(
        (prerequisite) =>
          typeof prerequisite === 'object' &&
          prerequisite !== null &&
          isPoServiceTag(prerequisite.contract) &&
          (prerequisite.optional === undefined || typeof prerequisite.optional === 'boolean') &&
          (prerequisite.mode === undefined || prerequisite.mode === 'loader' || prerequisite.mode === 'execution'),
      )
    );
  }
  if (typeof entry === 'object' && entry !== null && 'contract' in entry) {
    const candidate = entry as { contract?: unknown; optional?: unknown; mode?: unknown };
    return (
      isPoServiceTag(candidate.contract) &&
      (candidate.optional === undefined || typeof candidate.optional === 'boolean') &&
      (candidate.mode === undefined || candidate.mode === 'loader' || candidate.mode === 'execution')
    );
  }
  return false;
}

/**
 * Admits an unknown value as a server plugin before it mounts or enters installed state: a supported ABI,
 * valid shallow metadata, then executable guards for what a schema cannot describe. Throws an `Error`.
 */
export function admitEffectServerPlugin(
  value: unknown,
  declaration?: Pick<PoServerBundleEntry, 'packageName' | 'migrations' | 'serverGraph' | 'graphError'>,
): PoEffectServerPlugin {
  const decoded = Schema.decodeUnknownResult(PluginMetadata)(value);
  const name = (value as { name?: unknown } | null)?.name;
  if (Result.isFailure(decoded)) throw admissionError(name, decoded.failure.message);
  if (declaration?.migrations !== undefined) {
    normalizeServerMigrations(declaration.packageName, declaration.migrations);
    if (name !== declaration.packageName) throw admissionError(name, 'migration package identity mismatch');
  }
  const plugin = value as PoEffectServerPlugin;
  if (plugin.providerOverrides !== undefined && typeof plugin.providerOverrides !== 'function')
    throw admissionError(name, 'providerOverrides must be a function');
  for (const field of ['injects', 'optionalHostCapabilities', 'publishes', 'provides'] as const) {
    const lists = Object.values(plugin[field] ?? {}) as readonly (readonly unknown[])[];
    if (!lists.every((tags) => tags.every((tag) => isPoServiceTag(tag))))
      throw admissionError(name, `'${field}' holds a value that is not a service tag`);
  }
  checkServerGraph(plugin, declaration);
  validateOptionalHostCapabilities(plugin, LEVELS, admissionError);
  for (const level of LEVELS) {
    for (const root of plugin[level]?.roots ?? []) {
      const rootLayer: unknown = root.layer;
      if (
        !isPoEffectRoot(root) ||
        !Layer.isLayer(rootLayer) ||
        !Array.isArray(root.inject) ||
        !Array.isArray(root.services) ||
        !root.services.every((service: unknown) => Layer.isLayer(service))
      )
        throw admissionError(name, `a ${level} root is malformed`);
      if (
        root.enforcesMediaReleaseObligations !== undefined &&
        typeof root.enforcesMediaReleaseObligations !== 'boolean'
      )
        throw admissionError(name, `a ${level} root has invalid enforcesMediaReleaseObligations`);
      assertReadiness(name, root.readiness, `a ${level} root`);
      for (const service of root.services as readonly unknown[]) {
        if (
          typeof service === 'object' &&
          service !== null &&
          PO_LAZY_SERVICE_DESCRIPTOR in service &&
          !isPoLazyServiceLayer(service)
        )
          throw admissionError(name, `a ${level} root has a malformed lazy service layer`);
      }
      for (const activity of root.activities ?? [])
        assertReadiness(name, activity.readiness, `a ${level} root activity`);
    }
    for (const [field, surfaces] of Object.entries(plugin[level]?.contributions ?? {})) {
      if (
        !surfaces.every(
          (surface) =>
            isPoEffectContribution(surface) &&
            Effect.isEffect((surface as unknown as { readonly make?: unknown }).make),
        )
      )
        throw admissionError(name, `a ${level} '${field}' contribution is malformed`);
      for (const surface of surfaces) assertReadiness(name, surface.readiness, `a ${level} '${field}' contribution`);
    }
  }
  return plugin;
}

/** Applies the identity the path derived, letting the authored declaration win. */
export function withIdentity<
  TSurface extends PoEffectSurface,
  TDeclaration,
  TError,
  TRequires,
  TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
>(
  identity: Readonly<Record<string, unknown>>,
  surface: PoEffectContribution<TSurface, TDeclaration, TError, TRequires, TReadiness>,
): PoEffectContribution<TSurface, TDeclaration, TError, TRequires, TReadiness> {
  // Path identity first, authored keys win, relations marked declared. An optional file that declares
  // nothing stays absent rather than becoming a placeholder carrying only the path's identity.
  const merge = (declaration: TDeclaration): TDeclaration => {
    if (declaration === undefined) return declaration;
    // Server tools can describe capabilities registered after this file mounts.
    if (surface.surface === 'server-tool')
      return Object.defineProperties({ ...identity }, Object.getOwnPropertyDescriptors(declaration)) as TDeclaration;
    const authored = declaration as { relations?: readonly Record<string, unknown>[] };
    return {
      ...identity,
      ...authored,
      ...(authored.relations === undefined
        ? {}
        : { relations: authored.relations.map((relation) => ({ evidence: 'declared', ...relation })) }),
    } as TDeclaration;
  };
  return { ...surface, make: Effect.map(surface.make, merge) };
}

export { gateAt, gateLoaderAt, gateProvides, gateRoot } from './effectServerGates';
export type {
  PoLoaderSurfaceGate,
  PoProvideGate,
  PoRootGate,
  PoRootGrants,
  PoScopesVisibleAt,
  PoSurfaceGate,
} from './effectServerGates';
