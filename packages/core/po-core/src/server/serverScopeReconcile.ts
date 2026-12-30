import { Effect } from 'effect';

import { ExclusiveRetirementIncompleteError } from '../dataTypes/serverScopeErrors';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import { PO_HOST_MEDIA_RELEASE_CONTRACT } from '../schemas/hostServiceContracts';
import { type AnyPoServiceTag } from '../schemas/serviceTag';
import type { PoServerInstallOptions, PoServerPackageFailure } from '../types/server/serverScope';
import { generationContext, GENERATION_LEASE_DRAIN_TIMEOUT_MS } from './generationGate';
import { LIVE_FACTORY_TIMEOUT_MS, withTimeout } from './liveImport';
import { PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS } from './pluginCell';
import { reloadIdentityOf, type LoadedServerPackage } from './serverPackages';
import { voice } from './serverScopeAccess';
import { PoServerScopeBindings } from './serverScopeBindings';
import type { ScopePublication } from './serverScopeCandidate';
import { PoProbationTracker, rollbackAfterTrip, type PoTripHandlers } from './serverScopeProbation';
import { GenerationActivityLedger } from './serverScopeStores';
import {
  describe,
  exclusiveAt,
  type Generation,
  type InstalledPackage,
  type RollbackRecipe,
  unpack,
  mountInjections,
} from './serverScopeSupport';
import { planServiceGraph } from './serviceGraph';

type ReloadPlan<S> = {
  affected: ReturnType<PoServerScopeBindings['remountedBy']>;
  scopes: S[];
  structural: Map<S, ReturnType<typeof unpack>[]>;
  transfers: Map<S, Map<string, string>>;
};

export abstract class PoServerScopeReconcile extends PoServerScopeBindings {
  protected readonly suspended = new WeakMap<InstalledPackage, Generation>();
  protected readonly incarnations = new WeakMap<Generation, symbol>();
  protected readonly generationIds = new WeakMap<Generation, number>();
  /** Required installs held for a contract; `wakeHeld` retries them. */
  private readonly bindingWaiters = new Set<() => void>();
  /** Superseded generations still draining their in-flight calls. */
  protected readonly retiring = new Set<Promise<void>>();
  /** Replacements watched after they mounted; a trip rolls back to the recipe they replaced. */
  protected readonly probation = new PoProbationTracker<RollbackRecipe>((trip) => {
    // Recovery belongs to the scope, not the failing request whose lease is about to close.
    generationContext.run(undefined, () => {
      void this.queue(async () => {
        const item = this.installed.get(trip.packageName);
        const current = item && (item.generation ?? this.suspended.get(item));
        if (trip.generation !== undefined && (!current || this.generationIds.get(current) !== trip.generation)) return;
        this.probation.stop(trip.packageName);
        const handlers = this.tripHandlers();
        let lost = false;
        await rollbackAfterTrip(trip, {
          ...handlers,
          report: (failure) => {
            lost = failure.previous === 'lost';
            handlers.report(failure);
          },
        });
        if (lost && item?.generation && this.installed.get(trip.packageName) === item) {
          this.installed.delete(trip.packageName);
          await this.end(trip.packageName, item.generation, LIVE_FACTORY_TIMEOUT_MS);
        }
        return { name: trip.packageName, lost, reason: trip.reason, forward: trip.forwardMigration };
      })
        .then((result) => {
          if (result) this.probationSettled(result.name, result.lost, result.reason, result.forward);
        })
        .catch((error: unknown) =>
          this.notice(`server package '${trip.packageName}' rollback failed (${describe(error)})`),
        );
    });
  });
  protected abstract probationSettled(name: string, lost: boolean, reason: string, forward: boolean): void;
  /** Per package, the build a tripped probation quarantined until its content changes. */
  protected readonly quarantined = new Map<string, PoEffectServerPlugin>();

  private readonly incompleteRetirements = new Map<
    symbol,
    { name: string; exclusive: boolean; pending: Set<Promise<void>> }
  >();
  protected override assertRetired(packageName: string, except?: number, exclusive = true): void {
    for (const record of this.incompleteRetirements.values()) {
      if (record.name === packageName && (exclusive || record.exclusive))
        throw new ExclusiveRetirementIncompleteError({ packageName });
    }
    if (exclusive) super.assertRetired(packageName, except);
  }

  protected checkRetirement(name: string, plugin: PoEffectServerPlugin, except?: number) {
    this.assertRetired(name, except, name === voice || exclusiveAt(plugin, this.level));
    const ledger = new GenerationActivityLedger(
      name === voice ? this.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT) : undefined,
      this.router?.context?.sessionId,
    );
    if (name === voice) {
      const roots = plugin[this.level]?.roots ?? plugin.host?.roots ?? [];
      ledger.assertReleaseAware(
        roots.length > 0 && roots.every((root) => root.enforcesMediaReleaseObligations === true),
      );
    }
    return ledger;
  }

  /** The same remounts as reloadLocked, including structural leases and workspace fallback transfers. */
  sessionsRemountedBy(packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[]): Set<string> {
    const sessions = new Set<string>();
    const { affected, scopes } = this.planReload(packages);
    for (const scope of scopes) {
      if (scope.level !== 'session' || !affected.has(scope)) continue;
      const id = scope.servedHost()?.context.sessionId;
      if (id !== undefined) sessions.add(id);
    }
    return sessions;
  }

  protected planReload(packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[]): ReloadPlan<this> {
    const roots = packages
      .map((candidate) => unpack(candidate))
      .filter(
        ({ name, plugin }) => !this.installed.get(name)?.generation || this.installed.get(name)?.plugin !== plugin,
      );
    const affected = this.remountedBy(roots.map(({ name }) => name));
    const scopes = [...this.subtree()] as this[];
    const structural = new Map<this, typeof roots>();
    const transfers = new Map<this, Map<string, string>>();
    for (const root of roots) {
      const holders = new Set(this.structuralHolders(root.name));
      // A local fallback has no structural pool lease yet. Treat it as a holder and include
      // the provider itself as well as every consumer of its local outputs in this publication.
      if (this.level === 'workspace')
        for (const scope of scopes) {
          if (scope.parent !== this) continue;
          for (const tag of root.plugin.provides?.workspace ?? []) {
            const binding = scope.bound.get(tag.po.id)?.at(-1);
            if (!binding?.fallback) continue;
            const current = scope.installed.get(root.name);
            if (
              binding.metadata.owner.packageName !== root.name ||
              current?.plugin !== root.plugin ||
              reloadIdentityOf(current.declaration) !== reloadIdentityOf(root.declaration)
            )
              throw new Error('Incompatible workspace handoff: ' + tag.po.id);
            const ids = transfers.get(scope) ?? new Map<string, string>();
            ids.set(tag.po.id, root.name);
            transfers.set(scope, ids);
            holders.add(scope.label);
          }
        }
      if (holders.size === 0) continue;
      for (const scope of scopes) {
        if (scope === this || !holders.has(scope.label)) continue;
        structural.set(scope, [...(structural.get(scope) ?? []), root]);
        const names = affected.get(scope) ?? new Set<string>();
        names.add(root.name);
        affected.set(scope, names);
        for (const [child, reached] of scope.remountedBy([root.name]))
          affected.set(child, new Set([...(affected.get(child) ?? []), ...reached]));
      }
    }
    return { affected, scopes, structural, transfers };
  }

  /** A timeout releases the caller, never the incarnation's exclusion. */
  protected trackRetirement(name: string, generation: Generation, work: Promise<void>) {
    const { token, exclusive } = generation;
    const record = this.incompleteRetirements.get(token) ?? { name, exclusive, pending: new Set<Promise<void>>() };
    this.incompleteRetirements.set(token, record);
    record.pending.add(work);
    void work.then(
      () => {
        record.pending.delete(work);
        if (!record.pending.size) this.incompleteRetirements.delete(token);
      },
      (error) => this.notice("server package '" + name + "' did not dispose (" + describe(error) + ')'),
    );
  }

  /** @internal */
  protected async retireHolders(name: string, owner: Generation, timeoutMs: number, publication?: ScopePublication) {
    const retired: this[] = [];
    const holders = new Set(this.structuralHolders(name));
    // A session can lease a workspace root which in turn holds the host root.
    const descendants = [...this.subtree()] as this[];
    for (const child of descendants) {
      if (holders.has(child.label)) for (const label of child.structuralHolders(name)) holders.add(label);
    }
    for (const child of descendants.reverse()) {
      if (child === this || !holders.has(child.label)) continue;
      if (!child.installed.get(name)?.generation) continue;
      const retire = async () => {
        const held = child.installed.get(name);
        if (!held?.generation) return;
        const outgoing = held.generation;
        retired.unshift(child);
        child.suspended.set(held, outgoing);
        held.generation = undefined;
        const { clean, remaining } = await child.end(name, outgoing, timeoutMs);
        if (!clean) this.trackRetirement(name, owner, remaining);
      };
      if (publication?.locked.has(child)) await retire();
      else await child.queue(retire);
    }
    return retired;
  }

  protected async end(
    name: string,
    generation: Generation | undefined,
    timeoutMs: number,
    leaseDrainMs = PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS,
  ) {
    if (!generation) return { clean: true, remaining: Promise.resolve() };
    // Explicit withdrawal deletes the installed entry before calling end. Replacements
    // already suspended their children under the publication locks.
    if (
      generation.exclusive &&
      this.generationIds.has(generation) &&
      !this.installed.has(name) &&
      this.structuralHolders(name).length
    )
      await this.retireHolders(name, generation, timeoutMs);
    const { drained, remaining: closing } = generation.teardown(leaseDrainMs, timeoutMs);
    this.trackRetirement(name, generation, closing);
    // A late own() may itself install another cleanup. Join the exact incarnation,
    // never a successor which happened to reuse the package name.
    const remaining = closing.then(async () => {
      const record = this.incompleteRetirements.get(generation.token);
      while (record?.pending.size) await Promise.all(record.pending);
    });
    // Tracked work reports its own rejection, including after a timeout. Only report the
    // wait timeout here, keeping the original rejection on remaining for its owner.
    const settled = remaining.then(
      () => true,
      () => false,
    );
    await drained.catch(() => undefined);
    try {
      const clean = await withTimeout(settled, timeoutMs, "server package '" + name + "' dispose");
      return { clean, remaining };
    } catch (error) {
      this.notice(describe(error));
      return { clean: false, remaining };
    }
  }

  /**
   * Holds a required package waiting for `missing` until it mounts, retrying on each change to a contract
   * this scope injects. Past the factory bound, or once the scope closes, the install fails instead.
   */
  protected async awaitReady(
    name: string,
    entry: InstalledPackage,
    missing: readonly AnyPoServiceTag[],
    options: PoServerInstallOptions,
    mount: () => Promise<Generation | undefined>,
  ): Promise<void> {
    // A later package in this install may already have supplied the missing binding.
    if (missing.length === 0) entry.generation = await mount();
    const timeoutMs = options.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (entry.generation === undefined) {
      const left = deadline - Date.now();
      if (left <= 0 || this.disposed) {
        options.onPackageFailed?.({
          packageName: name,
          reason: `not ready after ${timeoutMs} ms`,
          previous: this.installed.get(name)?.generation ? 'restored' : 'none',
        });
        const contracts = missing.map((tag) => `'${tag.po.id}'`).join(', ');
        throw new Error(`server package '${name}' is required but still waits for ${contracts} after ${timeoutMs} ms`);
      }
      await runPoBoundaryPromise(
        Effect.callback<void>((resume) => {
          const wake = (): void => {
            clearTimeout(timer);
            this.bindingWaiters.delete(wake);
            resume(Effect.void);
          };
          const timer = setTimeout(wake, left);
          this.bindingWaiters.add(wake);
          return Effect.sync(() => {
            clearTimeout(timer);
            this.bindingWaiters.delete(wake);
          });
        }),
      );
      if (!this.disposed && Date.now() < deadline) entry.generation = await mount();
    }
  }

  /** How a tripped probation restores, quarantines and reports, on this scope's queue. */
  protected tripHandlers(): PoTripHandlers<RollbackRecipe> {
    return {
      reinstall: async (recipe) => {
        const candidate = recipe.declaration
          ? { declaration: recipe.declaration, plugin: recipe.plugin }
          : recipe.plugin;
        const { name } = unpack(candidate);
        this.probation.stop(name);
        await this.reinstall(candidate, recipe.snapshot);
        const restored = this.installed.get(name);
        if (restored?.plugin !== recipe.plugin || !restored.generation)
          throw new Error('the confirmed build did not mount again');
      },
      quarantine: (name) => {
        const current = this.installed.get(name)?.plugin;
        if (current !== undefined) this.quarantined.set(name, current);
      },
      identity: (recipe) => reloadIdentityOf(recipe.declaration) ?? recipe.plugin.name,
      report: (failure) => this.lastOptions.onPackageFailed?.(failure),
      notice: (message) => this.notice(message),
    };
  }

  /** Ends a superseded generation on a tracked background path; the scope awaits it on dispose. */
  protected retire(
    name: string,
    generation: Generation,
    timeoutMs: number,
    drainMs = GENERATION_LEASE_DRAIN_TIMEOUT_MS,
  ): void {
    const retiring = this.end(name, generation, timeoutMs, drainMs)
      .then(() => undefined)
      .finally(() => this.retiring.delete(retiring));
    this.retiring.add(retiring);
  }

  /**
   * Restarts what read a changed contract, in the live graph's topological order (providers before the packages
   * that inject them), each at most once. Two-phase: the replacement mounts beside the running generation, which
   * keeps serving when the replacement fails, and retires in the background once it is live. A live inject cycle
   * keeps every prior build and is reported.
   */
  protected async reconcileInOrder(
    remount: (name: string, entry: InstalledPackage) => Promise<Generation | undefined>,
    failed?: PoServerPackageFailure[],
  ) {
    const timeoutMs = this.lastOptions.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
    const ids = (tags: readonly AnyPoServiceTag[] | undefined) => (tags ?? []).map((tag) => tag.po.id);
    let order: readonly string[];
    try {
      const plan = planServiceGraph(
        [...this.installed].map(([name, entry]) => ({
          name,
          provides: this.liveProvides(name),
          injects: this.servingGraph(name)?.injects ?? ids(mountInjections(entry.plugin, this.level)),
        })),
      );
      order = plan.order;
      for (const cycle of plan.cycles) this.notice(`${this.label} dependency cycle: ${cycle.join(' -> ')}`);
    } catch (error) {
      this.notice(`${this.label} did not reconcile (${describe(error)})`);
      return;
    }
    for (const name of order) {
      if (this.disposed) return;
      const entry = this.installed.get(name);
      const current = entry?.generation;
      // Only the owner may resume a suspended lease. A local retry would build a fallback root.
      if (entry && !current && this.suspended.has(entry)) continue;
      if (entry === undefined) continue;
      if (
        current !== undefined &&
        [...current.injected].every(([key, version]) => this.runtime.version(this.key, key) === version)
      )
        continue;
      try {
        const next = await remount(name, entry);
        const overlap = entry.generation;
        entry.generation = next;
        if (current !== next) this.probation.stop(name);
        if (overlap !== undefined && overlap !== next) this.retire(name, overlap, timeoutMs);
      } catch (error) {
        // The running generation keeps serving; the failed restart is reported to package health.
        this.notice(`server package '${name}' did not restart (${describe(error)})`);
        const failure: PoServerPackageFailure = {
          packageName: name,
          reason: describe(error),
          previous: current === undefined ? 'none' : entry.generation ? 'restored' : 'lost',
          stage: 'reconcile',
        };
        failed?.push(failure);
        this.lastOptions.onPackageFailed?.(failure);
      }
    }
  }

  /**
   * Feeds an unhandled rejection the process attributed to a package snapshot into probation: only a generation on
   * probation whose reload identity carries that exact snapshot hash counts it as a defect. A late rejection from a
   * retiring snapshot never blames the generation that replaced it. Answers whether this subtree counted it.
   */
  recordAttributedRejection(packageName: string, snapshotHash: string | undefined): boolean {
    let match: PoServerScopeReconcile | undefined;
    for (const scope of this.subtree() as Iterable<PoServerScopeReconcile>) {
      const entry = scope.installed.get(packageName);
      if (entry?.generation === undefined || !scope.probation.isWatching(packageName)) continue;
      const identity = reloadIdentityOf(entry.declaration) ?? '';
      if (snapshotHash === undefined || !identity.includes(`.po-snapshots/${snapshotHash}`)) continue;
      if (match) return false;
      match = scope;
    }
    const generation = match?.installed.get(packageName)?.generation;
    if (!match || !generation) return false;
    match.probation.record({
      packageName,
      kind: 'defect',
      generation: match.generationIds.get(generation),
      incarnation: match.incarnations.get(generation),
    });
    return true;
  }

  /** Installs one recipe again on the current queue turn; the concrete scope owns installs. */
  protected abstract reinstall(
    candidate: PoEffectServerPlugin | LoadedServerPackage,
    snapshot?: RollbackRecipe['snapshot'],
  ): Promise<readonly string[]>;

  /** Wakes every held required install so it retries now, or fails when the scope is closing. */
  protected wakeHeld(): void {
    for (const wake of this.bindingWaiters) wake();
  }
}
