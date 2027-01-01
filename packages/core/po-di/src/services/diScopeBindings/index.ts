import { Deferred, Duration, Effect } from 'effect';

import { DrainBorrowError } from '../../dataTypes/DrainBorrowError';
import type { DiBindingVersion } from '../../schemas/identity';
import type { AtomicSnapshotCell } from '../../schemas/transaction';
import type { DiTree, DiTreeTransaction } from '../diTree';

export interface DiBinding {
  readonly value: unknown;
  readonly bindingIdentity: DiBindingVersion;
}
export interface DiBindingOwner {
  readonly scopeId: string;
  readonly generationId: number;
  readonly owner: string;
  readonly packageName: string;
}
export interface DiBindingView {
  readonly tree: DiTree;
  local(scope: string, name: string): DiBinding | undefined;
}
export function resolveInView(view: DiBindingView, scope: string, name: string) {
  for (const level of view.tree.ancestry(scope)) {
    const binding = view.local(level, name);
    if (binding) return binding;
  }
  return undefined;
}
export interface DiRebindOptions {
  onError?: (error: unknown) => void;
  drainBorrows?: (previous: DiBindingVersion) => Promise<void>;
  handoffDrainMs?: number;
  leaseDrainMs?: number;
}
type Attach = (binding: DiBinding) => void | (() => void);
type Mode = 'sync' | 'leased' | 'deferred';
interface Follower {
  owner: DiBindingOwner;
  name: string;
  mode: Mode;
  attach: Attach;
  attached?: DiBinding;
  detach?: void | (() => void);
  closed: boolean;
  running: boolean;
  sequence: number;
  depth: number;
  stop: () => void;
  drain?: DrainState;
}
interface DrainState {
  readonly cancelled: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<void>;
}
interface Snapshot {
  bindings: Map<string, ReadonlyMap<string, DiBinding>>;
  followers: Set<Follower>;
  versions: Map<string, Map<string, number>>;
}
const key = (scope: string, name: string) => JSON.stringify([scope, name]);
const sameOwner = (a: DiBindingOwner, b: DiBindingOwner) =>
  a.scopeId === b.scopeId &&
  a.generationId === b.generationId &&
  a.packageName === b.packageName &&
  a.owner === b.owner;

export class DiScopeBindings implements DiBindingView {
  readonly #issued = new WeakMap<DiBinding, string>();
  readonly #cell: AtomicSnapshotCell<Snapshot>;
  readonly #stages = new Set<{ refresh: () => void; abort: () => void; touches: (scope: string) => boolean }>();
  readonly #refs = new Map<string, Map<number, Map<string, { inject: number; follow: number }>>>();
  // Registration or cancellation between preparation and publication invalidates the worklist.
  readonly #subscriptions: AtomicSnapshotCell<symbol>;
  #invalidate() {
    const { coordinator } = this.tree;
    const tx = coordinator.begin();
    tx.prepareCommit([coordinator.factory.createSwap(this.#subscriptions, this.#subscriptions.read(), Symbol())]);
    if (!tx.commit()) throw new Error('Stale subscriptions');
  }
  #sequence = 0;
  #version = 0;
  readonly #timeout: number;
  constructor(
    readonly tree: DiTree,
    private readonly options: DiRebindOptions = {},
  ) {
    this.#subscriptions = tree.coordinator.factory.createCell(Symbol());
    this.#cell = tree.coordinator.factory.createCell({
      bindings: new Map(),
      followers: new Set(),
      versions: new Map(),
    });
    this.#timeout = Math.min(options.handoffDrainMs ?? 5000, options.leaseDrainMs ?? 5000);
    if (!Number.isFinite(this.#timeout) || this.#timeout < 0) throw new RangeError('Invalid drain timeout');
  }
  local(scope: string, name: string) {
    return this.#cell.read().bindings.get(scope)?.get(name);
  }
  resolve(scope: string, name: string) {
    return resolveInView(this, scope, name);
  }
  version(scope: string, name: string) {
    const versions = this.#cell.read().versions;
    let scopes = versions.get(name);
    if (!scopes) versions.set(name, (scopes = new Map()));
    if (!scopes.has(scope)) scopes.set(scope, this.resolve(scope, name) ? 1 : 0);
    return scopes.get(scope)!;
  }
  retain(scope: string, generation: number, name: string, kind: 'inject' | 'follow') {
    this.tree.ancestry(scope);
    const generations = this.#refs.get(scope) ?? new Map<number, Map<string, { inject: number; follow: number }>>();
    this.#refs.set(scope, generations);
    const contracts = generations.get(generation) ?? new Map<string, { inject: number; follow: number }>();
    generations.set(generation, contracts);
    const counts = contracts.get(name) ?? { inject: 0, follow: 0 };
    counts[kind]++;
    contracts.set(name, counts);
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      counts[kind]--;
      if (!counts.inject && !counts.follow) contracts.delete(name);
      if (!contracts.size && generations.get(generation) === contracts) generations.delete(generation);
      if (!generations.size && this.#refs.get(scope) === generations) this.#refs.delete(scope);
    };
  }
  references(scope: string, generation: number, name: string) {
    return { ...(this.#refs.get(scope)?.get(generation)?.get(name) ?? { inject: 0, follow: 0 }) };
  }
  #reportError(error: unknown) {
    try {
      this.options.onError?.(error);
    } catch {
      /* diagnostics cannot interrupt the batch */
    }
  }
  #safe(fn: () => void) {
    try {
      fn();
    } catch (error) {
      this.#reportError(error);
    }
  }
  #cancelDrain(f: Follower) {
    if (f.drain) Deferred.doneUnsafe(f.drain.cancelled, Effect.void);
  }
  #transition(f: Follower, view: DiBindingView) {
    if (f.running || f.closed) return;
    f.running = true;
    try {
      while (!f.closed) {
        const next = resolveInView(view, f.owner.scopeId, f.name);
        if (next?.bindingIdentity.bindingToken === f.attached?.bindingIdentity.bindingToken) return;
        if (f.attached) {
          this.#cancelDrain(f);
          const detach = f.detach;
          f.detach = undefined;
          f.attached = undefined;
          this.#safe(() => detach?.());
          continue;
        }
        if (!next) return;
        f.attached = next;
        this.#safe(() => {
          const cleanup = f.attach(next);
          if (f.closed) cleanup?.();
          else f.detach = cleanup;
        });
      }
    } finally {
      f.running = false;
    }
  }
  #register(
    view: DiBindingView,
    followers: Set<Follower>,
    owner: DiBindingOwner,
    name: string,
    attach: Attach,
    mode: Mode,
  ) {
    const depth = this.tree.ancestry(owner.scopeId).length;
    const release = this.retain(owner.scopeId, owner.generationId, name, 'follow');
    const candidates = view === this ? undefined : followers;
    const f: Follower = {
      owner: { ...owner },
      name,
      mode,
      attach,
      depth,
      sequence: this.#sequence++,
      closed: false,
      running: false,
      stop: () => {
        if (f.closed) return;
        f.closed = true;
        this.#cancelDrain(f);
        candidates?.delete(f);
        this.#invalidate();
        this.#cell.read().followers.delete(f);
        release();
        const detach = f.detach;
        f.attached = undefined;
        f.detach = undefined;
        this.#safe(() => detach?.());
      },
    };
    if (!candidates) this.#invalidate();
    followers.add(f);
    this.#transition(f, view);
    return f.stop;
  }
  follow(owner: DiBindingOwner, name: string, attach: Attach) {
    return this.#register(this, this.#cell.read().followers, owner, name, attach, 'sync');
  }
  followLeased(owner: DiBindingOwner, name: string, attach: Attach) {
    return this.#register(this, this.#cell.read().followers, owner, name, attach, 'leased');
  }
  followDeferredDestructive(owner: DiBindingOwner, name: string, attach: Attach) {
    return this.#register(this, this.#cell.read().followers, owner, name, attach, 'deferred');
  }
  #deferEffect(f: Follower): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (f.drain) return Deferred.await(f.drain.done);
      if (f.closed || !this.#cell.read().followers.has(f)) return Effect.void;
      const cancelled = Deferred.makeUnsafe<void>();
      const done = Deferred.makeUnsafe<void>();
      const previous = f.attached;
      const drain: DrainState = { cancelled, done };
      f.drain = drain;
      const task = Effect.gen({ self: this }, function* () {
        yield* Effect.yieldNow;
        if (previous && this.options.drainBorrows && !f.closed && f.attached === previous) {
          const drainBorrows = this.options.drainBorrows;
          const drainCall = Effect.tryPromise({
            try: () => drainBorrows(previous.bindingIdentity),
            catch: (cause) => new DrainBorrowError({ cause }),
          }).pipe(
            Effect.timeoutOption(Duration.millis(this.#timeout)),
            Effect.catch((error) => Effect.sync(() => this.#reportError(error.cause))),
            Effect.asVoid,
          );
          yield* Effect.raceFirst(Deferred.await(cancelled), drainCall);
        }
        if (this.#cell.read().followers.has(f) && previous === f.attached) this.#transition(f, this);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (f.drain === drain) f.drain = undefined;
            Deferred.doneUnsafe(done, Effect.void);
          }),
        ),
      );
      return Effect.forkDetach(task).pipe(Effect.andThen(Deferred.await(done)));
    });
  }
  /** Stage against a coordinator transaction. Pass batch.swaps to tx.prepareCommit,
   * abort on conflict, otherwise notify synchronously before drain and retirement.
   * The snapshot fence covers missing bindings as well as every provider read. */
  begin(tx: DiTreeTransaction) {
    const tree = this.tree,
      staged = new Map<string, Map<string, DiBinding | null>>(),
      stagedNames = new Set<string>(),
      candidates = new Set<Follower>(),
      scopes = new Set<string>();
    const base = this.#cell.read();
    tx.observe(this.#cell);
    tree.ancestry(tree.root, tx);
    let state: 'open' | 'prepared' | 'aborted' | 'committed' = 'open';
    const check = () => {
      if (state !== 'open') throw new Error('Binding stage is ' + state);
    };
    const view: DiBindingView = {
      tree,
      local: (scope, name) => {
        const entry = staged.get(scope)?.get(name);
        return entry === undefined ? this.local(scope, name) : (entry ?? undefined);
      },
    };
    const refresh = () => {
      if (state === 'open') for (const f of candidates) this.#transition(f, view);
    };
    const write = (scope: string, name: string, value: DiBinding | null) => {
      check();
      tree.ancestry(scope);
      scopes.add(scope);
      let changes = staged.get(scope);
      if (!changes) staged.set(scope, (changes = new Map()));
      changes.set(name, value);
      stagedNames.add(name);
      refresh();
    };
    const register = (mode: Mode) => (owner: DiBindingOwner, name: string, attach: Attach) => {
      check();
      scopes.add(owner.scopeId);
      return this.#register(view, candidates, owner, name, attach, mode);
    };
    const abort = () => {
      if (state === 'aborted' || state === 'committed') return;
      if (state === 'prepared') this.#invalidate();
      state = 'aborted';
      this.#stages.delete(stage);
      for (const f of candidates) f.stop();
      staged.clear();
    };
    const stage = { refresh, abort, touches: (scope: string) => scopes.has(scope) };
    this.#stages.add(stage);
    return {
      ...view,
      resolve: (scope: string, name: string) => {
        check();
        scopes.add(scope);
        return resolveInView(view, scope, name);
      },
      bind: (scope: string, name: string, generationId: number, value: unknown) => {
        const bindingIdentity = Object.freeze({
          scopeId: scope,
          generationId,
          bindingToken: Symbol(name),
          structuralVersion: ++this.#version,
        });
        const binding = Object.freeze({ value, bindingIdentity });
        this.#issued.set(binding, key(scope, name));
        write(scope, name, binding);
        return bindingIdentity;
      },
      restore: (scope: string, name: string, previous: DiBinding) => {
        if (this.#issued.get(previous) !== key(scope, name)) throw new Error('Foreign binding');
        write(scope, name, previous);
      },
      withdraw: (scope: string, name: string) => write(scope, name, null),
      follow: register('sync'),
      followLeased: register('leased'),
      followDeferredDestructive: register('deferred'),
      abort,
      prepareCommit: (retiring: readonly DiBindingOwner[] = [], revoked = false) => {
        check();
        state = 'prepared';
        tx.observe(this.#subscriptions);
        // Copy only changed scopes. A session inherits providers by lookup, never by copying ancestor bindings.
        const bindings = staged.size ? new Map(base.bindings) : base.bindings;
        for (const [scope, changes] of staged) {
          const local = new Map(base.bindings.get(scope));
          for (const [name, entry] of changes) {
            if (entry) local.set(name, entry);
            else local.delete(name);
          }
          if (local.size) bindings.set(scope, local);
          else bindings.delete(scope);
        }
        const retired = !retiring.length
          ? []
          : [...base.followers].filter((f) => retiring.some((owner) => sameOwner(f.owner, owner)));
        const followers =
          retired.length || candidates.size ? new Set([...base.followers, ...candidates]) : base.followers;
        for (const f of retired) followers.delete(f);
        const versions = staged.size ? new Map(base.versions) : base.versions;
        const ancestryCache = new Map<string, readonly string[]>();
        const cachedAncestry = (scope: string) => {
          let chain = ancestryCache.get(scope);
          if (!chain) {
            chain = tree.ancestry(scope);
            ancestryCache.set(scope, chain);
          }
          return chain;
        };
        const resolveIn = (map: Snapshot['bindings'], scope: string, name: string) => {
          for (const level of cachedAncestry(scope)) {
            const binding = map.get(level)?.get(name);
            if (binding) return binding;
          }
          return undefined;
        };
        const affected = (scope: string, name: string) =>
          stagedNames.has(name) && cachedAncestry(scope).some((level) => staged.get(level)?.has(name));
        // Isolate staged names even when first observed between prepare and commit.
        // Other names retain the same winners and can share their scope maps.
        for (const name of stagedNames) {
          const observed = base.versions.get(name);
          if (!observed) continue;
          const updated = new Map(observed);
          for (const [scope, v] of observed) {
            if (!affected(scope, name)) continue;
            if (
              resolveIn(base.bindings, scope, name)?.bindingIdentity.bindingToken !==
              resolveIn(bindings, scope, name)?.bindingIdentity.bindingToken
            ) {
              updated.set(scope, v + 1);
            }
          }
          versions.set(name, updated);
        }
        const next = { bindings, followers, versions };
        const work: Follower[] = [];
        for (const f of followers) {
          if (!candidates.has(f) && f.mode !== 'deferred' && !affected(f.owner.scopeId, f.name)) continue;
          if (
            f.attached?.bindingIdentity.bindingToken !==
            resolveIn(bindings, f.owner.scopeId, f.name)?.bindingIdentity.bindingToken
          )
            work.push(f);
        }
        work.sort((a, b) => a.depth - b.depth || a.sequence - b.sequence);
        const deferred = work.filter((f) => f.mode === 'deferred' && !revoked);
        return {
          swaps: [tree.coordinator.factory.createSwap(this.#cell, base, next)],
          notify: () => {
            if (state !== 'prepared' || this.#cell.read() !== next) throw new Error('Unpublished binding stage');
            state = 'committed';
            this.#stages.delete(stage);
            candidates.clear();
            staged.clear();
            for (const f of work)
              if ((revoked || f.mode !== 'deferred') && this.#cell.read().followers.has(f)) this.#transition(f, this);
            for (const other of this.#stages) other.refresh();
          },
          drain: () => {
            if (state !== 'committed') return Promise.reject(new Error('Unpublished binding stage'));
            return Effect.runPromise(
              Effect.forEach(deferred, (f) => this.#deferEffect(f), { concurrency: 'unbounded', discard: true }),
            );
          },
          retire: () => {
            if (state !== 'committed') throw new Error('Unpublished binding stage');
            for (const f of retired) f.stop();
          },
        };
      },
    };
  }
  closeGeneration(scope: string, generation: number) {
    for (const f of this.#cell.read().followers)
      if (f.owner.scopeId === scope && f.owner.generationId === generation) f.stop();
    const refs = this.#refs.get(scope);
    refs?.delete(generation);
    if (!refs?.size) this.#refs.delete(scope);
  }
  closeScope(scope: string) {
    this.tree.remove(scope);
    for (const stage of this.#stages) if (stage.touches(scope)) stage.abort();
    const snapshot = this.#cell.read();
    for (const f of snapshot.followers) if (f.owner.scopeId === scope) f.stop();
    this.#refs.delete(scope);
    snapshot.bindings.delete(scope);
    for (const [name, scopes] of snapshot.versions) {
      scopes.delete(scope);
      if (!scopes.size) snapshot.versions.delete(name);
    }
  }
}
