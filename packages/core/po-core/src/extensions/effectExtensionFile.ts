import {
  defineLazyServiceContract,
  defineReadinessContract,
  isPoLazyServiceTag,
  isPoReadinessContract,
  PO_READINESS_CONTRACT,
  type PoApiScope,
  type PoLazyServiceContractOptions,
  type PoLazyServiceContractTag,
  type PoLazyServiceShape,
  type PoLazyServiceTagMetadata,
  type PoReadinessContract,
  type PoReadinessContractOptions,
  type PoReadinessDegradation,
  type PoReadinessMode,
  type PoReadinessPrerequisite,
} from '@agimon-ai/po-contract/serverContract';

export {
  defineLazyServiceContract,
  defineReadinessContract,
  isPoLazyServiceTag,
  isPoReadinessContract,
  PO_READINESS_CONTRACT,
};
export type {
  PoLazyServiceContractOptions,
  PoLazyServiceContractTag,
  PoLazyServiceShape,
  PoLazyServiceTagMetadata,
  PoReadinessContract,
  PoReadinessContractOptions,
  PoReadinessDegradation,
  PoReadinessMode,
  PoReadinessPrerequisite,
};
import { Context, Effect, Layer, type Scope } from 'effect';
import type { TSchema } from 'typebox';

import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessEventName,
  PoHeadlessHook,
  PoHeadlessTool,
} from '../schemas/headless';
import type { PoHubChannel } from '../schemas/hubChannel';
import type { PoApi } from '../schemas/packageApi';
import type { HookMetadata, PathSupplied } from '../schemas/pluginAbi';
import type { PoPluginCommand, PoPluginTool } from '../schemas/pluginContributions';
import type { PoServerMethod, PoServerProviderOverrides } from '../schemas/serverPlugin';
import type { AnyPoServiceTag } from '../schemas/serviceTag';
import { recoverableLayer, type PoRecovery } from './layerRecovery';

/**
 * Effect-based helpers for folder-routed backend files.
 *
 * The folder layout and the one-default-export rule are unchanged; only what a file declares
 * changes. A surface is either its plain declaration or an `Effect` that builds it. The Effect's
 * `R` names the services the file reads (`yield* PoFs`, `yield* root.tag`) and its `E` the typed
 * failures, so both flow into `generated/server.ts`, where the compile gate checks them against the
 * folder's scope and declared injects.
 */

export const PO_EFFECT_CONTRIBUTION = 'po/effect-contribution';
export const PO_EFFECT_ROOT = 'po/effect-root';
export {
  acquireLazyServiceExecution,
  defineLazyService,
  getLazyServiceRuntime,
  isPoLazyServiceLayer,
  PO_LAZY_SERVICE_DESCRIPTOR,
  PO_LAZY_SERVICE_RUNTIME,
  withLazyServiceExecution,
  type PoLazyServiceDefinition,
  type PoLazyServiceDescriptor,
  type PoLazyServiceRuntime,
} from './lazyService';

/** A readiness entry accepted by `defineRoot` and `defineActivity`. */
export type PoReadinessEntry<TTag extends AnyPoServiceTag = AnyPoServiceTag> =
  | TTag
  | PoReadinessContract<string, PoApiScope, readonly PoReadinessPrerequisite[]>
  | {
      readonly contract: TTag;
      readonly optional?: boolean;
      readonly mode?: PoReadinessMode;
    };

export type AnyPoReadinessEntry = PoReadinessEntry<AnyPoServiceTag>;

export type PoEffectSurface =
  | 'tool'
  | 'server-tool'
  | 'command'
  | 'server-command'
  | 'hook'
  | 'route'
  | 'method'
  | 'channel'
  | 'activity'
  /** A plain declaration from a surface with no Effect helper (skills, resources, restrictions). */
  | 'value';

/** A routed surface: the declaration the host receives, built in the plugin's `Context`. */
export interface PoEffectContribution<
  TSurface extends PoEffectSurface,
  TDeclaration,
  TError = never,
  TRequires = never,
  TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
> {
  readonly _tag: typeof PO_EFFECT_CONTRIBUTION;
  readonly surface: TSurface;
  readonly make: Effect.Effect<TDeclaration, TError, TRequires>;
  readonly readiness?: TReadiness;
}

/** A plain declaration, or an Effect that builds one. */
export type PoAuthored<TDeclaration, TError, TRequires> = TDeclaration | Effect.Effect<TDeclaration, TError, TRequires>;

function contribution<TSurface extends PoEffectSurface, TDeclaration, TError, TRequires>(
  surface: TSurface,
  file: PoAuthored<TDeclaration, TError, TRequires>,
): PoEffectContribution<TSurface, TDeclaration, TError, TRequires> {
  const make = Effect.isEffect(file)
    ? (file as Effect.Effect<TDeclaration, TError, TRequires>)
    : Effect.succeed(file as TDeclaration);
  return { _tag: PO_EFFECT_CONTRIBUTION, surface, make };
}

export function isPoEffectContribution(
  value: unknown,
): value is PoEffectContribution<PoEffectSurface, unknown, unknown, unknown, readonly AnyPoReadinessEntry[]> {
  return typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === PO_EFFECT_CONTRIBUTION;
}

/** A routed file's default export as a contribution: Effect helpers pass through, plain values are wrapped. */
export function asContribution<TValue>(
  value: TValue,
): TValue extends PoEffectContribution<PoEffectSurface, unknown, unknown, unknown, readonly AnyPoReadinessEntry[]>
  ? TValue
  : PoEffectContribution<'value', TValue> {
  return (isPoEffectContribution(value) ? value : contribution('value', Effect.succeed(value))) as never;
}

/**
 * Any routed surface with no dedicated helper (`resource/`, `skill/`, `restriction/` and the like): the
 * declaration, or an Effect that builds it from the enclosing root and injected contracts.
 */
export function defineContribution<TDeclaration, TError = never, TRequires = never>(
  file: PoAuthored<TDeclaration, TError, TRequires>,
): PoEffectContribution<'value', TDeclaration, TError, TRequires> {
  return contribution('value', file);
}

/**
 * A routed file whose cardinality is not exactly one. po-build reads the literal `cardinality`: it spreads a
 * `many` value into its surface and drops an absent `optional` value. At runtime the value passes through unchanged.
 */
export function defineRoutedContribution<TValue>(
  value: TValue,
  _options: { readonly cardinality: 'optional' | 'many' | 'collection' },
): TValue {
  return value;
}
/**
 * `tool/<name>.ts`: the canonical helper for a portable plugin tool. Adds the discriminant the contribution array
 * expects. The tool must work without `@agimon-ai/po-codemode`: trim model-facing text once with
 * `boundToolText` from `@agimon-ai/po-core/toolOutput`, gated by `forModel(context)`, so code mode gets full data.
 */
export function defineTool<TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<Omit<PoPluginTool, 'kind'>, 'name'>, TError, TRequires>,
): PoEffectContribution<'tool', PathSupplied<PoPluginTool, 'name'>, TError, TRequires> {
  const authored = contribution('tool', file);
  return {
    ...authored,
    make: Effect.map(authored.make, (tool) => ({ kind: 'tool', ...tool }) as PathSupplied<PoPluginTool, 'name'>),
  };
}

/**
 * `tool/<name>.server.ts`: the canonical helper for a native headless tool, handed to the host untouched.
 * Trim model-facing text once with `boundToolText` only when `forModel(context)` is true. Code-mode namespaces
 * stamp `context.invocation` through `codemodeToolContext`; that flag selects output shape only, never
 * authorization or approval. Keep fixed safety caps independent of the flag.
 */
export function defineServerTool<TParameters extends TSchema = TSchema, TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<PoHeadlessTool<TParameters>, 'name'>, TError, TRequires>,
): PoEffectContribution<'server-tool', PathSupplied<PoHeadlessTool<TParameters>, 'name'>, TError, TRequires> {
  return contribution('server-tool', file);
}

/** `command/<name>.ts`. Adds the discriminant the contribution array expects. */
export function defineCommand<TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<Omit<PoPluginCommand, 'kind'>, 'name'>, TError, TRequires>,
): PoEffectContribution<'command', PathSupplied<PoPluginCommand, 'name'>, TError, TRequires> {
  const authored = contribution('command', file);
  return {
    ...authored,
    make: Effect.map(
      authored.make,
      (command) => ({ kind: 'command', ...command }) as PathSupplied<PoPluginCommand, 'name'>,
    ),
  };
}

/** `command/<name>.server.ts`. A native headless or portable Po command. */
export function defineServerCommand<TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<PoHeadlessCommand | PoPluginCommand, 'name'>, TError, TRequires>,
): PoEffectContribution<
  'server-command',
  PathSupplied<PoHeadlessCommand | PoPluginCommand, 'name'>,
  TError,
  TRequires
> {
  return contribution('server-command', file);
}

/** `hook/<event>.ts`. Name the event here too when the handler needs a precise payload. */
export function defineHook<TEvent extends PoHeadlessEventName = PoHeadlessEventName, TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata, TError, TRequires>,
): PoEffectContribution<'hook', PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata, TError, TRequires>;
export function defineHook<TEvent extends PoHeadlessEventName = PoHeadlessEventName, TError = never, TRequires = never>(
  file: PoAuthored<(PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata) | undefined, TError, TRequires>,
): PoEffectContribution<
  'hook',
  (PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata) | undefined,
  TError,
  TRequires
>;
export function defineHook<TEvent extends PoHeadlessEventName = PoHeadlessEventName, TError = never, TRequires = never>(
  file: PoAuthored<(PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata) | undefined, TError, TRequires>,
): PoEffectContribution<
  'hook',
  (PathSupplied<PoHeadlessHook<TEvent>, 'event'> & HookMetadata) | undefined,
  TError,
  TRequires
> {
  return contribution('hook', file);
}

/** `api/<segments>/route.ts`. The folder path is the route. */
export function defineRoute<TError = never, TRequires = never>(
  file: PoAuthored<PoApi, TError, TRequires>,
): PoEffectContribution<'route', PoApi, TError, TRequires> {
  return contribution('route', file);
}

/** `method/<member>.ts`. Build the value with `defineServerMethod` to keep schema inference. */
export function defineMethod<TError = never, TRequires = never>(
  file: PoAuthored<PoServerMethod, TError, TRequires>,
): PoEffectContribution<'method', PoServerMethod, TError, TRequires> {
  return contribution('method', file);
}

/** `channel/<frameType>.ts`. */
export function defineChannel<TError = never, TRequires = never>(
  file: PoAuthored<PathSupplied<PoHubChannel, 'frameType'>, TError, TRequires>,
): PoEffectContribution<'channel', PathSupplied<PoHubChannel, 'frameType'>, TError, TRequires> {
  return contribution('channel', file);
}

export interface PoActivityOptions<TReadiness extends readonly AnyPoReadinessEntry[] = readonly []> {
  readonly readiness?: TReadiness;
}

/** A session activity, composed on a session `root.server.ts` rather than a scanned folder. */
export function defineActivity<TError = never, TRequires = never>(
  file: PoAuthored<PoHeadlessActivity, TError, TRequires>,
): PoEffectContribution<'activity', PoHeadlessActivity, TError, TRequires, readonly []>;
export function defineActivity<
  TError = never,
  TRequires = never,
  const TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
>(
  file: PoAuthored<PoHeadlessActivity, TError, TRequires>,
  options: PoActivityOptions<TReadiness>,
): PoEffectContribution<'activity', PoHeadlessActivity, TError, TRequires, TReadiness>;
export function defineActivity<TError, TRequires>(
  file: PoAuthored<PoHeadlessActivity, TError, TRequires>,
  options?: PoActivityOptions<readonly AnyPoReadinessEntry[]>,
): PoEffectContribution<'activity', PoHeadlessActivity, TError, TRequires, readonly AnyPoReadinessEntry[]> {
  const base = contribution('activity', file);
  return { ...base, readiness: options?.readiness };
}

/**
 * `contract/<name>.server.ts`. Publishes a tag the level's root implements through `defineService`.
 * Identity at runtime: the build reads `tag.po` for `provides`, po-brain and the compile gate.
 */
export function defineServiceContract<TTag extends AnyPoServiceTag>(tag: TTag): TTag {
  return tag;
}

/**
 * A service a root provides: `Tag` built by an Effect (scoped finalizers allowed) or given as a
 * Layer. Composed on `root.services`, which mounts before any deferred surface is built.
 */
export function defineService<
  TIdentifier,
  TShape,
  TError = never,
  TRequires = never,
  Snapshot = never,
  RestoreError = never,
>(
  tag: Context.Key<TIdentifier, TShape>,
  build: Effect.Effect<TShape, TError, TRequires> | Layer.Layer<TIdentifier, TError, TRequires>,
  recovery?: PoRecovery<NoInfer<TShape>, Snapshot, RestoreError>,
): Layer.Layer<TIdentifier, TError | RestoreError, Exclude<TRequires, Scope.Scope>> {
  const layer = Layer.isLayer(build)
    ? (build as Layer.Layer<TIdentifier, TError, Exclude<TRequires, Scope.Scope>>)
    : Layer.effect(tag, build as Effect.Effect<TShape, TError, TRequires>);
  return recoverableLayer(tag, layer, recovery);
}

/** The root value's service identity; branded by the root id so two roots stay distinct in `R`. */
export interface PoRootIdentity<TId extends string> {
  readonly _poRoot: TId;
}

type AnyPoActivityContribution = PoEffectContribution<
  'activity',
  PoHeadlessActivity,
  unknown,
  unknown,
  readonly AnyPoReadinessEntry[]
>;

export interface PoEffectRoot<
  TValue,
  TError,
  TRequires,
  TId extends string = string,
  TInject extends readonly AnyPoServiceTag[] = readonly AnyPoServiceTag[],
  TServices extends readonly Layer.Any[] = readonly Layer.Any[],
  TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
  TActivities extends readonly AnyPoActivityContribution[] = readonly AnyPoActivityContribution[],
> {
  readonly _tag: typeof PO_EFFECT_ROOT;
  /** Surfaces beneath the root read its value with `yield* root.tag`. */
  readonly tag: Context.Service<PoRootIdentity<TId>, TValue>;
  readonly layer: Layer.Layer<PoRootIdentity<TId>, TError, Exclude<TRequires, Scope.Scope>>;
  /** Contracts the level waits for before it builds this root, and restarts with when they change. */
  readonly inject: TInject;
  /** Optional host capabilities admitted only when bound on the host at mount; never blocks mount when absent. */
  readonly optionalHostCapabilities?: readonly AnyPoServiceTag[];
  /** Stop the old generation before starting a new one: for single-owner external resources. */
  readonly exclusive: boolean;
  /** Only explicit false consents to overlap. Legacy roots leave this absent. */
  readonly handoffMode?: 'exclusive' | 'overlap';
  /** Only explicit true declares support for outstanding media release obligations. */
  readonly enforcesMediaReleaseObligations?: boolean;
  /** Kept as a tuple so the generated entry can check what each layer provides and reads. */
  readonly services: TServices;
  readonly activities: TActivities;
  /** Declarative readiness prerequisites validated by the compile gate and fulfilled by DiPublicationOwner. */
  readonly readiness?: TReadiness;
  /** Pure pre-model provider routes, read without building the root. */
  readonly providerOverrides?: PoServerProviderOverrides;
  /** Contracts the root provides lazily through `scope.provide`; listed in the manifest, never mounted eagerly. */
  readonly publishes?: readonly AnyPoServiceTag[];
}

export interface PoEffectRootOptions<
  TId extends string,
  TInject extends readonly AnyPoServiceTag[] = readonly AnyPoServiceTag[],
  TServices extends readonly Layer.Any[] = readonly Layer.Any[],
  TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
  TActivities extends readonly AnyPoActivityContribution[] = readonly AnyPoActivityContribution[],
> {
  /** A stable key for the root value. Defaults to one unique within this bundle. */
  readonly id?: TId;
  readonly inject?: TInject;
  /** Optional host capabilities admitted only when bound on the host at mount; never blocks mount when absent. */
  readonly optionalHostCapabilities?: readonly AnyPoServiceTag[];
  readonly exclusive?: boolean;
  readonly enforcesMediaReleaseObligations?: boolean;
  readonly services?: TServices;
  readonly activities?: TActivities;
  readonly readiness?: TReadiness;
  readonly providerOverrides?: PoServerProviderOverrides;
  readonly publishes?: readonly AnyPoServiceTag[];
}

type RootRecovery<Value, Snapshot, E> =
  | PoRecovery<NoInfer<Value>, Snapshot, E>
  | { readonly backup?: never; readonly restore?: never };

let rootSequence = 0;

/**
 * `root.server.ts`. Builds the value its subtree shares. Cleanup is `Effect.addFinalizer` or
 * `Effect.acquireRelease` inside `build`; the root's scope closes on unmount or reload.
 */
export function defineRoot<
  TValue,
  TError = never,
  TRequires = never,
  const TId extends string = string,
  const TInject extends readonly AnyPoServiceTag[] = readonly [],
  const TServices extends readonly Layer.Any[] = readonly [],
  const TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
  const TActivities extends readonly AnyPoActivityContribution[] = readonly [],
  Snapshot = never,
  RestoreError = never,
>(
  build: Effect.Effect<TValue, TError, TRequires>,
  options: PoEffectRootOptions<TId, TInject, TServices, TReadiness, TActivities> &
    PoRecovery<NoInfer<TValue>, Snapshot, RestoreError> &
    (readonly [] extends TInject ? {} : { inject: TInject }) &
    (readonly [] extends TServices ? {} : { services: TServices }) &
    (readonly [] extends TReadiness ? {} : { readiness: TReadiness }) &
    (readonly [] extends TActivities ? {} : { activities: TActivities }),
): PoEffectRoot<TValue, TError | RestoreError, TRequires, TId, TInject, TServices, TReadiness, TActivities>;
export function defineRoot<
  TValue,
  TError = never,
  TRequires = never,
  const TId extends string = string,
  const TInject extends readonly AnyPoServiceTag[] = readonly [],
  const TServices extends readonly Layer.Any[] = readonly [],
  const TReadiness extends readonly AnyPoReadinessEntry[] = readonly [],
  const TActivities extends readonly AnyPoActivityContribution[] = readonly [],
>(
  build: Effect.Effect<TValue, TError, TRequires>,
  ...args: readonly [] extends TInject & TServices & TReadiness & TActivities
    ? [
        options?: PoEffectRootOptions<TId, TInject, TServices, TReadiness, TActivities> & {
          readonly backup?: never;
          readonly restore?: never;
        },
      ]
    : [
        options: PoEffectRootOptions<TId, TInject, TServices, TReadiness, TActivities> & {
          readonly backup?: never;
          readonly restore?: never;
        } & (readonly [] extends TInject ? {} : { inject: TInject }) &
          (readonly [] extends TServices ? {} : { services: TServices }) &
          (readonly [] extends TReadiness ? {} : { readiness: TReadiness }) &
          (readonly [] extends TActivities ? {} : { activities: TActivities }),
      ]
): PoEffectRoot<TValue, TError, TRequires, TId, TInject, TServices, TReadiness, TActivities>;
export function defineRoot<TValue, TError, TRequires, TId extends string, Snapshot, RestoreError>(
  build: Effect.Effect<TValue, TError, TRequires>,
  options: PoEffectRootOptions<TId> & RootRecovery<TValue, Snapshot, RestoreError> = {},
): PoEffectRoot<TValue, TError | RestoreError, TRequires, TId> {
  const { exclusive, enforcesMediaReleaseObligations } = options;
  const id = options.id ?? `po/root/${++rootSequence}`;
  const tag = Context.Service<PoRootIdentity<TId>, TValue>(id);
  return {
    _tag: PO_EFFECT_ROOT,
    tag,
    layer: recoverableLayer(tag, Layer.effect(tag, build), options),
    inject: options.inject ?? [],
    ...(options.optionalHostCapabilities === undefined
      ? {}
      : { optionalHostCapabilities: options.optionalHostCapabilities }),
    exclusive: exclusive === true,
    ...(typeof exclusive === 'boolean' ? { handoffMode: exclusive ? 'exclusive' : 'overlap' } : {}),
    ...(enforcesMediaReleaseObligations === undefined ? {} : { enforcesMediaReleaseObligations }),
    services: options.services ?? [],
    activities: options.activities ?? [],
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
    ...(options.publishes === undefined ? {} : { publishes: options.publishes }),
    ...(options.providerOverrides === undefined ? {} : { providerOverrides: options.providerOverrides }),
  };
}

export function isPoEffectRoot(value: unknown): value is PoEffectRoot<unknown, unknown, unknown> {
  return typeof value === 'object' && value !== null && (value as { _tag?: unknown })._tag === PO_EFFECT_ROOT;
}

/** Builds a surface's declaration in the `Context` the host assembled for its plugin. */
export function buildContribution<TDeclaration, TError>(
  surface: PoEffectContribution<PoEffectSurface, TDeclaration, TError, unknown, readonly AnyPoReadinessEntry[]>,
  context: Context.Context<never>,
): Effect.Effect<TDeclaration, TError> {
  return Effect.provideContext(
    (surface as unknown as { readonly make: Effect.Effect<TDeclaration, TError, never> }).make,
    context,
  );
}
