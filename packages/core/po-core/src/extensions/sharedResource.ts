import { defineServiceContract, type PoServiceContractTag } from '@agimon-ai/po-contract/serverContract';
import { Context, Effect, Option, Scope, Semaphore } from 'effect';

import { PoRefusal } from '../dataTypes/effectBoundaryErrors';
import type { BrowserCapacityError } from '../dataTypes/sharedResourceErrors';
import { PoLazyServiceExecutionHost } from './lazyService';

/** Consumers own a scoped borrow, never the pool, factory or shutdown controls. */
export interface PoSharedResource<A, Name extends string = string, E = unknown> {
  readonly name: Name;
  readonly acquire: Effect.Effect<A, E, Scope.Scope>;
}

export type BrowserResourceKind = 'context' | 'page';

/** Scope is owned by the process observer, never the requesting plugin generation. */
export interface BrowserPermit {
  readonly launched: Effect.Effect<void>;
}

/** Host browser authority supporting process permits and optional atomic context/page reservation. */
export interface BrowserCapacityResource extends PoSharedResource<
  BrowserPermit,
  'po/browser-capacity',
  BrowserCapacityError
> {
  /** Synchronously reserves one context or page slot; returns an idempotent release function. */
  readonly reserve?: (kind: BrowserResourceKind) => () => void;
}

interface Limits {
  readonly concurrency: number;
  readonly maxWaiters: number;
  readonly idleMs?: number;
  readonly maxContexts?: number;
  readonly maxPages?: number;
}

export type PoSharedResourceContract<A, Name extends string = string, E = unknown> = PoServiceContractTag<
  PoSharedResource<A, Name, E>,
  Name,
  'host'
> & { readonly limits: Limits };

/** A named, host-only service. Capacity belongs to its contract, not to each borrowing plugin. */
export function defineSharedResourceContract<A, E = unknown>() {
  return <const Name extends string>(name: Name, options: Limits & { readonly description: string }) => {
    const { concurrency, maxWaiters, idleMs, maxContexts, maxPages, description } = options;
    if (!name.trim() || !description.trim()) throw new TypeError('A shared resource needs a name and description.');
    if (
      !Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      !Number.isSafeInteger(maxWaiters) ||
      maxWaiters < 0 ||
      !Number.isSafeInteger(concurrency + maxWaiters) ||
      (idleMs !== undefined && (!Number.isSafeInteger(idleMs) || idleMs < 0)) ||
      (maxContexts !== undefined && (!Number.isSafeInteger(maxContexts) || maxContexts < 1)) ||
      (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1))
    ) {
      throw new RangeError('Invalid shared resource capacity or idle timeout.');
    }
    const tag = defineServiceContract<PoSharedResource<A, Name, E>>()(name, { scope: 'host', description });
    return Object.assign(tag, {
      limits: Object.freeze({
        concurrency,
        maxWaiters,
        ...(idleMs !== undefined && { idleMs }),
        ...(maxContexts !== undefined && { maxContexts }),
        ...(maxPages !== undefined && { maxPages }),
      }),
    });
  };
}

export const PO_BROWSER_CAPACITY_CONTRACT = Object.assign(
  defineServiceContract<BrowserCapacityResource>()('po/browser-capacity', {
    scope: 'host',
    description: 'One host browser slot held through confirmed process termination.',
  }),
  {
    limits: Object.freeze({
      concurrency: 8,
      maxWaiters: 64,
      maxContexts: 32,
      maxPages: 64,
    }),
  },
);

/** Build once in the provider root. Publication, handoff and withdrawal use the normal service graph. */
export function defineSharedResource<A, Name extends string, E, R, ContractError = unknown>(
  contract: PoSharedResourceContract<A, Name, ContractError>,
  create: Effect.Effect<NoInfer<A>, E, R>,
): Effect.Effect<PoSharedResource<A, Name, E | PoRefusal>, never, Scope.Scope | Exclude<R, Scope.Scope>> {
  return Effect.gen(function* () {
    const host = yield* Effect.serviceOption(PoLazyServiceExecutionHost);
    if (Option.isNone(host)) return yield* Effect.die(new Error('Shared resources require a mounted Po root.'));
    const { concurrency, maxWaiters, idleMs } = contract.limits;
    const admission = yield* Semaphore.make(concurrency + maxWaiters);
    const permits = yield* Semaphore.make(concurrency);
    const context = yield* Effect.context<Exclude<R, Scope.Scope>>();
    const runtime = yield* host.value.createRuntime({
      id: contract.name,
      scope: contract.scope,
      idleTimeToLive: idleMs,
      acquire: Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        return yield* Effect.provideContext(create, Context.add(context, Scope.Scope, scope) as Context.Context<R>);
      }),
    });
    const acquire = Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.flatMap(admission.takeIfAvailable(1), (ok) =>
          ok ? Effect.void : Effect.fail(new PoRefusal({ message: contract.name + ' resource queue is full.' })),
        ),
        () => admission.release(1),
      );
      yield* permits.takeScoped(1);
      return yield* runtime.acquire;
    });
    return { name: contract.po.id, acquire };
  });
}
