/** Each level owns package generations. Bindings shadow ancestors and retain provenance.
 * Changes remount affected generations; closing unwinds registrations newest first. Plugins
 * receive only their generation's services. Events and queries share one PoEventRouter. */

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect, Exit, Scope } from 'effect';

import { ReportedReloadFailure } from '../dataTypes/serverScopeErrors';
import { type PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { LayerSnapshot } from '../extensions/layerRecovery';
import { HOST_CAPABILITY_CONTRACT_NAMES } from '../schemas/hostCapabilityNames';
import type { PoApiScope } from '../schemas/packageApi';
import { isOwnerSelected, type PoOwnerSelection } from '../schemas/serverBundle';
import { type PoServerHostService } from '../schemas/serverPlugin';
import {
  type PoProviderGate,
  type PoServerScopeService,
  type PoServiceBindingMetadata,
  type PoServiceContract,
} from '../schemas/serverScope';
import { type AnyPoServiceTag } from '../schemas/serviceTag';
import type { ContextBuildCosts } from '../services/contextDetail';
import { hostTelemetryContext } from '../services/hostTelemetry';
import { disposeSessionModeLifecycle } from '../services/modeSessionLifecycle';
import { runCleanups } from '../services/pluginLifecycle';
import { requireCurrentScope } from '../services/scopeInput';
import { PO_SESSION_TEMP_DIR } from '../services/sessionFiles';
import type { PoServerInstallOptions, PoServerPackageFailure } from '../types/server/serverScope';
import { bindGenerationContext, generationContext } from './generationGate';
import { LIVE_FACTORY_TIMEOUT_MS } from './liveImport';
import { PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS } from './pluginCell';
import type { LoadedServerPackage } from './serverPackages';
import { guardHostService } from './serverScopeAccess';
import { setScopeWebSecurityCrypto } from './serverScopeGrant';
import { PoServerScopeInstall } from './serverScopeInstall';
import { platformBindings } from './serverScopeStores';
import {
  asError,
  depth,
  describe,
  GENERATION_SERVICES,
  HOST_METADATA,
  unpack,
  type AnyContract,
  type PoServerScopeHost,
  mountInjections,
} from './serverScopeSupport';

export { type PoServerScopeHost } from './serverScopeSupport';

export type {
  PoServerInstallOptions,
  PoServerPackageFailure,
  PoServerPackageSettledReport,
} from '../types/server/serverScope';

export class PoServerScope extends PoServerScopeInstall {
  declare readonly parent: PoServerScope | undefined;
  #contextBuildCosts?: ContextBuildCosts;
  /** @internal Only the owning workspace shares immutable token costs between builds and sessions. */
  get contextBuildCosts(): ContextBuildCosts {
    return (this.#contextBuildCosts ??= new WeakMap());
  }

  /** Opens a scope below `parent`; every binding visible from its ancestors is already visible here. */
  static async open(level: PoApiScope, parent?: PoServerScope): Promise<PoServerScope> {
    if (parent?.disposing !== undefined) throw new Error(`The ${parent.level} scope is disposed.`);
    if (parent !== undefined && depth(level) <= depth(parent.level))
      throw new Error(`A ${level} scope cannot open below a ${parent.level} scope.`);
    const scope = new PoServerScope(level, parent);
    parent?.children.add(scope);
    return scope;
  }

  /** This level's scope service for the host that owns it; what it registers lasts until the scope closes. */
  service(): PoServerScopeService {
    this.hostView ??= this.view(HOST_METADATA, (cleanup) => this.serveCleanups.push(cleanup));
    return this.hostView;
  }

  /**
   * Publishes what every package at this level reads: the owner's mount table, and the platform
   * services. They stay for the life of the scope; the owner still disposes the mount table it handed in.
   */
  async serve(input: PoServerScopeHost): Promise<void> {
    if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
    if (requireCurrentScope(input.host.scope) !== this.level)
      throw new Error(`A ${input.host.scope} host cannot serve a ${this.level} scope.`);
    this.router = input.host;
    // Published callers may hand a host without context (the packed authoring check does), so read it defensively.
    const hostContext = input.host.context as Partial<PoServerHostService['context']> | undefined;
    const { platform } = input;
    if (platform.asyncContext !== undefined) bindGenerationContext(platform.asyncContext);
    if (this.level === 'host') this.migrations.host = platform.dbMigrationSources ?? [];
    this.servedPath = platform.path;
    setScopeWebSecurityCrypto(this, platform.webSecurityCrypto);
    this.serveCleanups.push(() => setScopeWebSecurityCrypto(this, undefined));
    if (platform.telemetry !== undefined) this.servedTelemetry = hostTelemetryContext(platform.telemetry);
    const env = platform.env(hostContext?.cwd ?? hostContext?.workspaceRoot ?? platform.homeDirectory);
    this.serveCleanups.push(() => env.cleanup(BACKGROUND_CONTEXT));
    const publish = <T>(contract: AnyContract, value: T | undefined): Promise<unknown> =>
      value === undefined ? Promise.resolve() : this.bindOne(contract, value, HOST_METADATA, false);
    const temporaryDirectory = this.level === 'session' ? hostContext?.environment?.[PO_SESSION_TEMP_DIR] : undefined;
    for (const [contract, value] of platformBindings({
      platform,
      env,
      level: this.level,
      temporaryDirectory,
      mediaReleaseOwner:
        this.parent === undefined ? (hostContext?.mediaArbitration ?? input.mediaReleaseOwner ?? this) : undefined,
      computerUse: input.computerUse,
      resolve: (tag) => this.resolve(tag),
    }))
      await publish(contract, value);
  }

  /** A host election owns its registrations independently of the hosting scope. */
  openActivationSite(metadata: PoServiceBindingMetadata = HOST_METADATA) {
    if (this.disposed || this.level !== 'host') throw new Error('Host activation requires a live host scope');
    let active = true;
    const open = () => active && !this.disposed;
    const cleanups: (() => void | Promise<void>)[] = [];
    const own = (cleanup: () => void | Promise<void>) => {
      if (open()) cleanups.push(cleanup);
      else
        void Promise.resolve()
          .then(cleanup)
          .catch((error) => this.notice(`Late activation cleanup failed (${describe(error)})`));
    };
    return {
      scope: this.view(metadata, own, open),
      host: this.generationHost(undefined, metadata.owner.packageName ?? undefined),
      version: (id: string) => this.runtime.version(this.key, id),
      provide: async <T>(contract: PoServiceContract<T>, value: T, gate?: PoProviderGate) => {
        const withdraw = await this.bindOne(contract, value, metadata, true, open, gate);
        own(withdraw);
        return withdraw;
      },
      dispose: async () => {
        if (!active) return;
        active = false;
        await runCleanups(cleanups.splice(0).reverse(), 'Host activation did not dispose cleanly');
      },
    };
  }

  /** Local scope only. Do not count descendants again when aggregating a scope tree. */
  lifecycleCounts(): { probation: number; quarantine: number; unresolvedRetirements: number } {
    return {
      probation: this.probation.size,
      quarantine: this.quarantined.size,
      unresolvedRetirements: this.retiring.size,
    };
  }

  /** Serialized, additive installs. Skip unchanged builds and restore the previous one on replacement failure. */
  install(
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
    options: PoServerInstallOptions = {},
  ): Promise<readonly string[]> {
    return this.queue(async () => {
      const apply = (settings: PoServerInstallOptions) =>
        this.hasFallbacks(packages) ? this.reloadLocked(packages, settings) : this.installAll(packages, settings);
      if (!this.publication) return apply(options);
      const failed: PoServerPackageFailure[] = [];
      const borrowed: string[] = [];
      const names = packages.map((candidate) => unpack(candidate).name);
      try {
        return await apply({
          ...options,
          onPackageFailed: (failure) => {
            failed.push(failure);
            options.onPackageFailed?.(failure);
          },
          onPackageBorrowed: (name) => {
            borrowed.push(name);
            options.onPackageBorrowed?.(name);
          },
        });
      } finally {
        this.lastOptions = options;
        this.notify('explicit_install', this.outcomes(names, failed, borrowed));
      }
    });
  }

  /** Reloads share one CAS across the structural closure. Ordinary installs remain independent. */
  /** @internal */
  reload(packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[], options: PoServerInstallOptions = {}) {
    // A queued reload can outlive the submitting request and replace its own providers.
    return generationContext.run(undefined, () => this.queue(() => this.reloadLocked(packages, options)));
  }

  private hasFallbacks(packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[]) {
    if (this.level !== 'workspace' || !this.children.size) return false;
    return packages.some((candidate) =>
      unpack(candidate).plugin.provides?.workspace?.some((tag) =>
        [...this.children].some((child) => (child as PoServerScope).bound.get(tag.po.id)?.at(-1)?.fallback),
      ),
    );
  }

  private async reloadLocked(
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
    options: PoServerInstallOptions,
  ) {
    // Independent additions each commit their own candidate transaction. Never split a replacement closure.
    if (!this.hasFallbacks(packages) && packages.every((candidate) => !this.installed.has(unpack(candidate).name)))
      return this.installAll(packages, options);
    const { affected, scopes, structural, transfers } = this.planReload(packages);
    const publication = this.beginPublication();
    publication.validate.push(() => {
      const current = [...this.subtree()];
      if (current.length !== scopes.length || current.some((scope, i) => scope !== scopes[i] || scope.disposed))
        throw new Error('Stale reload ancestry');
    });
    const members = scopes.filter((scope) => scope === this || affected.has(scope));
    const stage = async () => {
      for (const scope of members) {
        const ids = transfers.get(scope);
        if (ids) {
          const overlay = new Map<string, NonNullable<ReturnType<typeof scope.visibleBinding>>>();
          for (const [id, name] of ids) {
            const next = publication.overlay.get(this)?.get(id);
            const old = scope.bound.get(id)?.at(-1);
            if (
              !next ||
              next.contract.scope !== 'workspace' ||
              next.metadata.owner.packageName !== name ||
              !old?.fallback ||
              old.metadata.owner.packageName !== name
            )
              throw new Error('Stale workspace handoff: ' + id);
            overlay.set(id, next);
            publication.writes.push((bindings) => bindings.inherit(scope.key, id));
            publication.promote.push(() => scope.bound.delete(id));
          }
          publication.overlay.set(scope, overlay);
        }
        const force = affected.get(scope) ?? new Set<string>();
        const requests = scope === this ? [...packages] : [];
        const requested = new Set(requests.map((candidate) => unpack(candidate).name));
        for (const name of force) {
          const recipe = structural.get(scope)?.find((root) => root.name === name) ?? scope.installed.get(name);
          if (!recipe || requested.has(name)) continue;
          requests.push(
            recipe.declaration ? { plugin: recipe.plugin, declaration: recipe.declaration } : recipe.plugin,
          );
        }
        if (requests.length)
          await scope.installAll(requests, scope === this ? options : scope.lastOptions, publication, force);
      }
    };
    // Lock ancestors before children. Unwind provisional generations before releasing any queue.
    const lock = async (index: number): Promise<void> => {
      const child = members[index];
      if (child)
        return child.queue(async () => {
          publication.locked.add(child);
          await lock(index + 1);
        });
      try {
        await stage();
        publication.commit();
      } catch (error) {
        await publication.abort();
        throw error;
      }
    };
    try {
      await lock(1);
    } catch (error) {
      if (error instanceof ReportedReloadFailure && options.onPackageFailed) return [...this.installed.keys()];
      throw error;
    }
    for (const scope of scopes) scope.publishMode();
    return [...this.installed.keys()];
  }

  /** Mounts the deferred session roots `selection` now admits, read when the install runs; undefined when none is due. */
  installDeferred(selection: PoOwnerSelection): Promise<readonly string[]> | undefined {
    const due = (): LoadedServerPackage[] =>
      [...this.deferred.values()]
        .filter(({ declaration }) => declaration.owners.some((owner) => isOwnerSelected(owner, selection)))
        .map((entry) => ({ ...entry, initiallyEligible: true }));
    return due().length === 0 ? undefined : this.queue(() => this.installAll(due(), this.lastOptions));
  }

  /** Withdraw in reverse install order. Borrowed generations drain outside the queue. */
  uninstall(names: readonly string[]): Promise<readonly string[]> {
    return this.queue(async () => {
      if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
      const publication = this.beginPublication();
      const installed = this.installed;
      const removed: Array<{ name: string; entry: NonNullable<ReturnType<typeof installed.get>> }> = [];
      try {
        for (const name of names) {
          this.probation.stop(name);
          this.deferred.delete(name);
          this.pendingDesired.delete(name);
        }
        await this.migrations.release(this, names);
        for (const [name, entry] of [...this.installed].reverse()) {
          if (!names.includes(name)) continue;
          removed.push({ name, entry });
        }
        publication.validate.push(() => {
          if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
        });
        publication.promote.push(() => {
          for (const { name } of removed) this.installed.delete(name);
        });
        publication.commit();
      } catch (error) {
        await publication.abort();
        throw error;
      }
      for (const { name, entry } of removed) {
        // A borrower can itself initiate removal. Close admission now without waiting on its own request.
        if (entry.generation?.borrowed)
          this.retire(name, entry.generation, LIVE_FACTORY_TIMEOUT_MS, PLUGIN_STOP_FIRST_LEASE_DRAIN_TIMEOUT_MS);
        else await this.end(name, entry.generation, LIVE_FACTORY_TIMEOUT_MS, 0);
      }
      return [...this.installed.keys()];
    }).then((installed) => {
      this.notify(
        'withdrawal',
        names.map((packageName) => ({
          packageName,
          status: 'withdrawn',
          generation: null,
          effectiveBuildIdentity: null,
          effectiveSnapshotRoot: null,
        })),
      );
      return installed;
    });
  }

  /**
   * Binds a contract owned by this level, visible here and in every descendant, including ones opened
   * later. Hosts call this directly; plugins go through their scope service so the binding ends with
   * their generation.
   */
  async bind<T>(
    contract: PoServiceContract<T> | AnyPoServiceTag,
    value: T,
    metadata: PoServiceBindingMetadata = HOST_METADATA,
  ): Promise<() => Promise<void>> {
    return this.bindOne(contract, value, metadata, true);
  }

  /**
   * Disposes descendants first, then the packages installed here in reverse install order, then what
   * the owner published. A failing child never stops the rest of the teardown: every failure is
   * collected and rethrown once at the end. The scope reads as closing before any of that runs, and a
   * mount still in flight settles (within its time limit) and is ended by its own install.
   */
  override dispose(): Promise<void> {
    this.disposing ??= Promise.resolve()
      .then(async () => {
        const failures = (await Promise.allSettled([...this.children].map((child) => child.dispose())))
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) => result.reason as unknown);
        this.wakeHeld();
        await this.installs;
        await Promise.allSettled(this.retiring);
        this.parent?.children.delete(this);
        await this.migrations.release(this).catch((error) => failures.push(error));
        disposeSessionModeLifecycle(this);
        this.pendingDesired.clear();
        this.unsubscribe();
        this.router = undefined;
        const packages = [...this.installed].reverse();
        for (const [name] of packages) this.probation.stop(name);
        this.quarantined.clear();
        this.installed.clear();
        // Scope shutdown interrupts all calls, including borrowed generations.
        for (const [name, entry] of packages) await this.end(name, entry.generation, LIVE_FACTORY_TIMEOUT_MS, 0);
        try {
          await runCleanups(this.serveCleanups.splice(0).reverse(), `${this.label} did not dispose cleanly`);
        } catch (error) {
          failures.push(error);
        }
        // Bindings a host made directly; every scope below is already gone.
        const leftover = [...this.bound.values()].flat().reverse();
        this.bound.clear();
        for (const binding of leftover)
          await Effect.runPromiseWith(this.telemetry())(Scope.close(binding.lifetime, Exit.void));
        if (this.key !== 'host') this.runtime.closeScope(this.key);
        if (failures.length === 1) throw asError(failures[0]);
        if (failures.length > 1) throw new AggregateError(failures, `${this.label} did not dispose cleanly`);
      })
      .finally(() => this.releaseOwner());
    return this.disposing;
  }

  /** Installs one recipe again on the current queue turn: a tripped probation's rollback. */
  protected override reinstall(
    candidate: PoEffectServerPlugin | LoadedServerPackage,
    snapshot?: LayerSnapshot,
  ): Promise<readonly string[]> {
    return this.installAll([candidate], this.lastOptions, undefined, undefined, snapshot);
  }

  /** After a contract a package injects changed here: restart what read the old value, mount what waited. */
  protected override scheduleReconcile(): void {
    this.wakeHeld();
    if (this.reconcileQueued || this.disposed) return;
    this.reconcileQueued = true;
    void this.queue(async () => {
      this.reconcileQueued = false;
      const retry = [...this.pendingDesired.values()].filter(({ plugin }) =>
        mountInjections(plugin, this.level).every(
          (tag) => GENERATION_SERVICES.has(tag.po.id) || this.lookupInternal(tag.po.id) !== undefined,
        ),
      );
      if (retry.length) {
        if (this.hasFallbacks(retry)) await this.reloadLocked(retry, this.lastOptions);
        else await this.installAll(retry, this.lastOptions);
      }
      const before = new Set([...this.installed].filter(([, entry]) => entry.generation).map(([name]) => name));
      const failed: PoServerPackageFailure[] = [];
      await this.reconcile(failed);
      this.publishMode();
      const outcomes = this.outcomes(this.packageNames(), failed);
      const withdrawn = outcomes.filter(
        (item) => before.has(item.packageName) && !item.generation && item.status !== 'failed_lost',
      );
      this.notify(
        'withdrawal',
        withdrawn.map(({ packageName }) => ({
          packageName,
          status: 'withdrawn',
          generation: null,
          effectiveBuildIdentity: null,
          effectiveSnapshotRoot: null,
        })),
      );
      return outcomes.filter((item) => !withdrawn.includes(item));
    })
      .then((outcomes) => this.notify('dependency_reconcile', outcomes))
      .catch((error: unknown) => this.notice(`${this.label} did not reconcile (${describe(error)})`));
  }

  /**
   * Resolves a native host capability declared by a mounted package at this scope level for its
   * companion surface (such as MCP), preserving declared-only access, guard projection, and expiry.
   * @internal
   */
  resolvePackageHostCapability(packageName: string, name: string, surfaceActive?: () => boolean): unknown {
    if (this.disposed || name === 'po/host-registries' || !HOST_CAPABILITY_CONTRACT_NAMES.has(name)) return undefined;
    if (surfaceActive !== undefined && !surfaceActive()) return undefined;
    const generation = this.installed.get(packageName)?.generation;
    if (generation === undefined || !generation.open() || !generation.injected.has(name)) return undefined;
    const raw = this.lookupInternal(name);
    if (raw === undefined) return undefined;
    const revision = this.runtime.version(this.key, name);
    const active = (): boolean =>
      !this.disposed &&
      generation.open() &&
      (surfaceActive === undefined || surfaceActive()) &&
      this.runtime.version(this.key, name) === revision;
    return guardHostService(raw, active);
  }
}
