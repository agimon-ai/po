import { Context } from 'effect';

export type PoApiScope = 'host' | 'workspace' | 'session';

/** Refuses retired host-scope vocabulary at version boundaries. */
export function requireCurrentScope<T>(value: T): T {
  if (value === 'global') throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  return value;
}

/**
 * An Effect service key for a Po contract.
 *
 * The runtime identity is the string `id`, which is what `Context.Context` keys on
 * (effect `Context.ts` `Key.key`), so two Rolldown bundles that each import a zero-code
 * descriptor with the same `id` resolve the same service. The `Identifier` type is branded by
 * that literal id, so the requirement channel `R` of an Effect names exactly the contracts it
 * reads, and `scope` is a phantom the compile gate checks against the folder that uses it.
 */
export interface PoServiceIdentity<TId extends string> {
  readonly _poServiceId: TId;
}

export interface PoServiceTagMetadata<TScope extends PoApiScope = PoApiScope> {
  readonly id: string;
  readonly scope: TScope;
  /** What this service offers an author. Required and nonblank so po-brain can describe it. */
  readonly description: string;
  /** Names the policy the capability broker applies before granting the service. */
  readonly policyClass?: string;
  /** Workspace contract ID this session facade explicitly projects. */
  readonly projectionOf?: string;
}

export type PoServiceTag<TId extends string, TShape, TScope extends PoApiScope = PoApiScope> = Context.Service<
  PoServiceIdentity<TId>,
  TShape
> & { readonly po: PoServiceTagMetadata<TScope> & { readonly id: TId } };

/** An abstract service: the name every level resolves and the level that provides it. */
export interface PoServiceContract<T> {
  readonly name: string;
  readonly scope: PoApiScope;
  /** What this service offers an author. Built public contracts require a nonblank description. */
  readonly description?: string;
  readonly projectionOf?: string;
  /** Type carrier only; never set at runtime. */
  readonly _type?: T;
}

/**
 * A contract that is also the Effect service key for its name, so Effect plugins inject and provide it.
 * Declared through the curried form, the id and scope are literals and the compile gate checks them.
 */
export type PoServiceContractTag<
  T,
  TName extends string = string,
  TScope extends PoApiScope = PoApiScope,
> = PoServiceContract<T> & PoServiceTag<TName, T, TScope>;

interface PoServiceContractOptions<TScope extends PoApiScope> {
  readonly scope: TScope;
  readonly description?: string;
  readonly policyClass?: string;
  /** Workspace contract ID this session facade explicitly projects. */
  readonly projectionOf?: string;
}

// Shared by every contract key: the methods Effect reads from a `Context.Service` key.
const SERVICE_KEY_PROTO: object = Object.getPrototypeOf(Context.Service<unknown>('po/service-contract'));

function buildServiceContract<T, TName extends string, TScope extends PoApiScope>(
  name: TName,
  options: PoServiceContractOptions<TScope>,
): PoServiceContractTag<T, TName, TScope> {
  // A plugin built before the rename passes 'global' at runtime.
  const scope = requireCurrentScope(options.scope) as TScope;
  const projection =
    scope === 'session' && typeof options.projectionOf === 'string' ? { projectionOf: options.projectionOf } : {};
  // A plain object on the key prototype, not the key's function form, so contracts stay cloneable data.
  return Object.assign(Object.create(SERVICE_KEY_PROTO) as PoServiceContractTag<T, TName, TScope>, {
    ...projection,
    key: name,
    name,
    scope,
    ...(options.description === undefined ? {} : { description: options.description }),
    po: {
      ...projection,
      id: name,
      scope,
      description: options.description ?? '',
      ...(options.policyClass === undefined ? {} : { policyClass: options.policyClass }),
    },
  });
}

/** Rehydrate an existing binding's identity without importing plugin-owned keys or policy metadata. */
export function snapshotServiceContract<T>({
  name,
  scope,
  description,
}: PoServiceContract<T>): PoServiceContractTag<T> {
  return buildServiceContract(name, { scope, ...(description ? { description } : {}) });
}
/**
 * Declares a contract. Prefer the curried form, `defineServiceContract<Shape>()('po/x', { scope: 'host', ... })`:
 * TypeScript cannot infer the id and scope literals while the shape is explicit, and the compile gate
 * needs them. The direct form types its id as `string`, so the gate treats every such contract alike.
 */
export function defineServiceContract<T>(): <const TName extends string, const TScope extends PoApiScope>(
  name: TName,
  options: Omit<PoServiceTagMetadata<TScope>, 'id'>,
) => PoServiceContractTag<T, TName, TScope>;
export function defineServiceContract<T>(
  name: string,
  options: PoServiceContractOptions<PoApiScope>,
): PoServiceContractTag<T>;
export function defineServiceContract<T>(name?: string, options?: PoServiceContractOptions<PoApiScope>): unknown {
  if (name === undefined)
    return (id: string, metadata: Omit<PoServiceTagMetadata, 'id'>) => {
      if (!id.trim()) throw new TypeError('A Po service contract needs a nonblank id.');
      if (!['host', 'workspace', 'session'].includes(metadata.scope)) throw new TypeError('Unknown Po service scope.');
      if (!metadata.description?.trim()) throw new TypeError('A Po service contract needs a nonblank description.');
      return buildServiceContract(id, metadata);
    };
  return buildServiceContract<T, string, PoApiScope>(name, options!);
}

export type PoReadinessMode = 'loader' | 'execution';

export type PoReadinessDegradation = 'none' | 'degraded';

type AnyPoReadinessTag = Context.Key<unknown, unknown> & { readonly po: PoServiceTagMetadata };

export interface PoReadinessPrerequisite<TTag extends AnyPoReadinessTag = AnyPoReadinessTag> {
  readonly contract: TTag;
  readonly optional?: boolean;
  readonly mode?: PoReadinessMode;
}

export const PO_READINESS_CONTRACT = 'po/readiness-contract';

export interface PoReadinessContract<
  TId extends string = string,
  TScope extends PoApiScope = PoApiScope,
  TRequires extends readonly PoReadinessPrerequisite[] = readonly PoReadinessPrerequisite[],
> {
  readonly _tag: typeof PO_READINESS_CONTRACT;
  readonly id: TId;
  readonly scope: TScope;
  readonly description: string;
  readonly prerequisites: TRequires;
  readonly degradation: PoReadinessDegradation;
  readonly mode: PoReadinessMode;
}

export interface PoReadinessContractOptions<
  TScope extends PoApiScope,
  TRequires extends readonly PoReadinessPrerequisite[] = readonly [],
> {
  readonly scope: TScope;
  readonly description: string;
  readonly prerequisites?: TRequires;
  readonly degradation?: PoReadinessDegradation;
  readonly mode?: PoReadinessMode;
}

/** Declares a typed readiness contract: prerequisites, optionality, capability mode, and permitted degradation. */
export function defineReadinessContract<
  const TId extends string,
  const TScope extends PoApiScope,
  const TRequires extends readonly PoReadinessPrerequisite[] = readonly [],
>(id: TId, options: PoReadinessContractOptions<TScope, TRequires>): PoReadinessContract<TId, TScope, TRequires> {
  if (!id.trim()) throw new TypeError('A Po readiness contract needs a nonblank id.');
  const scope = requireCurrentScope(options.scope) as TScope;
  if (!['host', 'workspace', 'session'].includes(scope)) throw new TypeError('Unknown Po service scope.');
  if (!options.description?.trim()) throw new TypeError('A Po readiness contract needs a nonblank description.');
  return {
    _tag: PO_READINESS_CONTRACT,
    id,
    scope,
    description: options.description,
    prerequisites: (options.prerequisites ?? []) as TRequires,
    degradation: options.degradation ?? 'none',
    mode: options.mode ?? 'execution',
  };
}

export function isPoReadinessContract(value: unknown): value is PoReadinessContract {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { _tag?: unknown })._tag === PO_READINESS_CONTRACT &&
    typeof (value as { id?: unknown }).id === 'string' &&
    Array.isArray((value as { prerequisites?: unknown }).prerequisites)
  );
}

/** Separate cold metadata loader and lazy scoped execution capabilities for a service contract. */
export interface PoLazyServiceShape<TLoader, TExecution> {
  readonly loader: TLoader;
  readonly execution: TExecution;
}

export interface PoLazyServiceTagMetadata<TScope extends PoApiScope = PoApiScope> extends PoServiceTagMetadata<TScope> {
  readonly lazy: true;
  readonly modes: readonly PoReadinessMode[];
  readonly readiness?: readonly PoReadinessContract<string, PoApiScope>[];
}

export type PoLazyServiceContractTag<
  TLoader,
  TExecution,
  TName extends string = string,
  TScope extends PoApiScope = PoApiScope,
> = PoServiceContractTag<PoLazyServiceShape<TLoader, TExecution>, TName, TScope> & {
  readonly _poLazyKind: 'lazy';
  readonly _poLoader?: TLoader;
  readonly _poExecution?: TExecution;
  readonly po: PoLazyServiceTagMetadata<TScope> & { readonly id: TName };
};

export interface PoLazyServiceContractOptions<TScope extends PoApiScope> {
  readonly scope: TScope;
  readonly description: string;
  readonly policyClass?: string;
  /** Workspace contract ID this session facade explicitly projects. */
  readonly projectionOf?: string;
  readonly readiness?: readonly PoReadinessContract<string, PoApiScope>[];
}

/**
 * Declares a lazy service contract with distinct cold `loader` (metadata) and lazy scoped `execution`
 * capabilities. Use the curried form so the id and scope remain literals for compile-gate checking.
 */
export function defineLazyServiceContract<TLoader, TExecution>(): <
  const TName extends string,
  const TScope extends PoApiScope,
>(
  name: TName,
  options: PoLazyServiceContractOptions<TScope>,
) => PoLazyServiceContractTag<TLoader, TExecution, TName, TScope> {
  return (id, metadata) => {
    if (!id.trim()) throw new TypeError('A Po lazy service contract needs a nonblank id.');
    const scope = requireCurrentScope(metadata.scope);
    if (!['host', 'workspace', 'session'].includes(scope)) throw new TypeError('Unknown Po service scope.');
    if (!metadata.description?.trim()) throw new TypeError('A Po lazy service contract needs a nonblank description.');
    const base = buildServiceContract<PoLazyServiceShape<TLoader, TExecution>, typeof id, typeof scope>(id, metadata);
    return Object.assign(base, {
      _poLazyKind: 'lazy' as const,
      po: {
        ...base.po,
        lazy: true as const,
        modes: ['loader', 'execution'] as const,
        ...(metadata.readiness === undefined ? {} : { readiness: metadata.readiness }),
      },
    });
  };
}

export function isPoLazyServiceTag(value: unknown): value is PoLazyServiceContractTag<unknown, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { _poLazyKind?: unknown })._poLazyKind === 'lazy' &&
    (value as { po?: { lazy?: unknown } }).po?.lazy === true
  );
}
