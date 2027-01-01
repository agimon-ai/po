import { Deferred, Effect, Exit } from 'effect';

import { PO_CODEMODE_CATALOG_CONTRACT } from '../../../exports/codemode';
import {
  PO_LOAD_SKILL_TOOL,
  PO_SEARCH_SKILLS_TOOL,
  isPoHeadlessToolModelVisible,
  type PoHeadlessResource,
  type PoHeadlessSelection,
  type PoHeadlessTool,
  type PoHeadlessToolRestriction,
  type SessionSwitchValues,
} from '../../../exports/headless';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import { PO_ISOLATE_CONTRACT } from '../../../schemas/hostServiceContracts';
import type { ResolvedHeadlessResource } from '../types/headlessHost';
import { HeadlessHostOperations } from './headlessHostOperations';
import { RESOURCE_READ_ATTEMPTS } from './headlessHostSupport';
import {
  activeSkills,
  FLAT_SKILL_LIMIT,
  matchesCondition,
  newestGenerations,
  type Owned,
  restrictionAdmits,
  switchSelection,
  toolEffect,
} from './headlessHostSupport';

/** Shared selection gates for actual and proposed model-facing surfaces. */
export abstract class HeadlessHostPreview extends HeadlessHostOperations {
  private readonly pendingResources = new Map<Deferred.Deferred<void>, string>();
  deferPromptResources(): () => void {
    if (!this.caller) throw new Error('Pending resources must have descriptor-owned package identity');
    const done = Deferred.makeUnsafe<void>();
    this.pendingResources.set(done, this.caller.owner.packageName);
    const release = () => {
      if (this.pendingResources.delete(done)) Deferred.doneUnsafe(done, Exit.void);
    };
    this.caller.own(release);
    return release;
  }

  private pendingPublication(signal?: AbortSignal): Promise<void> | undefined {
    for (const [done, source] of this.pendingResources) {
      if (!this.isSourceActive(source)) continue;
      const lifetime = this.resourceLifetime.signal;
      return runPoBoundaryPromise(
        Deferred.await(done).pipe(
          Effect.timeout('60 seconds'),
          Effect.mapError(() => poBoundaryFailure(new Error('Timed out waiting for prompt resources from ' + source))),
        ),
        { signal: signal ? AbortSignal.any([signal, lifetime]) : lifetime },
      );
    }
    return undefined;
  }
  async readResources(
    signal?: AbortSignal,
    onAttempt?: (revision: number) => void,
    onDispatch?: (callback: () => void) => void,
  ): Promise<readonly ResolvedHeadlessResource[]> {
    let result: readonly ResolvedHeadlessResource[] | undefined;
    let revision = 0;
    for (let attempt = 0; ; attempt++) {
      // Drain inline: awaiting settled() would leave a continuation gap before the readiness check.
      for (;;) {
        const pending = this.tail;
        await pending;
        if (pending !== this.tail) continue;
        // Publication queues selection work. Drain it before pinning a prompt revision.
        const publication = this.pendingPublication(signal);
        if (!publication) break;
        await publication;
      }
      this.assertApplied();
      signal?.throwIfAborted();
      if (result !== undefined && revision === this.appliedRevision) return result;
      if (attempt === RESOURCE_READ_ATTEMPTS) throw new Error('Selection changed while reading resources');
      revision = this.appliedRevision;
      onAttempt?.(revision);
      result = await this.resolveResources(this.applied, 'prompt', signal, onDispatch);
    }
  }

  /** `load_skill`, or a code-mode namespace that declares itself a skill loader, reads any listed skill by name. */
  hasSkillLoader(tools: Iterable<Owned<PoHeadlessTool>> = this.tools.values()): boolean {
    for (const { value } of tools)
      if (value.name === PO_LOAD_SKILL_TOOL && isPoHeadlessToolModelVisible(value)) return true;
    // Bound in exec under the same rule the run uses: live objects, or a portable namespace.
    const liveObjects = this.scope.resolve(PO_ISOLATE_CONTRACT)?.liveObjects === true;
    return (
      this.scope
        .resolve(PO_CODEMODE_CATALOG_CONTRACT)
        ?.list()
        .some(({ skillLoader, portable }) => skillLoader === true && (liveObjects || portable === true)) === true
    );
  }

  /** Shared by package reconciliation and the final Pi/package merge. */
  allowsTool(name: string, surface: 'local' | 'mcp' = 'local', effect?: PoHeadlessTool['effect']): boolean {
    return this.admitsTool(this.applying, this.restrictions, () => this.listSkills().length, name, surface, effect);
  }

  protected admitsTool(
    selection: PoHeadlessSelection,
    restrictions: readonly PoHeadlessToolRestriction[],
    skillCount: () => number,
    name: string,
    surface: 'local' | 'mcp',
    effect?: PoHeadlessTool['effect'],
  ): boolean {
    const allowed = this.options.allowedTools?.(selection);
    return (
      (surface === 'mcp' || name !== PO_SEARCH_SKILLS_TOOL || skillCount() > FLAT_SKILL_LIMIT) &&
      (allowed === undefined || allowed.includes(name)) &&
      restrictions.every((restriction) => restrictionAdmits(restriction, name, surface, effect))
    );
  }

  /** Emits `'superseded'` only when active `reason: 'superseded'` exclusions are the sole blocker. */
  protected toolRestrictionReason(name: string): 'restricted' | 'superseded' {
    const allowed = this.options.allowedTools?.(this.applying);
    const operation = this.options.childOperations?.includes(name) === true;
    if (
      (name === PO_SEARCH_SKILLS_TOOL && this.listSkills().length <= FLAT_SKILL_LIMIT) ||
      (allowed !== undefined && !allowed.includes(name) && !operation)
    )
      return 'restricted';
    let superseded = operation;
    for (const restriction of this.restrictions) {
      if (restriction.allowedTools !== undefined && !restriction.allowedTools.includes(name)) return 'restricted';
      if (!restriction.excludedTools?.includes(name)) continue;
      if (restriction.reason !== 'superseded') return 'restricted';
      superseded = true;
    }
    return superseded ? 'superseded' : 'restricted';
  }

  /** Read only mounted declarations. Never enter selection validation, layer sinks, hooks or listeners. */
  async previewSelection(final: SessionSwitchValues, signal: AbortSignal) {
    this.assertReady();
    const revision = this.appliedRevision;
    signal.throwIfAborted();
    const requested = structuredClone(switchSelection(this.applied, final));
    const selection = this.withExtensions((await this.options.resolveSelection?.(requested)) ?? requested);
    signal.throwIfAborted();
    const sources = new Set(
      this.options.candidates.filter((entry) => this.eligible(entry, selection)).map((entry) => entry.packageName),
    );
    if ([...sources].some((source) => !this.availableSources.has(source))) return undefined;
    const selected = <T extends PoHeadlessResource | PoHeadlessTool | PoHeadlessToolRestriction>(slot: string) =>
      newestGenerations(this.kernel.activeValues<Owned<T>>(slot, sources)).filter(({ value }) =>
        matchesCondition(value.when, selection, sources),
      );
    const resources: ResolvedHeadlessResource[] = [];
    for (const { source, value } of selected<PoHeadlessResource>('resources')) {
      const { kind, name, description, path, pinned } = value;
      if (kind === 'skill') resources.push({ source, kind, name, description, path, pinned, text: '' });
      else if (kind === 'context' && !value.requestTail && value.preview) {
        const { repoRoot, configRoot, configHomeDirectory, configEnvironment, environment } =
          this.options.context(selection);
        const text = await value.preview({
          selection: structuredClone(selection),
          signal,
          repoRoot,
          configRoot,
          configHomeDirectory,
          configEnvironment,
          environment,
        });
        signal.throwIfAborted();
        resources.push({ source, kind, name, text });
      }
    }
    if (!this.ready || this.appliedRevision !== revision) return undefined;
    const restrictions = selected<PoHeadlessToolRestriction>('restrictions').map((entry) => entry.value);
    const allows = (name: string, effect?: PoHeadlessTool['effect']) =>
      this.admitsTool(selection, restrictions, () => activeSkills(resources).length, name, 'local', effect);
    const tools = new Map<string, Owned<PoHeadlessTool>>();
    for (const entry of selected<PoHeadlessTool>('tools')) {
      const { name } = entry.value;
      if (!tools.has(name) && allows(name, toolEffect(entry.value))) tools.set(name, entry);
    }
    const declared = new Set(
      this.kernel.activeValues<Owned<PoHeadlessTool>>('tools', sources).map((entry) => entry.value.name),
    );
    // Omit opaque contributions on both sides. A missing preview is not evidence of removal.
    const current = this.resolvedResources.filter(
      (resource) =>
        resource.kind === 'skill' ||
        (resource.kind === 'context' &&
          !resource.requestTail &&
          this.resourceDeclarations.get(resource)?.preview !== undefined),
    );
    return [
      {
        resources: current,
        tools: this.tools,
        loader: this.hasSkillLoader(),
        pi: (name: string) => !this.declaredToolNames.has(name) && this.allowsTool(name),
      },
      {
        resources,
        tools,
        loader: this.hasSkillLoader(tools.values()),
        pi: (name: string) => !declared.has(name) && allows(name),
      },
    ] as const;
  }
}
