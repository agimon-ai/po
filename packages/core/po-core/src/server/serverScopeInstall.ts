import { Effect } from 'effect';

import { ReportedReloadFailure } from '../dataTypes/serverScopeErrors';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { LayerSnapshot } from '../extensions/layerRecovery';
import { PoHeadlessHost } from '../schemas/headless';
import type { PoServerInstallOptions, PoServerPackageFailure } from '../types/server/serverScope';
import { LIVE_FACTORY_TIMEOUT_MS } from './liveImport';
import { reloadIdentityOf, migrationImport, type LoadedServerPackage } from './serverPackages';
import { voice } from './serverScopeAccess';
import type { ScopePublication } from './serverScopeCandidate';
import { PoServerScopeMount } from './serverScopeMount';
import { DEFAULT_PROBATION } from './serverScopeProbation';
import {
  borrowedBuild,
  keptAfterPreflight,
  preflightConflict,
  reportPackageFailure,
  restorePrevious,
  type PackageFailureInput,
} from './serverScopeRollback';
import { mountStartup, runScopeStartup } from './serverScopeStartup';
import {
  type Generation,
  type InstalledPackage,
  addsMigrations,
  asError,
  depth,
  describe,
  GENERATION_SERVICES,
  mountInjections,
} from './serverScopeSupport';
import { resolvePackageSwapPolicy } from './serverScopeSwap';

/** Admission, migration fences and retirement shared by installs and closure reloads. */
export abstract class PoServerScopeInstall extends PoServerScopeMount {
  protected readonly migrationBarriers = new Set<string>();

  protected override probationSettled(name: string, lost: boolean, reason: string, forward: boolean) {
    if (lost && forward) this.migrationBarriers.add(name);
    this.notify(
      'probation_rollback',
      this.outcomes([name], lost ? [{ packageName: name, previous: 'lost', reason }] : []),
    );
  }

  /** @internal */
  protected async installAll(
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
    options: PoServerInstallOptions,
    publication?: ScopePublication,
    force?: ReadonlySet<string>,
    restore?: LayerSnapshot,
  ): Promise<readonly string[]> {
    if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
    const notice = options.onNotice ?? this.notice;
    this.notice = notice;
    this.lastOptions = options;
    if (
      packages.some((candidate) => 'retained' in candidate && candidate.retained === true) &&
      this.lookupInternal(PoHeadlessHost.key) === undefined
    )
      throw new Error('Retained server candidates require a gated headless host');
    const admitted = packages.map((candidate) => this.selectCandidate(candidate));
    const batch = await this.migrations.prepare(this, this.level, this.installed, admitted, notice, (name) =>
      this.liveProvides(name),
    );
    options.onPlanReady?.();
    const prepared = new Map<string, Generation>();
    if (publication) {
      const pending = new Map(this.pendingDesired);
      const deferred = new Map(this.deferred);
      publication.undo.push(async () => {
        this.pendingDesired.clear();
        this.deferred.clear();
        for (const [name, candidate] of pending)
          if (!this.migrationBarriers.has(name)) this.pendingDesired.set(name, candidate);
        for (const [name, candidate] of deferred)
          if (!this.migrationBarriers.has(name)) this.deferred.set(name, candidate);
      });
    }
    const retired = new Map<string, { previous: InstalledPackage; snapshot?: LayerSnapshot }>();
    const start = async (
      entry: (typeof admitted)[number],
      mountOptions: PoServerInstallOptions,
      retries?: number,
      retireOnly = false,
    ): Promise<void | 'stop'> => {
      const { candidate, plugin, requestedPlugin, required, selectedFrom, conflict, declaration, name } = entry;
      const stoppedEarly = retired.get(name);
      const previous = stoppedEarly?.previous ?? this.installed.get(name);
      if (
        retireOnly &&
        (!previous?.generation ||
          entry.conflict ||
          batch.plan.refused.has(name) ||
          batch.failures.has(name) ||
          batch.changed.has(name) ||
          batch.forward.has(name) ||
          this.migrationBarriers.has(name) ||
          this.quarantined.get(name) === plugin ||
          previous.generation.injected.size ||
          this.structuralHolders(name).some((label) => label !== this.label))
      )
        return;
      const fenced = this.migrationBarriers.has(name);
      const { trustChanged, trustDowngrade } = this.sourceChange(previous, plugin, declaration);
      const refusal = batch.plan.refused.get(name);
      if (refusal !== undefined && previous?.plugin !== plugin) {
        if (publication) throw new Error(refusal);
        const message = `server package '${name}' did not install (${refusal} in the ${this.level} scope)`;
        options.onPackageFailed?.({ packageName: name, reason: refusal, previous: previous ? 'restored' : 'none' });
        if (required) throw new Error(message);
        notice(message);
        return;
      }
      if (retired.has(name)) this.deferred.delete(name);
      else if (!retireOnly && this.deferCandidate(name, candidate)) return;
      // Unchanged: the same build object, or the same canonical reload identity (content revision or snapshot URL).
      const identity = reloadIdentityOf(declaration);
      const unchanged =
        previous?.plugin === plugin || (identity !== undefined && identity === reloadIdentityOf(previous?.declaration));
      if (
        !force?.has(name) &&
        unchanged &&
        previous?.generation !== undefined &&
        !trustChanged &&
        !batch.forward.has(name) &&
        !batch.failures.has(name)
      )
        return;
      if (this.quarantined.get(name) === plugin) {
        notice(`server package '${name}' is quarantined after a probation trip; change its content to retry.`);
        return;
      }
      // Only the trip handler reports a failed restore. Never fall back to the quarantined generation.
      const recovering = previous !== undefined && this.quarantined.get(name) === previous.plugin;
      const requiredEligible = required && (entry.eligible || previous !== undefined);
      const report = (error: unknown, previous: PackageFailureInput['previous'], noticeSuffix?: string): void => {
        if (recovering) throw asError(error);
        if (publication && typeof previous === 'object')
          this.notify(
            'explicit_install',
            this.outcomes([name], [{ packageName: name, previous: 'lost', reason: describe(error) }]),
          );
        reportPackageFailure({ name, error, required: requiredEligible, options, notice, previous, noticeSuffix });
        if (publication) throw new ReportedReloadFailure({ message: describe(error) });
      };
      if (fenced) {
        const floor = this.migrations.levels.get(this)?.get(name);
        const next = batch.sources.get(name);
        if (!floor || !next || addsMigrations(next, floor)) {
          report(new Error('forward_migration_barrier'), { rollbackError: 'Migration source would regress' });
          return 'stop';
        }
      }
      if (batch.failures.has(name)) {
        report(batch.failures.get(name), ...keptAfterPreflight(previous));
        return;
      }
      if (conflict !== undefined) {
        if (previous === undefined && 'retained' in candidate && candidate.retained === true)
          this.deferred.set(name, candidate);
        report(preflightConflict(name, this.level, requestedPlugin, conflict), ...keptAfterPreflight(previous));
        return;
      }
      if (selectedFrom !== undefined) borrowedBuild(entry, this.level, selectedFrom.level, notice);
      const timeoutMs = options.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
      // Two-phase unless the swap policy (serverScopeSwap.ts) requires the documented stop-first exception.
      const policy = resolvePackageSwapPolicy({
        level: this.level,
        plugin,
        previous: previous?.generation === undefined ? undefined : previous.plugin,
        swap: options.swap,
        forwardMigration: batch.forward.has(name),
        hasMigrations: Boolean(
          declaration?.migrations ||
          previous?.declaration?.migrations ||
          (declaration && migrationImport(declaration)) ||
          (previous?.declaration && migrationImport(previous.declaration)),
        ),
        previousRegisteredChannel: previous?.generation !== undefined && this.channelOwners.has(previous.generation),
        trustDowngrade,
      });
      const stopFirst = policy.stopFirst || (name === voice && !!previous?.generation);
      if (retireOnly) {
        if (!publication || !stopFirst || !previous?.generation || trustChanged) return;
        try {
          if (this.admission(name, plugin, declaration).tags.length) return;
        } catch {
          // Leave admission errors to the normal failure reporter without touching this incumbent.
          return;
        }
      }
      let snapshot = stoppedEarly?.snapshot;
      if (!stoppedEarly && !recovering && !unchanged && previous?.generation?.recovery.enabled) {
        try {
          snapshot = await Effect.runPromise(previous.generation.recovery.capture(timeoutMs));
        } catch (error) {
          report(new Error('Backup failed: ' + describe(error)), ...keptAfterPreflight(previous));
          return;
        }
      }
      const remount = (item: InstalledPackage) => {
        this.checkRetirement(name, item.plugin);
        return this.mount(name, item.plugin, item.declaration, options, false, undefined, snapshot);
      };
      if (retireOnly && publication && previous?.generation) {
        this.installed.delete(name);
        retired.set(name, { previous, snapshot });
        publication.undo.push(async () => {
          if (!retired.has(name) || this.disposed) return;
          const generation = await remount(previous);
          this.installed.set(name, { ...previous, generation });
        });
        await this.end(name, previous.generation, timeoutMs);
        this.assertRetired(name);
        return;
      }
      let stopped = retired.delete(name);
      let holders: PoServerScopeInstall[] = [];
      let barrier = false;
      try {
        const forward = fenced || batch.forward.has(name);
        if (forward) await batch.verify(name);
        const dependencies = this.admission(name, plugin, declaration).tags.map(
          (tag) => [tag.name, this.runtime.bindingVersion(this.key, tag.name)?.bindingToken] as const,
        );
        const missing = dependencies.some(([id]) => !this.effectiveBinding(id, publication));
        // A deferred install cannot carry a rollback snapshot. Never retry it later as a fresh mount.
        if (missing && restore) throw new Error('Missing dependency during restore: ' + name);
        if (missing && publication && force?.has(name)) throw new Error('Structural provider unavailable: ' + name);
        if (
          missing &&
          (forward || previous?.generation || batch.changed.has(name) || (publication && required)) &&
          'declaration' in candidate &&
          !trustDowngrade
        ) {
          this.pendingDesired.set(name, candidate);
          return;
        }
        const pin = batch.changed.has(name) ? this.migrations.capture(() => this.migrationReadiness()) : undefined;
        if (forward && !pin) throw new Error('pre_sql_dependency_lost: missing database provider');
        if (!missing) batch.reserve(name);
        if (stopFirst && !stopped && previous?.generation !== undefined) {
          holders = await this.retireHolders(name, previous.generation, timeoutMs, publication);
          this.installed.delete(name);
          stopped = true;
          await this.end(name, previous.generation, timeoutMs);
          this.assertRetired(name);
        }
        if (batch.changed.has(name) && !missing) {
          await batch.verify(name);
          if (
            this.disposed ||
            dependencies.some(([id, token]) => token !== this.runtime.bindingVersion(this.key, id)?.bindingToken)
          )
            throw new Error('pre_sql_dependency_lost');
          pin?.check();
          await batch.stage(name, pin, () => {
            const now = this.admission(name, plugin, declaration).tags;
            if (
              this.disposed ||
              now.length !== dependencies.length ||
              dependencies.some(
                ([id, token], index) =>
                  now[index]?.name !== id ||
                  !this.effectiveBinding(id, publication) ||
                  token !== this.runtime.bindingVersion(this.key, id)?.bindingToken,
              )
            )
              throw new Error('pre_sql_dependency_lost');
            barrier = forward;
            if (forward) this.migrationBarriers.add(name);
          });
          pin?.check();
          if (
            this.disposed ||
            dependencies.some(([id, token]) => token !== this.runtime.bindingVersion(this.key, id)?.bindingToken)
          )
            throw new Error('Migration dependency changed during refresh');
        }
        this.checkRetirement(name, plugin);
        const exclusive = policy.reason === 'explicit_exclusive_root';
        const mount = () => this.mount(name, plugin, declaration, mountOptions, exclusive, publication, restore);
        const generation = await mountStartup(mount, retries);
        if (!generation && batch.changed.has(name) && !missing)
          throw new Error('Migration candidate lost dependencies');
        if (!generation && previous?.generation && !stopFirst && 'declaration' in candidate) {
          this.pendingDesired.set(name, candidate);
          return;
        }
        const publish = () => {
          this.migrationBarriers.delete(name);
          this.pendingDesired.delete(name);
          this.installed.set(name, { plugin, ...(declaration === undefined ? {} : { declaration }), generation });
          // The old generation drains its in-flight calls in the background so the install queue moves on.
          if (!stopFirst && previous?.generation !== undefined) this.retire(name, previous.generation, timeoutMs);
          if (unchanged && !batch.forward.has(name)) this.probation.stop(name);
          else if (previous && generation && !recovering)
            this.probation.start(name, {
              generation: this.generationIds.get(generation),
              incarnation: this.incarnations.get(generation),
              effectiveBuildIdentity: identity,
              previous: { plugin: previous.plugin, declaration: previous.declaration, snapshot },
              forwardMigration: batch.forward.has(name),
              options: { ...DEFAULT_PROBATION, ...options.probation },
            });
        };
        if (publication) {
          if (generation) prepared.set(name, generation);
          publication.promote.push(publish);
          // Reverse order: close the provisional mount before restoring an exclusive predecessor.
          publication.undo.push(async () => {
            const retirement = await this.end(name, generation, timeoutMs);
            if (barrier) {
              this.installed.delete(name);
              const failure = { packageName: name, reason: 'forward_migration_barrier', previous: 'lost' } as const;
              this.notify('explicit_install', this.outcomes([name], [failure]));
              options.onPackageFailed?.(failure);
              return;
            }
            await batch.rollback(name);
            if (stopped && previous && !trustDowngrade) {
              if (!retirement.clean) this.assertRetired(name);
              const restored = await remount(previous);
              this.installed.set(name, { ...previous, generation: restored });
              await this.resumeHolders(name, holders, publication);
            }
          });
        } else {
          publish();
          if (generation) await this.resumeHolders(name, holders);
        }
      } catch (error) {
        // A scope that closed mid-mount already ended that mount; nothing is restored into it.
        if (this.disposed) {
          if (!barrier) await batch.rollback(name);
          throw asError(error);
        }
        if (barrier || fenced) {
          this.pendingDesired.delete(name);
          this.deferred.delete(name);
          this.installed.delete(name);
          report(new Error('forward_migration_barrier'), { rollbackError: describe(error) });
          return 'stop';
        }
        await batch.rollback(name);
        // A suspended holder can only be restored by the owner's undo, after the
        // provisional ancestor has stopped. Keep its recipe for resumeHolders.
        if (publication && previous && this.suspended.has(previous)) throw asError(error);
        // A two-phase candidate failed beside the running generation, which never stopped: nothing to restore.
        if (previous?.generation !== undefined && !stopped) {
          report(error, ...keptAfterPreflight(previous));
          return;
        }
        if (previous !== undefined) this.installed.delete(name);
        if (previous !== undefined && !recovering && !trustDowngrade) {
          const rollback = await restorePrevious({
            name,
            level: this.level,
            message: `server package '${name}' did not install (${describe(error)})`,
            notice: this.notice,
            mount: () => remount(previous),
            keep: (generation) => this.installed.set(name, { ...previous, generation }),
          });
          if (rollback.restored) await this.resumeHolders(name, holders, publication);
          report(error, rollback.restored ? 'restored' : { rollbackError: rollback.rollbackError });
          return;
        }
        if ('retained' in candidate && candidate.retained === true) this.deferred.set(name, candidate);
        report(error, 'none', '');
      }
    };
    // Stop independent replacements before any candidate snapshots a registry that a later
    // incumbent will mutate on disposal. Migrations and structural handoffs keep their barriers.
    if (publication && admitted.length > 1 && new Set(admitted.map(({ name }) => name)).size === admitted.length)
      for (const entry of admitted.slice(1).reverse()) await start(entry, options, undefined, true);
    await runScopeStartup(
      admitted,
      this.level,
      this.installed,
      ({ name }) =>
        !!publication || batch.plan.cycles.length > 0 || batch.changed.has(name) || this.migrationBarriers.has(name),
      options,
      start,
    );
    // A level waiting for a contract that nothing at it or above it provides would never mount, silently.
    const cyclic = new Set(batch.plan.cycles.flatMap(({ path }) => path));
    for (const request of admitted) {
      const { plugin, name, required, selectedFrom, candidate } = request;
      if (this.pendingDesired.get(name) === candidate && required && (request.eligible || this.installed.has(name))) {
        // Retry the entire admission, including the migration pin, not just the factory.
        const missing = mountInjections(plugin, this.level).filter(
          (tag) => !GENERATION_SERVICES.has(tag.po.id) && !this.effectiveBinding(tag.po.id, publication),
        );
        try {
          await this.awaitReady(name, { plugin, generation: undefined }, missing, options, async () => {
            await start(request, options);
            const active = this.installed.get(name);
            return prepared.get(name) ?? (active?.plugin === plugin ? active.generation : undefined);
          });
        } finally {
          if (this.pendingDesired.get(name) === candidate) this.pendingDesired.delete(name);
        }
      }
      const entry = this.installed.get(name);
      if (publication) {
        if (selectedFrom !== undefined) publication.after.push(() => options.onPackageBorrowed?.(name));
        continue;
      }
      if (entry?.plugin !== plugin) continue;
      if (entry.generation !== undefined) {
        if (selectedFrom !== undefined) options.onPackageBorrowed?.(name);
        continue;
      }
      if (cyclic.has(name)) continue;
      const missing = mountInjections(plugin, this.level)
        .filter((tag) => !GENERATION_SERVICES.has(tag.po.id))
        .filter((tag) => depth(tag.po.scope) > depth(this.level) || this.lookupInternal(tag.po.id) === undefined);
      for (const tag of missing)
        notice(
          `server package '${name}' waits for contract '${tag.po.id}', which no ${tag.po.scope} package provides.`,
        );
      // Readiness is a requirement of the request, not of the ancestor that supplied the build.
      if (!required) continue;
      await this.awaitReady(name, entry, missing, options, () => this.mount(name, plugin, entry.declaration, options));
      if (selectedFrom !== undefined) options.onPackageBorrowed?.(name);
    }
    if (!publication && this.modePending) {
      await this.reconcile();
      this.publishMode();
    }
    return [...this.installed.keys()];
  }

  private async resumeHolders(name: string, holders: readonly PoServerScopeInstall[], publication?: ScopePublication) {
    const active = this.installed.get(name);
    if (!active?.generation) return;
    for (const child of holders) {
      const resume = async () => {
        const held = child.installed.get(name);
        if (!held || held.generation || child.disposed) return;
        const { plugin, declaration } = active;
        await child.installAll([declaration ? { plugin, declaration } : plugin], child.lastOptions);
      };
      if (publication?.locked.has(child)) await resume();
      else await child.queue(resume);
    }
  }

  // A dependency can disappear and return in separate reconciliations. Keep the suspended
  // descendants with this installation until their owner mounts again.
  private readonly waitingHolders = new WeakMap<InstalledPackage, PoServerScopeInstall[]>();

  protected reconcile(failed?: PoServerPackageFailure[]): Promise<void> {
    return this.reconcileInOrder(async (name, entry) => {
      const { plugin, declaration, generation } = entry;
      const policy = resolvePackageSwapPolicy({
        level: this.level,
        plugin,
        previous: generation && plugin,
        swap: this.lastOptions.swap,
        forwardMigration: false,
        trustDowngrade: false,
        hasMigrations: Boolean(declaration?.migrations || (declaration && migrationImport(declaration))),
        previousRegisteredChannel: !!generation && this.channelOwners.has(generation),
      });
      let holders = this.waitingHolders.get(entry) ?? [];
      if ((policy.stopFirst || name === voice) && generation) {
        const timeout = this.lastOptions.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
        holders = await this.retireHolders(name, generation, timeout);
        if (holders.length) this.waitingHolders.set(entry, holders);
        entry.generation = undefined;
        await this.end(name, generation, timeout);
        this.assertRetired(name);
      }
      this.checkRetirement(name, plugin);
      const exclusive = policy.reason === 'explicit_exclusive_root';
      const next = await this.mount(name, plugin, declaration, this.lastOptions, exclusive);
      if (holders.length && next) {
        entry.generation = next;
        await this.resumeHolders(name, holders);
        this.waitingHolders.delete(entry);
      }
      return next;
    }, failed);
  }
}
