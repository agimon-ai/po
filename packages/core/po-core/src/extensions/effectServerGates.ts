import type { PoServiceIdentity } from '@agimon-ai/po-contract/serverContract';
import type { Layer, Context, Path } from 'effect';
import type { Digest } from 'effect/crypto';

import type { PO_PACKAGE_RESOURCE_CONTRACT } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoInvocation } from '../schemas/pluginAbi';
import type { PO_SERVER_HOST_CONTRACT } from '../schemas/serverPlugin';
import type { PO_SERVER_SCOPE_CONTRACT } from '../schemas/serverScope';
import type { AnyPoServiceTag, PoServiceRequirement } from '../schemas/serviceTag';
import type {
  AnyPoReadinessEntry,
  PoEffectContribution,
  PoEffectRoot,
  PoEffectSurface,
  PoLazyServiceContractTag,
  PoReadinessContract,
  PoReadinessPrerequisite,
} from './effectExtensionFile';
import type { PoLazyServiceGrant } from './lazyService';

/** `tag` and `layer` are invariant in the root id, so the widened root keeps only their keys. */
export type AnyRoot = Omit<
  PoEffectRoot<
    unknown,
    unknown,
    unknown,
    string,
    readonly AnyPoServiceTag[],
    readonly Layer.Any[],
    readonly AnyPoReadinessEntry[]
  >,
  'tag' | 'layer'
> & { readonly tag: Context.Key<unknown, unknown>; readonly layer: Layer.Any };
export type AnySurface = PoEffectContribution<
  PoEffectSurface,
  unknown,
  unknown,
  unknown,
  readonly AnyPoReadinessEntry[]
>;

/** Scopes whose services a folder at `TLevel` may read: its own and every enclosing one. */
export type PoScopesVisibleAt<TLevel extends PoApiScope> = TLevel extends 'host'
  ? 'host'
  : TLevel extends 'workspace'
    ? 'host' | 'workspace'
    : PoApiScope;

/**
 * A tag's requirement when its scope is visible at `TLevel`; a deeper-scoped tag grants nothing. A contract
 * declared without a literal scope (the direct `defineServiceContract` form) is left to the runtime check.
 */
type VisibleRequirement<TTag, TLevel extends PoApiScope> = TTag extends { readonly po: { readonly scope: infer S } }
  ? [PoApiScope] extends [S]
    ? PoServiceRequirement<TTag>
    : [S] extends [PoScopesVisibleAt<TLevel>]
      ? PoServiceRequirement<TTag>
      : never
  : never;

/** Every level's mount provides its own scope service, server host, platform defaults, and package resource reader, with or without a root. */
type PoBaseGrants =
  | Path.Path
  | Digest.Digest
  | PoServiceRequirement<typeof PO_SERVER_SCOPE_CONTRACT>
  | PoServiceRequirement<typeof PO_SERVER_HOST_CONTRACT>
  | PoServiceRequirement<typeof PO_PACKAGE_RESOURCE_CONTRACT>
  | PoInvocation;

type RootInjects<TRoot, TLevel extends PoApiScope> = TRoot extends { readonly inject: readonly (infer T)[] }
  ? VisibleRequirement<T, TLevel>
  : never;

// Even an unused injection participates in mount ordering. Widened scopes
// still require runtime validation, as with VisibleRequirement.
type DeeperInjections<TRoot, TLevel extends PoApiScope> = TRoot extends {
  readonly inject: readonly (infer T)[];
}
  ? Extract<T, { readonly po: { readonly scope: Exclude<PoApiScope, PoScopesVisibleAt<TLevel>> } }>
  : never;

type RootServicesOut<TRoot> = TRoot extends { readonly services: readonly (infer L extends Layer.Any)[] }
  ? Layer.Success<L>
  : never;

type RootServicesIn<TRoot> = TRoot extends { readonly services: readonly (infer L extends Layer.Any)[] }
  ? Layer.Services<L>
  : never;

type RootIdentity<TRoot> = TRoot extends { readonly tag: Context.Key<infer I, unknown> } ? I : never;

type RootLazyInjects<TRoot, TLevel extends PoApiScope> = TRoot extends {
  readonly inject: readonly (infer T)[];
}
  ? T extends PoLazyServiceContractTag<unknown, unknown, infer TId, PoApiScope>
    ? [VisibleRequirement<T, TLevel>] extends [never]
      ? never
      : PoLazyServiceGrant<TId>
    : never
  : never;

type RootLazyServicesOut<TRoot> = TRoot extends {
  readonly services: readonly (infer L)[];
}
  ? L extends { readonly _poLazyService?: PoLazyServiceGrant<infer TId> }
    ? PoLazyServiceGrant<TId>
    : never
  : never;

/** What a root at `TLevel` grants the surfaces and roots beneath it. */
export type PoRootGrants<TRoot, TLevel extends PoApiScope> =
  | RootIdentity<TRoot>
  | RootInjects<TRoot, TLevel>
  | RootServicesOut<TRoot>
  | RootLazyInjects<TRoot, TLevel>
  | RootLazyServicesOut<TRoot>;

type RootLayerRequires<TRoot> = TRoot extends { readonly layer: infer L extends Layer.Any } ? Layer.Services<L> : never;

type ReadinessEntryRequirement<TEntry> =
  TEntry extends PoReadinessContract<string, PoApiScope, infer TPrereqs extends readonly PoReadinessPrerequisite[]>
    ? TPrereqs[number] extends { readonly contract: infer TTag }
      ? PoServiceRequirement<TTag>
      : never
    : TEntry extends { readonly contract: infer TTag }
      ? PoServiceRequirement<TTag>
      : TEntry extends AnyPoServiceTag
        ? PoServiceRequirement<TEntry>
        : never;

type ReadinessListRequirement<TList> = TList extends readonly (infer TEntry)[]
  ? ReadinessEntryRequirement<TEntry>
  : never;

type RootReadinessRequires<TRoot> = TRoot extends { readonly readiness?: infer TList }
  ? ReadinessListRequirement<TList>
  : never;

type RootActivityReadinessRequires<TRoot> = TRoot extends {
  readonly activities: readonly (infer A)[];
}
  ? A extends PoEffectContribution<
      'activity',
      unknown,
      unknown,
      unknown,
      infer TReadiness extends readonly AnyPoReadinessEntry[]
    >
    ? ReadinessListRequirement<TReadiness>
    : never
  : never;

type LazyRequirementOf<TAllowed> =
  | (TAllowed extends PoLazyServiceContractTag<unknown, unknown, infer TId, PoApiScope>
      ? PoServiceRequirement<PoLazyServiceContractTag<unknown, unknown, TId, PoApiScope>>
      : never)
  | (TAllowed extends PoLazyServiceGrant<infer TId> ? PoServiceIdentity<TId> : never);
/** `unknown` when the root is allowed, otherwise a field naming what it may not read or declare ready. */
export type PoRootGate<TRoot, TEnclosing, TLevel extends PoApiScope> = [RootServicesIn<TRoot>] extends [
  TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootIdentity<TRoot>,
]
  ? [RootLayerRequires<TRoot>] extends [TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel>]
    ? [RootReadinessRequires<TRoot>] extends [
        TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootServicesOut<TRoot>,
      ]
      ? [RootActivityReadinessRequires<TRoot>] extends [
          TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootServicesOut<TRoot>,
        ]
        ? [DeeperInjections<TRoot, TLevel>] extends [never]
          ? unknown
          : { readonly _poRootInjectsDeeperScope: DeeperInjections<TRoot, TLevel> }
        : {
            readonly _poActivityMissingReadinessGrant: Exclude<
              RootActivityReadinessRequires<TRoot>,
              TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootServicesOut<TRoot>
            >;
          }
      : {
          readonly _poReadinessUndeclared: Exclude<
            RootReadinessRequires<TRoot>,
            TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootServicesOut<TRoot>
          >;
        }
    : {
        readonly _poRootReadsUndeclared: Exclude<
          RootLayerRequires<TRoot>,
          TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel>
        >;
      }
  : {
      readonly _poServiceReadsUndeclared: Exclude<
        RootServicesIn<TRoot>,
        TEnclosing | PoBaseGrants | RootInjects<TRoot, TLevel> | RootIdentity<TRoot>
      >;
    };

/** `unknown` when the surface is allowed, otherwise a field naming the unhandled error, requirement, or missing readiness grant. */
export type PoSurfaceGate<TSurface, TAllowed> =
  TSurface extends PoEffectContribution<
    PoEffectSurface,
    unknown,
    infer E,
    infer R,
    infer TReadiness extends readonly AnyPoReadinessEntry[]
  >
    ? [E] extends [never]
      ? [R] extends [TAllowed | PoBaseGrants]
        ? [ReadinessListRequirement<TReadiness>] extends [TAllowed | PoBaseGrants]
          ? unknown
          : {
              readonly _poActivityMissingReadinessGrant: Exclude<
                ReadinessListRequirement<TReadiness>,
                TAllowed | PoBaseGrants
              >;
            }
        : { readonly _poReadsUndeclared: Exclude<R, TAllowed | PoBaseGrants> }
      : { readonly _poUnhandledError: E }
    : never;

/** Rejects loader-only surfaces that request execution capabilities from a lazy service contract. */
export type PoLoaderSurfaceGate<TSurface, TAllowed, TForbiddenExecution = LazyRequirementOf<TAllowed>> =
  TSurface extends PoEffectContribution<
    PoEffectSurface,
    unknown,
    infer E,
    infer R,
    infer TReadiness extends readonly AnyPoReadinessEntry[]
  >
    ? [E] extends [never]
      ? [Extract<R, TForbiddenExecution>] extends [never]
        ? [R] extends [TAllowed | PoBaseGrants]
          ? [ReadinessListRequirement<TReadiness>] extends [TAllowed | PoBaseGrants]
            ? unknown
            : {
                readonly _poActivityMissingReadinessGrant: Exclude<
                  ReadinessListRequirement<TReadiness>,
                  TAllowed | PoBaseGrants
                >;
              }
          : { readonly _poReadsUndeclared: Exclude<R, TAllowed | PoBaseGrants> }
        : { readonly _poLoaderCannotRequireExecution: Extract<R, TForbiddenExecution> }
      : { readonly _poUnhandledError: E }
    : never;

/** Checks a root against what its enclosing roots grant and what its own `inject` may name at `TLevel`. */
export function gateRoot<TEnclosing, TLevel extends PoApiScope>() {
  return <TRoot extends AnyRoot>(root: TRoot & PoRootGate<TRoot, TEnclosing, TLevel>): TRoot => root;
}

/** Checks a surface against what the roots enclosing its folder grant. */
export function gateAt<TAllowed>() {
  return <TSurface extends AnySurface>(surface: TSurface & PoSurfaceGate<TSurface, TAllowed>): TSurface => surface;
}

/** Checks a loader-only surface against allowed grants and rejects lazy execution dependencies. */
export function gateLoaderAt<TAllowed, TForbiddenExecution = LazyRequirementOf<TAllowed>>() {
  return <TSurface extends AnySurface>(
    surface: TSurface & PoLoaderSurfaceGate<TSurface, TAllowed, TForbiddenExecution>,
  ): TSurface => surface;
}

/** `unknown` when some root at the level implements the contract, otherwise a field naming it. */
export type PoProvideGate<TTag, TProvided> = [PoServiceRequirement<TTag>] extends [TProvided]
  ? unknown
  : { readonly _poContractHasNoImplementation: PoServiceRequirement<TTag> };

/** Checks that a level's `contract/` file is implemented by one of its roots' `services`. */
export function gateProvides<TProvided>() {
  return <TTag extends AnyPoServiceTag>(tag: TTag & PoProvideGate<TTag, TProvided>): TTag => tag;
}
