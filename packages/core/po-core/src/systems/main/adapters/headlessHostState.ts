import {
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessEventName,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessLifecycleSnapshot,
  isPoHeadlessToolModelVisible,
  type PoHeadlessResource,
  type PoHeadlessSelection,
  type PoHeadlessSelectionApplied,
  type PoHeadlessTool,
  type PoSkillRelation,
  type PoCodemodeLink,
  type PoHeadlessCondition,
  type PoHeadlessToolRestriction,
} from '../../../exports/headless';
import { PO_MCP_STATUS_CONTRACT } from '../../../exports/mcpStatus';
import { isOwnerSelected } from '../../../exports/serverPlugin';
import { generationContext } from '../../../server/generationGate';
import type { PoServerScope } from '../../../server/serverScope';
import { contextTokenTemplates } from '../../../services/contextDetail';
import type { PackageAttribution } from '../../../services/contextProjection';
import type {
  ContextConditionalAttribution,
  ContextToolInventory,
  ContextToolSource,
} from '../../../services/contextProjection';
import { PersistedIdSet } from '../../../services/durableQueue/terminatingCalls';
import { createGrantLedger } from '../../../services/grantLedger';
import { createPoKernel } from '../../../services/kernel';
import { formatSkillForSystemPrompt } from '../../../services/skillPrompt';
import { parseSkillRelations, skillRelationIndex } from '../../../services/skillRelations';
import type { CountTokens } from '../../../services/toolInventory';
import type { HeadlessContextInventory, HeadlessHostOptions, ResolvedHeadlessResource } from '../types/headlessHost';
import { HeadlessDispatchReadiness } from './headlessDispatchReadiness';
import {
  type HeadlessCaller,
  type Owned,
  type StopActivity,
  activeSkills,
  describeSkillTool,
  headlessHarnessSkill,
  matchesCondition,
  newestGenerations,
  systemPromptSkills,
  uniqueSkills,
} from './headlessHostSupport';

/** Fields and read-side inspection shared by the headless host layers. */
export abstract class HeadlessHostState extends HeadlessDispatchReadiness {
  protected scope!: Pick<PoServerScope, 'resolve' | 'follow'>;
  protected stopApproval!: () => void;
  /** Set only while a call made through `forOwner` runs, so its registrations carry that package. */
  protected caller: HeadlessCaller | undefined;
  /** Counts `forOwner` views; each one is a generation of its package. */
  protected ownerGenerations = 0;
  protected readonly kernel = createPoKernel({ onError: (error) => this.options.onError?.(error, 'apply') });
  /** Each selection listener and the package that subscribed it; undefined for the host's own. */
  protected readonly selectionListeners = new Map<
    (selection: PoHeadlessSelection, applied: PoHeadlessSelectionApplied) => void | Promise<void>,
    string | undefined
  >();
  protected readonly initialSelectionResolvers = new Map<
    (selection: PoHeadlessSelection) => PoHeadlessSelection | Promise<PoHeadlessSelection>,
    string | undefined
  >();
  protected restrictions: readonly PoHeadlessToolRestriction[] = [];
  protected restrictionsChanged = false;
  protected contributionsChanged = false;
  protected options!: HeadlessHostOptions;
  protected selectionOverrides!: Set<string>;
  protected applied!: PoHeadlessSelection;
  protected requested!: PoHeadlessSelection;
  protected applying!: PoHeadlessSelection;
  protected refreshing = false;
  /** The serialized first layer apply only. Other selections and live prompt reads are not sampled. */
  protected recordLayerStep?: (phase: 'activity_start' | 'resource_reads', durationMs: number, owner: string) => void;
  protected recoveryRevision = 0;
  protected readonly disabledBestEffortHooks = new WeakSet<Owned<PoHeadlessHook>>();
  protected tail: Promise<void> = Promise.resolve();
  protected activeSources = new Set<string>();
  /** Packages the selection being applied activates, read by `when.packages`. */
  protected applyingSources = new Set<string>();
  protected availableSources = new Set<string>();
  protected tools = new Map<string, Owned<PoHeadlessTool>>();
  protected resources: readonly Owned<PoHeadlessResource>[] = [];
  protected resolvedResources: readonly ResolvedHeadlessResource[] = [];
  protected readonly resourceDeclarations = new WeakMap<ResolvedHeadlessResource, PoHeadlessResource>();
  // Keyed by the resolved copy, so a new selection drops every parsed relation with the copy it came from.
  protected readonly parsedRelations = new WeakMap<
    ResolvedHeadlessResource,
    { relations: PoSkillRelation[]; codemodeLinks: PoCodemodeLink[]; diagnostics: string[] }
  >();
  protected commands = new Map<string, Owned<PoHeadlessCommand>>();
  protected hookPlan: ReadonlyMap<
    Owned<PoHeadlessHook>,
    NonNullable<PoHeadlessLifecycleSnapshot['hooks'][number]['ordering']>
  > = new Map();
  protected hooks: readonly Owned<PoHeadlessHook>[] = [];
  // ponytail: live registration totals only. Use the existing telemetry pipeline if retained history is needed.
  protected readonly hookStats = new WeakMap<
    Owned<PoHeadlessHook>,
    PoHeadlessLifecycleSnapshot['hooks'][number]['stats']
  >();
  protected readonly activities = new Map<Owned<PoHeadlessActivity>, StopActivity>();
  protected readonly grants = createGrantLedger();
  protected readonly terminatingCalls = new PersistedIdSet();
  /** Restore the host copy of terminating calls after a restart and write every later change through (plan P4). */
  bindTerminatingCalls(restored: readonly string[], save: (ids: readonly string[]) => void): void {
    this.terminatingCalls.bind(restored, save);
  }
  /** The selection being applied, which the tool and resource sinks see before `context` has it; else the applied one. */
  get applyingSelection(): PoHeadlessSelection {
    return this.applying;
  }

  get context(): PoHeadlessExecutionContext {
    return this.options.context(this.applied);
  }
  /**
   * The resources the last applied selection resolved to.
   *
   * `readResources` re-reads them for a live request and refuses while a
   * selection is mid-apply. A reader describing the applied composition wants
   * the same snapshot `getContextInventory` reports against, and wants it at
   * the same moments, so it reads this instead of dispatching.
   */
  get appliedResources(): readonly ResolvedHeadlessResource[] {
    return this.resolvedResources;
  }

  get toolSurface(): PoHeadlessHostService['toolSurface'] {
    return this.options.toolSurface?.();
  }

  readSkill(name: string): string | undefined {
    // The last declaration of a name is the one the session uses.
    const skill = this.resolvedResources.findLast((entry) => entry.kind === 'skill' && entry.name === name);
    if (!skill) return undefined;
    return this.resourceDeclarations.get(skill)?.liveSkill?.(skill.text) ?? skill.text;
  }

  listSkills(
    options?: Parameters<PoHeadlessHostService['listSkills']>[0],
  ): ReturnType<PoHeadlessHostService['listSkills']> {
    const skills = options?.includePinned ? uniqueSkills(this.resolvedResources) : activeSkills(this.resolvedResources);
    return skills.map((resource) => {
      const current = this.resourceDeclarations.get(resource)?.description;
      const { name, description } = headlessHarnessSkill(
        current === undefined ? resource : { ...resource, description: current },
      );
      return { name, description };
    });
  }

  inspectSessionMcp(): ReturnType<NonNullable<PoHeadlessHostService['inspectSessionMcp']>> {
    return this.options.inspectSessionMcp?.();
  }

  inspectCapabilities(): ReturnType<PoHeadlessHostService['inspectCapabilities']> {
    return generationContext.run(undefined, () => {
      const ready = this.ready && !this.disposed;
      const capabilities: ReturnType<PoHeadlessHostService['inspectCapabilities']>['capabilities'][number][] = [];
      if (ready) {
        for (const entry of this.kernel.activeValues<Owned<PoHeadlessTool>>('tools')) {
          const active = this.tools.get(entry.value.name) === entry;
          const discoverable = active && isPoHeadlessToolModelVisible(entry.value);
          const reason = active
            ? discoverable
              ? undefined
              : 'not-discoverable'
            : !this.matchesApplying(entry.value.when)
              ? 'inactive'
              : !this.allowsTool(entry.value.name)
                ? this.toolRestrictionReason(entry.value.name)
                : 'shadowed';
          capabilities.push({
            source: entry.source,
            name: entry.value.name,
            kind: 'tool',
            description: entry.value.description,
            when: structuredClone(entry.value.when),
            active,
            discoverable,
            ...(reason ? { reason } : {}),
          });
        }
        // The session skill surface uses the last resolved declaration for a name.
        const resolved = new Map(
          this.resolvedResources.filter((entry) => entry.kind === 'skill').map((entry) => [entry.name, entry]),
        );
        const declarations = this.kernel
          .activeValues<Owned<PoHeadlessResource>>('resources')
          .filter((entry) => entry.value.kind === 'skill');
        // Every retained declaration is a link target, inactive ones too; a relation never activates or authorizes it.
        const resolve = skillRelationIndex(
          declarations.map((entry) => ({ name: entry.value.name, path: entry.value.path ?? '' })),
        );
        for (const entry of declarations) {
          const current = resolved.get(entry.value.name);
          const selected = this.matchesApplying(entry.value.when);
          const active =
            selected &&
            current?.source === entry.source &&
            current.path === entry.value.path &&
            current.text.trim().length > 0;
          const discoverable = active && !!current?.path && !!current.description?.trim();
          const reason = !selected
            ? 'inactive'
            : current && current.source !== entry.source
              ? 'shadowed'
              : !active
                ? 'unavailable'
                : !discoverable
                  ? 'not-discoverable'
                  : undefined;
          // Only the active copy's text is this declaration's; an unread one keeps what it declared.
          const parsed = active && current ? this.relationsOf(current, entry.value, resolve) : undefined;
          const relations = parsed?.relations ?? entry.value.relations;
          capabilities.push({
            source: entry.source,
            name: entry.value.name,
            kind: 'skill',
            ...(entry.value.description === undefined ? {} : { description: entry.value.description }),
            ...(relations === undefined ? {} : { relations: structuredClone(relations) }),
            ...(parsed?.codemodeLinks.length ? { codemodeLinks: structuredClone(parsed.codemodeLinks) } : {}),
            ...(parsed?.diagnostics.length ? { diagnostics: [...parsed.diagnostics] } : {}),
            when: structuredClone(entry.value.when),
            active,
            discoverable,
            ...(reason ? { reason } : {}),
          });
        }
      }
      return { revision: this.appliedRevision, ready, capabilities };
    });
  }

  /** Declared relations, then SKILL.md frontmatter, then literal links from the text the session already read. */
  protected relationsOf(
    resource: ResolvedHeadlessResource,
    declaration: PoHeadlessResource,
    resolve: ReturnType<typeof skillRelationIndex>,
  ): { relations: PoSkillRelation[]; codemodeLinks: PoCodemodeLink[]; diagnostics: string[] } {
    const cached = this.parsedRelations.get(resource);
    if (cached) return cached;
    const parsed = parseSkillRelations(resource.text);
    const relations = [...(declaration.relations ?? [])];
    for (const relation of parsed.relations)
      if (!relations.some((previous) => previous.skill === relation.skill && previous.kind === relation.kind))
        relations.push(relation);
    const own = resolve({
      name: declaration.name,
      path: declaration.path ?? '',
      relations,
      skillLinks: parsed.skillLinks,
    });
    // Sibling targets supply identity only. Only a direct self link can make a cycle here.
    if (own.relations.some((relation) => relation.skill === declaration.name))
      own.diagnostics.push('Skill relation cycle: ' + declaration.name);
    const result = {
      relations: own.relations,
      codemodeLinks: parsed.codemodeLinks,
      // Brain already reports targets this session does not have.
      diagnostics: [
        ...parsed.diagnostics,
        ...own.diagnostics.filter((message) => !message.startsWith('Unresolved skill target')),
      ],
    };
    this.parsedRelations.set(resource, result);
    return result;
  }

  inspectPrompt(): ReturnType<NonNullable<PoHeadlessHostService['inspectPrompt']>> {
    if (!this.ready || this.disposed) return undefined;
    return this.options.inspectPrompt?.();
  }

  async refreshToolDescriptions(): Promise<void> {
    if (this.disposed) return;
    await this.options.refreshToolDescriptions?.();
  }

  readPromptText(input: Parameters<NonNullable<PoHeadlessHostService['readPromptText']>>[0]): string | undefined {
    if (!this.ready || this.disposed) return undefined;
    return this.options.readPromptText?.(input);
  }

  previewPrompt(input: Parameters<NonNullable<PoHeadlessHostService['previewPrompt']>>[0]) {
    if (!this.ready || this.disposed) return undefined;
    return this.options.previewPrompt?.(input);
  }

  inspectLifecycle(): PoHeadlessLifecycleSnapshot {
    const revision = this.appliedRevision;
    if (!this.ready || this.disposed) return { revision, ready: false, hooks: [], activities: [] };
    const orderByEvent = new Map<PoHeadlessEventName, number>();
    return {
      revision,
      ready: true,
      hooks: this.hooks.map((hook) => {
        const { event, name, description, when } = hook.value;
        const HOOK_DESCRIPTION_SAFETY_CHARS = 240;
        const boundedDescription =
          typeof description === 'string' ? description.slice(0, HOOK_DESCRIPTION_SAFETY_CHARS) : '';
        const ordering = this.hookPlan.get(hook);
        const order = orderByEvent.get(event) ?? 0;
        orderByEvent.set(event, order + 1);
        return {
          source: hook.source,
          event,
          order,
          ...(ordering && {
            ordering: { ...structuredClone(ordering), disabled: this.disabledBestEffortHooks.has(hook) },
          }),
          name: typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) && name.length <= 64 ? name : null,
          description:
            boundedDescription.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(boundedDescription) ? boundedDescription : null,
          ...(when === undefined ? {} : { when: structuredClone(when) }),
          stats: {
            ...(this.hookStats.get(hook) ?? {
              calls: 0,
              errors: 0,
              totalDurationMs: 0,
              maxDurationMs: 0,
              lastDurationMs: null,
            }),
          },
        };
      }),
      activities: this.kernel.activeValues<Owned<PoHeadlessActivity>>('activities').map((entry) => ({
        source: entry.source,
        name: entry.value.name,
        active: this.activities.has(entry),
      })),
    };
  }
  /**
   * Every tool name this composition's eligible owners declare, including the
   * ones a condition or a restriction currently gates out.
   *
   * `appliedTools` answers what runs now. A merge that places another surface's
   * tools beside these needs what is spoken for, so a name a package deliberately
   * withheld is not handed to an unreconciled surface instead. Owner
   * eligibility stays the outer gate: a package the selection excluded declares
   * nothing here.
   */
  get declaredToolNames(): ReadonlySet<string> {
    return new Set(this.kernel.activeValues<Owned<PoHeadlessTool>>('tools').map((entry) => entry.value.name));
  }
  contextCounter(owner: string | undefined, counter: CountTokens): CountTokens {
    const workspace = this.options.contextWorkspace;
    if (!workspace || !owner) return counter;
    const build = this.options.candidates.find((candidate) => candidate.packageName === owner);
    return build ? contextTokenTemplates(workspace, build, counter).count : counter;
  }

  getContextInventory(
    selection: PoHeadlessSelection = this.applied,
    countTokens?: CountTokens,
  ): HeadlessContextInventory {
    const currentSources = new Set<string>();
    const attribution: Record<string, PackageAttribution> = {};
    for (const candidate of this.options.candidates) {
      const owner =
        candidate.owners.find((entry) => isOwnerSelected(entry, selection)) ??
        candidate.owners.find((entry) => entry.preset === selection.preset);
      if (owner && candidate.scopes.includes('session')) currentSources.add(candidate.packageName);
      if (owner && attribution[candidate.packageName] === undefined) {
        attribution[candidate.packageName] = { kind: 'preset', name: selection.preset, layer: owner.layer };
      }
    }
    const conditionAttribution = (when?: PoHeadlessCondition): ContextConditionalAttribution | undefined => {
      if (when?.attribution) return when.attribution;
      if (when?.domains?.length === 1) return { kind: 'domain', name: when.domains[0]! };
      if (when?.domains && when.domains.length > 1) return { kind: 'shared', name: 'po:shared', label: 'shared' };
      return when?.domain === undefined ? undefined : { kind: 'domain', name: when.domain };
    };
    const mcpOwners = new Map<string, string>();
    const mcp = this.scope.resolve(PO_MCP_STATUS_CONTRACT);
    const servers = mcp?.getSnapshot().servers ?? [];
    for (const server of servers) for (const name of server.tools) mcpOwners.set(name, server.name);
    const mcpPackages = new Map<string, string>();
    const admitted = this.options.admittedTools?.();
    const toolsBySource = new Map<string, ContextToolInventory[]>();
    for (const contribution of this.kernel.contributions<Owned<PoHeadlessTool>>('tools')) {
      if (!currentSources.has(contribution.source)) continue;
      const tool = contribution.value.value;
      if (!isPoHeadlessToolModelVisible(tool)) continue;
      const contextAttribution = conditionAttribution(tool.when);
      const selected = this.tools.get(tool.name) === contribution.value;
      const declaration = selected ? admitted?.packages.get(tool.name) : undefined;
      const { providerDescription, parameters, promptSnippet, promptGuidelines } = declaration ?? tool;
      const entry: ContextToolInventory = {
        name: tool.name,
        description: declaration?.description ?? describeSkillTool(tool, this.resolvedResources),
        ...(providerDescription === undefined ? {} : { providerDescription }),
        parameters,
        ...(promptSnippet === undefined ? {} : { promptSnippet }),
        ...(promptGuidelines === undefined ? {} : { promptGuidelines }),
        active: selected && (admitted === undefined || declaration !== undefined),
        ...(contextAttribution === undefined ? {} : { contextAttribution }),
      };
      const server = mcpOwners.get(tool.name);
      const source = server === undefined ? contribution.source : `mcp:${server}`;
      if (server !== undefined) mcpPackages.set(server, contribution.source);
      const tools = toolsBySource.get(source);
      if (tools) tools.push(entry);
      else toolsBySource.set(source, [entry]);
    }

    const sources: ContextToolSource[] = [...toolsBySource].map(([source, tools]) => ({
      key: source,
      label: mcpPackages.has(source.slice(4)) ? `${source.slice(4)} · mcp` : `${source} · extension`,
      kind: mcpPackages.has(source.slice(4)) ? 'mcp' : 'extension',
      packageName: mcpPackages.get(source.slice(4)) ?? source,
      tools,
    }));
    if (admitted?.pi.length) sources.push({ key: 'pi', label: 'pi · core', kind: 'core', tools: admitted.pi });
    // A loader carries the catalog (its tool description, or skills.search). Charge standalone
    // listings only when the prompt emits them (every skill without a loader, pinned
    // ones with it), and only for paths the agent can open.
    const hasLoader = this.hasSkillLoader();
    const listedSkills = systemPromptSkills(this.resolvedResources, hasLoader);
    const skills = this.resolvedResources.flatMap((resource) => {
      if (resource.kind !== 'skill') return [];
      const skill = headlessHarnessSkill(resource);
      const contextAttribution = conditionAttribution(this.resourceDeclarations.get(resource)?.when);
      return [
        {
          name: skill.name,
          description: skill.description,
          group: 'extensions' as const,
          owner: resource.source,
          modelInvocable: true,
          body: skill.content,
          ...(countTokens === undefined
            ? {}
            : {
                promptTokens: listedSkills.includes(resource)
                  ? // Its own line only: the shared <available_skills> wrapper belongs to no one skill.
                    this.contextCounter(resource.source, countTokens)(formatSkillForSystemPrompt(skill, !hasLoader))
                  : 0,
              }),
          ...(contextAttribution === undefined ? {} : { contextAttribution }),
        },
      ];
    });
    for (const [server, source] of mcpPackages) if (attribution[source]) attribution[server] = attribution[source];
    const providers = Array.from(this.tools, ([name, { source, generation }]) => ({ name, source, generation }));
    return { sources, skills, attribution, servers, mcpGeneration: mcp?.generation, providers };
  }

  setAvailableSources(sources: readonly string[]): void {
    this.availableSources = new Set(sources);
  }

  protected packageFailure?: Error;

  /** Failed inventory reads must not leave removed package tools callable until repair. */
  blockPackageDispatch(error: Error): void {
    this.packageFailure = error;
    this.ready = false;
    this.applyingRevision = 0;
    this.failure = error;
    this.requestedRevision++;
    this.failedRevision = this.requestedRevision;
    this.syncDispatchReadiness();
  }

  /** Takes a reloaded package list; the next selection gates on it. */
  replaceCandidates(candidates: HeadlessHostOptions['candidates']): void {
    this.packageFailure = undefined;
    this.options = { ...this.options, candidates };
  }
  /** Matches the committed selection and active packages, never a selection mid-apply. */
  matches(when?: PoHeadlessCondition): boolean {
    return matchesCondition(when, this.applied, this.activeSources);
  }
  /** Matches the selection being applied, for sinks that run during `apply()`. */
  protected matchesApplying(when?: PoHeadlessCondition): boolean {
    return matchesCondition(when, this.applying, this.applyingSources);
  }
  protected selected<T extends { when?: PoHeadlessCondition }>(entries: readonly Owned<T>[]): readonly Owned<T>[] {
    return newestGenerations(entries).filter(({ value }) => this.matchesApplying(value.when));
  }

  assertActive(source?: string): void {
    this.assertReady();
    if (source !== undefined && !this.activeSources.has(source))
      throw new Error(`Contribution owner '${source}' is inactive`);
  }

  abstract allowsTool(name: string, surface?: 'local' | 'mcp', effect?: PoHeadlessTool['effect']): boolean;
  abstract hasSkillLoader(): boolean;
  protected abstract toolRestrictionReason(name: string): 'restricted' | 'superseded';
  protected abstract assertReady(): void;
}
