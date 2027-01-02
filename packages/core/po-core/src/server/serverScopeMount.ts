/** Each level owns its package generations and grants. Remounts unwind registrations newest first. */

import type { PoAsyncContextService } from '@agimon-ai/po-contract';

import { type PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { LayerRecovery, type LayerSnapshot } from '../extensions/layerRecovery';
import { attachmentBase } from '../extensions/sessionAttachment';
import { PoHeadlessHost, type PoHeadlessHostService } from '../schemas/headless';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import { type PoServerBundleEntry } from '../schemas/serverBundle';
import type {
  ScopePublicationCoordinator,
  ReconcilePackageOutcome,
  ScopeMutationOrigin,
} from '../schemas/serverPublication';
import type { PoHostCellFactory, PoServiceBindingMetadata } from '../schemas/serverScope';
import { PeerProfileLease } from '../services/hostServices/fence';
import {
  bindSessionModeLifecycle,
  commitSessionModeLifecycle,
  finishSessionModeLifecycle,
  publishSessionModeLifecycle,
} from '../services/modeSessionLifecycle';
import { runCleanups } from '../services/pluginLifecycle';
import type {
  PoServerInstallOptions,
  PoServerPackageFailure,
  PoServerPackageSettledReport,
} from '../types/server/serverScope';
import { WORKFLOW_PACKAGE } from './exposeSessionService';
import { makeGenerationGate } from './generationGate';
import { LIVE_FACTORY_TIMEOUT_MS, withTimeout } from './liveImport';
import { mountLevel, type HeldLevel } from './pluginMount';
import {
  assertProviderSource,
  reloadIdentityOf,
  servingBuild,
  verifiedStorageImport,
  verifiedParticipantImport,
  isAuthenticatedDbProvider,
  type LoadedServerPackage,
} from './serverPackages';
import {
  canonical,
  packageScope,
  storageSession,
  storageWorkspace,
  staticDbOwners,
  trustedStorageOwners,
  voice,
} from './serverScopeAccess';
import { PoServerScopeCandidate, type ScopePublication } from './serverScopeCandidate';
import {
  assertDatabaseBindings,
  assertInjectedVersions,
  assertNoConcurrentFallback,
  assertWorkspaceProvider,
  DATABASE_BINDINGS,
  fenceServerHost,
  resolveStagedDependency,
} from './serverScopeDependency';
import { admitMountTags, generationGrant, resolveMountInjections } from './serverScopeGrant';
import { authenticateBindingMetadata, participantGrantAllowed, StaticParticipants } from './serverScopeProvenance';
import {
  asError,
  contractsOf,
  describe,
  GENERATION_SERVICES,
  exclusiveAt,
  generationTeardown,
  isMountAborted,
  MigrationFeed,
  type Generation,
  type InstalledPackage,
  mountInjections,
} from './serverScopeSupport';
import { SessionMounts } from './sessionMounts';

export abstract class PoServerScopeMount extends PoServerScopeCandidate {
  protected override migrationReadiness() {
    const binding = super.migrationReadiness();
    if (!binding) {
      if (DATABASE_BINDINGS.some((id) => this.visibleBinding(id))) throw new Error('Unverified database binding');
      return undefined;
    }
    const host = [...this.ancestry()].find((scope) => scope.level === 'host')!;
    assertDatabaseBindings(this.runtime, this.key, host.key);
    return binding;
  }
  readonly #staticParticipants = new StaticParticipants();
  /** Host-only attestation for a directly supplied static root with owner metadata. */
  admitStaticParticipant(declaration: PoServerBundleEntry, plugin: PoEffectServerPlugin): void {
    this.#staticParticipants.admit(declaration, plugin);
  }
  protected modePending = false;
  protected publishMode() {
    if (!this.modePending) return;
    this.modePending = false;
    finishSessionModeLifecycle(this);
    void publishSessionModeLifecycle(this).catch((error) => this.notice(describe(error)));
  }
  protected readonly channelOwners = new WeakSet<Generation>();
  transactionFactory(): PoHostCellFactory {
    return this.transactions.factory;
  }
  protected readonly deactivate = new WeakMap<Generation, () => void>();
  protected readonly pendingDesired = new Map<string, LoadedServerPackage>();
  override injectsAny(names: ReadonlySet<string>): boolean {
    for (const { plugin } of this.pendingDesired.values())
      if (mountInjections(plugin, this.level).some((tag) => names.has(tag.po.id))) return true;
    return super.injectsAny(names);
  }
  protected publication?: ScopePublicationCoordinator;
  setPublicationCoordinator(coordinator: ScopePublicationCoordinator) {
    this.publication = coordinator;
  }

  // Never await a coordinator that can itself be waiting for this scope queue.
  protected notify(
    origin: Exclude<ScopeMutationOrigin, 'selection_deferred'>,
    outcomes: readonly ReconcilePackageOutcome[],
  ) {
    const coordinator = this.publication;
    if (!coordinator || !outcomes.length) return;
    void Promise.resolve()
      .then(() => coordinator.onScopeMutation({ mutationOrigin: origin, outcomes }))
      .catch((error) => this.notice(describe(error)));
  }

  /** Include unmounted candidates so an authoritative deletion also prevents later activation. */
  packageNames(): readonly string[] {
    return [...new Set([...this.installed.keys(), ...this.pendingDesired.keys(), ...this.deferred.keys()])];
  }
  outcomes(
    declared: readonly string[],
    failed: readonly PoServerPackageFailure[] = [],
    borrowed: readonly string[] = [],
    removed: readonly string[] = [],
  ): readonly ReconcilePackageOutcome[] {
    const empty = { generation: null, effectiveBuildIdentity: null, effectiveSnapshotRoot: null };
    return [...new Set([...declared, ...removed])].map((packageName): ReconcilePackageOutcome => {
      if (removed.includes(packageName)) return { ...empty, packageName, status: 'removed' };
      const entry = this.installed.get(packageName);
      const deferred = this.deferred.get(packageName);
      const failure = failed.find((item) => item.packageName === packageName);
      const desired = this.pendingDesired.get(packageName) ?? entry;
      const pendingDesired = desired?.declaration && {
        candidate: desired.declaration,
        missingContracts: mountInjections(desired.plugin, this.level)
          .map((tag) => tag.po.id)
          .filter((id) => !GENERATION_SERVICES.has(id) && this.lookupInternal(id) === undefined),
      };
      if (entry?.generation) {
        const generation = this.generationIds.get(entry.generation)!;
        const build = servingBuild(entry.declaration, `static:${packageName}:${generation}`);
        const serving = { packageName, generation, ...build };
        if (failure)
          return {
            ...serving,
            status: 'failed_kept_previous',
            reason: failure.reason,
            previous: failure.previous === 'restored' ? 'restored' : 'retained',
          };
        if (pendingDesired && this.pendingDesired.has(packageName))
          return { ...serving, status: 'active_with_pending_replacement', pendingDesired };
        return { ...serving, status: borrowed.includes(packageName) ? 'borrowed' : 'installed' };
      }
      if (failure?.previous === 'lost')
        return { ...empty, packageName, status: 'failed_lost', previous: 'lost', reason: failure.reason };
      if (deferred) return { ...empty, packageName, status: 'deferred', retainedCandidate: deferred.declaration };
      if (pendingDesired && !failure) return { ...empty, packageName, status: 'pending_initial', pendingDesired };
      return {
        ...empty,
        packageName,
        status: 'failed_initial',
        previous: 'none',
        reason: failure?.reason ?? 'No admitted generation',
      };
    });
  }
  protected generationSequence = 0;
  protected readonly migrations: MigrationFeed;
  readonly #attachmentIncarnation = Object.freeze({});
  readonly #attachmentWorkspace: object;
  private readonly mounts: SessionMounts;
  protected constructor(level: PoApiScope, parent: PoServerScopeMount | undefined) {
    super(level, parent);
    this.#attachmentWorkspace =
      level === 'session' && parent?.level === 'workspace' ? parent.#attachmentWorkspace : Object.freeze({});
    this.mounts = level === 'session' && parent?.level === 'workspace' ? parent.mounts : new SessionMounts();
    this.migrations = parent?.migrations ?? new MigrationFeed();
  }

  /** The host must verify this exact declaration and plugin, not just their package name. */
  private attestedSource(plugin: PoEffectServerPlugin, declaration?: PoServerBundleEntry): boolean {
    return (
      declaration !== undefined &&
      (verifiedParticipantImport(plugin, declaration) || this.#staticParticipants.trusted(declaration, plugin))
    );
  }

  /** Even an identical build must re-enter admission when its host attestation changes. */
  protected sourceChange(
    previous: InstalledPackage | undefined,
    plugin: PoEffectServerPlugin,
    declaration?: PoServerBundleEntry,
  ) {
    const previousStorage = previous !== undefined && verifiedStorageImport(previous.plugin, previous.declaration);
    const storage = verifiedStorageImport(plugin, declaration);
    const wasAttested = previous !== undefined && this.attestedSource(previous.plugin, previous.declaration);
    const attested = this.attestedSource(plugin, declaration);
    return {
      trustChanged: previousStorage !== storage || wasAttested !== attested,
      trustDowngrade: (previousStorage && !storage) || (wasAttested && !attested),
    };
  }
  /** @internal */
  protected admission(name: string, plugin: PoEffectServerPlugin, declaration: PoServerBundleEntry | undefined) {
    assertProviderSource(name, plugin, declaration);
    const trusted = verifiedStorageImport(plugin, declaration);
    const media = plugin.name === voice && this.attestedSource(plugin, declaration);
    const sessionContext = storageSession(this.level, this.router?.context);
    const grants = admitMountTags(
      name,
      plugin,
      this.level,
      trusted,
      declaration === undefined && plugin.name === name,
      sessionContext !== undefined,
      media,
      this.level === 'session' ? this.mounts.dependencies(plugin) : undefined,
    );
    return { ...grants, trusted, sessionContext, media };
  }

  /** @internal */
  protected async mount(
    name: string,
    plugin: PoEffectServerPlugin,
    declaration: PoServerBundleEntry | undefined,
    options: PoServerInstallOptions,
    stopFirst = false,
    publication?: ScopePublication,
    snapshot?: LayerSnapshot,
  ): Promise<Generation | undefined> {
    if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
    const ledger = this.checkRetirement(name, plugin);
    const { tags, optionalHostTags, trusted, sessionContext, media } = this.admission(name, plugin, declaration);
    const granted = resolveMountInjections(tags, optionalHostTags, snapshot !== undefined, (tagName, id) =>
      this.effectiveBinding(tagName, publication)?.value !== undefined ? this.runtime.version(this.key, id) : undefined,
    );
    if (!granted) return undefined;
    const { injected, grantedTags } = granted;
    // Inject edges of this generation in the live graph, released with it.
    const edges = this.recordEdges(name, [...injected.keys()], 'inject');
    const startedAt = Date.now();
    const timeoutMs = options.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
    const settled = (outcome: PoServerPackageSettledReport['outcome']): void =>
      options.onPackageSettled?.({ packageName: name, durationMs: Date.now() - startedAt, outcome });
    const cleanups: (() => void | Promise<void>)[] = [];
    // Admission and drain for this generation's in-flight calls; what escapes a call is reported, never thrown.
    const generationId = ++this.generationSequence;
    const gate = makeGenerationGate({
      generationId,
      scopeId: this.key,
      nodeKey: name,
      providers: [...injected.keys()].flatMap((id) => {
        const binding = this.effectiveBinding(id, publication);
        const provider = binding && this.providerGates.get(binding);
        return provider ? [provider] : [];
      }),
      hasPendingPublications: () => this.hasPendingPublications(),
      pendingPublications: () => this.pendingPublications(),
      watching: () => this.probation.isWatching(name, gate.ownerToken),
      record: (kind) =>
        this.probation.record({ packageName: name, kind, generation: generationId, incarnation: gate.ownerToken }),
      onFault: (cause, kind) => options.onInvocation?.({ packageName: name, kind, cause, generation: generationId }),
    });
    const staged = gate.stagePublication(this.transactions.publication, declaration?.serverGraph);
    let ended = false;
    let joinTimeout: (() => Promise<void>) | undefined;
    const own = (cleanup: () => void | Promise<void>): void => {
      if (!ended) {
        cleanups.push(cleanup);
        return;
      }
      this.trackRetirement(name, generation, Promise.resolve().then(cleanup));
    };
    const recovery = new LayerRecovery(snapshot);
    const generation: Generation = {
      recovery,
      get borrowed() {
        return gate.borrowLeaseCount > 0 || gate.classACount > 0;
      },
      injected,
      token: gate.ownerToken,
      open: () => !ended && !this.disposed,
      exclusive: stopFirst || name === voice || exclusiveAt(plugin, this.level),
      teardown: generationTeardown(
        ledger,
        async (leaseDrainMs) => {
          ended = true;
          staged.withdraw(this.disposed ? 'dispose' : 'withdraw');
          await gate.drain(leaseDrainMs);
        },
        async () => {
          await runCleanups(cleanups.splice(0).reverse(), "server package '" + name + "' did not dispose cleanly");
          await joinTimeout?.();
        },
        (message) => this.notice(message),
      ),
    };
    const profiles = new PeerProfileLease();
    cleanups.push(edges, () => profiles.release());
    // Keep the authenticated, committed cleanup grant live until its own withdrawal.
    const open = (): boolean => !ended && (!this.disposed || (media && this.generationIds.has(generation)));
    const metadata: PoServiceBindingMetadata = {
      owner: { kind: 'package', packageName: name, origin: declaration?.origin ?? 'unknown' },
      contracts: contractsOf(plugin),
    };
    if (trusted) trustedStorageOwners.add(metadata);
    if (declaration === undefined && plugin.name === name) staticDbOwners.add(metadata);
    const attested = this.attestedSource(plugin, declaration);
    if (declaration === undefined || attested) authenticateBindingMetadata(metadata, name);
    const agentHost =
      this.level === 'session'
        ? (this.lookupInternal(PoHeadlessHost.key) as PoHeadlessHostService | undefined)
        : undefined;
    const agent = declaration !== undefined ? agentHost?.forOwner(declaration, own) : agentHost;
    const originalHost = this.generationHost(agent, name, attested && name === WORKFLOW_PACKAGE);
    const host = fenceServerHost(originalHost, {
      open,
      profiles,
      ledger,
      onMethod: (method, input) => name === voice && ledger.method(method, input),
      onChannel: () => this.channelOwners.add(generation),
    });
    // Setup callbacks must not share the live generation's closure context.
    const version = (id: string) => this.runtime.version(this.key, id);
    const pendingPublications = () => this.pendingPublications();
    const onAbandonFailure = (error: unknown) =>
      this.notice(`abandoned server package '${name}' did not dispose (${describe(error)})`);
    {
      const candidate = this.candidate(metadata, gate, own, open, publication);
      const scopeView = packageScope(
        candidate.service,
        metadata,
        open,
        version,
        own,
        sessionContext,
        'package',
        gate,
        media ? { injected, sessionId: this.router?.context?.sessionId } : undefined,
        storageWorkspace(this.level, this.router?.context),
        injected,
      );
      bindSessionModeLifecycle(
        scopeView,
        this,
        metadata,
        this.lookupInternal(PO_ASYNC_CONTEXT_CONTRACT.key) as PoAsyncContextService | undefined,
      );
      const base = generationGrant({
        ...(participantGrantAllowed(metadata) ? { cellFactory: this.transactions.factory } : {}),
        tags: grantedTags,
        injected,
        agent,
        scopeView,
        host,
        dbSources: isAuthenticatedDbProvider(this.level, name, plugin, declaration)
          ? this.migrations.grantFor(generationId, open)
          : undefined,
        path: this.pathService(),
        ancestry: this.ancestry(),
        open,
        telemetry: this.telemetry(),
      });
      const controller = new AbortController();
      let mountSettled = false;
      const activations: Array<() => void> = [];
      const stagedDependency = (contractId: string) =>
        resolveStagedDependency(contractId, {
          ancestry: () => this.ancestry(),
          publication,
          providerOf: (binding) => this.providerGates.get(binding),
          runtime: this.runtime,
          key: this.key,
        });
      const share = this.share<HeldLevel>(plugin, {
        generationId,
        packageName: name,
        effectiveBuildIdentity: reloadIdentityOf(declaration),
        stopFirst,
        signal: gate.signal,
        ...(this.level !== 'session' && { injected, ...(publication && { dependencyResolver: stagedDependency }) }),
      });
      const fallbackChecks: Array<() => void> = [];
      const mounting = mountLevel({
        mounts: this.mounts,
        plugin,
        level: this.level,
        base: attachmentBase(base, this.level, this.#attachmentWorkspace, this.#attachmentIncarnation, gate),
        ...(snapshot === undefined ? { backupCollector: recovery } : { recovery }),
        // Sessions only borrow roots. Their leases own release; there is no reservation to finish.
        share: this.level === 'session' ? { ...share, disposed: undefined } : share,
        ownership: this.ancestorOwnership<HeldLevel>(plugin, name),
        provideFallback: async (contract, value) => {
          const tag = canonical(contract);
          assertWorkspaceProvider(plugin, name, tag);
          const check = () => {
            const prior = this.bound.get(tag.name)?.at(-1);
            if (prior && !prior.fallback) throw new Error('Conflicting local binding: ' + tag.name);
            const owners = this.ancestorOwnership<HeldLevel>(plugin, name);
            if (
              [...owners.sameBuild, ...owners.otherBuilds].some(({ ancestor }) => ancestor.level === 'workspace') ||
              (this.parent as PoServerScopeMount | undefined)?.effectiveBinding(tag.name, publication)
            )
              throw new Error('Conflicting workspace provider: ' + tag.name);
          };
          check();
          await candidate.provideFallback(tag, value);
          fallbackChecks.push(check);
        },
        provide: async (tag, value) => {
          await candidate.service.provide(canonical(tag), value);
        },
        host,
        agent,
        own,
        signal: controller.signal,
        onActivity: ledger.onActivity,
        joinFactory: generation.exclusive,
        gate,
        pendingPublications,
        registerActivation: (activate) => void activations.push(activate),
        onAbandonFailure,
      }).finally(() => {
        mountSettled = true;
      });
      try {
        await withTimeout(mounting, timeoutMs, `server package '${name}' apply`);
        if (this.disposed) throw new Error(`The ${this.level} scope is disposed.`);
        const validate = () => {
          for (const check of fallbackChecks) check();
          if (this.level === 'workspace') assertNoConcurrentFallback(plugin, this.children, publication);
          this.checkRetirement(name, plugin, generationId);
          if ([...this.ancestry()].some((scope) => scope.disposed)) throw new Error('Stale scope ancestry');
          assertInjectedVersions(this.runtime, this.key, injected);
        };
        validate();
        publication?.validate.push(validate);
        const previous = this.installed.get(name)?.generation;
        candidate.commit(() => {
          for (const id of injected.keys()) injected.set(id, this.runtime.version(this.key, id));
          this.generationIds.set(generation, generationId);
          this.incarnations.set(generation, gate.ownerToken);
          gate.inheritProbation();
          this.deactivate.set(generation, candidate.deactivate);
          commitSessionModeLifecycle(scopeView);
          if (previous) this.deactivate.get(previous)?.();
        }, staged.publish);
        const finish = () => {
          if (name === '@agimon-ai/po-mode') this.modePending = true;
          share.commit?.();
          for (const activate of activations.splice(0)) activate();
          try {
            settled('installed');
          } catch (error) {
            this.notice(describe(error));
          }
        };
        if (publication) publication.after.push(finish);
        else finish();
        return generation;
      } catch (error) {
        const mountTimedOut = !mountSettled;
        if (mountTimedOut)
          joinTimeout = () =>
            mounting.catch((failure: unknown) => {
              if (!isMountAborted(failure, controller.signal))
                (options.onNotice ?? this.notice)("server package '" + name + "' rejected its mount after timeout");
            });
        try {
          settled(mountTimedOut ? 'timed_out' : 'failed');
        } catch (observer) {
          this.notice(describe(observer));
        }
        await candidate.abort();
        if (mountSettled) await this.end(name, generation, timeoutMs);
        else {
          controller.abort();
          void this.end(name, generation, timeoutMs, 0);
        }
        throw asError(error);
      }
    }
  }
}
