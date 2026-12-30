/**
 * Scope-aware events for the host -> workspace -> session tree on Effect.
 *
 * DESIGN PATTERNS:
 * - `emit` travels up: listeners at the emitting scope hear it first, then each enclosing scope.
 * - `broadcast` travels down: listeners at the scope and every scope beneath it hear it.
 * - `query` is a synchronous hook chain from the asking scope upward; the first `Option.some` wins.
 *   It replaces Effect `bail` (po-team inline resume) without an event loop turn.
 * - Listeners and hooks live as long as the `Scope` that registered them, so a plugin generation's
 *   subscriptions end when its scope closes and a rollback restores the previous generation's. Each
 *   registration is its own entry: the same function registered twice is released one at a time, and
 *   an emptied bucket is pruned.
 *
 * AVOID:
 * - Letting one failing listener stop delivery to the rest; each failure is logged and skipped.
 * - Registering without a scope; nothing would ever remove the listener.
 */

import { Effect, Option, type Scope } from 'effect';

import { poBoundaryFailure } from '../schemas/effectBoundary';
import type { PoScopeKey, PoScopeRuntime } from './effectScopeRuntime';

type Listener = (payload: unknown) => void;
type QueryHook = (...args: readonly unknown[]) => Option.Option<unknown>;
/** One registration; a fresh object per call, so equal functions never share a release. */
type Entry<T> = { readonly value: T };

export interface PoEventRouter {
  /** Hears `event` at `scope` until the calling `Scope` closes. */
  on<TPayload>(
    scope: PoScopeKey,
    event: string,
    listener: (payload: TPayload) => void,
  ): Effect.Effect<void, never, Scope.Scope>;
  /** Delivers to listeners at `scope`, then at each enclosing scope. */
  emit(scope: PoScopeKey, event: string, payload: unknown): Effect.Effect<void>;
  /** Delivers to listeners at `scope` and at every open scope beneath it. */
  broadcast(scope: PoScopeKey, event: string, payload: unknown): Effect.Effect<void>;
  /** Answers `event` queries asked at `scope` or beneath it until the calling `Scope` closes. */
  onQuery<TArgs extends readonly unknown[], TAnswer>(
    scope: PoScopeKey,
    event: string,
    hook: (...args: TArgs) => Option.Option<TAnswer>,
  ): Effect.Effect<void, never, Scope.Scope>;
  /** Asks hooks at `scope`, then each enclosing scope, in registration order; the first `Option.some` wins. */
  query<TAnswer>(scope: PoScopeKey, event: string, ...args: readonly unknown[]): Option.Option<TAnswer>;
}

export function makeEventRouter(scopes: Pick<PoScopeRuntime, 'parent'>): PoEventRouter {
  const listeners = new Map<string, Map<PoScopeKey, Set<Entry<Listener>>>>();
  const hooks = new Map<string, Map<PoScopeKey, Set<Entry<QueryHook>>>>();

  const register = <T>(
    table: Map<string, Map<PoScopeKey, Set<Entry<T>>>>,
    scope: PoScopeKey,
    event: string,
    value: T,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const byScope = table.get(event) ?? new Map<PoScopeKey, Set<Entry<T>>>();
        table.set(event, byScope);
        const entries = byScope.get(scope) ?? new Set<Entry<T>>();
        byScope.set(scope, entries);
        const entry: Entry<T> = { value };
        entries.add(entry);
        return entry;
      }),
      (entry) =>
        Effect.sync(() => {
          const byScope = table.get(event);
          const entries = byScope?.get(scope);
          if (byScope === undefined || entries === undefined) return;
          entries.delete(entry);
          if (entries.size === 0) byScope.delete(scope);
          if (byScope.size === 0) table.delete(event);
        }),
    ).pipe(Effect.asVoid);

  const chain = (scope: PoScopeKey): PoScopeKey[] => {
    const keys: PoScopeKey[] = [];
    for (let at: PoScopeKey | undefined = scope; at !== undefined; at = scopes.parent(at)) keys.push(at);
    return keys;
  };

  const deliver = (event: string, targets: readonly Listener[], payload: unknown): Effect.Effect<void> =>
    Effect.forEach(
      targets,
      (listener) =>
        Effect.try({ try: () => listener(payload), catch: poBoundaryFailure }).pipe(
          Effect.catch((error) => Effect.logWarning(`Po event listener for ${event} failed`, error.cause)),
        ),
      { discard: true },
    );

  const at = (event: string, scope: PoScopeKey): Listener[] =>
    [...(listeners.get(event)?.get(scope) ?? [])].map((entry) => entry.value);

  return {
    on: (scope, event, listener) => register(listeners, scope, event, listener as Listener),
    emit: (scope, event, payload) =>
      Effect.suspend(() =>
        deliver(
          event,
          chain(scope).flatMap((key) => at(event, key)),
          payload,
        ),
      ),
    broadcast: (scope, event, payload) =>
      Effect.suspend(() => {
        const byScope = listeners.get(event);
        if (byScope === undefined) return Effect.void;
        const targets = [...byScope.keys()]
          .filter((key) => chain(key).includes(scope))
          .flatMap((key) => at(event, key));
        return deliver(event, targets, payload);
      }),
    onQuery: (scope, event, hook) => register(hooks, scope, event, hook as unknown as QueryHook),
    query<TAnswer>(scope: PoScopeKey, event: string, ...args: readonly unknown[]): Option.Option<TAnswer> {
      const byScope = hooks.get(event);
      if (byScope === undefined) return Option.none();
      for (const key of chain(scope)) {
        // A snapshot: a hook may unsubscribe itself or another while this walks.
        for (const { value: hook } of Array.from(byScope.get(key) ?? [])) {
          const answer = hook(...args);
          if (Option.isSome(answer)) return answer as Option.Option<TAnswer>;
        }
      }
      return Option.none();
    },
  };
}
