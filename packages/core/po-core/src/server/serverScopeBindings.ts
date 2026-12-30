import { PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import { Effect, Exit, Option, Scope } from 'effect';

import { type PoHeadlessHostService } from '../schemas/headless';
import { type PoServerHostService } from '../schemas/serverPlugin';
import {
  type PoServerEvent,
  type PoServerQuery,
  type PoProviderGate,
  type PoServerScopeService,
  type PoServiceBindingMetadata,
  type PoServiceContract,
} from '../schemas/serverScope';
import { type AnyPoServiceTag } from '../schemas/serviceTag';
import type { PoOwnerAwareServerHost } from '../services/serverHost';
import type { PoDependencyKind } from './effectScopeRuntime';
import { workflowContext } from './exposeSessionService';
import { generationContext, GENERATION_LEASE_DRAIN_TIMEOUT_MS } from './generationGate';
import { canonical, checkAlias, checkProvider, isProtectedServiceName } from './serverScopeAccess';
import { projectAuthenticatedBindingMetadata } from './serverScopeProvenance';
import {
  asError,
  depth,
  describe,
  hold,
  nameOfContract,
  scopeOfContract,
  type AnyContract,
  type Binding,
  type PoServerScopeHost,
} from './serverScopeSupport';
import { PoServerScopeTree } from './serverScopeTree';

/**
 * Whether two bindings belong to the same package, so the newer generation may stack over the older one. Host
 * bindings and package-less owners never stack.
 */
export function samePackage(next: PoServiceBindingMetadata, active: PoServiceBindingMetadata): boolean {
  return (
    next.owner.kind === 'package' &&
    active.owner.kind === 'package' &&
    next.owner.packageName !== null &&
    next.owner.packageName === active.owner.packageName
  );
}
/** Binding, lookup, events and the per-generation views over one scope. */
export abstract class PoServerScopeBindings extends PoServerScopeTree {
  /**
   * `exact`: the contract must belong to this level; the host's own platform bindings skip that check.
   * `open`: whether the caller (one generation, or the scope itself) may still publish.
   */
  protected async bindOne<T>(
    contract: AnyContract,
    value: T,
    metadata: PoServiceBindingMetadata,
    exact: boolean,
    open: () => boolean = () => !this.disposed,
    gate?: PoProviderGate,
  ): Promise<() => Promise<void>> {
    if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
    if (!open()) throw new Error(`'${metadata.owner.packageName}' no longer runs in the ${this.level} scope.`);
    const tag = canonical(contract);
    checkProvider(tag, metadata);
    const { name, scope } = tag;
    if (exact && scope !== this.level)
      throw new Error(
        `Contract '${name}' belongs to the ${scope} scope and cannot be provided from the ${this.level} scope.`,
      );
    const stack = this.bound.get(name) ?? [];
    const active = stack.at(-1);
    // A package's next generation may stack over its own previous binding for a gapless swap; any other
    // overlap (another package, or the host's own bindings) stays a duplicate-contract error.
    if (active !== undefined && !samePackage(metadata, active.metadata))
      throw new Error(`Contract '${name}' is already provided in this ${this.level} scope.`);
    checkAlias(this.serviceNames, name, value);
    const lifetime = Scope.makeUnsafe();
    const binding: Binding = {
      name,
      contract: { name, scope, ...(tag.po.description ? { description: tag.po.description } : {}) },
      metadata: projectAuthenticatedBindingMetadata(metadata),
      value,
      lifetime,
    };
    if (gate) this.providerGates.set(binding, gate);
    stack.push(binding);
    this.bound.set(name, stack);
    const forget = (): void => {
      const current = this.bound.get(name);
      if (current === undefined) return;
      const rest = current.filter((entry) => entry !== binding);
      if (rest.length === 0) this.bound.delete(name);
      else this.bound.set(name, rest);
    };
    try {
      await Effect.runPromiseWith(this.telemetry())(
        Scope.provide(
          this.runtime.bind(this.key, tag, value, binding.metadata.owner.packageName ?? binding.metadata.owner.kind),
          lifetime,
        ),
      );
    } catch (error) {
      forget();
      throw asError(error);
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      forget();
      // Every disposer closes its own lifetime, so an overlapped generation never leaks its binding. A farther
      // binding this one shadowed shows through again once the runtime drops it; closing a superseded entry
      // changes nothing visible and emits no notice.
      await Effect.runPromiseWith(this.telemetry())(Scope.close(lifetime, Exit.void));
    };
  }

  private readonly localGates = new WeakMap<Binding, PoProviderGate>();
  protected get providerGates(): WeakMap<Binding, PoProviderGate> {
    return (this.parent as PoServerScopeBindings | undefined)?.providerGates ?? this.localGates;
  }

  protected migrationReadiness() {
    const host = [...this.ancestry()].find((scope) => scope.level === 'host') as PoServerScopeBindings | undefined;
    if (!host) return undefined;
    const binding = host.bound.get('po/db-readiness')?.at(-1);
    if (!binding) return undefined;
    const gate = this.providerGates.get(binding);
    const token = this.runtime.bindingVersion(host.key, binding.name)?.bindingToken;
    if (!gate || !token || binding.metadata.owner.packageName !== '@agimon-ai/po-db')
      throw new Error('Unverified database provider');
    for (const name of ['po/db', 'po/db-scoped', 'po/db-status']) {
      const companion = host.bound.get(name)?.at(-1);
      if (!companion || this.providerGates.get(companion) !== gate)
        throw new Error('Database binding generation mismatch');
    }
    return {
      ownerKind: binding.metadata.owner.kind,
      packageName: binding.metadata.owner.packageName,
      generationId: gate.generationId,
      bindingToken: token,
      open: () => gate.open,
      value: binding.value as { ready(prefix: string, owner: string): Promise<void> },
    };
  }

  protected visibleBinding(name: string): Binding | undefined {
    for (const scope of this.ancestry()) {
      const binding = (scope as PoServerScopeBindings).bound.get(name)?.at(-1);
      if (binding) return binding;
    }
    return undefined;
  }

  /** The value visible for `contract` from this scope, if any. */
  resolve<T>(contract: PoServiceContract<T> | AnyPoServiceTag): T | undefined {
    const name = nameOfContract(contract);
    const scope = scopeOfContract(contract);
    if (depth(scope) > depth(this.level))
      throw new Error(`A ${this.level} scope cannot see the ${scope} contract '${name}'.`);
    const caller = generationContext.current();
    if (caller?.kind === 'request') {
      const binding = this.visibleBinding(name);
      const provider = binding && this.providerGates.get(binding);
      if (provider && !provider.admitBorrow()) {
        if (!caller.scope.active) {
          throw new Error(`Stale request context cannot resolve '${name}' after handoff.`);
        }
        throw new PoProtocolError({ code: RELOADING, message: 'Provider is reloading' });
      }
    }
    return this.lookupInternal(name) as T | undefined;
  }

  /** This level's mount table for host-side callers outside any package, or undefined until served. */
  servedHost(): PoServerHostService | undefined {
    return this.disposed || this.router === undefined ? undefined : this.generationHost(undefined);
  }

  /** The value visible here under a contract name, for callers that only know the name. */
  lookup(name: string): unknown {
    return isProtectedServiceName(name) ? undefined : this.lookupInternal(name);
  }

  protected lookupInternal(name: string): unknown {
    if (this.disposed) return undefined;
    return Option.getOrUndefined(this.runtime.lookup(this.key, name))?.value;
  }

  /** Calls `listener` whenever the value visible here under `name` changes; returns the unsubscribe. */
  watch(name: string, listener: () => void): () => void {
    return this.runtime.subscribe((change) => {
      if (change.scope === this.key && change.tagId === name) listener();
    });
  }

  /**
   * Runs `attach` with the value visible for `contract` now and again whenever it changes, here or above.
   * The previous attachment's cleanup runs first; the returned stop runs the last one.
   */
  follow<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void): () => void {
    return this.subscribeBinding(contract, attach, 'follow');
  }

  private subscribeBinding<T>(
    contract: PoServiceContract<T>,
    attach: (value: T) => (() => void) | void,
    mode: 'follow' | 'leased' | 'deferred',
  ) {
    const name = nameOfContract(contract);
    const leased = mode === 'leased';
    const fence = mode === 'deferred' ? new AbortController() : undefined;
    let draining = false;
    let provider: PoProviderGate | undefined;
    let current: symbol | undefined;
    let stopped = false;
    let syncing = false;
    let dirty = false;
    let detach: (() => void) | void;
    const release = (): void => {
      const previous = detach;
      detach = undefined;
      current = undefined;
      try {
        previous?.();
      } finally {
        if (leased) provider = undefined;
      }
    };
    const sync = (): void => {
      if (stopped) return;
      if (syncing) {
        dirty = true;
        return;
      }
      syncing = true;
      try {
        do {
          dirty = false;
          const next = this.lookupInternal(name) as T | undefined;
          const token = Option.getOrUndefined(this.runtime.lookup(this.key, name))?.bindingToken;
          if (token === current) continue;
          try {
            release();
          } catch (error) {
            this.notice(`Follower cleanup for ${name} failed (${describe(error)})`);
          }
          if (stopped || dirty) continue;
          if (next !== undefined) {
            const binding = this.visibleBinding(name);
            provider = binding && this.providerGates.get(binding);
            if (leased && generationContext.current()?.kind === 'request' && provider && !provider.admitBorrow()) {
              provider = undefined;
              continue;
            }
            detach = attach(next);
            current = token;
            if (stopped) release();
          }
        } while (dirty && !stopped);
      } finally {
        syncing = false;
      }
    };
    const runSync = leased ? sync : () => generationContext.run(undefined, sync);
    // Only this scope's own view matters: the runtime already notifies each scope below a changed level, so a
    // sibling session's rebinding never wakes this follower.
    const unsubscribe = this.runtime.subscribe((change) => {
      if (change.scope !== this.key || change.tagId !== name || stopped || draining) return;
      if (!fence) return runSync();
      // One outstanding drain per attachment. Re-read the winner after it finishes,
      // not the value captured by a possibly superseded change notification.
      draining = true;
      const prior = provider;
      void Promise.resolve()
        .then(() => prior?.drainBorrows?.(GENERATION_LEASE_DRAIN_TIMEOUT_MS, fence.signal))
        .then(() => {
          draining = false;
          if (!stopped && !this.disposed) runSync();
        })
        .catch((error: unknown) => {
          draining = false;
          this.notice(`Deferred follower for ${name} failed (${describe(error)})`);
        });
    });
    try {
      runSync();
    } catch (error) {
      unsubscribe();
      throw asError(error);
    }
    return () => {
      stopped = true;
      fence?.abort();
      unsubscribe();
      release();
    };
  }

  /** Runs `cleanup` when this scope closes, after its packages and before its leftover bindings. */
  own(cleanup: () => void | Promise<void>): void {
    this.serveCleanups.push(cleanup);
  }

  /** Delivers `payload` to listeners here, then in each enclosing scope. */
  emit<T>(event: PoServerEvent<T>, payload: T): void {
    if (!this.disposed) Effect.runSyncWith(this.telemetry())(this.events.emit(this.key, event.name, payload));
  }

  /** Delivers `payload` to listeners here and in every scope beneath; siblings never hear it. */
  broadcast<T>(event: PoServerEvent<T>, payload: T): void {
    if (!this.disposed) Effect.runSyncWith(this.telemetry())(this.events.broadcast(this.key, event.name, payload));
  }

  on<T>(event: PoServerEvent<T>, listener: (payload: T) => void): () => void {
    return hold(
      // Notifications belong to the subscriber, not the request that emitted them.
      this.events.on(this.key, event.name, (payload) => generationContext.run(undefined, () => listener(payload as T))),
      this.telemetry(),
    );
  }

  answer<I, A>(query: PoServerQuery<I, A>, answerer: (input: I) => A | undefined): () => void {
    return hold(
      this.events.onQuery(this.key, query.name, (input) => Option.fromNullishOr(answerer(input as I))),
      this.telemetry(),
    );
  }

  ask<I, A>(query: PoServerQuery<I, A>, input: I): A | undefined {
    if (this.disposed) return undefined;
    return Option.getOrUndefined(this.events.query(this.key, query.name, input)) as A | undefined;
  }

  protected queue<T>(work: () => Promise<T>): Promise<T> {
    const ticket = this.publicationBarrier.enter();
    const run = this.installs.then(work).finally(() => {
      this.publicationBarrier.settle(ticket);
    });
    this.installs = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The scope service one owner sees: its bindings and listeners end through `own`. */
  protected view(
    metadata: PoServiceBindingMetadata,
    own: (cleanup: () => void | Promise<void>) => void,
    open: () => boolean = () => !this.disposed,
    gate?: PoProviderGate,
  ): PoServerScopeService {
    const owned = <T extends () => void | Promise<void>>(release: T): T => {
      own(release);
      return release;
    };
    const observe =
      (mode: 'follow' | 'leased' | 'deferred'): PoServerScopeService['follow'] =>
      (contract, attach) => {
        const stop = this.subscribeBinding(contract, attach, mode);
        // A follow edge: the live graph knows this owner reads the contract in place, without remounting.
        const edge = this.recordEdges(
          metadata.owner.packageName ?? metadata.owner.kind,
          [nameOfContract(contract)],
          'follow',
        );
        return owned(() => {
          edge();
          stop();
        });
      };
    return {
      level: this.level,
      id: this.label,
      owner: metadata.owner,
      snapshot: () => this.snapshot(),
      loadedPackages: () => this.loadedPackages(),
      provide: async (contract, value) => owned(await this.bindOne(contract, value, metadata, true, open, gate)),
      resolve: (contract) => this.resolve(contract),
      follow: observe('follow'),
      followLeased: observe('leased'),
      followDeferredDestructive: observe('deferred'),
      own,
      emit: (event, payload) => this.emit(event, payload),
      broadcast: (event, payload) => this.broadcast(event, payload),
      on: (event, listener) => owned(this.on(event, listener)),
      answer: (query, answerer) => owned(this.answer(query, answerer)),
      ask: (query, input) => this.ask(query, input),
    };
  }

  /**
   * This level's mount table as one generation sees it. A session API runs as an agent activity, so it
   * mounts only while the session is active.
   */
  protected generationHost(
    agent: PoHeadlessHostService | undefined,
    owner?: string,
    workflow = false,
  ): PoServerHostService {
    const served = (): PoServerScopeHost['host'] => {
      if (this.router === undefined) throw new Error(`The ${this.level} scope serves no host.`);
      return this.router;
    };
    // The owner travels on the internal seam only: a host that predates it ignores the extra argument, and a
    // generation of the same package may then stack over its previous one instead of colliding with it.
    const owned = (): PoOwnerAwareServerHost => served() as unknown as PoOwnerAwareServerHost;
    return {
      scope: this.level,
      get context() {
        const { context } = served();
        return workflow ? workflowContext(context) : context;
      },
      registerApi: (api) => {
        if (agent === undefined) return owned().registerApi(api, owner);
        const activity = agent.registerActivity({
          name: `api:${api.basePath}`,
          start: () => {
            const registration = owned().registerApi(api, owner);
            if (registration.mounted !== true) {
              registration.dispose();
              throw new Error(`package API '${api.basePath}' did not mount.`);
            }
            return () => registration.dispose();
          },
        });
        return { mounted: true, dispose: () => activity.dispose() };
      },
      registerChannel: (channel) => owned().registerChannel(channel, owner),
      registerMethod: (definition, handler) => owned().registerMethod(definition, handler, owner),
      mounted: () => this.router?.mounted() ?? [],
      mountedChannels: () => this.router?.mountedChannels() ?? [],
    } satisfies PoServerHostService;
  }

  /** Records live dependency edges in the scope runtime; the returned release removes them. */
  protected recordEdges(dependent: string, ids: readonly string[], kind: PoDependencyKind): () => void {
    const edges = Scope.makeUnsafe();
    for (const id of ids) Effect.runSync(Scope.provide(this.runtime.dependOn(dependent, this.key, id, kind), edges));
    return () => Effect.runSync(Scope.close(edges, Exit.void));
  }
}
