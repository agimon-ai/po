import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import {
  type PoHeadlessExecutionContext,
  type PoHeadlessContent,
  type PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_CHILD_REPORT_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { createPoNotificationEntryData, PO_NOTIFICATION_ENTRY_TYPE } from '@agimon-ai/po-core/notification';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import {
  type PoWorkflowAdmissionRequest,
  type PoWorkflowDefinitionRef,
  type PoWorkflowValidationReport,
  PoWorkflowDefinitionRefSchema,
  PoWorkflowRunRefSchema,
  type PoWorkflowRunRef,
  type PoWorkflowRunsService,
  type PoWorkflowChildrenSession,
  type PoWorkflowStepOutcomeSession,
} from '@agimon-ai/po-core/workflow';
import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import { createNarrationRequest, type PoNarrationService } from '@agimon-ai/po-session/narration';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Schema as S } from 'effect';
import { Effect, FiberMap, Queue, Ref, type Scope } from 'effect';
import { Value } from 'typebox/value';

import {
  LAUNCH_WORKFLOW_TOOL_NAME,
  LIST_WORKFLOWS_TOOL_NAME,
  WORKFLOW_LAUNCHER_SESSION_ENV,
  WORKFLOW_REQUIREMENTS_TOOL_NAME,
  WORKFLOW_RUN_TOOL_NAME,
  WORKFLOW_SESSION_PROVENANCE,
  WORKFLOW_SESSION_RELEASE_TYPE,
} from '../../constants/workflow';
import {
  WorkflowConfigurationError,
  WorkflowExecutionError,
  WorkflowAuthorizationError,
} from '../../dataTypes/workflowErrors';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { poTemplateRunConfigSchema } from '../../schemas/runConfig';
import type { Workflow, WorkflowRunRecord } from '../../schemas/workflowEngine';
import { WorkflowValidateInputSchema } from '../../schemas/workflowTools';
import { type RunProviderHandle } from '../../services/backgroundWork';
import {
  finishedRunSummary,
  isLaunchedRun,
  isOwnedDelegatedRun,
  isSessionRun,
  playbookContinuation,
  resolveMaxConcurrent,
  runOutputsSummary,
  workflowRunLauncher,
  workflowRunOwner,
} from '../../services/piToolBridge';
import { createServerLauncher } from '../../services/serverLaunch';
import {
  cloudWorkflowLaunchRefusal,
  createNativeStepPaneLauncher,
  createStepExecutor,
  sessionSelection,
} from '../../services/stepExecutor';
import { createWorkflowCatalogReader, presentWorkflowCatalog } from '../../services/webWorkflowCatalog';
import { defaultCatalogDeps } from '../../services/workflowCatalogDeps';
import type { WorkflowLaunchInput } from '../../services/workflowExecution';
import { isWorkflowDispatcherProcess, resolveDispatcherParentSession } from '../../services/workflowFence';
import { validateWorkflowLaunch } from '../../services/workflowLaunchCommand';
import { librarySourceOf, workflowDefinitionRef } from '../../services/workflowLibrary';
import { narrateWorkflowTransition } from '../../services/workflowNarration';
import {
  type ParsedWorkflowRun,
  presentWorkflowRuns,
  runBelongsToSession,
  runLaunchedBySession,
  PO_SESSION_ENV,
} from '../../services/workflowRuns';
import {
  createWorkflowSessionLifecycle,
  isWorkflowSession,
  pausedLauncherActivity,
  sessionWorkflows,
  WORKFLOW_ACTIVITY_SOURCE,
  workflowSessionName,
} from '../../services/workflowSession';
import { type ReadWorkflowRunsOptions, readWorkflowRuns } from '../../services/workflowWatcher';
import { routes } from '../../types/apiRoutes';
import { WORKFLOW_CATALOG_TYPE, WORKFLOW_RUNS_TYPE } from '../../types/webWorkflows';
import { WORKFLOW_API_BASE_PATH, type WorkflowLaunchResponse } from '../../types/webWorkflowTerminal';
import { workflowDefinitionRevision, workflowRoleRequirements } from '../jobIdentity';
import { RecoverWorkflowService } from '../RecoverWorkflowService';
import { waitDecided, wakeParkedRuns } from '../runResume';
import type { RunWorkflowInput, WorkflowRunRegistration } from '../RunWorkflowService';
import { createWorkflowAdmissions } from '../workflowAdmissions';
import { sessionWorkflowHome, workflowRunLocations } from '../workflowArtifacts';
import type { WorkflowArtifactStorage } from '../workflowArtifacts/type';
import { createEmbeddedWorkflowFeature } from '../workflowEngine';
import type { JobIdentityResolver, StepSecretResolver } from '../workflowEngine/type';
import { isAbsolute, relative, resolve } from '../workflowHost/path';
import { bindWorkflowAdmissions, runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { createWorkflowOperations } from '../workflowOperations';
import type { WorkflowHostRunOptions, WorkflowLaunchAcknowledgement } from '../workflowOperations/type';
import { summarizeWorkflowProgress, workflowRunPhase } from '../WorkflowProgressService';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import { type WorkflowRegistryObserver } from '../WorkflowRunObserverService/types';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowSelectionWarning } from '../workflowSelection/type';
import type { WorkflowAdmissionOwner, WorkflowServices } from '../workflowServices/type';
// po-codemode is optional: resolve its services through Effect DI tags and take only its types.
import { createWorkflowSettlement, type WorkflowSettlement } from '../workflowSettlement';
import { createWorkflowTelemetry } from '../workflowTelemetry';
import {
  NOTICE_BODY_LIMIT,
  RUNTIME_DISPOSED_MESSAGE,
  WORKFLOW_DELIVERED_ENTRY_TYPE,
  workflowFinishedRequestId,
  type ServerLifecycle,
  type WorkflowRuntimeScope,
} from './lifecycle';
import { createLifecycleWarnings } from './lifecycleWarnings';

const HELP_MODE_ID = 'help';
const LIST_TOOL = LIST_WORKFLOWS_TOOL_NAME;
const REQUIREMENTS_TOOL = WORKFLOW_REQUIREMENTS_TOOL_NAME;
const LAUNCH_TOOL = LAUNCH_WORKFLOW_TOOL_NAME;
const RUN_TOOL = WORKFLOW_RUN_TOOL_NAME;
const IN_PROCESS_ORIGIN = 'http://po.local';
const RUNS_PUBLISH_DEBOUNCE_MS = 100;
const CATALOG_PUBLISH_THROTTLE_MS = 30_000;
const DRY_RUN_COMPLETED_TEXT = 'Dry run completed. Nothing executed, so there are no outputs to act on.';
const MAX_AUTOMATIC_DELIVERY_ATTEMPTS = 5;
const DELIVERY_RETRY_MS = 1_000;
const NARRATION_FAILED_EVENT = 'po_workflow.narration_failed';
const TERMINAL_DELIVERY_FAILED_EVENT = 'po_workflow.terminal_delivery_failed';
const PUBLIC_LAUNCH_ENV = 'PO_WORKFLOW_PUBLIC_LAUNCH';
const PUBLIC_LAUNCH_ENABLED = '1';
const REPO_SOURCE = 'repo';
const INVALID_WORKFLOW_REFERENCE = 'Invalid source-relative workflow reference.';
const WORKFLOW_SOURCE_UNAVAILABLE = 'Workflow definition source is unavailable.';
const TARGET_WAIT_ENV = 'PO_WORKFLOW_TARGET_WAIT_MS';
const DEFAULT_TARGET_WAIT_MS = 60_000;
const TARGET_POLL_MS = 100;
const MAX_PERSISTED_DELIVERED = 256;

export {
  HELP_MODE_ID,
  LIST_TOOL,
  REQUIREMENTS_TOOL,
  LAUNCH_TOOL,
  RUN_TOOL,
  PUBLIC_LAUNCH_ENV,
  PUBLIC_LAUNCH_ENABLED,
  INVALID_WORKFLOW_REFERENCE,
};

export type LaunchResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  run?: PoWorkflowRunRef;
  selectionWarnings?: readonly WorkflowSelectionWarning[];
};
export type LaunchLocation = { readonly cwd: string; readonly repoRoot: string };

export function needsFixingNotice(workflow: string, error: string): string {
  return `Workflow "${workflow}" was not launched: it needs fixing.\n${error}`;
}

export function textResult(text: string, isError = false): LaunchResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

export function isLaunchResponse(value: unknown): value is WorkflowLaunchResponse {
  return typeof value === 'object' && value !== null && 'text' in value && typeof value.text === 'string';
}

export function errorOf(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string'
    ? value.error
    : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text of a launch's tool result, as the launch tool and the API report it. */
export function launchResultOf(result: CallToolResult): LaunchResult {
  const text = result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .filter((line) => line !== '')
    .join('\n');
  const { selectionWarnings } = result as { selectionWarnings?: readonly WorkflowSelectionWarning[] };
  return {
    ...textResult(text || 'Workflow launch requested.', result.isError === true),
    ...(selectionWarnings?.length ? { selectionWarnings } : {}),
  };
}

export function callResult(value: unknown): PoHeadlessToolResult {
  const content: PoHeadlessContent[] = [];
  if (typeof value === 'object' && value !== null && 'content' in value && Array.isArray(value.content)) {
    for (const item of value.content) {
      if (typeof item !== 'object' || item === null || !('type' in item)) continue;
      const record = item as Record<string, unknown>;
      if (record.type === 'text' && typeof record.text === 'string') content.push({ type: 'text', text: record.text });
      else if (record.type === 'image' && typeof record.data === 'string' && typeof record.mimeType === 'string') {
        content.push({ type: 'image', data: record.data, mimeType: record.mimeType });
      }
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: JSON.stringify(value, null, 2) });
  return {
    content,
    details: value,
    ...(typeof value === 'object' && value !== null && 'isError' in value && value.isError === true
      ? { isError: true }
      : {}),
  };
}

export interface ServerRuntimeArgs {
  readonly host: PoHeadlessHostService;
  readonly serverHost: PoServerHostService;
  readonly runtime: WorkflowRuntimeContext;
  readonly resolveSecrets?: StepSecretResolver;
  readonly children?: PoWorkflowChildrenSession;
  readonly resolveIdentity?: JobIdentityResolver;
  readonly outcome?: PoWorkflowStepOutcomeSession;
  readonly translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  readonly invocation?: WorkflowInvocation;
}

export interface ServerFeatureState {
  getRegistryObserver(): WorkflowRegistryObserver | undefined;
  getArtifactStorage(): WorkflowArtifactStorage | undefined;
  getServerScope(): WorkflowRuntimeScope | undefined;
  getPublicServices(): WorkflowServices | undefined;
  getNarration(): PoNarrationService | undefined;
  isCodeModeActive(): boolean;
  readonly approvals: { readonly approvalRevision: number; parkedSteps: Set<string> };
}

export interface ScopedFeatureHandles {
  readonly fiberMap?: FiberMap.FiberMap<string, void, never>;
  readonly homesRef?: Ref.Ref<ReadonlySet<string>>;
  readonly onHomesChanged?: (homes: ReadonlySet<string>) => void;
}

export function createServerFeatures(
  args: ServerRuntimeArgs,
  lifecycle: ServerLifecycle,
  state: ServerFeatureState,
  scoped?: ScopedFeatureHandles,
) {
  let { host, serverHost, runtime, resolveSecrets, resolveIdentity, translate, invocation } = args;
  let scopedHomes: ReadonlySet<string> = new Set();
  const trackHome = (home: string): void => {
    if (scoped?.homesRef && !scopedHomes.has(home)) {
      const next = new Set(scopedHomes);
      next.add(home);
      scopedHomes = next;
      scoped.onHomesChanged?.(next);
    }
  };

  // Context getters build snapshots. Read once for setup, leaving live operations on the host.
  const server = serverHost.context;
  const directEvents = server.directEvents!;
  const { sessionService, workspaceId, sessionCommunication: communication } = server;
  const execution = host.context;
  const { environment, sessionId, repoRoot } = execution;
  const homeDirectory = runtime.homeDirectory!;
  if (homeDirectory === undefined)
    throw new WorkflowConfigurationError({ message: 'Workflow storage requires the admitted host home directory.' });
  /** Reconstructed until onStart replaces it with the effective artifact root's workflow folder. */
  let ownHome = sessionWorkflowHome(environment, homeDirectory, sessionId);

  /** The host's approval queue, resolved per call: parked steps and their runs read it. */
  const approvals = () => state.getServerScope()?.resolve(APPROVAL_ROOT_SERVICE);
  /** The host's child-report ledger, resolved per call: po-session may bind it after this session starts. */
  const childReports = () => state.getServerScope()?.resolve(PO_CHILD_REPORT_CONTRACT);
  /** Every registry home the store knows, led by this session's own and those it already serves. */
  const knownLocations = () => workflowRunLocations(runtime, [ownHome, ...features.keys()]);
  /** With a scope, other sessions' runs are skipped before enrichment; callers still filter what comes back. */
  const snapshot = async (scope?: ReadWorkflowRunsOptions['scope']) => {
    const runs = await readWorkflowRuns(runtime, { locations: await knownLocations(), ...(scope ? { scope } : {}) });
    const stale = new Map<string, string | undefined>();
    for (const home of new Set(
      runs.filter((run) => run.view.stage === 'running').map((run) => run.registryHome ?? ownHome),
    )) {
      for (const record of await featureFor(home).registry.listRuns(undefined, scope?.sessionId)) {
        if (record.stale) stale.set(`${home}/${record.workspace}/${record.runKey}`, record.staleReason);
      }
    }
    return runs.map((run) =>
      run.view.stage === 'running' &&
      stale.has(`${run.registryHome ?? ownHome}/${run.view.workspace}/${run.view.runKey}`)
        ? {
            ...run,
            view: {
              ...run.view,
              stale: true,
              staleReason: stale.get(`${run.registryHome ?? ownHome}/${run.view.workspace}/${run.view.runKey}`),
            },
          }
        : run,
    );
  };

  /**
   * A definition's source: the workspace's repository or one of the host's library folders. Any other name is an
   * invalid reference; a known one this host has not registered yet is unavailable.
   */
  const sourceNamed = (name: string) => {
    const library = runtime.library?.find((entry) => entry.source === name);
    if (name !== REPO_SOURCE && library === undefined)
      throw new WorkflowConfigurationError({ message: INVALID_WORKFLOW_REFERENCE });
    const source =
      library ??
      state
        .getPublicServices()
        ?.list()
        .find((entry) => entry.source === name);
    if (source === undefined) throw new WorkflowExecutionError({ message: WORKFLOW_SOURCE_UNAVAILABLE });
    return source;
  };
  /**
   * The launching session's own copy of a definition. A session in the workspace's checkout reads the registered
   * source; a session in another checkout of the repository (a worktree) reads its own checkout instead.
   */
  const definitionPath = (definition: PoWorkflowDefinitionRef): string => {
    const source = sourceNamed(definition.source);
    const fromSession = relative(host.context.repoRoot, source.directory);
    const elsewhere = source.source === REPO_SOURCE && (fromSession.startsWith('..') || isAbsolute(fromSession));
    return resolve(elsewhere ? host.context.cwd : source.directory, definition.key);
  };
  const workflowRuns: PoWorkflowRunsService = {
    async readConfig(id) {
      if (lifecycle.isDisposed()) return undefined;
      await rehydrateRun(id);
      return state.getPublicServices()?.forSession(host.context.sessionId).readConfig(id);
    },
    async readState(id) {
      if (lifecycle.isDisposed()) return undefined;
      await rehydrateRun(id);
      return state.getPublicServices()?.forSession(host.context.sessionId).readState(id);
    },
    subscribe(id, listener) {
      if (lifecycle.isDisposed()) return () => {};
      const stop = state.getPublicServices()?.forSession(host.context.sessionId).subscribe(id, listener) ?? (() => {});
      void track('rehydrate', rehydrateRun(id), id);
      return stop;
    },
  };
  const registeredConfig = (registration: WorkflowRunRegistration): void => {
    // Configuration notifications cannot retag cached state with a newer operation.
    void track('rehydrate', rehydrateRun(registration.runId), registration.runId);
  };
  let runProvider: RunProviderHandle | undefined;
  /** Assigned once the registries resolve; delivery requests before then are picked up by the first sweep. */
  let settlement: WorkflowSettlement | undefined;
  const deliverSettlements = (): void => {
    // Bind callbacks can fire before invocation is live. Startup sweeps after restoring history.
    if (lifecycle.isDisposed() || !lifecycle.isHistoryRead()) return;
    if (settlement) void track('settlement_sweep', settlement.deliver());
  };
  const startupSignal = lifecycle.startupSignal;
  runtime = {
    ...runtime,
    workflowSignal: startupSignal,
    beforeWorkflowExecution: async (request) => {
      const services = state.getPublicServices();
      if (!services) throw new WorkflowLifecycleError({ message: 'Workflow policy coordinator is unavailable.' });
      return services.beforeExecution(request);
    },
  };
  const sessionStartedAt = lifecycle.sessionStartedAt;
  let previousStages = new Map<string, 'running' | 'completed' | 'error'>();
  const automaticResumeRunIds = new Set<string>();
  let activeRunCount = 0;
  const runIdentity = ({ view }: ParsedWorkflowRun): string =>
    view.runId ?? `${view.workspace}/${view.routeKey ?? view.runKey}/${view.startedAt}`;
  type CompletionBatch = {
    identities: string[];
    transitions: { outcome: string; runId?: string; runKey: string; workspace: string }[];
    quiet: boolean;
    requestId: string;
    message: { type: string; text: string; display: true; details: Record<string, unknown> };
    attempts: number;
  };
  const pendingCompletions = new Map<string, { run: ParsedWorkflowRun; attempts: number; batched?: boolean }>();
  // Like the Pi owner, one delivery posts quiet runs together and admits loud runs together, frozen across retries.
  const completionBatches: CompletionBatch[] = [];
  const deliveredCompletions = new Set<string>();
  /** Writes the newest delivered identities through a session custom entry; bounded so the entry stays small. */
  const persistDeliveredCompletions = async (): Promise<void> => {
    while (deliveredCompletions.size > MAX_PERSISTED_DELIVERED) {
      deliveredCompletions.delete(deliveredCompletions.values().next().value!);
    }
    await host.context.session.appendCustomEntry(WORKFLOW_DELIVERED_ENTRY_TYPE, {
      identities: [...deliveredCompletions],
    });
  };
  let delivery: Promise<void> | undefined;
  // A pending wait belongs to the session generation. Clear its slot before running
  // the callback so an event during publication can request one more pass.
  const schedule = (key: Parameters<typeof lifecycle.schedule>[0], delay: number, publish: () => Promise<void>) =>
    lifecycle.schedule(key, delay, () => track(key, publish()));
  const catalogDeps = defaultCatalogDeps(runtime);
  const catalogReader = createWorkflowCatalogReader(catalogDeps);
  const telemetry = createWorkflowTelemetry(runtime, true);
  /** True when this session was created to own one workflow run for the session that launched it. */
  const workflowSession = isWorkflowSession(execution);
  const sessionLifecycle = workflowSession
    ? createWorkflowSessionLifecycle({
        parentSessionId: execution.sessionContext?.parentSessionId,
        translate,
        publishActivity: (activity) => serverHost.context.publishActivity?.(activity, WORKFLOW_ACTIVITY_SOURCE),
        postNotice: async (notice) => {
          // The same entry the notification provider appends in a web session: a notice, never a turn.
          const data = createPoNotificationEntryData(notice);
          if (data !== undefined) await host.context.session.appendCustomEntry(PO_NOTIFICATION_ENTRY_TYPE, data);
        },
        isIdle: async () => {
          const activity = await host.context.session.activity();
          return activity.isIdle && !activity.hasPendingMessages;
        },
        sessionId,
        workspaceId,
        childReports,
        steer: async (text, requestId) => {
          if (host.context.session.admitMessage === undefined)
            throw new WorkflowConfigurationError({
              message: 'Workflow diagnosis requires custom message admission support.',
            });
          await host.context.session.admitMessage(
            { type: 'workflow-run-diagnose', text, display: true, details: {} },
            'followUp',
            requestId,
          );
        },
        ...(communication === undefined
          ? {}
          : {
              requestRelease: (parent: string, runKeys: readonly string[]) =>
                communication.publish(parent, WORKFLOW_SESSION_RELEASE_TYPE, { runKeys }),
              onPeerReady: (listener: (peer: string) => void) => communication.onPeerReady(listener),
            }),
      })
    : undefined;
  const { report: reportLifecycleFailure, track } = createLifecycleWarnings(telemetry, sessionId);
  let runsReadRevision = 0;
  /** This session's runs, published to its panel and counted as its background work. */
  const publishRuns = async (executionContext: typeof host.context): Promise<boolean> => {
    if (!lifecycle.isHistoryRead()) return false;
    const revision = ++runsReadRevision;
    const records = (await snapshot({ sessionId: executionContext.sessionId, launched: true })).filter(
      (run) =>
        runBelongsToSession(run, executionContext.sessionId) || runLaunchedBySession(run, executionContext.sessionId),
    );
    if (lifecycle.isDisposed() || revision !== runsReadRevision)
      return activeRunCount > 0 || pendingCompletions.size > 0;
    for (const record of records) {
      const view = record.view;
      if (view.runId === undefined || !runBelongsToSession(record, host.context.sessionId)) continue;
      state.getPublicServices()?.update(
        host.context.sessionId,
        {
          run: {
            runId: view.runId,
            ownerSessionId: host.context.sessionId,
            runKey: view.runKey,
            registryWorkspace: view.workspace,
          },
          stage: view.stage,
          ...(view.outcome === undefined ? {} : { outcome: view.outcome }),
          ...(record.binding === undefined ? {} : { binding: record.binding }),
          jobs: view.jobs,
        },
        record.launcherSessionId,
      );
    }
    const activeItems = records
      .filter((run) => run.view.stage === 'running' && run.view.stale !== true)
      .map((run) => ({
        id: `${run.view.workspace}/${run.view.routeKey ?? run.view.runKey}`,
        sessionId: executionContext.sessionId,
      }));
    activeRunCount = activeItems.length;
    const nextStages = new Map<string, 'running' | 'completed' | 'error'>();
    let parkedNow = false;
    for (const record of records) {
      const { view } = record;
      const identity = runIdentity(record);
      const previous = previousStages.get(identity);
      nextStages.set(identity, view.stage);
      if (
        view.stage === 'error' &&
        previous !== 'error' &&
        record.waiting &&
        runBelongsToSession(record, host.context.sessionId)
      )
        parkedNow = true;
      // A parked run waits for the person, who already has its approval card; it has not failed.
      if (
        view.stage === 'error' &&
        previous !== 'error' &&
        !record.waiting &&
        runLaunchedBySession(record, executionContext.sessionId) &&
        // Once per failure: a failure from before this session started was already told.
        (previous === 'running' || (previous === undefined && Date.parse(view.startedAt) >= sessionStartedAt))
      ) {
        void Promise.resolve(
          executionContext.client.notify({
            // no-untranslated-surface-copy: ignore - English compatibility body; delivery uses localization.body below.
            body: `Workflow "${view.displayName}" (${view.runKey}) failed: ${view.errorMessage ?? 'no cause recorded'}. Diagnose it in its workflow-owner session.`,
            level: 'error',
            localization: {
              body: {
                key: 'workflow.notification.runFailed',
                fallback: 'Workflow "{name}" ({runKey}) failed: {cause}. Diagnose it in its workflow-owner session.',
                vars: { name: view.displayName, runKey: view.runKey, cause: view.errorMessage ?? 'no cause recorded' },
              },
            },
          }),
        ).catch(reportLifecycleFailure);
      }
      if (
        !dispatcher &&
        view.stage !== 'running' &&
        !record.waiting &&
        !(view.stage === 'error' && runLaunchedBySession(record, host.context.sessionId)) &&
        !deliveredCompletions.has(identity) &&
        (previous === 'running' || (previous === undefined && Date.parse(view.startedAt) >= sessionStartedAt))
      ) {
        if (!pendingCompletions.has(identity)) pendingCompletions.set(identity, { run: record, attempts: 0 });
      }
      if (
        lifecycle.isNarrationReady() &&
        !lifecycle.isDisposed() &&
        state.getNarration() !== undefined &&
        runBelongsToSession(record, executionContext.sessionId)
      ) {
        const startedAt = Date.parse(view.startedAt);
        narrateWorkflowTransition(
          {
            narrate(text) {
              const request = createNarrationRequest(text);
              const narrationService = state.getNarration();
              if (request === undefined || narrationService === undefined) return;
              try {
                void Promise.resolve(narrationService.request(request)).catch((error: unknown) =>
                  telemetry.recordWarning(NARRATION_FAILED_EVENT, error),
                );
              } catch (error) {
                void telemetry.recordWarning(NARRATION_FAILED_EVENT, error);
              }
            },
          },
          view,
          previous,
          previous === undefined && (!Number.isFinite(startedAt) || startedAt >= sessionStartedAt),
        );
      }
    }
    previousStages = nextStages;
    // A launched bound run that ended is owed a settlement; its coordinator is registered in this session.
    if (records.some((run) => run.settlementOwed && run.launcherSessionId === host.context.sessionId))
      deliverSettlements();
    // A decision can land before its run is listed as parked, so a run that just parked is checked once more.
    if (parkedNow && lifecycle.isNarrationReady()) wakeParked();
    const retained = new Map(activeItems.map((item) => [item.id, item]));
    for (const { run } of pendingCompletions.values()) {
      const id = `${run.view.workspace}/${run.view.routeKey ?? run.view.runKey}`;
      retained.set(id, { id, sessionId: executionContext.sessionId });
    }
    runProvider?.update([...retained.values()]);
    const runs = presentWorkflowRuns(
      records.map((run) => run.view),
      Date.now(),
    );
    if (lifecycle.isDisposed()) return false;
    directEvents.publish(WORKFLOW_RUNS_TYPE, executionContext.sessionId, { runs });
    serverHost.context.publishWorkflows?.(
      sessionWorkflows(
        runs.filter(
          (run) =>
            run.ownerSessionId === executionContext.sessionId || run.launcherSessionId === executionContext.sessionId,
        ),
      ),
    );
    if (!workflowSession) {
      const ownedViews = records
        .filter((run) => runBelongsToSession(run, executionContext.sessionId))
        .map((run) => run.view);
      const launchedViews = records
        .filter((run) => runLaunchedBySession(run, executionContext.sessionId))
        .map((run) => run.view);
      serverHost.context.publishActivity?.(
        pausedLauncherActivity(ownedViews, launchedViews, translate),
        WORKFLOW_ACTIVITY_SOURCE,
      );
    }
    // An interruption being recovered automatically is not a person-engaged
    // failure. The promoted run has a new ID and is observed normally.
    if (sessionLifecycle)
      void track(
        'observe',
        sessionLifecycle.observe(
          runs.filter((run) => run.runId === undefined || !automaticResumeRunIds.has(run.runId)),
        ),
      );
    return retained.size > 0;
  };
  /** Retain terminal work until its batch is durably posted or, when loud, admitted. */
  const deliverCompletions = (automatic = false): Promise<void> => {
    if (lifecycle.isDisposed() || delivery !== undefined) return delivery ?? Promise.resolve();
    delivery = (async () => {
      const prepared: {
        identity: string;
        record: Awaited<ReturnType<typeof feature.registry.listRuns>>[number];
        text: string;
        quiet: boolean;
      }[] = [];
      for (const [identity, pending] of pendingCompletions) {
        if (lifecycle.isDisposed()) return;
        if (pending.batched || (automatic && pending.attempts >= MAX_AUTOMATIC_DELIVERY_ATTEMPTS)) continue;
        try {
          const view = pending.run.view;
          const completionRegistry = featureFor(pending.run.registryHome ?? ownHome).registry;
          const records = await completionRegistry.listRuns(view.workspace);
          if (lifecycle.isDisposed()) return;
          const record = records.find(
            (candidate) =>
              candidate.runKey === view.runKey &&
              candidate.stage === view.stage &&
              (view.runId !== undefined ? candidate.runId === view.runId : candidate.startedAt === view.startedAt),
          );
          if (record === undefined)
            throw new WorkflowLifecycleError({ message: `Completion record is unavailable: ${identity}` });
          const events = record.stage === 'completed' ? [] : await completionRegistry.readProgress(record.runId);
          if (lifecycle.isDisposed()) return;
          const startedAt = Date.parse(record.startedAt);
          const jobs = summarizeWorkflowProgress(
            events.filter(
              (event) =>
                !Number.isFinite(startedAt) ||
                !Number.isFinite(Date.parse(event.at)) ||
                Date.parse(event.at) >= startedAt,
            ),
          );
          const sessionId = host.context.sessionId;
          // A handed-off run's workflow session reports its end to this one as a child report; this is the record.
          const quiet =
            record.stage === 'completed' &&
            (isOwnedDelegatedRun(record, sessionId) ||
              (isLaunchedRun(record, sessionId) && childReports() !== undefined));
          const text = [finishedRunSummary(record, jobs)];
          if (record.stage === 'completed' && record.dryRun) {
            text.push(DRY_RUN_COMPLETED_TEXT);
          } else if (record.stage === 'completed') {
            if (!quiet && isLaunchedRun(record, sessionId))
              text.push(`It ran in workflow session ${workflowRunOwner(record)}.`);
            // A skipped run produced nothing to point at.
            if (record.outcome !== 'skipped')
              text.push(runOutputsSummary(record, await completionRegistry.runDirectoryFor(record)));
            if (!quiet) text.push(playbookContinuation(record));
          }
          prepared.push({ identity, record, text: text.join('\n'), quiet });
        } catch (error) {
          if (lifecycle.isDisposed()) return;
          pending.attempts += 1;
          await telemetry.recordError(TERMINAL_DELIVERY_FAILED_EVENT, error, {
            'workflow.pending_terminal_count': pendingCompletions.size,
          });
        }
      }
      for (const quiet of [true, false]) {
        const members = prepared.filter((run) => run.quiet === quiet);
        if (members.length === 0) continue;
        for (const { identity } of members) pendingCompletions.get(identity)!.batched = true;
        completionBatches.push({
          identities: members.map(({ identity }) => identity),
          transitions: members.map(({ record }) => ({
            outcome: record.stage,
            ...(record.runId ? { runId: record.runId } : {}),
            runKey: record.runKey,
            workspace: record.workspace,
          })),
          quiet,
          requestId: workflowFinishedRequestId(members.map(({ identity }) => identity)),
          message: {
            type: 'workflow-run-finished',
            text: members.map(({ text }) => text).join('\n\n'),
            display: true,
            details: {
              runIds: members.map(({ identity, record }) => record.runId ?? identity),
              runs: members.map(({ identity, record }) => ({
                runId: record.runId ?? identity,
                runKey: record.runKey,
                workspace: record.workspace,
                stage: record.stage,
                outcome: record.outcome,
                ownerSessionId: workflowRunOwner(record),
                launcherSessionId: workflowRunLauncher(record),
                ...(record.workflowId ? { workflowId: record.workflowId } : {}),
                ...(record.failedJob ? { failedJob: record.failedJob } : {}),
                ...(record.errorMessage ? { error: record.errorMessage } : {}),
              })),
            },
          },
          attempts: 0,
        });
      }
      for (const batch of completionBatches.slice()) {
        if (lifecycle.isDisposed()) return;
        if (automatic && batch.attempts >= MAX_AUTOMATIC_DELIVERY_ATTEMPTS) continue;
        try {
          if (batch.quiet) {
            if (host.context.session.appendMessage === undefined)
              throw new WorkflowConfigurationError({
                message: 'Workflow completion requires informational message support.',
              });
            await host.context.session.appendMessage(batch.message);
          } else {
            if (host.context.session.admitMessage === undefined)
              throw new WorkflowConfigurationError({
                message: 'Workflow completion requires custom message admission support.',
              });
            await host.context.session.admitMessage(batch.message, 'steer', batch.requestId);
          }
          if (lifecycle.isDisposed()) return;
          completionBatches.splice(completionBatches.indexOf(batch), 1);
          for (const identity of batch.identities) {
            deliveredCompletions.add(identity);
            pendingCompletions.delete(identity);
          }
          void track('persist_completions', persistDeliveredCompletions());
          for (const transition of batch.transitions) {
            void telemetry.recordEvent('po_workflow.run_transition', {
              outcome: transition.outcome,
              ...(transition.runId ? { 'workflow.run.id': transition.runId } : {}),
              'workflow.run.key': transition.runKey,
              'workflow.workspace': transition.workspace,
            });
          }
          await publishRuns(host.context);
        } catch (error) {
          if (lifecycle.isDisposed()) return;
          batch.attempts += 1;
          await telemetry.recordError(TERMINAL_DELIVERY_FAILED_EVENT, error, {
            'workflow.pending_terminal_count': pendingCompletions.size,
          });
        }
      }
    })().finally(() => {
      delivery = undefined;
      // Bounded automatic attempts, retained work can be retried on the next lifecycle event.
      if (
        !lifecycle.isDisposed() &&
        ([...pendingCompletions.values()].some(
          (pending) => !pending.batched && pending.attempts < MAX_AUTOMATIC_DELIVERY_ATTEMPTS,
        ) ||
          completionBatches.some((batch) => batch.attempts < MAX_AUTOMATIC_DELIVERY_ATTEMPTS))
      ) {
        schedule('delivery', DELIVERY_RETRY_MS, () => deliverCompletions(true));
      }
    });
    return delivery;
  };
  /** The workflows this session can launch. Runs moving on do not change them, so their events skip this. */
  const publishCatalog = async (executionContext: typeof host.context): Promise<void> => {
    try {
      const workflows = presentWorkflowCatalog(await catalogReader.read(executionContext.cwd));
      if (lifecycle.isDisposed()) return;
      directEvents.publish(WORKFLOW_CATALOG_TYPE, executionContext.sessionId, {
        cwd: executionContext.cwd,
        workflows,
      });
    } catch (error) {
      if (lifecycle.isDisposed()) return;
      const warning = error instanceof Error ? error.message : String(error);
      directEvents.publish(WORKFLOW_CATALOG_TYPE, executionContext.sessionId, {
        cwd: executionContext.cwd,
        workflows: [],
        warning,
      });
    }
  };
  const publishLifecycle = async (executionContext: typeof host.context): Promise<boolean> => {
    await publishRuns(executionContext);
    await deliverCompletions();
    await publishCatalog(executionContext);
    return activeRunCount > 0 || pendingCompletions.size > 0;
  };
  let runsAfter: ((active: boolean) => void) | undefined;
  /** Publishes the runs once for a burst of job and step events, which a fix loop can produce by the dozen. */
  const publishRunsSoon = (executionContext: typeof host.context, after?: (active: boolean) => void): void => {
    if (lifecycle.isDisposed()) return;
    if (after !== undefined) runsAfter = after;
    schedule('runs', RUNS_PUBLISH_DEBOUNCE_MS, async () => {
      const done = runsAfter;
      runsAfter = undefined;
      await publishRuns(executionContext);
      await deliverCompletions();
      done?.(activeRunCount > 0 || pendingCompletions.size > 0);
    });
  };
  /** One catalog publish per window, off the caller's path; a burst of tool calls walks the tree once. */
  const publishCatalogSoon = (executionContext: typeof host.context): void => {
    schedule('catalog', CATALOG_PUBLISH_THROTTLE_MS, () => publishCatalog(executionContext));
  };
  // Steps run in this process: customRun as child sessions of this one, commands in their own panes.
  const codeModeActive = () => state.isCodeModeActive();
  const featureOptions = {
    codeModeActive: () => codeModeActive(),
    invocation,
    identityWorkspaceId: workspaceId,
    ...(resolveSecrets === undefined ? {} : { resolveSecrets }),
    ...(resolveIdentity === undefined ? {} : { resolveIdentity }),
    ...(sessionService === undefined
      ? runtime.workflowHost.stepExecutor === undefined
        ? {}
        : { stepExecutor: runtime.workflowHost.stepExecutor }
      : {
          stepExecutor: createStepExecutor({
            runtime,
            workflowRuns,
            sessionService,
            resolveSecrets,
            resolveIdentity,
            identityWorkspaceId: serverHost.context.workspaceId,
            parentSessionId: host.context.sessionId,
            hostEnvironment: host.context.environment,
            hostExecutor: runtime.workflowHost.stepExecutor,
            launchPane:
              runtime.workflowHost.launchPane ??
              (runtime.workflowHost.platform === 'edge'
                ? undefined
                : createNativeStepPaneLauncher(runtime, undefined, telemetry)),
            createId: (runId?: string) => `workflow-${runId ? `${runId}-` : ''}${crypto.randomUUID()}`,
            telemetry,
            approvals,
          }),
        }),
  };
  const features = new Map<string, ReturnType<typeof createEmbeddedWorkflowFeature>>();
  const featureFor = (home: string) => {
    let value = features.get(home);
    if (value === undefined) {
      value = createEmbeddedWorkflowFeature({
        runtime,
        ...featureOptions,
        registry: new WorkflowRegistryService(runtime, home),
      });
      features.set(home, value);
    }
    return value;
  };
  let feature = featureFor(ownHome);
  type LaunchParameters = Parameters<typeof feature.runTool.execute>[0];
  const launchers = new Map<string, ReturnType<typeof createServerLauncher>>();
  const launcherFor = (home: string) => {
    let value = launchers.get(home);
    if (value !== undefined) return value;
    const owningFeature = featureFor(home);
    value = createServerLauncher({
      runtime,
      feature: owningFeature,
      // Each replay owns its recovery service while sharing the registry and host step executor.
      createRecoverTool: (options) =>
        createEmbeddedWorkflowFeature({
          runtime,
          ...featureOptions,
          registry: owningFeature.registry,
        }).createRecoverTool(options),
      sessionId: host.context.sessionId,
      closeReason: () => host.context.session.closeReason,
      environment: host.context.environment,
      telemetry,
      // safety-cap: bound toast notification body
      notify: (body, level) => host.context.client.notify({ body: body.slice(0, NOTICE_BODY_LIMIT), level }),
      onRunsChanged: (event) => {
        publishRunsSoon(host.context);
        // A parked step can be approved before the debounced run list observes it.
        // Recheck the committed registry after a registered launch or replay exits.
        if (event === 'settled' && lifecycle.isNarrationReady()) wakeParked();
      },
      onRegistered: registeredConfig,
      onConfigChanged: registeredConfig,
    });
    launchers.set(home, value);
    return value;
  };
  const currentLauncher = () => launcherFor(ownHome);
  /**
   * Why this session cannot run a launch, or undefined when it can.
   *
   * The checks the slash command makes through the catalog, made for every
   * launch whatever asked for it: the launch tool, another session, or the
   * browser. The workflow must be a file in the repository the launch comes
   * from, which is the launching session's own checkout, and its runner, command,
   * choice, inputs and prompt must be ones it declares.
   */
  const refuseLaunch = async (
    input: WorkflowLaunchInput,
    where: LaunchLocation,
    preparing = false,
  ): Promise<string | undefined> => {
    if (typeof input.workflowPath !== 'string' || input.workflowPath === '') return 'A launch needs a workflowPath.';
    const workflowPath = resolve(where.cwd, input.workflowPath);
    // A stored workflow lives in one of the host's library folders, beside the repository rather than in it.
    const stored = librarySourceOf(workflowPath, runtime.library);
    const inside = stored
      ? workflowDefinitionRef(workflowPath, where.repoRoot, runtime.library).key
      : relative(where.repoRoot, workflowPath);
    if (!stored && (inside === '..' || inside.startsWith('../') || inside.startsWith('..\\') || isAbsolute(inside))) {
      return `Workflow ${input.workflowPath} is outside this session's repository, so it cannot be launched here.`;
    }
    // A pinned launch definition was validated in the launcher's checkout; this checkout's copy may not exist.
    const detail = await catalogDeps.summarize(workflowPath, input.definition, input);
    if (detail.error !== undefined) return needsFixingNotice(inside, detail.error);
    if (runtime.workflowHost.platform === 'edge') {
      const workflow = input.definition ?? (await feature.parser.parseWorkflowFile(workflowPath));
      const refusal = cloudWorkflowLaunchRefusal(workflow, input);
      if (refusal !== undefined) return refusal;
    }
    const requirements = preparing
      ? { ...detail, inputs: detail.inputs.map((input) => ({ ...input, required: false })) }
      : detail;
    const problems = validateWorkflowLaunch(requirements, {
      inputs: input.inputs ?? {},
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.runner === undefined ? {} : { runner: input.runner }),
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.choice === undefined ? {} : { choice: input.choice }),
    });
    return problems.length === 0 ? undefined : problems.join('\n');
  };
  /**
   * Run a workflow in this process and answer once it has registered.
   *
   * The launch goes through the same executor the Pi extension uses; see
   * `createServerLauncher` for what the server adds around it.
   */
  const launchHere = async (
    parameters: LaunchParameters,
    where: LaunchLocation = host.context,
    hostOptions: WorkflowHostRunOptions = {},
  ): Promise<LaunchResult> => {
    let input: WorkflowLaunchInput;
    try {
      input = S.decodeUnknownSync(feature.runTool.getInputSchema())(parameters);
    } catch (error) {
      return textResult(`Error: ${errorMessage(error)}`, true);
    }
    const refusal = await refuseLaunch(input, where);
    if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
    if (refusal !== undefined) return textResult(`Error: ${refusal}`, true);
    try {
      const source = workflowSession ? host.context.environment[WORKFLOW_LAUNCHER_SESSION_ENV] : undefined;
      const resolved = {
        ...input,
        workflowPath: resolve(where.cwd, input.workflowPath),
        ...(source === undefined ? {} : { env: { ...input.env, [WORKFLOW_LAUNCHER_SESSION_ENV]: source } }),
      };
      if (
        (!input.dryRun && hostOptions.authorizeRegistration) ||
        input.env?.[PUBLIC_LAUNCH_ENV] === PUBLIC_LAUNCH_ENABLED
      ) {
        const registration = await currentLauncher().launchRegistered(resolved, hostOptions);
        if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
        return {
          ...textResult('Workflow registered.'),
          run: {
            runId: registration.runId,
            ownerSessionId: host.context.sessionId,
            runKey: registration.runKey,
            registryWorkspace: registration.workspace,
          },
        };
      }
      return launchResultOf(await currentLauncher().launch(resolved, hostOptions));
    } catch (error) {
      return textResult(`Error: ${errorMessage(error)}`, true);
    }
  };
  /**
   * Hand a launch to the session that owns this session's runs, through that
   * session's own mount of this package's API. The owner runs it, so the run
   * and its step sessions outlive this session, as a dispatcher's launches must.
   */
  const launchIn = async (owner: string, parameters: LaunchParameters): Promise<LaunchResult> => {
    if (serverHost.context.requestApi === undefined) {
      return textResult(`Error: this host cannot reach session ${owner} to launch the workflow there.`, true);
    }
    watchOwner(owner);
    const response = await serverHost.context.requestApi(
      { scope: 'session', sessionId: owner },
      WORKFLOW_API_BASE_PATH,
      new Request(`${IN_PROCESS_ORIGIN}${routes.launch.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parameters),
      }),
    );
    const body: unknown = await response.json().catch((error: unknown) => ({ error: String(error) }));
    if (response.ok && isLaunchResponse(body))
      return {
        ...textResult(body.text, body.isError === true),
        ...('run' in body && Value.Check(PoWorkflowRunRefSchema, body.run) ? { run: body.run } : {}),
      };
    const reason = errorOf(body) ?? `HTTP ${String(response.status)}`;
    return textResult(`Error: session ${owner} did not launch the workflow (${reason}).`, true);
  };
  /**
   * A workflow dispatcher launches for its root session, the way a CLI
   * dispatcher child does: the same markers name it, and the root runs what
   * it launches. Any other session runs its own launches.
   */
  const dispatcher = isWorkflowDispatcherProcess(host.context.environment);
  const launchOwner = (): string | undefined => {
    if (!dispatcher) return undefined;
    const parent = resolveDispatcherParentSession(host.context.environment);
    if (parent === undefined) return undefined;
    const owner = resolveRootSessionId(parent, host.context.environment);
    return owner === host.context.sessionId ? undefined : owner;
  };
  /** A host that can create a session and reach its API, for a session that is not itself a workflow session. */
  const canHandOff = (): boolean =>
    !workflowSession && sessionService !== undefined && serverHost.context.requestApi !== undefined;
  /**
   * Open a workflow session under this one where the person supplies a launch's missing inputs. Nothing runs
   * until they launch it there, and that session then owns the run. The launch is checked here first: a
   * refused launch creates nothing.
   */
  const prepareInWorkflowSession = async (
    parameters: LaunchParameters,
    where: LaunchLocation,
    preparation: string,
  ): Promise<LaunchResult> => {
    let input: WorkflowLaunchInput;
    try {
      input = S.decodeUnknownSync(feature.runTool.getInputSchema())(parameters);
    } catch (error) {
      return textResult(`Error: ${errorMessage(error)}`, true);
    }
    const refusal = await refuseLaunch(input, where, true);
    if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
    if (refusal !== undefined) return textResult(`Error: ${refusal}`, true);
    const self = host.context.sessionId;
    const running = (await snapshot({ sessionId: self, launched: true })).filter(
      (run) =>
        run.view.stage === 'running' &&
        run.view.stale !== true &&
        (runBelongsToSession(run, self) || runLaunchedBySession(run, self)),
    ).length;
    const ceiling = resolveMaxConcurrent(host.context.environment);
    if (running >= ceiling) {
      return textResult(
        `Error: This session is at capacity: ${String(running)}/${String(ceiling)} workflows running.`,
        true,
      );
    }
    const workflowPath = resolve(where.cwd, input.workflowPath);
    let child: string | undefined;
    try {
      const workflow = await feature.parser.parseWorkflowFile(workflowPath);
      if (workflowRoleRequirements(workflow).roles.length > 0)
        throw new WorkflowExecutionError({
          message:
            'Configure role-bound workflows first, then use workflow.requirements and workflow.launch with explicit assignments.',
        });
      const entry = (await catalogReader.read(where.cwd)).find((candidate) => candidate.path === workflowPath);
      const name = input.sessionName ?? workflowSessionName(workflowPath, entry?.name);
      const config = S.decodeUnknownSync(poTemplateRunConfigSchema)(workflow.runConfig ?? {});
      // The workflow session needs a preset that mounts this layer; a step-only preset such as marketing does not.
      const preset = workflow.sessionConfig?.preset ?? config.preset;
      if (preset === undefined) {
        throw new WorkflowConfigurationError({
          message:
            'Collecting inputs in a workflow session requires sessionConfig.preset or top-level runConfig.preset.',
        });
      }
      // Only the launcher identity is admitted for preparation, never the parent's environment or root markers.
      const scope = await sessionService!.create({
        cwd: where.cwd,
        name,
        parentSessionId: self,
        sessionProvenance: WORKFLOW_SESSION_PROVENANCE,
        interaction: 'interactive',
        ...(codeModeActive() ? { requireCodeMode: true } : {}),
        environment: { [WORKFLOW_LAUNCHER_SESSION_ENV]: self },
        appendSystemPrompt: preparation,
        selection: sessionSelection({ ...config, preset }),
      });
      child = scope.sessionId;
      watchOwner(child);
      if (sessionService?.prompt === undefined)
        throw new WorkflowExecutionError({ message: 'This host cannot prompt a workflow session.' });
      const receipt = await sessionService.prompt(child, input.prompt ?? 'Help me configure this workflow.', {
        parentSessionId: self,
      });
      void receipt.settled.catch(reportLifecycleFailure);
      return textResult(
        `Workflow session "${name}" (${child}) is ready to collect the missing inputs. Continue there; no workflow run has started.`,
      );
    } catch (error) {
      if (child !== undefined) await sessionService!.close(child).catch(reportLifecycleFailure);
      return textResult(`Error: ${errorMessage(error)}`, true);
    }
  };
  /**
   * A role-bound launch is admitted with its explicit allocation before it runs, so its answer is the
   * admission's. Undefined for any other launch, which runs directly.
   */
  const admitRoleBound = async (
    parameters: LaunchParameters,
    where: LaunchLocation,
    hostOptions?: WorkflowHostRunOptions,
  ): Promise<LaunchResult | undefined> => {
    let input: WorkflowLaunchInput;
    let workflowPath: string;
    try {
      input = S.decodeUnknownSync(feature.runTool.getInputSchema())(parameters);
      workflowPath = resolve(where.cwd, input.workflowPath);
      const workflow = await feature.parser.parseWorkflowFile(workflowPath);
      if (workflowRoleRequirements(workflow).roles.length === 0) return undefined;
    } catch (error) {
      void telemetry.recordWarning('po_workflow.role_detection_failed', error);
      // Not a launch this can read: launchHere checks the same input and says why it is refused.
      return undefined;
    }
    if (hostOptions?.authorizeRegistration)
      return textResult('A pinned profile workflow cannot transfer launch authority to another session.', true);
    // Checked before admission: a launch the launcher refuses afterwards would leave its admission pending.
    const active = currentLauncher().activeRunCount();
    const ceiling = resolveMaxConcurrent(host.context.environment);
    if (active >= ceiling) {
      return textResult(
        `Error: This session is at capacity: ${String(active)}/${String(ceiling)} workflows running.`,
        true,
      );
    }
    try {
      const source = state
        .getPublicServices()
        ?.list()
        .find((entry) => entry.source === REPO_SOURCE);
      if (!source)
        throw new WorkflowAuthorizationError({
          message: 'Role-bound launch requires the trusted workflow definition source.',
        });
      const definition = workflowDefinitionRef(workflowPath, source.directory, runtime.library);
      if (!Value.Check(PoWorkflowDefinitionRefSchema, definition))
        throw new WorkflowConfigurationError({ message: INVALID_WORKFLOW_REFERENCE });
      const { workflowPath: _path, ...overrides } = input;
      const receipt = await admissions.launch(crypto.randomUUID(), definition, overrides);
      if (receipt.state === 'rejected') return textResult(receipt.errors.join(' '), true);
      if (receipt.state === 'registered')
        return { ...textResult('Workflow registered with explicit allocation.'), run: receipt.run };
      return textResult('Workflow admission is pending. Do not launch a duplicate attempt.');
    } catch (error) {
      return textResult(`Error: ${errorMessage(error)}`, true);
    }
  };
  /**
   * A run belongs to the session that launches it: its agent is told when the run ends, decides what follows
   * and recovers it. A dispatcher launches for its root instead, and a role-bound launch is admitted first;
   * both still run in the session that owns them, never in one created for the run.
   */
  const launch = async (
    parameters: LaunchParameters,
    where?: LaunchLocation,
    hostOptions?: WorkflowHostRunOptions,
  ): Promise<LaunchResult> => {
    if (runtime.workflowHost.durable?.registerLaunchAuthority && !hostOptions?.authorizeRegistration)
      return textResult('A pinned profile workflow requires a verified enabling member.', true);
    const owner = launchOwner();
    if (owner !== undefined) {
      return hostOptions?.authorizeRegistration
        ? textResult('A pinned profile workflow cannot transfer launch authority to another session.', true)
        : launchIn(owner, parameters);
    }
    // ponytail: role-bound admission stays on the hosts that had it, those able to open sessions; elsewhere such
    // a launch still runs directly. Admit on every host once each binds a trusted definition source.
    const admitted = canHandOff() ? await admitRoleBound(parameters, where ?? host.context, hostOptions) : undefined;
    return admitted ?? launchHere(parameters, where, hostOptions);
  };
  /**
   * A launch another session handed this one. A hand-off from a launcher
   * carries its stamp and runs here; any other, such as a dispatcher's, goes
   * through the same routing as a launch made here.
   */
  const launchFromApi = async (
    parameters: Record<string, unknown>,
    enablingMember?: PoSessionStarter,
  ): Promise<WorkflowLaunchResponse> => {
    const durable = runtime.workflowHost.durable;
    const register = durable?.registerLaunchAuthority?.bind(durable);
    if (register && !enablingMember)
      return { text: 'A pinned profile workflow requires a verified enabling member.', isError: true };
    const hostOptions: WorkflowHostRunOptions | undefined =
      register && enablingMember
        ? {
            authorizeRegistration: (runId, fingerprint) =>
              register(runId, host.context.sessionId, enablingMember, fingerprint),
          }
        : undefined;
    const env = parameters.env;
    const handedOff =
      typeof env === 'object' &&
      env !== null &&
      typeof (env as Record<string, unknown>)[WORKFLOW_LAUNCHER_SESSION_ENV] === 'string';
    if (handedOff && register)
      return { text: 'A pinned profile workflow cannot transfer launch authority to another session.', isError: true };
    const result = handedOff
      ? await launchHere(parameters as LaunchParameters, undefined, hostOptions)
      : await launch(parameters as LaunchParameters, undefined, hostOptions);
    // No tool call ends here to refresh the panel, so publish the new run now.
    publishRunsSoon(host.context);
    return {
      text: result.content.map((item) => item.text).join('\n'),
      ...(result.run === undefined ? {} : { run: result.run }),
      ...(result.isError === true ? { isError: true } : {}),
    };
  };
  /**
   * A workflow session asks to be released after an untouched success. Only
   * the hub-attached source is trusted, and the registry, not the message,
   * decides: every run it owns succeeded and one was launched from here.
   */
  const releaseWorkflowSession = async (source: string): Promise<void> => {
    if (sessionService?.release === undefined) return;
    const owned = (await snapshot()).filter((run) => runBelongsToSession(run, source));
    const succeeded = (run: ParsedWorkflowRun): boolean =>
      run.view.stage === 'completed' &&
      (run.view.outcome === undefined || run.view.outcome === 'success' || run.view.outcome === 'skipped');
    if (owned.length === 0 || !owned.every(succeeded)) return;
    if (!owned.some((run) => runLaunchedBySession(run, host.context.sessionId))) return;
    await sessionService.release(source);
    void telemetry.recordEvent('po_workflow.session_released', { outcome: 'released' });
  };
  const stopReleaseRequests = communication?.subscribe(WORKFLOW_SESSION_RELEASE_TYPE, (source) => {
    releaseWorkflowSession(source).catch(reportLifecycleFailure);
  });
  // A session hears its children only once it has said it is ready to.
  const stopPeerReady = communication?.onPeerReady(() => undefined);
  let control: ReturnType<typeof feature.createRunControl> | undefined;
  const controlsByHome = new Map<string, NonNullable<typeof control>>();
  /** Step sessions of the parked runs this session owns or launched: a queue change for one may let its run resume. */
  let wakes = Promise.resolve();
  let stopApprovalWatch: (() => void) | undefined;
  /**
   * Reopen the workflow session that owns a parked run, under its id and with the selection its launch gave it, so
   * it resumes the run. A host that revives dormant sessions refuses this and brings the owner back itself.
   */
  const reopenWorkflowSession = async (run: WorkflowRunRecord, owner: string): Promise<void> => {
    if (sessionService === undefined) return;
    // The run's saved definition, so a deleted or edited workflow file still reopens the owner it launched.
    const workflow =
      (run.configuration?.workflow as Workflow | undefined) ??
      (await feature.parser.parseWorkflowFile(run.workflowPath));
    const config = S.decodeUnknownSync(poTemplateRunConfigSchema)(workflow.runConfig ?? {});
    const preset = workflow.sessionConfig?.preset ?? config.preset;
    if (preset === undefined) return;
    const allocationBound = workflowRoleRequirements(workflow).roles.length > 0;
    await sessionService.create({
      cwd: host.context.cwd,
      name: workflowSessionName(run.workflowPath, run.workflowName),
      parentSessionId: host.context.sessionId,
      sessionProvenance: WORKFLOW_SESSION_PROVENANCE,
      interaction: 'unattended',
      selection: sessionSelection({ ...config, preset, ...(allocationBound ? { profile: null } : {}) }),
      reopenSessionId: owner,
      ...(run.configuration?.requireCodeMode ? { requireCodeMode: true } : {}),
    });
    watchOwner(owner);
  };
  /** Parked runs this session launched whose workflow session is gone: reopen it once the person answered. */
  const reopenParkedOwners = async (
    runs: WorkflowRunRecord[],
    root: NonNullable<ReturnType<typeof approvals>>,
  ): Promise<string[]> => {
    const self = host.context.sessionId;
    const waiting: string[] = [];
    for (const run of runs) {
      const owner = run.env?.[PO_SESSION_ENV];
      if (
        run.stage !== 'error' ||
        run.wait === undefined ||
        run.wait.blocked !== undefined ||
        run.env?.[WORKFLOW_LAUNCHER_SESSION_ENV] !== self ||
        owner === undefined ||
        owner === self ||
        sessionService?.isLive(owner) === true
      )
        continue;
      if (await waitDecided(root, run.wait, runtime))
        await track('reopen_owner', reopenWorkflowSession(run, owner), run.runId ?? owner);
      else waiting.push(...run.wait.entries.map((entry) => entry.sessionId));
    }
    return waiting;
  };
  /** Resume this session's answered parked runs, one scan at a time; recovery's claim fences other processes. */
  const wakeParked = (): void => {
    // The approval request can release its generation lease before the registry read.
    // Dispatch in the mount context, just like the launch or recovery it may start.
    const scan = async () => {
      const root = lifecycle.isDisposed() ? undefined : approvals();
      if (root === undefined) return;
      const revision = state.approvals.approvalRevision;
      const waiting = await Promise.all(
        [...controlsByHome.keys()].map(async (home) => {
          const registry = featureFor(home).registry;
          // Owner and launcher checks share only this approval revision's per-home snapshot.
          const runs = await registry.listRuns(undefined, sessionId);
          const owned = await wakeParkedRuns(
            registry,
            sessionId,
            {
              recover: (...args) => launcherFor(home).recover(...args),
            },
            root,
            runs,
          );
          return [...owned, ...(await reopenParkedOwners(runs, root))];
        }),
      );
      state.approvals.parkedSteps = new Set(waiting.flat());
      // A decision during the scan may predate installing the new step subscription.
      if (state.approvals.parkedSteps.size && revision !== state.approvals.approvalRevision) wakeParked();
    };
    wakes = track(
      'wake_parked',
      wakes
        .then(() => {
          if (lifecycle.isDisposed()) return undefined;
          return runtime.enqueueRun ? runtime.enqueueRun(scan) : scan();
        })
        .catch((error: unknown) => {
          if (lifecycle.isDisposed() && error instanceof Error && error.name === 'AbortError') return;
          throw error;
        }),
    );
  };
  const ownerSubscriptions = new Map<string, () => void>();
  const watchOwner = (owner: string): void => {
    if (lifecycle.isDisposed() || owner === host.context.sessionId || ownerSubscriptions.has(owner)) return;
    ownerSubscriptions.set(
      owner,
      directEvents.subscribe(WORKFLOW_RUNS_TYPE, owner, () => publishRunsSoon(host.context)),
    );
  };
  let controlDisposers: (() => void)[] = [];
  const disposeControl = (): void => {
    control = undefined;
    const failures: unknown[] = [];
    // This callback also runs synchronously when selection releases control.
    for (const dispose of [
      ...controlDisposers.splice(0),
      ...[...controlsByHome.values()].map((item) => () => item.dispose()),
    ]) {
      try {
        dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    controlsByHome.clear();
    if (failures.length) throw new AggregateError(failures, 'Workflow control cleanup failed.');
  };
  let startingControl: Promise<NonNullable<typeof control>> | undefined;
  const startControl = (executionContext: typeof host.context): Promise<NonNullable<typeof control>> => {
    startingControl ??= (async () => {
      if (control !== undefined) {
        const ownedControl = control;
        await publishLifecycle(executionContext);
        return ownedControl;
      }
      if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
      const homes = new Set([
        ownHome,
        ...(await snapshot({ sessionId: host.context.sessionId, launched: true }))
          .filter(
            (run) =>
              runBelongsToSession(run, host.context.sessionId) || runLaunchedBySession(run, host.context.sessionId),
          )
          .map((run) => run.registryHome ?? ownHome),
      ]);
      // A read that outlived disposal must not create observers.
      if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
      // The current empty registry must be watched before its first run registers.
      const currentHome = [...features].find(([, candidate]) => candidate === feature)![0];
      homes.add(currentHome);
      for (const home of homes) {
        controlsByHome.set(
          home,
          featureFor(home).createRunControl({
            registryObserver: state.getRegistryObserver(),
            ...(runtime.workflowHost.observesAllRunWrites ? { reconcileIntervalMs: 0 } : {}),
            recordFilter: (record) =>
              isSessionRun(record, host.context.sessionId) || isLaunchedRun(record, host.context.sessionId),
          }),
        );
      }
      control = controlsByHome.get(currentHome)!;
      const ownedControl = control;
      const refresh = (): void => {
        publishRunsSoon(executionContext);
      };
      // Job and step transitions live only in the progress log. A step's execution
      // ref, which tells the web view to show an agent session instead of a
      // terminal, lands there after the step started, with no run record change.
      controlDisposers = [...controlsByHome.values()].flatMap((item) => [
        item.on('runStarted', refresh),
        item.on('runUpdated', refresh),
        item.on('runFinished', refresh),
        item.on('job', refresh),
        item.on('step', refresh),
      ]);
      try {
        await Promise.all([...controlsByHome.values()].map((item) => item.start()));
        if (lifecycle.isDisposed() || control !== ownedControl)
          throw new WorkflowExecutionError({ message: 'Workflow observer was superseded.' });
        await publishLifecycle(executionContext);
        return ownedControl;
      } catch (error) {
        if (control === ownedControl) disposeControl();
        throw error;
      }
    })().finally(() => {
      startingControl = undefined;
    });
    return startingControl;
  };
  const waitForReadiness = (signal?: AbortSignal) => lifecycle.waitForReadiness(signal);
  const assertAvailable = () => lifecycle.assertAvailable();
  const acknowledgement = (result: LaunchResult): WorkflowLaunchAcknowledgement => {
    const message = result.content.map((item) => item.text).join('\n');
    if (result.isError) throw new WorkflowExecutionError({ message: message });
    return {
      message,
      ...(result.run === undefined ? {} : { run: result.run }),
      ...(result.selectionWarnings?.length ? { selectionWarnings: result.selectionWarnings } : {}),
    };
  };
  const acknowledgementResult = (result: WorkflowLaunchAcknowledgement): LaunchResult => ({
    ...textResult(result.message),
    ...(result.run === undefined ? {} : { run: result.run }),
  });
  const operationResult = async (
    operation: () => Promise<unknown>,
    textErrors = false,
    context?: PoHeadlessExecutionContext,
  ): Promise<PoHeadlessToolResult> => {
    try {
      const result = callResult(await operation());
      if (!forModel(context)) return result;
      const first = result.content[0];
      if (first?.type !== 'text') return result;
      const trimmed = trimToolText({ text: first.text, maxChars: 32_000, retain: 'head' });
      if (!trimmed.truncated) return result;
      return {
        ...result,
        content: [{ type: 'text', text: trimmed.text }, ...result.content.slice(1)],
        details:
          typeof result.details === 'object' && result.details !== null
            ? { ...(result.details as Record<string, unknown>), truncated: true }
            : { truncated: true },
      };
    } catch (error) {
      return textErrors
        ? textResult(errorMessage(error), true)
        : { ...callResult({ error: errorMessage(error) }), isError: true };
    }
  };
  // Read live at each definition check; a closed session is never in Help mode.
  const isHelpActive = (): boolean =>
    !lifecycle.isDisposed() && (host.context.selection.state?.['mode'] ?? []).includes(HELP_MODE_ID);
  const storedDefinitions = !dispatcher && (runtime.library?.length ?? 0) > 0;
  const operations = createWorkflowOperations({
    runtime,
    sessionId,
    isHelpActive,
    dispatcher,
    repoRoot,
    workspaceId,
    resolveIdentity,
    ...(resolveIdentity?.discover === undefined
      ? {}
      : { discoverIdentity: (requirements) => resolveIdentity.discover!(requirements) }),
    assertAvailable,
    approvals,
    waitForReadiness,
    snapshot,
    controls: controlsByHome,
    get ownHome() {
      return ownHome;
    },
    async registries() {
      return new Map((await knownLocations()).map(({ homeDir }) => [featureFor(homeDir).registry, homeDir]));
    },
    isLiveOwner: (owner) => sessionService?.isLive(owner) === true,
    ...(sessionService?.readMessages === undefined
      ? {}
      : {
          readStepMessages: (stepSessionId, limit) =>
            sessionService.readMessages!(stepSessionId, { parentSessionId: host.context.sessionId, limit }),
        }),
    ...(sessionService?.steer === undefined
      ? {}
      : {
          steerStepSession: (stepSessionId, message) =>
            sessionService.steer!(stepSessionId, message, { parentSessionId: host.context.sessionId }),
        }),
    holdsRun: (home, target) => launchers.get(home)?.holds(target) === true,
    launch: async (input, cwd, repoRoot, hostOptions) =>
      acknowledgement(
        await launch(input as LaunchParameters, { cwd, repoRoot: repoRoot ?? host.context.repoRoot }, hostOptions),
      ),
    recover: async (home, input, hostOptions) =>
      acknowledgement(
        launchResultOf(
          await launcherFor(home).recover(
            { runKey: input.runKey, workspace: input.workspace! },
            // Chosen by this session's agent or the person: counted on the run, and it may adopt an edited definition.
            // expectedRunId is the attempt the operation checked, so another replay in between is refused.
            {
              dryRun: input.dryRun,
              runner: input.runner,
              expectedRunId: input.expectedRunId,
              restartFrom: input.restartFrom,
              helpActive: hostOptions.helpActive,
              byOwner: true,
            },
          ),
        ),
      ),
    abandon: async (registry, run) => {
      if (!settlement) throw new WorkflowLifecycleError({ message: 'Workflow settlement is unavailable.' });
      await settlement.abandon(registry, run);
    },
    recordEvent: (name, attributes) => {
      void telemetry.recordEvent(name, attributes);
    },
    evidenceRequested: (run) => {
      void telemetry.recordEvent('po_workflow.recovery_evidence_requested', {
        outcome: 'requested',
        ...(run?.runId ? { 'workflow.run.id': run.runId } : {}),
        ...(run?.runKey ? { 'workflow.run.key': run.runKey } : {}),
        ...(run?.workspace ? { 'workflow.workspace': run.workspace } : {}),
      });
    },
  });
  const admissionRegistries = async () => (await knownLocations()).map(({ homeDir }) => featureFor(homeDir).registry);
  // Reported on change only: an owed settlement is retried on every sweep until its coordinator takes it.
  const settlementDeliveries = new Map<string, string>();
  settlement = createWorkflowSettlement({
    sessionId,
    signal: startupSignal,
    mountedRegistries: () => [...features.values()].map(({ registry }) => registry),
    registries: async () => {
      const registries: WorkflowRegistryService[] = [];
      for (const { homeDir } of await knownLocations()) {
        try {
          registries.push(featureFor(homeDir).registry);
        } catch (error) {
          reportLifecycleFailure(error, 'settlement_registry', homeDir);
        }
      }
      return registries;
    },
    settle: async (request) => {
      const services = state.getPublicServices();
      const delivery = services ? await services.settle(request) : 'unavailable';
      if (settlementDeliveries.get(request.run.runId) !== delivery) {
        settlementDeliveries.set(request.run.runId, delivery);
        void telemetry.recordEvent('po_workflow.settlement_delivery', {
          name: request.binding.association.coordinator,
          outcome: request.outcome,
          status: delivery,
          attached: state.getPublicServices() !== undefined,
        });
      }
      return delivery;
    },
    report: reportLifecycleFailure,
  });
  const rehydrateRun = async (id: string): Promise<void> => {
    for (const registry of await admissionRegistries()) {
      const record = await registry.readRunEvidence(id);
      if (!record) continue;
      const run = registry.runRef(record);
      if (!run) return;
      const source = record.admission?.launcherSessionId ?? record.env?.[WORKFLOW_LAUNCHER_SESSION_ENV];
      if (run.ownerSessionId !== host.context.sessionId && source !== host.context.sessionId) return;
      const progress = record.archivedProgress ?? (await registry.readProgress(record.runId));
      if (lifecycle.isDisposed()) return;
      // A targeted run's definition lives in its owner's checkout.
      const root =
        state.getPublicServices()?.owner(run.ownerSessionId)?.location.repoRoot ??
        state
          .getPublicServices()
          ?.list()
          .find((item) => item.source === REPO_SOURCE)?.directory;
      const ref = root === undefined ? undefined : workflowDefinitionRef(record.workflowPath, root, runtime.library);
      const definition = ref === undefined || ref.key.startsWith('..') ? undefined : ref;
      const runState = {
        run,
        stage: record.stage,
        outcome: record.outcome,
        binding: record.admission?.binding,
        jobs: summarizeWorkflowProgress(
          progress.filter((event) => Date.parse(event.at) >= Date.parse(record.startedAt)),
        ).map((job) => ({ ...job, phase: workflowRunPhase(job.name) })),
      };
      state.getPublicServices()?.update(run.ownerSessionId, runState, source);
      if (definition && record.configuration && Value.Check(PoWorkflowDefinitionRefSchema, definition))
        state
          .getPublicServices()
          ?.update(run.ownerSessionId, runState, source, { definition, ...record.configuration });
      return;
    }
  };
  const admissionPrevious = async (ref: PoWorkflowRunRef) => {
    if (!Value.Check(PoWorkflowRunRefSchema, ref))
      throw new WorkflowConfigurationError({ message: 'Invalid workflow run reference.' });
    for (const registry of await admissionRegistries()) {
      const record = await registry.readRunEvidence(ref.runId);
      if (!record) continue;
      const authoritative = registry.runRef(record);
      if (
        !authoritative ||
        authoritative.runKey !== ref.runKey ||
        authoritative.ownerSessionId !== ref.ownerSessionId ||
        authoritative.registryWorkspace !== ref.registryWorkspace
      )
        throw new WorkflowLifecycleError({ message: 'Workflow recovery receipt changed.' });
      if (
        ref.ownerSessionId !== host.context.sessionId &&
        record.admission?.launcherSessionId !== host.context.sessionId
      )
        throw new WorkflowAuthorizationError({ message: 'Workflow recovery is not authorized for this session.' });
      const current = await registry.readRunByKey(ref.registryWorkspace, 'error', ref.runKey);
      if (current.runId !== ref.runId)
        throw new WorkflowLifecycleError({ message: 'Workflow recovery generation changed.' });
      return { registry, record: current };
    }
    throw new WorkflowLifecycleError({ message: 'Workflow recovery receipt is unavailable.' });
  };
  /** A trusted launcher names a session of this workspace; a freshly spawned one gets a bounded wait to register. */
  const targetOwner = async (target: string): Promise<WorkflowAdmissionOwner | undefined> => {
    const wait = Number(host.context.environment[TARGET_WAIT_ENV]);
    const waitMs = Number.isInteger(wait) && wait >= 0 ? wait : DEFAULT_TARGET_WAIT_MS;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const owner = state.getPublicServices()?.owner(target);
      if (owner !== undefined || lifecycle.isDisposed() || Date.now() >= deadline) return owner;
      await runWorkflowBoundary(
        invocation ?? createUnmountedWorkflowInvocation(),
        'target_owner_poll',
        Effect.callback<void>((resume) => {
          if (startupSignal.aborted) {
            resume(Effect.void);
            return;
          }
          const finish = () => {
            clearTimeout(timer);
            startupSignal.removeEventListener('abort', finish);
            resume(Effect.void);
          };
          const timer = setTimeout(finish, TARGET_POLL_MS);
          startupSignal.addEventListener('abort', finish, { once: true });
          return Effect.sync(() => {
            clearTimeout(timer);
            startupSignal.removeEventListener('abort', finish);
          });
        }),
      );
    }
  };
  const admissionInput = async (request: PoWorkflowAdmissionRequest): Promise<RunWorkflowInput> => {
    if (request.kind === 'launch') {
      if (!Value.Check(PoWorkflowDefinitionRefSchema, request.definition))
        throw new WorkflowConfigurationError({ message: INVALID_WORKFLOW_REFERENCE });
      const {
        policy: _policy,
        targetSessionId: _target,
        allocation: _allocation,
        expectedRevision,
        ...overrides
      } = (request.overrides ?? {}) as typeof request.overrides & { expectedRevision?: string };
      // A targeted launch carries this copy pinned (see execute), not the target checkout's copy.
      const input = S.decodeUnknownSync(feature.runTool.getInputSchema())({
        ...overrides,
        workflowPath: definitionPath(request.definition),
      });
      if (expectedRevision === undefined) return input;
      // Recheck inside the reservation and pin the exact parsed copy through owner dispatch.
      const definition = await feature.parser.parseWorkflowFile(input.workflowPath);
      if (workflowDefinitionRevision(definition) !== expectedRevision)
        throw new WorkflowLifecycleError({ message: 'Workflow revision changed.' });
      return { ...input, definition };
    }
    if (request.kind !== 'recover')
      throw new WorkflowConfigurationError({ message: 'Invalid workflow admission request.' });
    const { registry, record } = await admissionPrevious(request.previousRun);
    const replay = await new RecoverWorkflowService(runtime, registry, undefined, undefined, undefined, {
      expectedRunId: request.previousRun.runId,
    }).prepareRecovery({ workspace: record.workspace, runKey: record.runKey, runner: request.options?.runner });
    return replay;
  };
  const validateAdmission = async (request: PoWorkflowAdmissionRequest): Promise<PoWorkflowValidationReport> => {
    assertAvailable();
    const target = request.kind === 'launch' ? request.overrides?.targetSessionId : undefined;
    const owner = target === undefined ? undefined : await targetOwner(target);
    if (target !== undefined && owner === undefined) {
      const message = `Workflow target session ${target} is not a workflow owner in this workspace. Start it in a preset that mounts po-workflow.`;
      return { errors: [{ code: 'target-unavailable', message }], warnings: [], deferred: [] };
    }
    // A repository definition is checked where it was read: the launcher's checkout, also for a targeted launch.
    const where =
      request.kind === 'launch' && request.definition?.source === REPO_SOURCE
        ? host.context
        : (owner?.location ?? host.context);
    let input: RunWorkflowInput;
    try {
      input = await admissionInput(request);
    } catch (error) {
      return { errors: [{ code: 'admission-request', message: errorMessage(error) }], warnings: [], deferred: [] };
    }
    const refusal = request.kind === 'launch' ? await refuseLaunch(input, where) : undefined;
    const previous = request.kind === 'recover' ? (await admissionPrevious(request.previousRun)).record : undefined;
    const recoveryOwner =
      request.kind === 'recover'
        ? state.getPublicServices()?.owner(previous?.admission?.ownerSessionId ?? request.previousRun.ownerSessionId)
        : undefined;
    const validationLocation = recoveryOwner?.location ?? where;
    const { workflowPath, runner, command, choice, profile, assignments, inputs, env, prompt } = input;
    const expected = request.kind === 'launch' ? request.overrides?.allocation : previous?.allocation;
    const job = request.kind === 'launch' ? input.job : previous?.job;
    const prepared = await operations.prepareValidation(
      S.decodeUnknownSync(WorkflowValidateInputSchema)({
        workflowPath,
        runner,
        command,
        choice,
        profile,
        assignments: previous?.allocation?.assignments ?? assignments,
        job,
        inputs,
        env,
        prompt,
      }),
      validationLocation.cwd,
      undefined,
      expected,
      request.kind === 'launch'
        ? request.definition
        : (previous?.allocation?.requirements.definition ??
            workflowDefinitionRef(workflowPath, validationLocation.repoRoot, runtime.library)),
      input.recovery?.definition ?? input.definition,
    );
    const report = prepared.report;
    const errors = [
      ...report.diagnostics.filter((item) => item.level === 'error'),
      ...(refusal ? [{ code: 'launch-request', message: refusal }] : []),
    ];
    return {
      errors,
      warnings: report.diagnostics.filter((item) => item.level === 'warning'),
      deferred: report.deferred ?? [],
      ...(report.isolation ? { isolation: report.isolation } : {}),
      ...(report.name ? { name: report.name } : {}),
      ...(errors.length === 0 && prepared.allocation ? { allocation: prepared.allocation } : {}),
    };
  };
  type RegisteredPolicy = {
    callback: Parameters<WorkflowServices['registerPolicy']>[2];
    options: Parameters<WorkflowServices['registerPolicy']>[3];
    binding?: { service: WorkflowServices; handle: { dispose(): void } };
  };
  // These leases belong to the session, not to a replaceable workspace services registry.
  const policies = new Map<string, RegisteredPolicy>();
  const admissions = createWorkflowAdmissions({
    invocation: runtime.invocation,
    sha256Hex: runtime.sha256Hex,
    sessionId,
    get journal() {
      return featureFor(ownHome).registry;
    },
    registries: admissionRegistries,
    validate: validateAdmission,
    async requirements(definition, options = {}) {
      assertAvailable();
      if (!Value.Check(PoWorkflowDefinitionRefSchema, definition))
        throw new WorkflowConfigurationError({ message: INVALID_WORKFLOW_REFERENCE });
      return operations.requirements(
        { ...options, workflowPath: definitionPath(definition) },
        host.context.cwd,
        undefined,
        definition,
      );
    },
    registerPolicy(coordinator, callback, options) {
      // Coordinators register while mounting, when dispatch is still blocked; admission checks it instead.
      if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
      // A remounted plugin registers before the one it replaces disposes. The newest registration wins; the
      // stale dispose is fenced below and in the workspace registry.
      const registration: RegisteredPolicy = {
        callback,
        options: { ...options, environmentKeys: [...options.environmentKeys] },
      };
      // Without an attached workspace registry the lease waits; attaching one binds every lease.
      const boundServices = state.getPublicServices();
      if (boundServices)
        registration.binding = {
          service: boundServices,
          handle: boundServices.registerPolicy(host.context.sessionId, coordinator, callback, registration.options),
        };
      policies.set(coordinator, registration);
      void telemetry.recordEvent('po_workflow.policy_registered', {
        name: coordinator,
        state: registration.binding ? 'bound' : 'waiting',
      });
      // A remounted coordinator receives every settlement owed while it was away.
      queueMicrotask(deliverSettlements);
      return {
        dispose() {
          registration.binding?.handle.dispose();
          delete registration.binding;
          if (policies.get(coordinator) === registration) policies.delete(coordinator);
        },
      };
    },
    async execute(request, admission) {
      await waitForReadiness();
      if (request.kind === 'recover') {
        const { record } = await admissionPrevious(request.previousRun);
        const ownerId = record.admission?.ownerSessionId ?? request.previousRun.ownerSessionId;
        const owner = state.getPublicServices()?.owner(ownerId);
        if (!owner)
          throw new WorkflowLifecycleError({
            message: 'Workflow recovery owner is unavailable; admission remains pending.',
          });
        watchOwner(ownerId);
        await owner.recover(request.previousRun, request.options?.runner, admission);
      } else {
        const input = await admissionInput(request);
        const ownerId = (request.kind === 'launch' ? request.overrides?.targetSessionId : undefined) ?? launchOwner();
        if (ownerId !== undefined) {
          const owner = state.getPublicServices()?.owner(ownerId);
          if (!owner)
            throw new WorkflowLifecycleError({
              message: 'Workflow launch owner is unavailable; admission remains pending.',
            });
          watchOwner(ownerId);
          // A repository launch runs the launcher's validated copy at the same key in the target's checkout,
          // so a definition that exists only here (uncommitted or unpushed) still runs there.
          const pinned =
            request.kind === 'launch' && request.definition.source === REPO_SOURCE
              ? {
                  ...input,
                  workflowPath: resolve(owner.location.repoRoot, request.definition.key),
                  definition: input.definition ?? (await feature.parser.parseWorkflowFile(input.workflowPath)),
                }
              : input;
          await owner.launch(pinned, { ...admission, ownerSessionId: ownerId });
        } else {
          const owner = state.getPublicServices()?.owner(host.context.sessionId);
          if (!owner)
            throw new WorkflowLifecycleError({
              message: 'Workflow launch owner is unavailable; admission remains pending.',
            });
          await owner.launch(input, admission);
        }
      }
    },
    reportFailure: reportLifecycleFailure,
  });

  return {
    getOwnHome: () => ownHome,
    setOwnHome: (home: string) => {
      ownHome = home;
      trackHome(home);
      feature = featureFor(home);
    },
    currentFeature: () => feature,
    currentLauncher,
    featureFor: (home: string) => {
      trackHome(home);
      return featureFor(home);
    },
    launcherFor,
    launchers: () => launchers.values(),
    allFeatures: () => features.entries(),
    featureKeys: () => [...features.keys()],
    controlHomes: () => [...controlsByHome.keys()],
    approvals,
    snapshot,
    knownLocations,
    workflowRuns,
    deliverSettlements,
    automaticResumeRunIds,
    deliveredCompletions,
    reportLifecycleFailure,
    publishRuns,
    deliverCompletions,
    publishCatalog,
    publishLifecycle,
    publishRunsSoon,
    publishCatalogSoon,
    refuseLaunch,
    launchHere,
    launchIn,
    prepareInWorkflowSession,
    admitRoleBound,
    launch,
    launchFromApi,
    releaseWorkflowSession,
    wakeParked,
    watchOwner,
    startControl,
    disposeControl,
    operations,
    storedDefinitions,
    isHelpActive,
    dispatcher,
    sessionLifecycle,
    sessionService,
    canHandOff,
    workflowSession,
    catalogReader,
    operationResult,
    acknowledgement,
    acknowledgementResult,
    admissionPrevious,
    admissions,
    getScopedAdmissions: () => (invocation ? bindWorkflowAdmissions(invocation, admissions) : admissions),
    policies,
    telemetry,
    definitionPath,
    getRunProvider: () => runProvider,
    setRunProvider: (provider: RunProviderHandle | undefined) => {
      runProvider = provider;
    },
    getStopApprovalWatch: () => stopApprovalWatch,
    setStopApprovalWatch: (stop: (() => void) | undefined) => {
      stopApprovalWatch = stop;
    },
    isCodeModeActive: () => state.isCodeModeActive(),
    dispose: async () => {
      lifecycle.markDisposed();
      state.getPublicServices()?.withdraw(host.context.sessionId);
      for (const registration of policies.values()) registration.binding?.handle.dispose();
      policies.clear();
      lifecycle.clearScheduled();
      runsAfter = undefined;
      pendingCompletions.clear();
      await runCleanups(
        [
          () => lifecycle.disposeOwnedReadiness(),
          disposeControl,
          () => sessionLifecycle?.dispose(),
          () => stopReleaseRequests?.(),
          () => stopPeerReady?.(),
          () => stopApprovalWatch?.(),
          ...[...ownerSubscriptions.values()].map((unsubscribe) => () => unsubscribe()),
          // Runs stop before the telemetry they use shuts down.
          ...[...launchers.values()].map((owned) => () => owned.dispose()),
          () => {
            const provider = runProvider;
            runProvider = undefined;
            provider?.dispose();
          },
          () => telemetry.shutdown(),
        ],
        'Workflow cleanup failed.',
      );
    },
  };
}

export type ServerFeatures = ReturnType<typeof createServerFeatures>;

/**
 * Effect-scoped variant used by `WorkflowSessionRuntimeLayer`.
 * Allocates a per-home `FiberMap` and `Ref<ReadonlySet<string>>` and registers disposal
 * via `Effect.addFinalizer`.
 */
export const makeScopedServerFeatures = (
  args: ServerRuntimeArgs,
  lifecycle: ServerLifecycle,
  state: ServerFeatureState,
): Effect.Effect<ServerFeatures, WorkflowLifecycleError, Scope.Scope> =>
  Effect.gen(function* () {
    const fiberMap = yield* FiberMap.make<string, void, never>();
    const homesRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const homeUpdates = yield* Queue.unbounded<ReadonlySet<string>>();
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const next = yield* Queue.take(homeUpdates);
          yield* Ref.set(homesRef, next);
        }),
      ),
    );
    const features = createServerFeatures(args, lifecycle, state, {
      fiberMap,
      homesRef,
      onHomesChanged: (homes) => {
        Queue.offerUnsafe(homeUpdates, homes);
      },
    });
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await features.dispose();
      }),
    );
    return features;
  });

export function toRuntimeArgs(
  host: PoHeadlessHostService,
  serverHost: PoServerHostService,
  runtime: WorkflowRuntimeContext,
  resolveSecrets?: StepSecretResolver,
  children?: PoWorkflowChildrenSession,
  resolveIdentity?: JobIdentityResolver,
  outcome?: PoWorkflowStepOutcomeSession,
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string,
  invocation?: WorkflowInvocation,
): ServerRuntimeArgs {
  return { host, serverHost, runtime, resolveSecrets, children, resolveIdentity, outcome, translate, invocation };
}

export function preconditionError(
  serverHost: PoServerHostService,
  runtime: WorkflowRuntimeContext,
): WorkflowLifecycleError | undefined {
  if (serverHost.context.directEvents === undefined)
    return new WorkflowLifecycleError({
      message: 'Workflow server plugin requires the session direct event bus.',
      code: 'WORKFLOW_MISSING_DIRECT_EVENTS',
    });
  if (runtime.homeDirectory === undefined)
    return new WorkflowLifecycleError({
      message: 'Workflow storage requires the admitted host home directory.',
      code: 'WORKFLOW_MISSING_HOME_DIRECTORY',
    });
  return undefined;
}
