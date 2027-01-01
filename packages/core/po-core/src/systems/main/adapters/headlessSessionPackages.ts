import {
  awaitsCompletion,
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
} from '../../../exports/backgroundWork';
import {
  PO_CHILD_SESSION_CONTRACT,
  PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT,
  PO_EPHEMERAL_FORK_CONTRACT,
} from '../../../exports/childSession';
import type { PoHeadlessExecutionContext, PoHeadlessSelection } from '../../../exports/headless';
import { PO_LOAD_SKILL_TOOL, PO_SEARCH_SKILLS_TOOL } from '../../../exports/headless';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '../../../schemas/contextContributions';
import { PoHeadlessHost } from '../../../schemas/headless';
import { PO_HELP_WHEN } from '../../../schemas/help';
import { PO_PERSON_LOCALE_CONTRACT } from '../../../schemas/lang';
import { PO_PERSON_COLOR_SCHEME_CONTRACT } from '../../../schemas/personColorScheme';
import { PO_PERSON_TIME_ZONE_CONTRACT } from '../../../schemas/personTimeZone';
import { isOwnerSelected } from '../../../schemas/serverBundle';
import { PO_CODEX_BACKEND_CONTRACT, type CodexBackendService } from '../../../schemas/sharedModels';
import { PO_WORKFLOW_CONTEXT_CONTRACT } from '../../../schemas/workflow';
import { requireAssistant } from '../../../server/agentSessionAccess';
import type { PoServerScope } from '../../../server/serverScope';
import { createPoContextContributionsService } from '../../../services/contextContributions';
import { observe } from '../../../services/serverTelemetry';
import { HeadlessHost } from './headlessHost';
import { createSelectionTelemetry } from './headlessSelectionTelemetry';
import { createHeadlessCompositionPublisher } from './headlessSessionComposition';
import { normalizeError, mapResources } from './headlessSessionHostSupport';
import type { McpSurfaceClosures } from './headlessSessionMcp';
import { bindSessionModelTiers } from './headlessSessionModelTiers';
import type { PromptClosures } from './headlessSessionPrompt';
import type { HeadlessSessionState } from './headlessSessionState';
import { assertWorkflowCodeMode, type ToolSurfaceClosures } from './headlessSessionTools';

/** Package preparation and activation for one session. */
export function createPackageClosures(
  shared: HeadlessSessionState,
  prompt: PromptClosures,
  executionContext: (selection: PoHeadlessSelection) => PoHeadlessExecutionContext,
  codexBackend: CodexBackendService,
  mcp: McpSurfaceClosures,
  tools: ToolSurfaceClosures,
  reconcileProviders: (selection: PoHeadlessSelection, signal?: AbortSignal) => Promise<void>,
) {
  const {
    options,
    runtime,
    models,
    resolved,
    reportFailure,
    personTimeZone,
    childSessionProvider,
    childHookRegistry,
    ephemeralForkService,
    selectionCommand,
    selectionListeners,
    initialSelection,
  } = shared;
  const { inspectPrompt, readPromptText, previewPrompt, readSystemPrompt } = prompt;
  const { prepareMcpSurface } = mcp;
  const { scheduleToolReapply, applyLatestTools, refreshToolDescriptions, publishBackgroundWork } = tools;
  const validateWorkflow = (selection: PoHeadlessSelection): void => {
    if (options.workflowContext !== undefined) {
      if (selection.state?.['mode']?.includes(PO_HELP_WHEN.state['mode']))
        throw new Error('Help mode cannot be activated in a workflow step session.');
      const expected = options.workflowContext.identity;
      const expectedProfile = expected?.kind === 'profile' ? expected.profile : undefined;
      if (expected !== undefined && selection.profile !== expectedProfile)
        throw new Error('The selected profile does not match the workflow step identity.');
    }
  };
  const installInventory = async (
    candidates: HeadlessSessionState['candidates'],
    plugins: NonNullable<typeof options.mcpPlugins>,
  ) => {
    if (shared.disposed || shared.mcpServiceRoot || shared.preparation.phase !== 'preparing')
      throw new Error('Session inventory is no longer installable.');
    shared.candidates = candidates;
    options.mcpPlugins = plugins;
    await reconcileProviders(initialSelection, options.startupSignal);
  };
  const preparePackages = async (scope: PoServerScope): Promise<void> => {
    shared.mcpServiceRoot = scope;
    await options.bindSessionLifecycle?.(scope);
    if (options.workflowContext !== undefined) await scope.bind(PO_WORKFLOW_CONTEXT_CONTRACT, options.workflowContext);
    // Background work comes and goes with the package that provides it, so it is read again on every change.
    // Providers report identity, not start times. Keep the first observation across snapshot updates.
    let starts = new Map<string, number>();
    const refreshBackgroundWork = (): void => {
      if (shared.disposed) return;
      const service = scope.resolve(PO_BACKGROUND_WORK_CONTRACT);
      if (service === undefined) {
        starts.clear();
        publishBackgroundWork(null);
        return;
      }
      let next: boolean | null = null;
      const observed = new Map<string, number>();
      const jobs: { name: string; since: number }[] = [];
      try {
        const snapshot = service.snapshot(options.sessionId);
        // Services (dev servers, watchers) are live but awaited by nothing, so they do not make the session 'running'.
        next = snapshot.items.some(awaitsCompletion) ? true : snapshot.errors.length > 0 ? null : false;
        for (const item of snapshot.items) {
          // Live runner services appear in the rail without holding the session open. Exit handoffs do not.
          const liveService = item.provider === 'po-runner' && !awaitsCompletion(item);
          const implicitRun = item.provider !== 'po-runner' && item.status === undefined;
          if (item.status !== 'running' && !liveService && !implicitRun) continue;
          const key = JSON.stringify([item.provider, item.id]);
          const since = starts.get(key) ?? Date.now();
          observed.set(key, since);
          jobs.push({ name: item.label?.trim() || item.provider, since });
        }
      } catch (error) {
        reportFailure('Background work snapshot failed', error);
      }
      starts = observed;
      publishBackgroundWork(next, next || jobs.length ? jobs : undefined);
    };
    const unwatchBackgroundWork = scope.watch(PO_BACKGROUND_WORK_CONTRACT.name, refreshBackgroundWork);
    const unlistenBackgroundWork = scope.on(PO_BACKGROUND_WORK_CHANGED_EVENT, refreshBackgroundWork);
    shared.backgroundWorkBinding = {
      dispose: () => {
        unwatchBackgroundWork();
        unlistenBackgroundWork();
        publishBackgroundWork(null);
      },
    };
    refreshBackgroundWork();
    await scope.bind(PO_CHILD_SESSION_CONTRACT, childSessionProvider.get());
    await scope.bind(PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT, childHookRegistry);
    await scope.bind(PO_EPHEMERAL_FORK_CONTRACT, ephemeralForkService);
    await scope.bind(PO_PERSON_TIME_ZONE_CONTRACT, personTimeZone);
    await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => shared.deviceLocale });
    await scope.bind(PO_PERSON_COLOR_SCHEME_CONTRACT, { read: () => shared.deviceColorScheme });
    // The broker task, team and autocompact share for checkpoint context. One per session lifetime.
    await scope.bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, createPoContextContributionsService(crypto.randomUUID()));
    await bindSessionModelTiers(scope, shared);
    if (shared.headlessHost !== undefined) throw new Error('Direct headless packages were prepared more than once.');
    if (models.piExtensions !== undefined) {
      // Measure only: report Pi history size when it crosses a MiB boundary, so appends stay quiet.
      let historyMiB = 0;
      shared.piHost = models.piExtensions({
        runtime,
        getModel: () => shared.currentModel,
        getThinkingLevel: () => resolved.thinkingLevel ?? 'off',
        client: () => shared.client?.client,
        onActiveToolsChanged: scheduleToolReapply,
        onHistorySize: (bytes) => {
          const mib = Math.floor(bytes / 1_048_576);
          if (mib === historyMiB) return;
          historyMiB = mib;
          observe(
            Promise.resolve().then(() =>
              options.telemetry?.recordEvent?.('po_server.pi_history_size', {
                session_id: options.sessionId,
                bytes,
              }),
            ),
          );
        },
        serverServices: {
          sessionId: options.sessionId,
          get: <T>(name: string) => scope.lookup(name) as T | undefined,
        },
        ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
      });
    }
    shared.headlessHost = new HeadlessHost(scope, {
      ...(options.resourceIssues
        ? { resourceIssues: { boundary: options.workspaceId ?? options.repoRoot, issues: options.resourceIssues } }
        : {}),
      ...(scope.parent?.level === 'workspace' ? { contextWorkspace: scope.parent } : {}),
      inspectPrompt,
      readPromptText,
      previewPrompt,
      settingsSwitch: () => (shared.sessionStarted ? runtime.settingsSwitch : undefined),
      snapshotProfile: () => {
        const requested = shared.requestedProfile;
        return () => {
          shared.requestedProfile = requested;
        };
      },
      validateSwitch: (selection, change) => {
        if (change.axis === 'profile' && (options.allowProfileHandoff === false || options.operationModelPrompt))
          throw new Error('The session has a pinned profile.');
        validateWorkflow(selection);
      },
      scheduleSelection: (change, apply, scheduling) => {
        if (shared.disposed) return Promise.reject(new Error('The session is not running.'));
        const applySelection: typeof apply = async (next) => {
          if (next.axis !== 'profile') return apply(next);
          if (options.allowProfileHandoff === false || options.operationModelPrompt)
            throw new Error('The session has a pinned profile.');
          const previousRequest = shared.requestedProfile;
          shared.requestedProfile = next.profile ?? null;
          try {
            await apply(next);
            await shared.publishComposition();
          } catch (error) {
            shared.requestedProfile = previousRequest;
            throw normalizeError(error);
          }
        };
        if (runtime.settingsSwitch?.isApplying() || (!selectionCommand.current() && !scheduling?.atToolBoundary))
          return applySelection(change);
        const previous = shared.headlessHost!.context.selection.state?.['mode'] ?? [];
        return runtime.runAtToolBoundary(() =>
          selectionCommand.run(false, () => {
            if (shared.disposed) throw new Error('The session is not running.');
            if (change.axis !== 'state' || change.key !== 'mode') return applySelection(change);
            // Separate pending toggles must not replace each other's changes with a stale full set.
            const removed = previous.filter((name) => !change.values.includes(name));
            const added = change.values.filter((name) => !previous.includes(name));
            // Reasserting the original set is a reset, not an empty delta (A -> B -> A).
            if (!removed.length && !added.length) return apply(change);
            const current = shared.headlessHost!.context.selection.state?.['mode'] ?? [];
            return apply({
              ...change,
              values: [...new Set([...current.filter((name) => !removed.includes(name)), ...added])],
            });
          }),
        );
      },
      candidates: shared.candidates,
      toolSurface: () => shared.admittedToolSurface,
      inspectSessionMcp: () =>
        !shared.disposed && shared.headlessReady && shared.mcpSurfaceReady && shared.headlessHost?.status.ready
          ? structuredClone({
              revision: shared.mcpSurfaceRevision,
              capabilities: shared.appliedMcpCapabilities,
              ...(shared.appliedMcpUnavailable.length > 0 ? { unavailable: shared.appliedMcpUnavailable } : {}),
            })
          : undefined,
      resolveApprovedTool: (name) =>
        !shared.disposed && shared.headlessReady && shared.mcpSurfaceReady && shared.headlessHost?.status.ready
          ? shared.appliedMcpTools.get(name)?.rawTool
          : undefined,
      selection: initialSelection,
      selectionOverrides: [
        ...new Set([
          ...(options.selectionOverrides ?? []),
          ...(['preset', 'domains', 'profile'] as const).filter(
            (axis) => JSON.stringify(initialSelection[axis]) !== JSON.stringify(options.selection[axis]),
          ),
        ]),
      ],
      context: executionContext,
      resolveSelection: options.resolveSelection,
      ...(options.extensionLayers === undefined ? {} : { extensionLayers: options.extensionLayers }),
      ...(options.expectedServiceProviders === undefined
        ? {}
        : { expectedServiceProviders: options.expectedServiceProviders }),
      ...(options.extensionSource === undefined ? {} : { extensionSource: options.extensionSource }),
      validateSelection: async (selection, timed) => {
        // Validate after the host closes its readiness gate, not before scheduling the change.
        if (runtime.assistantParticipation && shared.sessionStarted && !runtime.settingsSwitch?.isApplying())
          await requireAssistant(runtime);
        validateWorkflow(selection);
        // Mounted before the checks below; a rejected selection leaves it mounted but inert, as every root was before R.1.
        const mounted = await timed('deferred_install', () => scope.installDeferred(selection));
        if (mounted !== undefined) shared.headlessHost?.setAvailableSources((shared.installedServerPackages = mounted));
        for (const packageName of shared.requiredServerPackages) {
          const eligible = shared.candidates.some(
            (entry) =>
              entry.packageName === packageName &&
              entry.scopes.includes('session') &&
              entry.owners.some((owner) => isOwnerSelected(owner, selection)),
          );
          if (!eligible || !shared.installedServerPackages.includes(packageName))
            throw new Error(
              `Required headless package '${packageName}' is unavailable. Run po sync, then reopen this session.`,
            );
        }
      },
      ...(options.allowedTools === undefined ? {} : { allowedTools: () => options.allowedTools }),
      ...(options.childCodeMode ? { childOperations: options.childCodeMode.operations } : {}),
      admittedTools: () => shared.admittedTools,
      // Native disposal precedes host close, so late package updates can still arrive.
      applyTools: async (tools) => {
        if (shared.disposed) return;
        shared.appliedPackageTools = tools;
        await applyLatestTools();
      },
      refreshToolDescriptions: () => refreshToolDescriptions('package'),
      applyResources: async (next) => {
        if (shared.disposed) return;
        const mapped = mapResources(next);
        // Package skills win a name collision, for the same reason package tools do.
        const packageNames = new Set((mapped.skills ?? []).map((skill) => skill.name));
        const piSkills = (shared.piHost?.skills ?? []).filter((skill) => !packageNames.has(skill.name));
        const mergedSkills = [...piSkills, ...(mapped.skills ?? [])];
        await runtime.replaceResources(piSkills.length === 0 ? mapped : { ...mapped, skills: mergedSkills });
        if (shared.disposed) return;
        shared.appliedSkills = new Map(
          mergedSkills.map((skill) => {
            const uri = `po://session/${encodeURIComponent(runtime.sessionId)}/skills/${encodeURIComponent(skill.name)}`;
            return [
              uri,
              {
                descriptor: {
                  name: skill.name,
                  description: skill.description,
                  uri,
                },
                content: skill.content,
              },
            ];
          }),
        );
        shared.surfaceRevision += 1;
        // Discovery tool descriptions follow the active skill catalog.
        if (
          shared.appliedPackageTools.some(
            (tool) => tool.name === PO_LOAD_SKILL_TOOL || tool.name === PO_SEARCH_SKILLS_TOOL,
          )
        )
          await applyLatestTools();
      },
      onApplied: (selection) => {
        if (shared.disposed) return;
        options.publishSelectionStatus?.((source, text) => shared.client!.client.setStatus(source, text), selection);
        shared.latestSelection = selection;
        for (const listener of selectionListeners) listener(selection);
      },
      ...createSelectionTelemetry(options.telemetry, runtime.sessionId),
      showSettlementHook: runtime.showSettlementHook,
      onError: (error, source) => reportFailure(`Headless ${source ?? 'host'} failed`, error),
    });
    // Restore the host copy of terminating calls (po.approval.terminating, plan P4) and write changes through.
    const host = shared.headlessHost;
    await runtime.bindHostTerminatingCalls?.((restored, save) => host.bindTerminatingCalls(restored, save));
    // Packages inject the host under its key; each package sees it through a view that owns what it registers.
    await scope.bind(PoHeadlessHost, shared.headlessHost);
    await scope.bind(PO_CODEX_BACKEND_CONTRACT, codexBackend);
    shared.publishComposition = createHeadlessCompositionPublisher(
      runtime,
      shared.headlessHost,
      options.environment,
      shared.platform,
      (selection) => options.contextGroups?.(scope, selection) ?? [],
      readSystemPrompt,
      () => shared.requestedProfile,
      () => !shared.disposed,
    );
    shared.headlessHost.subscribeSelection(async (selection, { startupSignal }) => {
      if (shared.disposed) return;
      await reconcileProviders(selection, startupSignal);
      startupSignal?.throwIfAborted();
      if (!shared.headlessReady)
        return tools.recordRefresh('selection', shared.disposed ? 'discarded_closing' : 'deferred');
      // Surface-dependent descriptions can only read the new tools once the host applied them.
      await refreshToolDescriptions('selection');
      // A throw here marks the whole host not ready. That is right for a composition that
      // failed to publish, but not for the remote MCP surface: a failure there, or a newer
      // refresh aborting this one, must not block the session's own dispatch.
      try {
        await prepareMcpSurface({ duringSelection: true });
      } catch (error) {
        // A superseded refresh ends with its lifecycle signal's AbortError.
        if (!(error instanceof Error && error.name === 'AbortError')) reportFailure('MCP tool refresh failed', error);
      }
      await shared.publishComposition(selection);
      // Never await the selection tail from its own listener. Other listeners can still fail the pass.
      if (shared.admissionOpen) {
        void shared.headlessHost?.settled().then(shared.notifyAdmission, (error: unknown) => {
          reportFailure('Headless selection failed before admission notification', error);
        });
      }
    });
  };

  const activatePackages = async (installedPackages: readonly string[]): Promise<void> => {
    if (shared.headlessHost === undefined) throw new Error('Direct headless host was not prepared.');
    const host = shared.headlessHost;
    const activationStarted = performance.now();
    // Dispose can run while activation awaits. Continuing would mark a closed session ready
    // and run its startup hooks against a disposed runtime.
    const assertLive = (): void => {
      options.startupSignal?.throwIfAborted();
      if (shared.disposed) throw new Error('The session was closed while it was starting.');
    };
    const timed = async <T>(phase: string, run: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        const durationMs = Math.round(performance.now() - started);
        observe(
          Promise.resolve().then(() =>
            options.telemetry?.recordEvent?.('po_server.session_activation_phase', {
              session_id: runtime.sessionId,
              phase,
              duration_ms: durationMs,
            }),
          ),
        );
      }
    };
    assertLive();
    shared.requiredServerPackages = (await options.requiredServerPackages?.()) ?? [];
    shared.installedServerPackages = installedPackages;
    assertLive();
    host.setAvailableSources(installedPackages);
    // Pi extensions load before the first selection so their session lifetime tools and skills
    // are present in the very first composition. A failure here is reported, never fatal.
    if (shared.piHost !== undefined) {
      try {
        await timed('pi_extensions', () => shared.piHost!.load());
      } catch (error) {
        reportFailure('Pi extensions failed to load', error);
      }
    }
    assertLive();
    await timed('initial_selection', () => host.select(initialSelection, { startupSignal: options.startupSignal }));
    assertLive();
    // Nothing recomputes readiness after this point, so a session whose first selection
    // failed would stay registered but unable to run. Fail creation instead.
    if (!host.status.ready)
      throw new Error(`Session capabilities failed to start: ${host.status.error ?? 'selection is not ready'}`);
    assertWorkflowCodeMode(shared);
    // Required startup admission must settle before exposing capabilities or recovering work.
    await timed('session_start', () => host.dispatchHook('session_start', {}, options.startupSignal));
    assertLive();
    if (options.admitStartup !== undefined) await timed('admission', options.admitStartup);
    assertLive();
    // Rebuild any unresolved prompt hold before exposing the session to new picks or recovery.
    await shared.switchBinding.restore();
    assertLive();
    shared.sessionStarted = true;
    shared.headlessReady = true;
    await refreshToolDescriptions('selection');
    assertLive();
    // As on refresh, an MCP surface failure leaves only that surface not ready. It must not fail a
    // session that may never be served over MCP, such as a workflow step.
    try {
      await timed('mcp_surface', prepareMcpSurface);
    } catch (error) {
      reportFailure('MCP tools failed to start', error);
    }
    assertLive();
    await timed('session_ready', () => host.dispatchHook('session_ready', {}, options.startupSignal));
    assertLive();
    await timed('composition', shared.publishComposition);
    assertLive();
    // A child resumes with the Harness, so a running child no launcher re-attached gets its lane first. One that
    // cannot is stopped and reported failed before the Harness resumes, so nothing runs it without a launcher.
    const children = childSessionProvider.get();
    for (const run of (await children.stored?.()) ?? []) {
      if (run.settled) continue;
      const runId = run.request.runId;
      try {
        await children.restore?.(runId);
      } catch (error) {
        reportFailure(`Child run ${runId} could not resume`, error);
        // A session closing mid-start leaves the run stored, to resume next time.
        assertLive();
        const conversationId = await runtime.abandonChildRun(runId).catch((abandonError: unknown) => {
          reportFailure(`Child run ${runId} could not be stopped`, abandonError);
          return undefined;
        });
        if (conversationId !== undefined) runtime.closeLane(conversationId);
      }
    }
    assertLive();
    options.assertStartupCurrent?.();
    // Only now may recovery arm Stop release or schedule a drive.
    await timed('recovery', () => runtime.recover());
    assertLive();
    options.assertStartupCurrent?.();
    // Resume admission only schedules the drive. It never waits for model execution.
    const resumed = await timed('resume_admission', () => runtime.admitResume());
    void resumed.settled.catch((error: unknown) => reportFailure('Session resume failed', error));
    assertLive();
    options.assertStartupCurrent?.();
    shared.preparation.publish();
    const durationMs = performance.now() - activationStarted;
    observe(
      Promise.resolve().then(() =>
        options.telemetry?.recordEvent?.('po_server.session_wake', {
          phase: 'context_ready',
          session_id: runtime.sessionId,
          duration_ms: durationMs,
        }),
      ),
    );
    shared.admissionOpen = true;
    shared.notifyAdmission();
  };

  return { installInventory, preparePackages, activatePackages };
}

export type PackageClosures = ReturnType<typeof createPackageClosures>;
