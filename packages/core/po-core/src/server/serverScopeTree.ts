import { DiPreEntryBarrier } from '@agimon-ai/po-di/lifecycle';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { Context, Effect, type Path } from 'effect';

import { type PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import {
  parsePoWebBrainMetadata,
  type BrainOwner,
  type BrainScope,
  type BrainServicesSnapshot,
} from '../schemas/brain';
import type { PoApiHandler, PoApiScope } from '../schemas/packageApi';
import type { PoServerGraph } from '../schemas/serverBundle';
import type { PoServerPluginShare, PoServerScopeService, PoServiceBindingMetadata } from '../schemas/serverScope';
import { hostTelemetryContext } from '../services/hostTelemetry';
import type { PoServerInstallOptions } from '../types/server/serverScope';
import { makeEventRouter, type PoEventRouter } from './effectEventRouter';
import { makeScopeRuntime, type PoScopeKey, type PoScopeRuntime } from './effectScopeRuntime';
import { findAncestorBuildConflict, type HeldLevel } from './pluginMount';
import { reloadIdentityOf, type LoadedServerPackage } from './serverPackages';
import { describeBinding, describeOwnership, describeRuntimeServices } from './serverScopeDescription';
import { checkParticipantProvider } from './serverScopeProvenance';
import { selectCompatibleBuild, type BuildSelection } from './serverScopeRollback';
import {
  disposeShares,
  inspectAncestorOwnership,
  ScopeShares,
  type AncestorOwnership,
  type ShareMetadata,
} from './serverScopeShare';
import {
  describe,
  matchApiOperation,
  unpack,
  type Binding,
  type InstalledPackage,
  type PoServerScopeHost,
  mountInjections,
} from './serverScopeSupport';
import { affectedBy, remountedBy, resolveBrainEdges, type PoServiceGraphNode } from './serviceGraph';

let scopesOpened = 0;

export abstract class PoServerScopeTree {
  protected readonly children = new Set<PoServerScopeTree>();
  protected readonly serviceNames: WeakMap<object, string>;
  /**
   * Per contract name, the bindings this level holds in arrival order; the last one is active. A package's next
   * generation stacks its binding on top of its previous one, so a swap never leaves the contract unbound.
   */
  protected readonly bound = new Map<string, Binding[]>();
  protected readonly installed = new Map<string, InstalledPackage>();
  protected readonly deferred = new Map<string, LoadedServerPackage>();
  protected installs: Promise<void> = Promise.resolve();
  protected readonly publicationBarrier = new DiPreEntryBarrier();
  /** True when this scope or any ancestor has an in-progress publication ahead. */
  protected hasPendingPublications(): boolean {
    return [...this.ancestry()].some((scope) => scope.publicationBarrier.pending);
  }
  /** Snapshot only the publications ahead of an accepted operation. Never enqueue the operation itself. */
  protected pendingPublications(): Effect.Effect<void> {
    const waits = [...this.ancestry()].map((scope) => scope.publicationBarrier.snapshotTx());
    return Effect.tx(Effect.forEach(waits, (wait) => wait, { discard: true }));
  }
  protected reconcileQueued = false;
  /** Failures before `installAll` names a sink still surface instead of vanishing. */
  private readonly defaultNotice = (message: string): void =>
    Effect.runSyncWith(this.telemetry())(Effect.logWarning(message));
  protected notice = this.defaultNotice;
  protected lastOptions: PoServerInstallOptions = {};
  protected disposing: Promise<void> | undefined;
  /** The served mount table, read when a request routes through this level. */
  protected router: PoServerScopeHost['host'] | undefined;
  protected readonly serveCleanups: (() => void | Promise<void>)[] = [];
  /** @internal */
  protected readonly transactions: DiTransactionCoordinator<{ contract: string; metadata: PoServiceBindingMetadata }>;
  private readonly shares: ScopeShares;
  protected readonly unsubscribe: () => void;
  protected hostView: PoServerScopeService | undefined;
  protected servedPath: Path.Path | undefined;
  /** The host tracer and logger a served level lends this subtree; never the host `Context`. */
  protected servedTelemetry: Context.Context<never> | undefined;
  /** Names this scope in logs, as its level and the order it opened in. */
  readonly label: string;
  /** The binding table this whole tree shares, created by the outermost scope. */
  readonly runtime: PoScopeRuntime;
  /** Events and queries for this whole tree, created by the outermost scope. */
  readonly events: PoEventRouter;
  /** This scope's node in `runtime`. */
  readonly key: PoScopeKey;

  protected constructor(
    readonly level: PoApiScope,
    readonly parent: PoServerScopeTree | undefined,
  ) {
    this.label = `${level}#${++scopesOpened}`;
    this.shares = new ScopeShares(parent?.shares);
    this.serviceNames = parent?.serviceNames ?? new WeakMap();
    this.transactions =
      parent?.transactions ??
      new DiTransactionCoordinator((_, input) => checkParticipantProvider(input.contract, input.metadata));
    this.runtime = parent?.runtime ?? makeScopeRuntime(this.transactions, () => this.telemetry());
    this.events = parent?.events ?? makeEventRouter(this.runtime);
    this.key =
      parent === undefined && level === 'host'
        ? 'host'
        : this.runtime.open(`${level}:${this.label}` as PoScopeKey, level, parent?.key ?? 'host');
    this.unsubscribe = this.runtime.subscribe((change) => {
      if (change.scope === this.key && this.injectsAny(new Set([change.tagId]))) this.scheduleReconcile();
    });
  }

  /** After installs and teardown settle, release the owner even if shared cleanup fails. */
  protected async releaseOwner(): Promise<void> {
    try {
      // What a level never released, such as a value an abandoned mount held, goes with the tree.
      if (this.parent === undefined)
        await disposeShares(this.shares.stores, (error) =>
          this.notice(`a shared server value did not dispose (${describe(error)})`),
        );
    } finally {
      this.deferred.clear();
      this.lastOptions = {};
      this.notice = this.defaultNotice;
      this.hostView = undefined;
      this.servedPath = undefined;
      this.servedTelemetry = undefined;
    }
  }

  loadedPackages(): readonly { packageName: string; contentRevision: string | null; reloadIdentity: string | null }[] {
    return [...this.installed]
      .filter(([, installed]) => installed.generation !== undefined)
      .map(([packageName, installed]) => ({
        packageName,
        contentRevision: installed.declaration?.contentRevision ?? null,
        reloadIdentity: reloadIdentityOf(installed.declaration) ?? null,
      }));
  }

  get disposed(): boolean {
    return this.disposing !== undefined;
  }

  /**
   * The contract names installing `packages` here would withdraw anywhere in this tree, read from the
   * live graph rather than declarations: every binding owned by a package the install replaces (or,
   * given `declared`, removes), then every binding of each shared package that restarts because it
   * injects one of those, until nothing new restarts. A package new to this scope withdraws nothing.
   *
   * ponytail: a new package whose binding shadows a farther one, and a host surface re-elected without
   * its package changing, also restart consumers and are not counted. Count them if a reload still drops
   * a session's tools.
   */
  withdrawnBy(
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
    declared?: ReadonlySet<string>,
  ): Set<string> {
    const owners = new Set<string>();
    for (const candidate of packages) {
      const { plugin, name } = unpack(candidate);
      const previous = this.installed.get(name);
      if (previous !== undefined && previous.plugin !== plugin) owners.add(name);
    }
    if (declared !== undefined) for (const name of this.installed.keys()) if (!declared.has(name)) owners.add(name);
    const tree = [...this.subtree()];
    const restarting = new Map<PoServerScopeTree, Set<string>>();
    if (owners.size > 0) restarting.set(this, owners);
    const names = new Set<string>();
    let grew = owners.size > 0;
    while (grew) {
      grew = false;
      for (const scope of tree) {
        const scopeOwners = restarting.get(scope);
        if (scopeOwners === undefined) continue;
        for (const binding of [...scope.bound.values()].flat()) {
          const owner = binding.metadata.owner.packageName;
          if (owner === null || !scopeOwners.has(owner) || names.has(binding.name)) continue;
          names.add(binding.name);
          grew = true;
        }
      }
      for (const scope of tree) {
        // A session's restarts stay inside that session; injectsAny answers for it.
        if (scope.level === 'session') continue;
        let scopeOwners = restarting.get(scope);
        for (const [owner, injected] of scope.injections()) {
          if (scopeOwners?.has(owner) || !injected.some((name) => names.has(name))) continue;
          if (scopeOwners === undefined) {
            scopeOwners = new Set<string>();
            restarting.set(scope, scopeOwners);
          }
          scopeOwners.add(owner);
          grew = true;
        }
      }
    }
    return names;
  }

  /**
   * Per scope of this subtree, the packages that remount when the named packages here are replaced: every package
   * reachable along `inject` edges from the contracts they provide. Drives tool-boundary holds.
   */
  remountedBy(packages: readonly string[]): Map<PoServerScopeTree, Set<string>> {
    return this.reach(packages, remountedBy);
  }

  /** Like `remountedBy`, plus packages notified in place along `follow` edges: the blast radius for evidence. */
  affectedBy(packages: readonly string[]): Map<PoServerScopeTree, Set<string>> {
    return this.reach(packages, affectedBy);
  }

  /**
   * The contract ids a package provides at this level: its declared `provides` and every binding it holds live
   * (a root may provide through its scope service without declaring it).
   */
  protected liveProvides(name: string): string[] {
    const declared =
      this.servingGraph(name)?.provides ??
      (this.installed.get(name)?.plugin.provides?.[this.level] ?? []).map((tag) => tag.po.id);
    const live = [...this.bound.values()]
      .flat()
      .filter((binding) => binding.metadata.owner.packageName === name)
      .map((binding) => binding.name);
    return [...new Set([...declared, ...live])];
  }

  /** The readiness cell selects the graph in the same transaction as the binding proxies. */
  protected servingGraph(name: string) {
    const graph = this.transactions.publication.metadata(this.key, name) as PoServerGraph | undefined;
    return graph?.scopes[this.level];
  }

  private reach(
    packages: readonly string[],
    walk: (nodes: readonly PoServiceGraphNode[], changed: ReadonlySet<string>) => Set<string>,
  ): Map<PoServerScopeTree, Set<string>> {
    const ids = (tags: readonly { readonly po: { readonly id: string } }[] | undefined) =>
      (tags ?? []).map((tag) => tag.po.id);
    const inherited = new Map<PoServerScopeTree, Set<string>>();
    const initial = new Set(packages.flatMap((name) => this.liveProvides(name)));
    const follows = this.runtime.snapshot().dependents.filter(({ kind }) => kind === 'follow');
    const result = new Map<PoServerScopeTree, Set<string>>();
    for (const scope of this.subtree()) {
      const nodes = [...scope.installed].map(([name, entry]) => ({
        name,
        provides: scope.liveProvides(name),
        injects: scope.servingGraph(name)?.injects ?? ids(mountInjections(entry.plugin, scope.level)),
        follows: [
          ...new Set([
            ...(scope.servingGraph(name)?.follows ?? []),
            ...follows.filter((edge) => edge.scope === scope.key && edge.dependent === name).map(({ tagId }) => tagId),
          ]),
        ],
      }));
      const changed = new Set((scope.parent && inherited.get(scope.parent)) ?? initial);
      const reached = walk(nodes, changed);
      for (const name of reached) for (const id of scope.liveProvides(name)) changed.add(id);
      inherited.set(scope, changed);
      if (reached.size > 0) result.set(scope, reached);
    }
    return result;
  }

  /** Whether any package installed here injects one of `names`, so withdrawing it restarts that package. */
  injectsAny(names: ReadonlySet<string>): boolean {
    if (names.size === 0) return false;
    for (const [, injected] of this.injections()) if (injected.some((name) => names.has(name))) return true;
    for (const entry of this.installed.values()) {
      for (const name of entry.generation?.injected.keys() ?? []) if (names.has(name)) return true;
    }
    return false;
  }

  /** Each package installed here and the contract names it injects at this level. */
  protected *injections(): Generator<readonly [string, readonly string[]]> {
    for (const [name, entry] of this.installed)
      yield [
        name,
        this.servingGraph(name)?.injects ?? mountInjections(entry.plugin, this.level).map((tag) => tag.po.id),
      ];
  }

  snapshot(): BrainServicesSnapshot {
    const runtime = this.runtime.snapshot();
    const projections = new Map<string, string>();
    const scopes = [...this.ancestry()];
    const describeScope = (scope: PoServerScopeTree): BrainScope => ({ id: scope.label, level: scope.level });
    const result: BrainServicesSnapshot = {
      scope: describeScope(this),
      scopes: scopes.map(describeScope),
      packages: [],
      services: [],
      consumers: [],
      edges: [],
      diagnostics: [],
    };
    const clientInventories = scopes.map((scope) => scope.router?.context?.clientPlugins);
    if (clientInventories.every((inventory) => inventory?.available)) {
      result.clientPackages = clientInventories.flatMap((inventory, index) =>
        inventory!.packages.map((pkg) => ({
          scope: describeScope(scopes[index]!),
          owner: { kind: pkg.owner.kind, packageName: pkg.owner.packageName, origin: pkg.owner.origin },
          web: parsePoWebBrainMetadata(pkg.web) ?? null,
        })),
      );
    }
    for (const scope of scopes) {
      for (const [name, entry] of scope.installed) {
        const owner: BrainOwner = {
          kind: 'package',
          packageName: name,
          origin: entry.declaration?.origin ?? 'unknown',
        };
        const graph = scope.servingGraph(name);
        result.packages.push({
          ...(graph && { declaredHooks: [...graph.hooks] }),
          scope: describeScope(scope),
          owner,
          web: entry.declaration?.webMetadata ?? null,
          native: entry.declaration?.nativeMetadata ?? null,
        });
        const consumer = `${scope.label}:consumer:${name}`;
        result.consumers.push({ id: consumer, name, scope: describeScope(scope), owner });
        for (const id of graph?.injects ?? mountInjections(entry.plugin, scope.level).map((tag) => tag.po.id))
          result.edges.push({ consumer, name: id, service: null, status: 'waiting', kind: 'inject' });
        for (const id of graph?.follows ?? [])
          result.edges.push({ consumer, name: id, service: null, status: 'waiting', kind: 'follow' });
      }
      // Live follow edges: a package that reads a contract in place, without remounting when it changes.
      for (const { scope: at, tagId, dependent, kind } of runtime.dependents) {
        if (at !== scope.key || kind !== 'follow' || !scope.installed.has(dependent)) continue;
        const consumer = `${scope.label}:consumer:${dependent}`;
        if (!result.edges.some((edge) => edge.consumer === consumer && edge.name === tagId))
          result.edges.push({ consumer, name: tagId, service: null, status: 'waiting', kind: 'follow' });
      }
      // Bound contracts come from the runtime's table; each is described once, at the scope that bound it.
      const bindings = runtime.scopes.find((node) => node.key === scope.key)?.bindings ?? [];
      for (const { tagId } of bindings) {
        const binding = scope.bound.get(tagId)?.at(-1);
        if (binding === undefined) continue;
        result.services.push(describeBinding(scope, tagId, binding, scope === this, projections));
      }
      // Contracts the runtime itself hands every package, never bound in the table: the scope everywhere, the host at host.
      describeRuntimeServices(scope, scope === this, result);
    }
    return describeOwnership(resolveBrainEdges(result), projections);
  }

  /**
   * The handler for an API, from this level or the nearest one above it that serves it. An API
   * declared at a level reaches every level below it, and a level that runs a package from an outer
   * level leaves that level's root-bound APIs to it; a level that declares the API itself wins.
   */
  apiHandler(basePath: string): PoApiHandler | undefined {
    for (const scope of this.ancestry()) {
      const handler = scope.router?.handlerFor?.(basePath);
      if (handler !== undefined) return handler;
    }
    return undefined;
  }

  /** Resolve only the nearest mounted API's parsed contract, never a caller supplied operation. */
  apiOperation(basePath: string, method: string, path: string): string | undefined {
    for (const scope of this.ancestry()) {
      if (!scope.router?.handlerFor?.(basePath)) continue;
      return matchApiOperation(scope.installed.values(), scope.level, basePath, method, path);
    }
    return undefined;
  }

  /** Resolve the owning package name and version for the nearest mounted API. */
  apiOwner(basePath: string): { packageName: string; version?: string } | undefined {
    for (const scope of this.ancestry()) {
      if (!scope.router?.handlerFor?.(basePath)) continue;
      for (const [name, { declaration }] of scope.installed) {
        if (declaration?.apiContract?.http.some((route) => route.scope === scope.level && route.basePath === basePath))
          return {
            packageName: declaration.packageName ?? name,
            ...(declaration.contentRevision ? { version: declaration.contentRevision } : {}),
          };
      }
      return undefined;
    }
    return undefined;
  }

  /**
   * What the plugin build `owner` shares in this tree, seen from this scope. The outermost scope keeps
   * one store per build, so every level of one hub sees the same values and no two hubs ever do.
   */
  share<TRoots>(owner: object, metadata: ShareMetadata = {}): PoServerPluginShare<TRoots> {
    return this.shares.open(owner, this, [...(this.parent?.ancestry() ?? [])], metadata);
  }
  protected structuralHolders(packageName: string): readonly string[] {
    return this.shares.structuralHolders(packageName);
  }
  protected assertRetired(packageName: string, except?: number): void {
    this.shares.assertRetired(packageName, except);
  }
  /** Inspects which ancestors run `owner` vs another build of the same package, nearest ancestor first. */
  protected ancestorOwnership<TRoots>(owner: object, packageName?: string): AncestorOwnership<TRoots> {
    return inspectAncestorOwnership<TRoots>({
      owner,
      ...(packageName === undefined ? {} : { packageName }),
      outer: [...(this.parent?.ancestry() ?? [])],
      stores: this.shares.stores,
    });
  }
  /** A watched build cannot replace a live copy sharing roots with the running ancestor. */
  pinnedByAncestor(candidate: PoEffectServerPlugin | LoadedServerPackage): boolean {
    const { plugin, name } = unpack(candidate);
    const current = this.installed.get(name);
    if (!current?.generation || current.plugin === plugin) return false;
    const ownership = this.ancestorOwnership<HeldLevel>(plugin, name);
    return findAncestorBuildConflict(plugin, this.level, ownership)?.owner === current.plugin;
  }
  protected selectCandidate(candidate: PoEffectServerPlugin | LoadedServerPackage) {
    const { plugin: requestedPlugin, declaration: requestedDeclaration, name } = unpack(candidate);
    const selection = this.selectBuild(name, requestedPlugin, requestedDeclaration);
    // Storage verification and reload identity belong to the selected build, even without a declaration.
    const declaration = selection.selectedFrom === undefined ? requestedDeclaration : selection.selectedDeclaration;
    const required = requestedDeclaration?.required === true;
    const eligible = !('initiallyEligible' in candidate && candidate.initiallyEligible === false);
    const workspace = this.level === 'session' && selection.plugin.provides?.workspace;
    const fallbackIds =
      workspace &&
      workspace.length &&
      !selection.conflict &&
      !this.ancestorOwnership<HeldLevel>(selection.plugin, name).sameBuild.some(({ roots }) =>
        roots.levels.has('workspace'),
      )
        ? workspace.map((tag) => tag.po.id)
        : [];
    return { candidate, name, requestedPlugin, required, eligible, ...selection, declaration, fallbackIds };
  }

  /** A retained root that has not mounted waits for the next selection that admits it. */
  protected deferCandidate(name: string, candidate: PoEffectServerPlugin | LoadedServerPackage): boolean {
    if (!this.installed.has(name) && 'initiallyEligible' in candidate && candidate.initiallyEligible === false) {
      this.deferred.set(name, candidate);
      return true;
    }
    this.deferred.delete(name);
    return false;
  }
  /** The build of `name` to mount here: `plugin`, or a compatible build an ancestor already admitted. */
  protected selectBuild(
    name: string,
    plugin: PoEffectServerPlugin,
    declaration: LoadedServerPackage['declaration'] | undefined,
  ): BuildSelection<PoServerScopeTree> {
    return selectCompatibleBuild({
      plugin,
      declaration,
      previous: this.installed.get(name),
      level: this.level,
      ownership: (build) => this.ancestorOwnership<HeldLevel>(build, name),
      ancestors: [...(this.parent?.ancestry() ?? [])].map((scope) => ({ scope, entry: scope.installed.get(name) })),
    });
  }
  /** @internal Whether the active binding of `id` here is a session-local fallback. */
  servesFallback(id: string): boolean {
    return this.bound.get(id)?.at(-1)?.fallback === true;
  }
  protected pathService(): Path.Path | undefined {
    return this.parent?.pathService() ?? this.servedPath;
  }
  /** What this scope's Effect runs and generations borrow: the nearest served level's tracer and logger. */
  protected telemetry(): Context.Context<never> {
    return this.servedTelemetry ?? this.parent?.telemetry() ?? hostTelemetryContext(undefined);
  }
  protected outermost(): PoServerScopeTree {
    return this.parent === undefined ? this : this.parent.outermost();
  }
  /** This scope, then each parent out to the root. */
  protected *ancestry(): Generator<PoServerScopeTree> {
    yield this;
    if (this.parent !== undefined) yield* this.parent.ancestry();
  }
  protected *subtree(): Generator<PoServerScopeTree> {
    if (this.disposed) return;
    yield this;
    for (const child of this.children) yield* child.subtree();
  }

  /** Schedules a restart of packages whose injected contracts changed here; the concrete scope owns it. */
  protected abstract scheduleReconcile(): void;
  abstract dispose(): Promise<void>;
}
