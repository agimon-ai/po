import { Effect } from 'effect';

import type { PoBoundaryFailure } from '../../../dataTypes/effectBoundaryErrors';
import { PO_CODEMODE_CATALOG_CONTRACT } from '../../../exports/codemode';
import type { PoHeadlessContent } from '../../../exports/headless';
import { dropInvalidImages, isPoHeadlessToolModelVisible } from '../../../exports/headless';
import type { PoCodemodeAccess, PoCodemodeEffect, PoCodemodeNamespaceAccess } from '../../../schemas/codemode';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import { PO_ISOLATE_CONTRACT, PO_REMOTE_ISOLATE_CONTRACT } from '../../../schemas/hostServiceContracts';
import { isApprovalUnavailable } from '../../../services/approvalGate';
import { observe } from '../../../services/serverTelemetry';
import { bindContinuationRegistration } from '../../../services/toolContinuation';
import type { AgentHarnessTool } from '../../../types/server/directHarnessRuntime';
import {
  offersMember,
  type BorrowedHarnessTool,
  type ChildCodeBinding,
  type PoChildParentTools,
} from '../../child/adapters/headlessChildTools';
import { describeSkillTool } from './headlessHost';
import { sameStrings, toolEffect } from './headlessHostSupport';
import { type HeadlessTool, type AppliedSessionTool, toolAdapter } from './headlessSessionHostSupport';
import type { HeadlessSessionState } from './headlessSessionState';

/** Remote child sessions own their runtime, but never acquire the main caller's authority. */
export function childExecutionBinding(shared: HeadlessSessionState) {
  const { options } = shared;
  if (!options.childCodeMode) return {};
  const { members, effects, allowsMember } = options.childCodeMode;
  const offered = new Set(members ?? []);
  return {
    caller: 'child' as const,
    callerToolNames: options.childCodeMode.operations,
    restrictedTools: options.childCodeMode.operations,
    childCwd: options.cwd,
    childEnvironment: options.environment,
    childAllows: (name: string) => shared.headlessHost?.allowsToolCapability(name) === true,
    verifyChildOperation: options.childCodeMode.allows,
    // Without granted effects the code-mode surface admits only read members.
    ...(effects === undefined
      ? {}
      : {
          childAllowsEffect: (effect: PoCodemodeEffect) =>
            effects.includes(effect) && shared.headlessHost?.allowsEffect?.(effect) !== false,
        }),
    childAllowsMember: (fullName: string) => offersMember(offered, fullName),
    ...(allowsMember ? { verifyChildMember: allowsMember } : {}),
  };
}

/** Resolve fresh grants per child, never a session-wide mutable caller. */
export function childParentTools(shared: HeadlessSessionState): PoChildParentTools | undefined {
  if (shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready) return undefined;
  const root = shared.mcpServiceRoot;
  const catalog = root?.resolve(PO_CODEMODE_CATALOG_CONTRACT);
  if (!catalog && shared.headlessHost.ownsCodeTool('exec'))
    throw new Error('Child code mode requires the session code-mode catalog.');
  const runner = root?.resolve(PO_REMOTE_ISOLATE_CONTRACT) ?? root?.resolve(PO_ISOLATE_CONTRACT);
  return {
    childRun: shared.childRun,
    ...(catalog
      ? {
          codeMode: {
            // Native replacements stay owned by po-codemode; declarative namespaces opt in through `access`.
            operations: catalog
              .list()
              .flatMap((entry) =>
                entry.portable && (entry.source ?? catalog.sourceOf?.(entry)) === '@agimon-ai/po-codemode'
                  ? (entry.childTools ?? [])
                  : [],
              ),
            members: catalog
              .list()
              .filter((entry) => entry.portable === true && !entry.childTools?.length && childSafe(entry.access))
              .map((entry) => entry.name),
            bounded: runner !== undefined && !runner.liveObjects,
          },
        }
      : {}),
    tools: catalog
      ? shared.appliedChildTools.filter(
          (tool) => !['discover', 'exec'].includes(tool.name) || shared.headlessHost!.ownsCodeTool(tool.name),
        )
      : shared.appliedChildTools,
    bindChild: shared.bindChildTools,
    allows: (name) => shared.headlessHost!.allowsToolCapability(name),
    allowsEffect: (effect) => shared.headlessHost?.allowsEffect?.(effect) !== false,
    ...(catalog
      ? {
          // Live: the namespace must still be listed (active), child-safe, and the member's effect allowed now.
          childAllowsMember: (fullName: string) => {
            if (shared.disposed || !shared.headlessHost?.status.ready) return false;
            const dot = fullName.indexOf('.');
            const entry = catalog.list().find((candidate) => candidate.name === fullName.slice(0, dot));
            if (dot < 1 || entry?.portable !== true || entry.childTools?.length || !childSafe(entry.access))
              return false;
            const access = memberAccess(entry.access!, fullName.slice(dot + 1));
            return (
              access.caller === 'any' &&
              access.effect !== undefined &&
              shared.headlessHost.allowsEffect?.(access.effect) !== false
            );
          },
        }
      : {}),
  };
}

/** Namespace defaults overlaid by the longest declared dotted member prefix, as po-codemode resolves them. */
function memberAccess(access: PoCodemodeNamespaceAccess, memberPath: string): PoCodemodeAccess {
  const { members, resolve: _resolve, ...base } = access;
  const segments = memberPath.split('.');
  for (let length = segments.length; length > 0; length -= 1) {
    const member = members?.[segments.slice(0, length).join('.')];
    if (member) return { ...base, ...member };
  }
  return base;
}

/** A declarative namespace a bounded child may see: an explicit child scope and at least one `caller: 'any'` member. */
function childSafe(access: PoCodemodeNamespaceAccess | undefined): boolean {
  if (access?.childScope === undefined) return false;
  return access.caller === 'any' || Object.values(access.members ?? {}).some((member) => member.caller === 'any');
}

/** Check the model-facing package surface, not installed packages or same-named Pi tools. */
export function assertWorkflowCodeMode(shared: HeadlessSessionState): void {
  if (!shared.options.requireCodeMode) return;
  const missing = ['discover', 'exec'].filter(
    (name) =>
      !shared.toolSurfaceReady || !shared.admittedTools.packages.has(name) || !shared.headlessHost?.ownsCodeTool(name),
  );
  if (!shared.mcpServiceRoot?.resolve(PO_CODEMODE_CATALOG_CONTRACT)) missing.push('code-mode catalog');
  if (!shared.mcpServiceRoot?.resolve(PO_ISOLATE_CONTRACT)) missing.push('script runner');
  if (shared.options.childCodeMode) {
    const runner =
      shared.mcpServiceRoot?.resolve(PO_REMOTE_ISOLATE_CONTRACT) ?? shared.mcpServiceRoot?.resolve(PO_ISOLATE_CONTRACT);
    if (!runner || runner.liveObjects) missing.push('bounded script runner');
  }
  if (missing.length)
    throw new Error(
      `${shared.options.childCodeMode ? 'Child' : 'Workflow'} requires code mode (discover and exec). Check the session preset and tool policy: unavailable ${missing.join(', ')}.`,
    );
}

export function modelVisible(tool: HeadlessTool, presence: Parameters<typeof isApprovalUnavailable>[1]) {
  return (
    (presence.caller !== 'child' || !tool.mainAgentOnly) &&
    isPoHeadlessToolModelVisible(tool) &&
    !isApprovalUnavailable(tool.approval, presence)
  );
}

export function toolGuidance(
  shared: HeadlessSessionState,
  piNames: ReadonlySet<string>,
  modelTools: readonly HeadlessTool[],
) {
  return [
    ...(shared.piHost?.toolGuidance ?? []).filter((entry) => piNames.has(entry.name)),
    ...modelTools.map((tool) => ({
      name: tool.name,
      ...(tool.promptSnippet === undefined ? {} : { promptSnippet: tool.promptSnippet }),
      ...(tool.promptGuidelines === undefined ? {} : { promptGuidelines: tool.promptGuidelines }),
      ...(tool.promptGuidelineContributions === undefined
        ? {}
        : { promptGuidelineContributions: tool.promptGuidelineContributions }),
    })),
  ];
}

/** The merged package and Pi tool surface, and background work publication. */
export function createToolSurfaceClosures(shared: HeadlessSessionState) {
  const { options, runtime, reportedToolErrors, reportFailure, backgroundWorkListeners } = shared;
  const describeTools = (tools: readonly HeadlessTool[]): HeadlessSessionState['appliedDescriptions'] =>
    new Map(
      tools.map((tool) => {
        const { promptSnippet, promptGuidelines, promptGuidelineContributions } = tool;
        return [
          tool.name,
          {
            description: describeSkillTool(tool, shared.headlessHost?.appliedResources ?? []),
            ...(promptSnippet === undefined ? {} : { promptSnippet }),
            ...(promptGuidelines === undefined ? {} : { promptGuidelines: [...promptGuidelines] }),
            ...(promptGuidelineContributions === undefined
              ? {}
              : { promptGuidelineContributions: promptGuidelineContributions.map((entry) => ({ ...entry })) }),
          },
        ];
      }),
    );

  const applyToolSurface = async (
    tools: readonly HeadlessTool[],
    descriptions = describeTools(tools),
  ): Promise<void> => {
    shared.toolSurfaceReady = false;
    // The model, child adapters and stored guidance share one snapshot of live text.
    const described = (tool: HeadlessTool): HeadlessTool => ({ ...tool, ...descriptions.get(tool.name)! });
    // Foreground sessions may request durable approval even when their host-set presence is unattended.
    const child = options.childCodeMode;
    const presence = {
      caller: child ? ('child' as const) : ('main' as const),
      ...(options.interaction === undefined ? {} : { interaction: options.interaction }),
    };
    const modelTools = tools.filter((tool) => modelVisible(tool, presence)).map(described);
    const packageTools = modelTools.map((tool) =>
      bindContinuationRegistration(
        toolAdapter(tool, () => ({ ...shared.headlessHost!.context, caller: presence.caller }), reportedToolErrors),
        tool,
      ),
    );
    // Package tools win a name collision, including when the collision is with a
    // name the package surface declared and then gated out. The reconciled set
    // owns the name either way, so a Pi extension tool never fills a slot a
    // mode-aware package deliberately left empty.
    const packageNames = shared.headlessHost?.declaredToolNames ?? new Set(packageTools.map((tool) => tool.name));
    const piTools = (shared.piHost?.tools ?? [])
      .filter((tool) => !packageNames.has(tool.name) && shared.headlessHost?.allowsTool(tool.name) !== false)
      .map((tool): AgentHarnessTool<object | undefined> => ({
        ...tool,
        async execute(...args) {
          shared.headlessHost!.assertActive();
          if (!shared.toolSurfaceReady || !shared.headlessHost!.allowsTool(tool.name))
            throw new Error(`Tool '${tool.name}' is no longer active`);
          const result = await tool.execute(...args);
          return Array.isArray(result.content)
            ? { ...result, content: dropInvalidImages(result.content as PoHeadlessContent[]) as never }
            : result;
        },
      }));
    const piNames = new Set(piTools.map((tool) => tool.name));
    const nextToolGuidance = toolGuidance(shared, piNames, modelTools);
    await runtime.replaceTools([...piTools, ...packageTools]);
    if (shared.disposed) return;
    // A subagent borrows the parent's tool, but the call is its own: the adapter says so, and carries its active tools.
    const canBorrow = (tool: HeadlessTool) =>
      !tool.mainAgentOnly && !isApprovalUnavailable(tool.approval, { caller: 'child' });
    const borrowableModelTools = modelTools.filter(canBorrow);
    const writer = shared.headlessHost?.explicitChildWriter;
    if (writer && isPoHeadlessToolModelVisible(writer) && canBorrow(writer)) borrowableModelTools.push(writer);
    const adaptChild = (callerToolNames?: readonly string[], binding?: ChildCodeBinding) => {
      const names = callerToolNames === undefined ? undefined : Object.freeze([...callerToolNames]);
      return borrowableModelTools.map((tool): BorrowedHarnessTool & { explicitChildOnly?: true } => {
        // A lane outlives package re-registration. Resolve only the bounded carriers live;
        // keep the lane's original caller, operations and effect ceiling below.
        const carrier: HeadlessTool =
          binding && (tool.name === 'discover' || tool.name === 'exec')
            ? {
                ...tool,
                async execute(...args) {
                  const host = shared.headlessHost;
                  const signal = args[2];
                  signal?.throwIfAborted();
                  // Reconciliation temporarily closes admission. Wait only before dispatch,
                  // then resolve both carriers again. Never replay an invocation.
                  if (host && !shared.disposed && (!host.status.ready || !shared.toolSurfaceReady)) {
                    const timeout = AbortSignal.timeout(10_000);
                    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
                    if (!host.status.ready) await host.awaitDispatchReady({ signal: stop });
                    if (!shared.toolSurfaceReady) {
                      await runPoBoundaryPromise(
                        Effect.raceFirst(
                          Effect.tryPromise({ try: () => shared.toolLine, catch: poBoundaryFailure }),
                          Effect.callback<never, PoBoundaryFailure>((resume) => {
                            const fail = () => resume(Effect.fail(poBoundaryFailure(stop.reason)));
                            if (stop.aborted) return fail();
                            stop.addEventListener('abort', fail, { once: true });
                            return Effect.sync(() => stop.removeEventListener('abort', fail));
                          }),
                        ),
                      );
                    }
                    stop.throwIfAborted();
                    if (host !== shared.headlessHost) throw new Error('Child session host changed. Nothing ran.');
                  }
                  const current = shared.admittedTools.packages.get(tool.name);
                  if (
                    shared.disposed ||
                    !shared.toolSurfaceReady ||
                    !host?.status.ready ||
                    !current ||
                    !['discover', 'exec'].every((name) => {
                      const member = shared.admittedTools.packages.get(name);
                      return member && canBorrow(member) && host.ownsCodeTool(name) && host.allowsToolCapability(name);
                    })
                  )
                    throw new Error(`Child code mode requires active discover and exec. Nothing ran.`);
                  return current.execute(...args);
                },
              }
            : tool;
        const adapted = toolAdapter(
          carrier,
          () => ({
            ...shared.headlessHost!.context,
            caller: 'child',
            ...binding,
            ...(names === undefined ? {} : { callerToolNames: names }),
          }),
          reportedToolErrors,
        );
        const effect = toolEffect(tool);
        const resolved = effect === undefined ? adapted : { ...adapted, effect };
        return tool === writer ? { ...resolved, explicitChildOnly: true } : resolved;
      });
    };
    shared.bindChildTools = adaptChild;
    shared.appliedChildTools = adaptChild();
    const next = new Map<string, AppliedSessionTool>();
    for (const tool of piTools) {
      next.set(tool.name, {
        descriptor: {
          name: tool.name,
          label: tool.label ?? tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
        execute: (toolCallId, parameters, signal, onUpdate) =>
          shared.piHost!.executeTool(tool.name, toolCallId, parameters, signal, onUpdate),
      });
    }
    for (const tool of tools) {
      next.set(tool.name, {
        descriptor: {
          name: tool.name,
          label: tool.label ?? tool.name,
          description: descriptions.get(tool.name)!.description,
          parameters: tool.parameters,
          ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
          ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
          ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
        },
        execute: (toolCallId, parameters, signal, onUpdate, execution) =>
          tool.execute(toolCallId, parameters, signal, onUpdate, execution ?? shared.headlessHost!.context),
      });
    }
    shared.admittedTools = {
      packages: new Map(modelTools.map((tool) => [tool.name, tool])),
      pi: piTools.map(({ name, description, parameters }) => ({
        ...nextToolGuidance.find((entry) => entry.name === name),
        name,
        description,
        parameters,
        active: true,
      })),
    };
    shared.toolGuidance = nextToolGuidance;
    shared.appliedSessionTools = next;
    shared.appliedDescriptions = descriptions;
    shared.surfaceRevision += 1;
    shared.toolSurfaceReady = true;
  };

  /**
   * Rebuilds the merged tool surface after a Pi extension narrowed its own tools.
   *
   * Deferred because the tool surface arbiter calls `setActiveTools` synchronously from inside
   * `register`, and coalesced because several extensions register their restrictions in the same
   * tick. The package set is unchanged, so this never re-enters the kernel.
   */
  // Package reconciliation and Pi restriction changes both rebuild the surface. Each run reads
  // the latest package tools when it starts, so the surface converges on the last change
  // instead of whichever overlapping replaceTools happened to finish last.
  const applyLatestTools = (): Promise<void> => {
    // A failed run was already reported to the caller that queued it; the line moves on.
    if (shared.disposed) return Promise.resolve();
    shared.toolLine = shared.toolLine
      .catch(() => undefined)
      .then(() => (shared.disposed ? undefined : applyToolSurface(shared.appliedPackageTools)));
    return shared.toolLine;
  };

  const refreshCounts = new Map<string, number>();
  const recordRefresh = (
    trigger: 'selection' | 'package' | 'pi',
    outcome: 'deferred' | 'coalesced' | 'unchanged' | 'changed' | 'discarded_closing',
  ): void => {
    if (!options.telemetry?.recordEvent) return;
    const key = trigger + ':' + outcome;
    const count = (refreshCounts.get(key) ?? 0) + 1;
    refreshCounts.set(key, count);
    observe(
      Promise.resolve().then(() =>
        options.telemetry?.recordEvent?.('po_server.tool_surface_refresh', {
          session_id: runtime.sessionId,
          trigger,
          outcome,
          count,
        }),
      ),
    );
  };

  let toolDescriptionsDirty = false;
  let pendingPackageRefresh: Promise<void> | undefined;

  // Re-applies only when a live description drifted from the last apply, so a no-op never fails a call in flight.
  const refreshToolDescriptions = (trigger: 'selection' | 'package'): Promise<void> => {
    if (shared.disposed) return Promise.resolve(recordRefresh(trigger, 'discarded_closing'));
    if (trigger === 'package') {
      if (!shared.headlessReady) {
        recordRefresh(trigger, toolDescriptionsDirty ? 'coalesced' : 'deferred');
        toolDescriptionsDirty = true;
        return Promise.resolve();
      }
      if (pendingPackageRefresh) {
        recordRefresh(trigger, 'coalesced');
        return pendingPackageRefresh;
      }
    }
    shared.toolLine = shared.toolLine
      .catch(() => undefined)
      .then(async () => {
        // Release the slot before sampling so changes during replacement queue one follow-up.
        if (trigger === 'package') pendingPackageRefresh = undefined;
        if (shared.disposed || !shared.headlessReady) return recordRefresh(trigger, 'discarded_closing');
        toolDescriptionsDirty = false;
        let fresh: ReturnType<typeof describeTools>;
        if (trigger === 'selection') {
          shared.readingSelectionDescriptions = true;
          try {
            fresh = describeTools(shared.appliedPackageTools);
          } finally {
            shared.readingSelectionDescriptions = false;
          }
        } else {
          fresh = describeTools(shared.appliedPackageTools);
        }
        const changed =
          fresh.size !== shared.appliedDescriptions.size ||
          [...fresh].some(([name, next]) => {
            const previous = shared.appliedDescriptions.get(name);
            return (
              !previous ||
              previous.description !== next.description ||
              previous.promptSnippet !== next.promptSnippet ||
              !sameStrings(previous.promptGuidelines ?? [], next.promptGuidelines ?? []) ||
              JSON.stringify(previous.promptGuidelineContributions) !==
                JSON.stringify(next.promptGuidelineContributions)
            );
          });
        if (changed) await applyToolSurface(shared.appliedPackageTools, fresh);
        recordRefresh(trigger, changed ? 'changed' : 'unchanged');
        if (
          trigger === 'package' &&
          changed &&
          !shared.disposed &&
          shared.headlessReady &&
          shared.headlessHost?.status.ready
        )
          await shared.publishComposition();
      });
    if (trigger === 'package') pendingPackageRefresh = shared.toolLine;
    return shared.toolLine;
  };

  const scheduleToolReapply = (): void => {
    if (shared.disposed) return recordRefresh('pi', 'discarded_closing');
    if (shared.toolReapplyQueued) return recordRefresh('pi', 'coalesced');
    recordRefresh('pi', 'deferred');
    shared.toolReapplyQueued = true;
    queueMicrotask(() => {
      shared.toolReapplyQueued = false;
      if (shared.disposed) return recordRefresh('pi', 'discarded_closing');
      void applyLatestTools()
        .then(() =>
          shared.headlessReady && shared.headlessHost?.status.ready ? shared.publishComposition() : undefined,
        )
        .catch((error: unknown) => reportFailure('Pi extension tool refresh failed', error));
    });
  };

  const publishBackgroundWork = (active: boolean | null, jobs?: HeadlessSessionState['backgroundJobs']): void => {
    if (shared.disposed) return;
    const previous = shared.backgroundJobs;
    if (
      active === shared.backgroundWorkActive &&
      jobs?.length === previous?.length &&
      !jobs?.some(({ name, since }, i) => previous?.[i]?.name !== name || previous?.[i]?.since !== since)
    )
      return;
    shared.backgroundJobs = jobs;
    shared.backgroundWorkActive = active;
    for (const listener of backgroundWorkListeners) listener(active);
  };

  return {
    describeTools,
    applyToolSurface,
    applyLatestTools,
    recordRefresh,
    refreshToolDescriptions,
    scheduleToolReapply,
    publishBackgroundWork,
  };
}

export type ToolSurfaceClosures = ReturnType<typeof createToolSurfaceClosures>;
