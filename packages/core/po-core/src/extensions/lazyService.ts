import type {
  PoApiScope,
  PoLazyServiceContractTag,
  PoLazyServiceShape,
  PoServiceIdentity,
} from '@agimon-ai/po-contract/serverContract';
import { Context, Effect, Layer, Option, RcRef, Scope } from 'effect';

export const PO_LAZY_SERVICE_DESCRIPTOR = Symbol.for('po/lazy-service-descriptor');
export const PO_LAZY_SERVICE_RUNTIME = Symbol.for('po/lazy-service-runtime');

/** Phantom grant marking a lazy service in `PoRootGrants` so 1-arg `gateLoaderAt` forbids it. */
export interface PoLazyServiceGrant<TId extends string = string> {
  readonly _poLazyServiceId: TId;
}

export interface PoLazyServiceDescriptor<
  TLoader = unknown,
  TExecution = unknown,
  TLoaderError = unknown,
  TLoaderRequires = unknown,
  TExecError = unknown,
  TExecRequires = unknown,
> {
  readonly _tag: typeof PO_LAZY_SERVICE_DESCRIPTOR;
  readonly id: string;
  readonly scope: PoApiScope;
  readonly tag?: Pick<PoLazyServiceContractTag<TLoader, TExecution>, 'po' | 'key'>;
  readonly loader: Effect.Effect<TLoader, TLoaderError, TLoaderRequires>;
  readonly execution: Effect.Effect<TExecution, TExecError, TExecRequires>;
}

/** Generation-owned scoped execution runtime attached to a mounted lazy service binding. */
export interface PoLazyServiceRuntime<TExecution = unknown, TExecError = unknown> {
  readonly id: string;
  readonly scope: PoApiScope;
  /** Generation-owned scoped RcRef backing lazy execution acquisition. */
  readonly ref?: RcRef.RcRef<TExecution, TExecError>;
  /** Acquires the execution resource inside the caller's Scope, holding a lease for execution. */
  readonly acquire: Effect.Effect<TExecution, TExecError, Scope.Scope>;
  /** Releases idle residency without marking the binding retired (next demand reacquires). */
  readonly invalidate: Effect.Effect<void>;
  /** Permanently retires the binding and invalidates cached execution residency. */
  readonly retire: Effect.Effect<void>;
  /** Returns whether the binding has been retired. */
  readonly isRetired: () => boolean;
}

/** @internal Host hook provided by pluginMount so lazy services bind to the generation gate and fenced RcRef. */
export interface PoLazyServiceExecutionHost {
  readonly createRuntime: <TExecution, TExecError>(options: {
    readonly id: string;
    readonly scope: PoApiScope;
    readonly idleTimeToLive?: number | undefined;
    readonly acquire: Effect.Effect<TExecution, TExecError, Scope.Scope>;
  }) => Effect.Effect<PoLazyServiceRuntime<TExecution, TExecError>, never, Scope.Scope>;
}

/** @internal */
export const PoLazyServiceExecutionHost = Context.Service<PoLazyServiceExecutionHost>('po/lazy-service-execution-host');

export interface PoLazyServiceDefinition<
  TLoader,
  TExecution,
  TLoaderError = never,
  TLoaderRequires = never,
  TExecError = never,
  TExecRequires = never,
> {
  readonly loader: Effect.Effect<TLoader, TLoaderError, TLoaderRequires>;
  readonly execution: Effect.Effect<TExecution, TExecError, TExecRequires>;
}

/** Reads the generation-owned execution runtime handle from a bound lazy service, if present. */
export function getLazyServiceRuntime<TLoader, TExecution, TExecError = unknown>(
  service: PoLazyServiceShape<TLoader, TExecution>,
): PoLazyServiceRuntime<TExecution, TExecError> | undefined {
  const runtime = (service as { [PO_LAZY_SERVICE_RUNTIME]?: unknown })[PO_LAZY_SERVICE_RUNTIME];
  if (typeof runtime !== 'object' || runtime === null) return undefined;
  return runtime as PoLazyServiceRuntime<TExecution, TExecError>;
}

/** Acquires a lazy service's execution capability inside the caller's Scope, holding its lease for execution. */
export function acquireLazyServiceExecution<TLoader, TExecution, TExecError = unknown>(
  service: PoLazyServiceShape<TLoader, TExecution>,
): Effect.Effect<TExecution, TExecError, Scope.Scope> {
  const runtime = getLazyServiceRuntime<TLoader, TExecution, TExecError>(service);
  if (runtime !== undefined) return runtime.acquire;
  const descriptor = (service as { [PO_LAZY_SERVICE_DESCRIPTOR]?: PoLazyServiceDescriptor<TLoader, TExecution> })[
    PO_LAZY_SERVICE_DESCRIPTOR
  ];
  const id = descriptor?.id ?? 'unknown';
  return Effect.die(new Error(`Lazy service '${id}' has no generation-owned execution runtime attached.`));
}

/** Runs `use` with a leased lazy service execution capability, releasing the lease when `use` settles. */
export function withLazyServiceExecution<TLoader, TExecution, A, E, R, TExecError = unknown>(
  service: PoLazyServiceShape<TLoader, TExecution>,
  use: (execution: TExecution) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TExecError, Exclude<R, Scope.Scope>> {
  return Effect.scoped(
    Effect.flatMap(acquireLazyServiceExecution<TLoader, TExecution, TExecError>(service), (execution) =>
      use(execution),
    ),
  );
}

function makeLocalLazyRuntime<TExecution, TExecError>(options: {
  readonly id: string;
  readonly scope: PoApiScope;
  readonly acquire: Effect.Effect<TExecution, TExecError, Scope.Scope>;
}): Effect.Effect<PoLazyServiceRuntime<TExecution, TExecError>, never, Scope.Scope> {
  return Effect.gen(function* () {
    let retired = false;
    const ref = yield* RcRef.make({ acquire: options.acquire });
    const retire = Effect.suspend(() => {
      retired = true;
      return RcRef.invalidate(ref);
    });
    yield* Effect.addFinalizer(() => retire);
    const acquire: Effect.Effect<TExecution, TExecError, Scope.Scope> = Effect.suspend(() => {
      if (retired) {
        return Effect.die(new Error(`Lazy service '${options.id}' execution binding has been retired.`));
      }
      return RcRef.get(ref);
    });
    return {
      id: options.id,
      scope: options.scope,
      ref,
      acquire,
      invalidate: RcRef.invalidate(ref),
      retire,
      isRetired: () => retired,
    } satisfies PoLazyServiceRuntime<TExecution, TExecError>;
  });
}

function makeLazyExecutionProxy<TExecution, TExecError>(
  descriptor: PoLazyServiceDescriptor<unknown, TExecution>,
  runtime: PoLazyServiceRuntime<TExecution, TExecError>,
): TExecution {
  return new Proxy({} as object, {
    get(_target, property) {
      if (property === PO_LAZY_SERVICE_DESCRIPTOR) return descriptor;
      if (property === PO_LAZY_SERVICE_RUNTIME) return runtime;
      if (property === 'then') return undefined;
      return undefined;
    },
    has(_target, property) {
      return property === PO_LAZY_SERVICE_DESCRIPTOR || property === PO_LAZY_SERVICE_RUNTIME;
    },
  }) as TExecution;
}

/**
 * Provides a lazy service contract with separate cold `loader` and lazy scoped `execution` factories.
 * Mounting the layer builds only the metadata loader; execution is acquired on demand through the
 * generation-owned scoped `RcRef` runtime via `acquireLazyServiceExecution` / `withLazyServiceExecution`.
 */
export function defineLazyService<
  TLoader,
  TExecution,
  TName extends string,
  TScope extends PoApiScope,
  TLoaderError = never,
  TLoaderRequires = never,
  TExecError = never,
  TExecRequires = never,
>(
  tag: PoLazyServiceContractTag<TLoader, TExecution, TName, TScope>,
  definition: PoLazyServiceDefinition<TLoader, TExecution, TLoaderError, TLoaderRequires, TExecError, TExecRequires>,
): Layer.Layer<
  PoServiceIdentity<TName>,
  TLoaderError | TExecError,
  Exclude<TLoaderRequires | TExecRequires, Scope.Scope>
> & { readonly _poLazyService?: PoLazyServiceGrant<TName> } {
  const descriptor: PoLazyServiceDescriptor<
    TLoader,
    TExecution,
    TLoaderError,
    TLoaderRequires,
    TExecError,
    TExecRequires
  > = {
    _tag: PO_LAZY_SERVICE_DESCRIPTOR,
    id: tag.po.id,
    scope: tag.po.scope,
    tag,
    loader: definition.loader,
    execution: definition.execution,
  };
  const layer = Layer.effect(
    tag,
    Effect.gen(function* () {
      const loaderValue = yield* definition.loader;
      const baseContext = yield* Effect.context<Exclude<TExecRequires, Scope.Scope>>();
      // Context.add replaces the mount scope with the execution scope.
      const acquireExecution: Effect.Effect<TExecution, TExecError, Scope.Scope> = Effect.gen(function* () {
        const execScope = yield* Scope.Scope;
        return yield* Effect.provideContext(
          definition.execution,
          Context.add(baseContext, Scope.Scope, execScope) as Context.Context<TExecRequires>,
        );
      });
      const host = Context.getOption(baseContext, PoLazyServiceExecutionHost);
      const runtime = yield* Option.isSome(host)
        ? host.value.createRuntime({ id: tag.po.id, scope: tag.po.scope, acquire: acquireExecution })
        : makeLocalLazyRuntime({ id: tag.po.id, scope: tag.po.scope, acquire: acquireExecution });
      const binding = {
        loader: loaderValue,
        execution: makeLazyExecutionProxy(descriptor as PoLazyServiceDescriptor<unknown, TExecution>, runtime),
      } as PoLazyServiceShape<TLoader, TExecution>;
      Object.defineProperty(binding, PO_LAZY_SERVICE_DESCRIPTOR, {
        value: descriptor,
        enumerable: false,
      });
      Object.defineProperty(binding, PO_LAZY_SERVICE_RUNTIME, {
        value: runtime,
        enumerable: false,
      });
      return binding;
    }),
  ) as Layer.Layer<
    PoServiceIdentity<TName>,
    TLoaderError | TExecError,
    Exclude<TLoaderRequires | TExecRequires, Scope.Scope>
  >;
  Object.defineProperty(layer, PO_LAZY_SERVICE_DESCRIPTOR, {
    value: descriptor,
    enumerable: false,
  });
  return layer as Layer.Layer<
    PoServiceIdentity<TName>,
    TLoaderError | TExecError,
    Exclude<TLoaderRequires | TExecRequires, Scope.Scope>
  > & { readonly _poLazyService?: PoLazyServiceGrant<TName> };
}

export function isPoLazyServiceLayer(
  value: unknown,
): value is Layer.Any & { readonly [PO_LAZY_SERVICE_DESCRIPTOR]: PoLazyServiceDescriptor } {
  const descriptor =
    typeof value === 'object' && value !== null
      ? (value as { [PO_LAZY_SERVICE_DESCRIPTOR]?: unknown })[PO_LAZY_SERVICE_DESCRIPTOR]
      : undefined;
  if (!Layer.isLayer(value)) return false;
  return (
    typeof descriptor === 'object' &&
    descriptor !== null &&
    (descriptor as { _tag?: unknown })._tag === PO_LAZY_SERVICE_DESCRIPTOR &&
    typeof (descriptor as { id?: unknown }).id === 'string' &&
    Effect.isEffect((descriptor as { loader?: unknown }).loader) &&
    Effect.isEffect((descriptor as { execution?: unknown }).execution)
  );
}
