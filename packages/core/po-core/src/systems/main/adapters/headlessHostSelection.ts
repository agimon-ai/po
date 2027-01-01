import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';

import { UnknownChildPluginError } from '../../../dataTypes/childAgentSpecErrors';
import {
  isPoHeadlessPromptAdmissionError,
  type PoExpectedServiceProvidersResult,
  type PoHeadlessRegistration,
  type PoHeadlessHostService,
  type PoHeadlessRefreshAxis,
  type PoHeadlessSelection,
  type PoHeadlessSelectionApplied,
  type PoHeadlessSelectionChange,
  type SessionSwitchValues,
  type PoHeadlessToolRestriction,
  approvedExtensionLayers,
  PO_EXTENSIONS_STATE,
  type PoSessionExtension,
} from '../../../exports/headless';
import { isOwnerSelected, type PoServerBundleEntry } from '../../../exports/serverPlugin';
import {
  matchesPackageName,
  type PoChildAgentSpecInput,
  type PoChildResolvedAgentSpec,
} from '../../child/adapters/agentSpec';
import {
  type Owned,
  sameSelection,
  scheduleSelectionSwitch,
  selectionPatch,
  switchSelection,
  sameStrings,
  sameValues,
  toError,
} from './headlessHostSupport';
import { HeadlessSelectionWork, type SelectionPass } from './headlessSelectionWork';

// Share only immutable build metadata. Reload replaces the candidate array; admission stays per session.
const extensionOffers = new WeakMap<readonly unknown[], Map<string, PoSessionExtension>>();
/** Selection, restriction, and readiness handling for the headless host. */
export abstract class HeadlessHostSelection extends HeadlessSelectionWork {
  isSourceActive(source: string): boolean {
    return this.activeSources.has(source);
  }

  registerInitialSelectionResolver(
    resolve: (selection: PoHeadlessSelection) => PoHeadlessSelection | Promise<PoHeadlessSelection>,
  ): () => void {
    this.assertSelectionLive();
    this.initialSelectionResolvers.set(resolve, this.caller?.owner.packageName);
    const dispose = () => {
      this.initialSelectionResolvers.delete(resolve);
    };
    this.caller?.own(dispose);
    return dispose;
  }

  subscribeSelection(
    listener: (selection: PoHeadlessSelection, applied: PoHeadlessSelectionApplied) => void | Promise<void>,
  ): () => void {
    this.assertSelectionLive();
    this.selectionListeners.set(listener, this.caller?.owner.packageName);
    return () => {
      this.selectionListeners.delete(listener);
    };
  }

  /** A contribution owned by a package that is not required, which may fail on its own. */
  protected optionalSource(source: string | undefined): boolean {
    return (
      source !== undefined &&
      !this.options.candidates.some((candidate) => candidate.packageName === source && candidate.required)
    );
  }

  allowsToolCapability(name: string): boolean {
    return this.allowsTool(name) || this.toolRestrictionReason(name) === 'superseded';
  }

  registerToolRestriction(restriction: PoHeadlessToolRestriction): PoHeadlessRegistration {
    return this.add('restrictions', restriction);
  }

  sessionExtensions(): readonly PoSessionExtension[] {
    const layers = new Set(this.options.extensionLayers?.() ?? []);
    layers.delete('default');
    if (!layers.size) return [];
    const { candidates } = this.options;
    let offers = extensionOffers.get(candidates);
    if (!offers) {
      offers = new Map();
      extensionOffers.set(candidates, offers);
    }
    return [...layers].flatMap((layer) => {
      const cached = offers.get(layer);
      if (cached) return [cached];
      const packages = candidates
        .filter((entry) => entry.scopes.includes('session') && entry.owners.some((owner) => owner.layer === layer))
        .map(({ packageName, contentRevision }) =>
          Object.freeze({ packageName, contentRevision: contentRevision ?? null }),
        );
      if (!packages.length) return [];
      const offer = Object.freeze({ layer, packages: Object.freeze(packages) });
      offers.set(layer, offer);
      return [offer];
    });
  }

  async inspectSessionExtension(layer: string): Promise<PoSessionExtension | undefined> {
    const offer = this.sessionExtensions().find((entry) => entry.layer === layer);
    if (!offer || !this.options.extensionSource) return offer;
    const packages = await Promise.all(
      offer.packages.map(async (pkg) => {
        const entry = this.options.candidates.find(
          (entry) =>
            entry.packageName === pkg.packageName &&
            entry.scopes.includes('session') &&
            entry.owners.some((owner) => owner.layer === layer),
        );
        const source = entry && (await this.options.extensionSource?.(layer, entry));
        return source ? { ...pkg, source } : pkg;
      }),
    );
    return { layer, packages };
  }

  expectedServiceProviders(contractName: string): PoExpectedServiceProvidersResult {
    if (this.options.expectedServiceProviders !== undefined) {
      return this.options.expectedServiceProviders(contractName, this.applied);
    }
    const providers = this.options.candidates
      .filter((entry) => this.eligible(entry, this.applied) && (entry.provides?.includes(contractName) ?? false))
      .map((entry) => entry.packageName);
    return { status: 'known', providers: [...new Set(providers)] };
  }

  /** Derives `extraLayers` from saved receipts that still match the offered builds, never from the caller. */
  protected withExtensions(selection: PoHeadlessSelection): PoHeadlessSelection {
    const { extraLayers: _previous, ...rest } = selection;
    const receipts = selection.state?.[PO_EXTENSIONS_STATE] ?? [];
    const extraLayers = (
      receipts.length === 0 ? [] : approvedExtensionLayers(receipts, this.sessionExtensions())
    ).filter((layer) => !selection.activeLayers.includes(layer));
    return extraLayers.length === 0 ? rest : { ...rest, extraLayers };
  }

  protected eligible(entry: PoServerBundleEntry, selection: PoHeadlessSelection): boolean {
    return entry.scopes.includes('session') && entry.owners.some((owner) => isOwnerSelected(owner, selection));
  }

  validateSelectionChange(change: PoHeadlessSelectionChange): void {
    const patch = selectionPatch(change, this.applied, this.caller?.owner.packageName);
    this.options.validateSwitch?.({ ...this.applied, ...patch }, change);
  }
  async changeSelection(
    change: PoHeadlessSelectionChange,
    options?: Parameters<PoHeadlessHostService['changeSelection']>[1],
  ): Promise<void> {
    const owner = this.caller?.owner.packageName;
    // Mode shutdown may withdraw tools just before clearing its selection. Wait for
    // that contribution pass, but never apply an old mode list over a newer selection.
    if (
      owner &&
      change.axis === 'state' &&
      change.key === 'mode' &&
      !this.ready &&
      this.reconcilingContributions &&
      this.options.settingsSwitch?.()
    ) {
      const previous = this.applied;
      change = structuredClone(change);
      await this.settled();
      this.assertActive(owner);
      if (!sameSelection(previous, this.applied)) throw new Error('Selection changed during mode cleanup.');
    }
    const added: string[] = [];
    const apply = (change: PoHeadlessSelectionChange, batch?: SessionSwitchValues): Promise<void> => {
      const patch = batch ? switchSelection(this.requested, batch) : selectionPatch(change, this.requested, owner);
      for (const axis of batch ? Object.keys(batch).map((key) => (key === 'mode' ? 'state' : key)) : [change.axis]) {
        if (!this.selectionOverrides.has(axis)) added.push(axis);
        this.selectionOverrides.add(axis);
      }
      return this.select(patch);
    };
    return scheduleSelectionSwitch(
      this.options,
      change,
      owner,
      options,
      () => this.assertActive(owner),
      apply,
      () => {
        this.assertReady();
        return this.applied;
      },
      async (previous) => {
        for (const axis of added) this.selectionOverrides.delete(axis);
        await this.select({ ...previous, profile: previous.profile, state: previous.state });
      },
    );
  }

  protected async refreshChangedSelection(
    previous: PoHeadlessSelection,
    selection: PoHeadlessSelection,
    previousValues: ReadonlyMap<string, readonly unknown[]>,
    refreshed: readonly PoHeadlessRefreshAxis[],
  ): Promise<void> {
    const presetChanged =
      refreshed.includes('preset') ||
      previous.preset !== selection.preset ||
      !sameStrings(previous.activeLayers, selection.activeLayers) ||
      !sameStrings(previous.extraLayers ?? [], selection.extraLayers ?? []);
    const domainsChanged = refreshed.includes('domains') || !sameStrings(previous.domains, selection.domains);
    const profileChanged = refreshed.includes('profile') || previous.profile !== selection.profile;
    const stateChanged = JSON.stringify(previous.state ?? {}) !== JSON.stringify(selection.state ?? {});
    if (this.appliedRevision === 0) return;

    const refresh = async (slot: string): Promise<void> => {
      this.assertSelectionLive();
      const before = previousValues.get(slot) ?? [];
      if (sameValues(before, this.kernel.activeValues(slot))) await this.kernel.refresh(slot);
    };
    if (stateChanged || refreshed.includes('preset')) await refresh('restrictions');
    if (presetChanged || domainsChanged || stateChanged || this.restrictionsChanged) await refresh('tools');
    if (presetChanged || domainsChanged || profileChanged || stateChanged) await refresh('resources');
    if (domainsChanged || stateChanged || refreshed.includes('preset')) {
      await refresh('commands');
      await refresh('hooks');
      await refresh('activities');
    }
  }

  /** Watcher and turn admission share the same explicit override gates. */
  inheritedPatch(selection: Partial<PoHeadlessSelection>): Partial<PoHeadlessSelection> {
    return {
      ...(!this.selectionOverrides.has('preset') && selection.preset !== undefined ? { preset: selection.preset } : {}),
      ...(!this.selectionOverrides.has('domains') && selection.domains !== undefined
        ? { domains: selection.domains }
        : {}),
      ...(!this.selectionOverrides.has('profile') && Object.hasOwn(selection, 'profile')
        ? { profile: selection.profile }
        : {}),
    };
  }

  async inheritSelection(selection: Partial<PoHeadlessSelection>): Promise<void> {
    const patch = this.inheritedPatch(selection);
    if (
      (patch.preset === undefined || patch.preset === this.requested.preset) &&
      (patch.domains === undefined || sameStrings(patch.domains, this.requested.domains)) &&
      (!Object.hasOwn(patch, 'profile') || patch.profile === this.requested.profile)
    )
      return;
    await this.select(patch);
  }

  // Queue revisions include no-op reselections. Keep the last effective change
  // so even a change followed by a revert invalidates in-flight prompts.
  private compositionRevision = 0;
  get promptCompositionRevision(): number {
    return this.compositionRevision;
  }

  private appliedGeneration = 0;
  private appliedSources?: ReadonlySet<string>;
  private appliedCandidates?: readonly PoServerBundleEntry[];

  protected async applySelection(pass: SelectionPass): Promise<void> {
    const {
      revision,
      requested,
      refreshed,
      dirty,
      restrictionsDirty,
      timing: { report, timed },
    } = pass;
    const reconcile =
      pass.contributionsOnly &&
      this.failure === undefined &&
      this.appliedGeneration === this.ownerGenerations &&
      this.appliedSources === this.availableSources &&
      this.appliedCandidates === this.options.candidates &&
      sameSelection(this.applied, this.withExtensions(this.applied));
    let selection = this.applied;
    if (!reconcile) {
      let resolved = structuredClone(pass.contributionsOnly && this.failure === undefined ? this.applied : requested);
      if (this.appliedRevision === 0) {
        for (const [resolve, owner] of this.initialSelectionResolvers) {
          resolved = await timed('initial_resolver', () => this.runInSelectionCallback(() => resolve(resolved)), owner);
          this.assertSelectionLive();
        }
        // A completed launch decision, including unchanged None, cannot be replaced by turn defaults.
        // If resolution rejects above no decision is latched, so a retry can resolve again.
        if (this.initialSelectionResolvers.size > 0) this.selectionOverrides.add('profile');
      }
      selection = this.withExtensions(
        structuredClone(
          (await timed('resolve', () =>
            this.runInSelectionCallback(() => this.options.resolveSelection?.(resolved)),
          )) ?? resolved,
        ),
      );
      this.assertSelectionLive();
      await timed('validate', () =>
        this.runInSelectionCallback(() => this.options.validateSelection?.(selection, timed)),
      );
      this.assertSelectionLive();
      if (this.requested === requested) this.requested = selection;
    }
    const generation = this.ownerGenerations;
    const sources = this.availableSources;
    const candidates = this.options.candidates;
    const eligible = this.options.candidates.filter((entry) => this.eligible(entry, selection));
    const missing = eligible.find((entry) => entry.required && !this.availableSources.has(entry.packageName));
    if (missing) throw new Error(`Required headless package '${missing.packageName}' is unavailable`);
    // The kernel's layer key here is the precomputed package eligibility key.
    // Mode tool restrictions run in the tools sink only after this owner gate.
    this.assertSelectionLive();
    this.applying = selection;
    this.applyingSources = new Set(eligible.map((entry) => entry.packageName));
    this.refreshing = true;
    this.recordLayerStep = report;
    let compositionChanged = false;
    try {
      if (reconcile) {
        // Join the kernel's automatic flush without forcing a second application
        // of resources or activities. It only pushes changed or unacknowledged slots.
        await timed('layers', () => this.kernel.setActiveLayers([...this.applyingSources]));
        this.assertSelectionLive();
        if (restrictionsDirty || this.restrictionsChanged) await this.kernel.refresh('tools');
        compositionChanged = true;
      } else {
        this.restrictionsChanged ||= restrictionsDirty;
        const previousValues = new Map(
          this.kernel.slots.map((slot) => [slot, this.kernel.activeValues(slot)] as const),
        );
        await timed('layers', () => this.kernel.setActiveLayers(eligible.map((entry) => entry.packageName)));
        this.assertSelectionLive();
        await this.refreshChangedSelection(this.applied, selection, previousValues, refreshed);
        if (!sameValues(previousValues.get('restrictions') ?? [], this.kernel.activeValues('restrictions'))) {
          this.assertSelectionLive();
          await this.kernel.refresh('restrictions');
          this.assertSelectionLive();
          await this.kernel.refresh('tools');
        }
        compositionChanged =
          refreshed.length > 0 ||
          this.failure !== undefined ||
          this.appliedRevision === 0 ||
          // A reload replaces the candidates even when every resulting value looks the same.
          this.appliedCandidates !== candidates ||
          !sameSelection(this.applied, selection) ||
          this.restrictionsChanged ||
          dirty ||
          this.contributionsChanged ||
          !sameValues(previousValues.get('tools') ?? [], this.kernel.activeValues('tools')) ||
          !sameValues(previousValues.get('resources') ?? [], this.kernel.activeValues('resources'));
      }
      this.assertSelectionLive();
      this.restrictionsChanged = false;
      if (!this.pendingBatch) this.contributionsChanged = false;
    } finally {
      this.recordLayerStep = undefined;
      this.refreshing = false;
    }
    this.assertSelectionLive();
    this.activeSources = new Set(eligible.map((entry) => entry.packageName));
    this.appliedGeneration = generation;
    this.appliedSources = sources;
    this.appliedCandidates = candidates;
    this.applied = selection;
    if (compositionChanged) this.compositionRevision = revision;
    this.appliedRevision = revision;
    this.failure = undefined;
    this.failedRevision = 0;
    // Keep externally actionable readiness false until required listeners and onApplied settle.
    this.ready = false;
    this.syncDispatchReadiness();
    for (const [listener, owner] of this.selectionListeners) {
      // Package listeners can replace restrictions on every selection. Their own
      // restriction flush is not a new selection. Host surfaces still need it.
      if (reconcile && pass.restrictionsOnly && owner !== undefined) continue;
      try {
        const signal = this.startupSignal;
        const applied = { ...(refreshed.length && { refresh: refreshed }), ...(signal && { startupSignal: signal }) };
        // Only abandon the callback, never an owned kernel mutation or the queue tail.
        await timed(
          'listener',
          () =>
            this.runInSelectionCallback(() => {
              const result = listener(selection, applied);
              return signal && result ? awaitWithContext(result, withAbortSignal(signal, BACKGROUND_CONTEXT)) : result;
            }),
          owner,
        );
        this.assertSelectionLive();
      } catch (error) {
        this.assertSelectionLive();
        if (isPoHeadlessPromptAdmissionError(error)) this.recoveryRevision = revision;
        // A host listener or a required package fails the selection; any other package's is reported.
        if (isPoHeadlessPromptAdmissionError(error) || !this.optionalSource(owner)) throw toError(error);
        const reason = error instanceof Error ? error.message : String(error);
        this.options.onError?.(new Error(`package '${owner}': ${reason}`, { cause: error }), 'selection');
      }
    }
    this.assertSelectionLive();
    if (compositionChanged)
      await timed('applied', () => this.runInSelectionCallback(() => this.options.onApplied?.(selection, revision)));
    this.assertSelectionLive();
    this.committedRevision = revision;
    this.applyingRevision = 0;
    this.ready = revision === this.requestedRevision;
    this.syncDispatchReadiness();
  }

  protected assertReady(): void {
    if (this.disposed || !this.ready)
      throw new Error('Headless dispatch is blocked until selection is coherently applied');
  }

  /**
   * Resolves a subagent's preset, mode, plugins and profile against this host's installed
   * packages, registered mode restrictions and tool ownership without mutating the parent selection.
   */
  async resolveChildSpec(
    spec: PoChildAgentSpecInput,
    installPackages?: (packageNames: readonly string[]) => Promise<void>,
  ): Promise<PoChildResolvedAgentSpec> {
    const installed = [...this.availableSources];
    for (const requested of spec.plugins?.add ?? []) {
      if (!installed.some((name) => matchesPackageName(name, requested))) {
        throw new UnknownChildPluginError({ plugin: requested, installed: installed.sort() });
      }
    }
    const virtualSelection: PoHeadlessSelection = {
      preset: spec.preset ?? this.applied.preset,
      domains: this.applied.domains,
      activeLayers: this.applied.activeLayers,
      ...(spec.profile !== undefined
        ? { profile: spec.profile }
        : this.applied.profile !== undefined
          ? { profile: this.applied.profile }
          : {}),
      state: {
        ...this.applied.state,
        ...(spec.mode === undefined ? {} : { mode: [spec.mode] }),
      },
    };
    if (spec.mode !== undefined && installPackages) {
      const toInstall = this.options.candidates
        .filter(
          (candidate) =>
            !this.availableSources.has(candidate.packageName) &&
            candidate.owners.some((owner) => isOwnerSelected(owner, virtualSelection)),
        )
        .map((candidate) => candidate.packageName);
      if (toInstall.length > 0) await installPackages(toInstall);
    }
    const matchesChild = (when?: PoHeadlessToolRestriction['when']): boolean =>
      Object.entries(when?.state ?? {}).every(([key, value]) => virtualSelection.state?.[key]?.includes(value)) &&
      (when?.domain === undefined || virtualSelection.domains.includes(when.domain)) &&
      (when?.domains === undefined || when.domains.some((domain) => virtualSelection.domains.includes(domain))) &&
      (when?.packages === undefined || when.packages.every((name) => this.availableSources.has(name)));

    let allowedTools: readonly string[] | undefined;
    const excludeTools = new Set<string>();
    const restrictionEntries = this.kernel.activeValues('restrictions') as readonly Owned<PoHeadlessToolRestriction>[];
    for (const entry of restrictionEntries) {
      if (!matchesChild(entry.value.when)) continue;
      if (entry.value.allowedTools !== undefined) {
        const next = new Set(entry.value.allowedTools);
        allowedTools = allowedTools === undefined ? [...next] : allowedTools.filter((name) => next.has(name));
      }
      // Supersession hides the parent's presentation, not the child's native capability.
      if (entry.value.reason !== 'superseded')
        for (const name of entry.value.excludedTools ?? []) excludeTools.add(name);
    }
    const removedPlugins = spec.plugins?.remove ?? [];
    if (removedPlugins.length > 0) {
      const toolEntries = this.kernel.activeValues('tools') as readonly Owned<{ name: string }>[];
      for (const entry of toolEntries) {
        if (removedPlugins.some((selector) => matchesPackageName(entry.source, selector))) {
          excludeTools.add(entry.value.name);
        }
      }
    }
    const systemPrompt = spec.profile === undefined ? undefined : `Active profile: ${spec.profile}`;
    return {
      ...(allowedTools === undefined ? {} : { allowedTools }),
      ...(excludeTools.size === 0 ? {} : { excludeTools: [...excludeTools] }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
    };
  }

  protected abstract add<T>(slot: string, value: T): PoHeadlessRegistration;
}
