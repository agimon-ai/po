import { PO_SAVED_CONFIG_CONTRACT, PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import {
  PO_CHILD_SESSION_CONTRACT,
  PO_CHILD_SESSION_LABELS_CONTRACT,
  type PoChildSessionService,
} from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import {
  PO_PLAN_CONTEXT_CONTRACT,
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessSelection,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import {
  defineRoot,
  defineService,
  PoInvocation,
  type PoRootIdentity,
  runCleanups,
} from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  followOptional,
} from '@agimon-ai/po-core/serverPlugin';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { PO_SESSION_GROUP_BRIDGE_CONTRACT, type SessionGroupBridge } from '@agimon-ai/po-network';
import { PO_SESSION_DELIVERY_CONTRACT } from '@agimon-ai/po-session';
import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import { PO_TEAM_INLINE_RESUME_QUERY, PO_TEAM_INLINE_RUN_EVENT } from '@agimon-ai/po-session/delegation';
import { readSavedChildRuns } from '@agimon-ai/po-session/history';
import { buildSubagentEntryMetadata } from '@agimon-ai/po-session/historyQuery';
import { Cause, Effect, Exit, Latch, Path } from 'effect';
import { Digest } from 'effect/crypto';

import type { DiscoveryIo } from '../../../../services/agentProjectRoot';
import type { NativeAsyncJobProjection, TrackedAsyncJob } from '../../../../services/asyncJobTracker';
import { createAwaitedInlineRunner } from '../../../../services/awaitedInlineRun';
import { loadConfig } from '../../../../services/config';
import { getConfigDirName } from '../../../../services/configDir';
import { createDelegationBridge } from '../../../../services/delegationBridge';
import { followDirectRunBackgroundWork } from '../../../../services/directRunBackgroundWork';
import { createHeadlessIntercomTool } from '../../../../services/headlessIntercomTool';
import { createHeadlessSubagentTool } from '../../../../services/headlessSubagentTool';
import { publishTeamLatentOffers } from '../../../../services/latentOffers';
import { createMcpToolCatalog, TEAM_MCP_TOOLS_CONTRACT } from '../../../../services/mcpTools';
import { availableModelInfos } from '../../../../services/modelInfo';
import { storedRunIdentity } from '../../../../services/nativeRunCoordinator';
import { createNativeRunProjection } from '../../../../services/nativeRunProjection';
import {
  type IntercomMessageDetails,
  type NativeTeamTransport,
  TEAM_MESSAGE_CUSTOM_TYPE,
} from '../../../../services/nativeTeamChannel';
import {
  completionIntercomDetails,
  formatCompletionHeadline,
  formatSingleCompletion,
  SUBAGENT_NOTIFY_MESSAGE_TYPE,
} from '../../../../services/notify';
import { homeRuns, runPage } from '../../../../services/runHistory';
import { stopScopeRuns } from '../../../../services/sessionLifecycle';
import { createSessionScope } from '../../../../services/sessionPaths';
import { lastUserRequest } from '../../../../services/sessionSummary';
import { PO_TEAM_AGENT_CONFIG_CONTRACT, TeamAgentConfigService } from '../../../../services/teamAgentConfig';
import { mountTeamCollaboration, pluginCollaborationScope } from '../../../../services/teamCollaboration';
import { createTeamConfig } from '../../../../services/teamConfig';
import { createTeamConfigNamespace } from '../../../../services/teamConfigNamespace';
import { createTeamNamespace } from '../../../../services/teamNamespace';
import { createTeamRosterDelivery, formatTeamRoster } from '../../../../services/teamRoster';
import { createTeamExtensionRuntime } from '../../../../services/teamRuntime';
import { formatTeamContextSnapshot, readActiveTeamSnapshot } from '../../../../services/teamSnapshot';
import { catalogModels, presentCatalog } from '../../../../services/webSubagentCatalog';
import { TeamCatalog } from '../../../../services/workspaceEngine';
import {
  SUBAGENT_CATALOG_TYPE,
  SUBAGENT_RUNS_TYPE,
  type SubagentRun,
  type SubagentRunState,
} from '../../../../types/webSubagents';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const TERMINAL_RUN_STATES = Object.freeze(['completed', 'complete', 'failed', 'stopped', 'paused']);
const HELP_MODE = PO_HELP_WHEN.state['mode'];
const helpActive = (selection: PoHeadlessSelection): boolean => selection.state?.['mode']?.includes(HELP_MODE) === true;

function runState(status: string): SubagentRunState {
  if (status === 'completed' || status === 'complete') return 'done';
  if (status === 'failed') return 'failed';
  if (status === 'stopped' || status === 'paused') return 'stopped';
  if (status === 'queued') return 'queued';
  return 'running';
}

function presentTrackedRun(run: TrackedAsyncJob): SubagentRun | undefined {
  if (!run.agent || !run.status || run.startedAt === undefined) return undefined;
  const lastUpdate = run.updatedAt ?? run.startedAt;
  return {
    runId: run.runId,
    agent: run.agent,
    ...(run.identity === undefined ? {} : { identity: run.identity }),
    ...(run.inline === undefined ? {} : { inline: run.inline }),
    ...(run.purpose ? { purpose: run.purpose } : {}),
    state: runState(run.status),
    rawState: run.status,
    task: run.promptWithheld ? '' : (run.task ?? ''),
    ...(run.promptWithheld ? { promptWithheld: true } : {}),
    cwd: run.cwd ?? '',
    startedAt: run.startedAt,
    ...(TERMINAL_RUN_STATES.includes(run.status) ? { endedAt: lastUpdate } : {}),
    lastUpdate,
    tail: [],
    // ponytail: external CLIs report neither their model nor their effort, and the shipped
    // templates never pass {model}; both stay unreported until a runner reports them.
    canSteer: false,
    ...(run.tokens === undefined ? {} : { tokens: run.tokens }),
    ...(run.currentTool === undefined ? {} : { currentTool: run.currentTool }),
    ...(run.toolCount === undefined ? {} : { toolCount: run.toolCount }),
    ...(run.cost === undefined ? {} : { cost: run.cost }),
    ...(run.summary === undefined ? {} : { summary: run.summary }),
    ...(run.error === undefined ? {} : { error: run.error }),
  };
}

function presentNativeRun(run: NativeAsyncJobProjection): SubagentRun {
  return {
    runId: run.runId,
    agent: run.agent,
    ...(run.identity === undefined ? {} : { identity: run.identity }),
    ...(run.inline === undefined ? {} : { inline: run.inline }),
    ...(run.purpose ? { purpose: run.purpose } : {}),
    ...(run.agentDescription === undefined ? {} : { agentDescription: run.agentDescription }),
    ...(run.agentFilePath === undefined ? {} : { agentFilePath: run.agentFilePath }),
    state: runState(run.status),
    rawState: run.status,
    task: run.task,
    cwd: run.cwd,
    startedAt: run.startedAt,
    ...(TERMINAL_RUN_STATES.includes(run.status) ? { endedAt: run.updatedAt } : {}),
    lastUpdate: run.updatedAt,
    tail: [],
    ...(run.model === undefined ? {} : { model: run.model, modelSource: 'runtime' }),
    ...(run.thinking === undefined ? {} : { thinking: run.thinking }),
    ...(run.tokens === undefined ? {} : { tokens: run.tokens }),
    ...(run.toolCount === undefined ? {} : { toolCount: run.toolCount }),
    ...(run.cost === undefined ? {} : { cost: run.cost }),
    ...(run.summary === undefined ? {} : { summary: run.summary }),
    ...(run.error === undefined ? {} : { error: run.error }),
  };
}

function presentRuns(
  jobs: readonly TrackedAsyncJob[],
  nativeRuns: ReadonlyMap<string, NativeAsyncJobProjection>,
): SubagentRun[] {
  const runs = jobs
    .filter((job) => !job.native)
    .map(presentTrackedRun)
    .filter((run): run is SubagentRun => run !== undefined);
  runs.push(...[...nativeRuns.values()].map(presentNativeRun));
  return runs;
}

const TEAM_COST_STATUS = 'po-team-cost';
const COST_DECIMALS = 6;

function updateTeamCost(
  client: { setStatus(source: string, text: string | undefined): void },
  jobs: readonly TrackedAsyncJob[],
  nativeRuns: ReadonlyMap<string, NativeAsyncJobProjection>,
  costs: Map<string, number>,
  previousText: string | undefined,
  attached: boolean,
  force = false,
): string | undefined {
  const trackedCosts = new Map<string, number>();
  for (const job of jobs) {
    if (job.cost !== undefined && Number.isFinite(job.cost)) trackedCosts.set(job.runId, job.cost);
  }
  for (const [runId, run] of nativeRuns) {
    if (trackedCosts.has(runId) || run.cost === undefined || !Number.isFinite(run.cost)) continue;
    costs.set(runId, run.cost);
  }
  for (const [runId, cost] of trackedCosts) costs.set(runId, cost);

  let total = 0;
  for (const cost of costs.values()) total += cost;
  const text = total > 0 ? String(Number(total.toFixed(COST_DECIMALS))) : undefined;
  if (!force && text === previousText) return previousText;
  if (attached) client.setStatus(TEAM_COST_STATUS, text);
  return text;
}

/** Durable record of each team.run leg, kept for history recovery. */
const INLINE_RESULT_ENTRY_TYPE = 'po-team-run-result';
/** Bound one stored inline output to stay well under the custom entry size limit. */
const MAX_INLINE_RESULT_CHARS = 256 * 1024;

const buildTeamSession = Effect.gen(function* () {
  const host = yield* PoHeadlessHost;
  const serverHost = yield* PO_SERVER_HOST_CONTRACT;
  const pluginScope = yield* PO_SERVER_SCOPE_CONTRACT;
  if (serverHost.context.environment === undefined) {
    throw new Error('Team server plugin requires an admitted session environment.');
  }
  const directEvents = serverHost.context.directEvents;
  if (directEvents === undefined) {
    throw new Error('Team server plugin requires host-owned direct events.');
  }
  const fs = yield* PO_FS_CONTRACT;
  // Keep the model and selection live without changing this mount's session identity.
  /** Parent modes and Plan flavor now, for tagging subagent results with where they were launched. */
  const originContext = (): { modes: string[]; planFlavor?: string } => {
    const modes = [...(execution.selection.state?.['mode'] ?? [])];
    const plan = pluginScope.resolve(PO_PLAN_CONTEXT_CONTRACT)?.snapshot();
    return { modes, ...(plan?.active && plan.flavor ? { planFlavor: plan.flavor } : {}) };
  };
  /** Launch provenance stored with a run, or the parent's modes now for runs that predate it. */
  const detailOrigin = (detail: { originModes?: readonly string[]; planFlavor?: string }) =>
    detail.originModes || detail.planFlavor
      ? { modes: detail.originModes ?? [], ...(detail.planFlavor ? { planFlavor: detail.planFlavor } : {}) }
      : originContext();
  const execution = {
    ...host.context,
    get model() {
      return host.context.model;
    },
    get selection() {
      return host.context.selection;
    },
  };
  const invocation = yield* PoInvocation;
  // The host owns tracing. Legacy observers cannot forward free-form names or attributes.
  const runtimeEvents = new Set([
    'po_team.admission_wait',
    'po_team.admission_timeout',
    'po_team.concurrency_started',
    'po_team.concurrency_finished',
    'po_team.intercom_sent',
    'po_team.steer',
  ]);
  const observe = (event: string): void => {
    void invocation.runExit(Effect.withSpan(Effect.void, event, { captureStackTrace: false }));
  };
  const observeRuntime = (event: string): void => {
    if (runtimeEvents.has(event)) observe(event);
  };
  const environment = serverHost.context.environment;
  const homeDirectory = serverHost.context.homeDirectory ?? environment.HOME;
  if (!homeDirectory) throw new Error('Team session requires an admitted home directory.');
  const warn = (message: string) => serverHost.context.onNotice(message);
  const digest = yield* Digest.Digest;
  const sha256Hex = async (text: string): Promise<string> => {
    const result = await invocation.runExit(digest.digestHex(Digest.sha256, new TextEncoder().encode(text)));
    if (Exit.isFailure(result)) throw new Error('Team digest failed', { cause: Cause.squash(result.cause) });
    return result.value;
  };
  const hostRuntime = pluginScope.resolve(PO_HOST_RUNTIME_CONTRACT);
  const path = yield* Path.Path;
  const discoveryIo: DiscoveryIo = {
    path,
    sha256Hex,
    fs,
    context: BACKGROUND_CONTEXT,
    environment,
    homeDirectory,
    temporaryDirectory: hostRuntime?.temporaryDirectory,
    configDirName: yield* Effect.promise(() => getConfigDirName(path, environment, fs, BACKGROUND_CONTEXT)),
  };
  const sessionConfig = (yield* Effect.promise(() => loadConfig(discoveryIo))).config;
  const catalog = yield* TeamCatalog;
  const storage = yield* PO_SESSION_STORAGE_CONTRACT;
  const agentConfig = new TeamAgentConfigService(discoveryIo, catalog);
  let activityAttached = false;
  let disposing = false;
  let deliveries: Promise<void> = Promise.resolve();
  const questions = new Set<Promise<unknown>>();
  let notifyingIntercom = false;
  type Stop = () => void | Promise<void>;
  const cleanup = (...steps: Stop[]) =>
    Effect.promise(() => {
      disposing = true;
      activityAttached = false;
      return runCleanups(steps, 'Team cleanup failed.');
    });
  const own = (acquire: Effect.Effect<Stop>) => Effect.acquireRelease(acquire, (stop) => cleanup(stop));
  const nativeRunProjection = createNativeRunProjection();
  const modelTiers = () => pluginScope.resolve(PO_MODEL_TIERS_CONTRACT);
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createTeamExtensionRuntime(observeRuntime, {
        invocation,
        environment,
        discoveryIo,
        agentConfig,
        mergeCatalog: catalog.mergeAgentsForScope,
        childSessions: { get: () => pluginScope.resolve(PO_CHILD_SESSION_CONTRACT) },
        nativeRunProjection,
        observe: observeRuntime,
        modelTiers,
      }),
    ),
    (owned) =>
      cleanup(
        () => owned.dispose(),
        () => owned.completionNotifier.dispose(),
        () => deliveries,
        async () => {
          await Promise.allSettled(questions);
        },
        () => owned.nativeRuns.close(),
        () => nativeRunProjection.dispose(execution.sessionId),
        () => owned.asyncJobTracker.stop(),
        () => owned.pollScheduler.stop(),
      ),
  ); // Each run stores the parent modes it launched under, so its result is tagged where it was launched.
  runtime.spawnPlanner.setOriginContext(originContext);

  const scope = createSessionScope(execution.sessionId);
  runtime.management.bindSessionScope(scope);
  yield* Effect.addFinalizer(() => cleanup(() => runtime.management.releaseSessionScope(scope)));
  const jobs = runtime.asyncJobTracker.forSession(execution.sessionId, scope);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      let stoppedRuns: Awaited<ReturnType<typeof stopScopeRuns>> | undefined;
      const outcome = yield* Effect.exit(
        cleanup(async () => {
          // Ordinary native runs remain resumable; the awaited runner owns cancellation.
          stoppedRuns = await stopScopeRuns({
            reason: 'headless session ended',
            jobs: jobs.list(),
            stop: (runId, reason) => runtime.management.stop(runId, reason),
          });
        }),
      );
      yield* Effect.withSpan(Effect.void, 'po_team.session_finished', {
        attributes: {
          'team.stopped_count': stoppedRuns?.stopped.length ?? 0,
          'team.unstoppable_count': stoppedRuns?.unstoppable.length ?? 0,
          outcome: stoppedRuns && !stoppedRuns.unstoppable.length ? 'stopped' : 'degraded',
        },
        captureStackTrace: false,
      }).pipe(Effect.ignoreCause);
      yield* outcome;
    }),
  );
  const awaitedInline = createAwaitedInlineRunner({
    sha256Hex,
    warn,
    execution,
    planner: runtime.spawnPlanner,
    coordinator: runtime.nativeRuns,
    config: sessionConfig,
    emit: (event) => pluginScope.emit(PO_TEAM_INLINE_RUN_EVENT, event),
    // An undefined answer means no earlier run to resume.
    previousRun: (sessionId, promptHash) => pluginScope.ask(PO_TEAM_INLINE_RESUME_QUERY, { sessionId, promptHash }),
    // One canonical subagent:result per team.run leg, tagged with the modes active when it finished.
    recordResult: async (leg) => {
      if (!execution.session.appendCustomEntryOnce) return;
      const origin = originContext();
      const output = leg.output.length > MAX_INLINE_RESULT_CHARS;
      await execution.session.appendCustomEntryOnce(
        INLINE_RESULT_ENTRY_TYPE,
        {
          runId: leg.runId,
          invocationId: leg.invocationId,
          agent: 'inline',
          status: leg.status,
          // safety-cap: bound inline subagent leg snapshot stored in session state
          task: leg.task.slice(0, 4096),
          // safety-cap: bound inline subagent output snapshot
          output: output ? leg.output.slice(0, MAX_INLINE_RESULT_CHARS) : leg.output,
          ...(output ? { truncated: true } : {}),
          ...(leg.error === undefined ? {} : { error: leg.error }),
          resumed: leg.resumed,
        },
        'team-run:' + leg.runId + ':' + leg.invocationId,
        undefined,
        {
          metadata: buildSubagentEntryMetadata({
            source: 'po-team',
            deliveryKind: 'inline',
            primaryResult: true,
            agent: 'inline',
            status: leg.status,
            runId: leg.runId,
            leg: leg.invocationId,
            subject: leg.task,
            ...origin,
          }),
        },
      );
    },
  });
  yield* Effect.addFinalizer(() => cleanup(() => awaitedInline.close()));
  const bridge = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createDelegationBridge({
        warn,
        invocation,
        planner: runtime.spawnPlanner,
        management: runtime.management,
        waiter: runtime.subagentWaiter,
        scheduler: runtime.pollScheduler,
        tracker: runtime.asyncJobTracker,
        loadConfig: () => sessionConfig,
        readTranscript: (sessionId, runId, limit) => runtime.nativeRuns.readTranscript(sessionId, runId, limit),
        canResume: () => runtime.nativeRuns.canResume(),
      }),
    ),
    (bridge) =>
      cleanup(
        () => bridge.abandonAll(),
        () => runtime.capabilityPolicies.clear(),
      ),
  );
  const nativeRuns = new Map<string, NativeAsyncJobProjection>();
  const childCosts = new Map<string, number>();
  let costText: string | undefined;
  let currentRuns: SubagentRun[] = [];
  const publishRunSnapshot = (): void => {
    if (disposing) return;
    // Stopping a child reports here after host access is revoked but before the finalizer sets `disposing`. Throwing
    // would strand that run before it settles. Only revoked access is handled; failures from publish itself surface.
    let publish: typeof directEvents.publish;
    try {
      publish = directEvents.publish.bind(directEvents);
    } catch (error) {
      if (error instanceof Error && error.message === 'Host activation ended.') return;
      throw error;
    }
    currentRuns = presentRuns(jobs.list(), nativeRuns);
    publish(SUBAGENT_RUNS_TYPE, execution.sessionId, {
      ...runPage(currentRuns),
      home: homeRuns(currentRuns),
    });
  };
  const publishCost = (force = false): void => {
    costText = updateTeamCost(execution.client, jobs.list(), nativeRuns, childCosts, costText, activityAttached, force);
  };
  const unsubscribeCostTracker = runtime.asyncJobTracker.subscribe(execution.sessionId, () => {
    publishCost();
    publishRunSnapshot();
  });
  yield* Effect.addFinalizer(() => cleanup(unsubscribeCostTracker));
  const unsubscribeCostNative = nativeRunProjection.subscribe(execution.sessionId, (runs) => {
    nativeRuns.clear();
    for (const run of runs) nativeRuns.set(run.runId, run);
    publishCost();
    publishRunSnapshot();
  });
  yield* Effect.addFinalizer(() => cleanup(unsubscribeCostNative));
  // Seed the channel so clients learn "no runs" instead of waiting on a change that never comes.
  publishRunSnapshot();

  // Three jobs the Pi extension gets from one `ExtensionAPI.sendMessage`, which a
  // headless session has to do by hand:
  //
  //   toast      `client.notify` - operator-facing only. It writes a
  //              `po-notification` custom entry whose body is flattened to a
  //              single line and capped at 4096 characters, and the model never
  //              sees custom entries. So it gets a headline, not the result.
  //   transcript `session.appendCustomEntry` - the durable record, under the
  //              same custom type the TUI renderer uses, with the full
  //              multi-line content and the structured details.
  //   wake       Admit each run separately even when the transcript groups results.
  //              Queue a peer follow-up behind active work. Admission wakes
  //              an idle agent, unlike the enqueue-only session.prompt.
  //
  // Serialised through one tail promise. Failures bypass the notifier's batcher
  // (`services/notify`), so two runs failing in the same tick produce two
  // deliveries; sequencing them keeps each one observing settled lane state.
  // The toast is best-effort and at most one is outstanding, so a stalled client never holds admission.
  let notifyingCompletion = false;
  runtime.completionNotifier.attachHost({
    sendMessage: (message, options) => {
      if (disposing) return Promise.reject(new Error('Team session is disposing.'));
      const details = message.details ?? [];
      const headline = details.length > 0 ? formatCompletionHeadline(details) : message.content;
      const failed = details.some((detail) => detail.status !== 'completed');
      const delivery = deliveries.then(async () => {
        if (!notifyingCompletion) {
          notifyingCompletion = true;
          void Promise.resolve()
            .then(() => execution.client.notify({ body: headline, level: failed ? 'warning' : 'info' }))
            .catch(() => warn('Could not display a subagent completion.'))
            .finally(() => {
              notifyingCompletion = false;
            });
        }
        // The wake message of each run is its canonical subagent:result. Runs no wake will admit
        // (`triggerTurn: false`) get it from this journal instead, named by run tags.
        const unwoken = details.filter((detail) => options?.triggerTurn === false || detail.triggerTurn === false);
        const first = details[0];
        await execution.session.appendCustomEntry(
          SUBAGENT_NOTIFY_MESSAGE_TYPE,
          { content: message.content, details },
          {
            metadata: buildSubagentEntryMetadata({
              source: 'po-team',
              deliveryKind: 'background',
              primaryResult: unwoken.length > 0,
              ...(details.length === 1 && first
                ? { agent: first.agent, status: first.status, runId: first.runId, leg: first.leg }
                : {}),
              ...(unwoken.length > 0 ? { runIds: unwoken.map((detail) => detail.runId) } : {}),
              ...(first ? detailOrigin(first) : originContext()),
            }),
          },
        );
        // `triggerTurn: false` has no faithful headless mapping: there is no
        // way to put text in model context without starting or joining a turn
        // (`appendCustomEntry` is journal-only). Keep today's behaviour - the
        // operator sees it, the model does not wake - rather than guessing.
        if (options?.triggerTurn === false) return;
        // A retry may group runs differently. Key admission by the run and its leg, never the batch.
        const outcomes: boolean[] = [];
        for (const detail of details) {
          if (detail.triggerTurn === false) {
            outcomes.push(true);
            continue;
          }
          const requestId = `subagent-report:${detail.runId}${detail.leg ? `:${detail.leg}` : ''}`;
          const text = formatSingleCompletion(detail);
          const metadata = buildSubagentEntryMetadata({
            source: 'po-team',
            deliveryKind: 'background',
            primaryResult: true,
            agent: detail.agent,
            status: detail.status,
            runId: detail.runId,
            leg: detail.leg,
            requestId,
            ...detailOrigin(detail),
          });
          try {
            if (execution.session.admitMessage) {
              await execution.session.admitMessage(
                {
                  type: TEAM_MESSAGE_CUSTOM_TYPE,
                  text,
                  display: true,
                  details: completionIntercomDetails(detail, requestId),
                  metadata,
                },
                'followUp',
                requestId,
                undefined,
                { peerQueued: true },
              );
            } else {
              if (!execution.session.admitPrompt) throw new Error('The session cannot admit a completion prompt.');
              await execution.session.admitPrompt(text, 'followUp', undefined, requestId, undefined, {
                metadata,
                peerQueued: true,
              });
            }
            outcomes.push(true);
          } catch {
            warn('Could not admit a subagent completion. The claim is retained for retry.');
            outcomes.push(false);
          }
        }
        return outcomes;
      });
      // A failed transcript write must not poison the next delivery.
      deliveries = delivery.then(
        () => undefined,
        () => undefined,
      );
      return delivery;
    },
  });
  // Question admission is independent of the completion tail. Only one best-effort
  // toast can be outstanding; a stuck client cannot hold admission or shutdown.
  const notifyIntercom = (text: string) => {
    if (disposing || notifyingIntercom) return;
    notifyingIntercom = true;
    void Promise.resolve()
      .then(() => execution.client.notify({ body: text, level: 'info' }))
      .catch(() => warn('Could not display the admitted Team message.'))
      .finally(() => {
        notifyingIntercom = false;
      });
  };
  /** Child intercom messages: tagged subagent:intercom and intercom:<kind>, never subagent:result. */
  const intercomMetadata = (details: unknown) => {
    const value = (details && typeof details === 'object' ? details : {}) as Record<string, unknown>;
    const from = value['from'] && typeof value['from'] === 'object' ? (value['from'] as Record<string, unknown>) : {};
    const text = (field: unknown) => (typeof field === 'string' ? field : undefined);
    return buildSubagentEntryMetadata({
      source: 'po-team',
      deliveryKind: 'intercom',
      primaryResult: false,
      intercomKind: text(value['kind']) ?? 'send',
      from: text(from['agent']) ?? text(from['identity']) ?? text(value['agent']),
      runId: text(from['runId']) ?? text(value['runId']),
      requestId: text(value['requestId']),
      ...originContext(),
    });
  };
  const transport: NativeTeamTransport = {
    sendMessage: (message, options) => {
      if (disposing) return Promise.reject(new Error('Team session is disposing.'));
      const text =
        typeof message.content === 'string'
          ? message.content
          : message.content.map((part) => ('text' in part ? part.text : '[image]')).join('\n');
      const deliveryMode = options?.deliverAs === 'steer' ? 'steer' : 'followUp';
      const entryOptions = deliveryMode === 'followUp' ? { peerQueued: true } : undefined;
      const details = message.details;
      if (
        options?.triggerTurn !== false &&
        details &&
        typeof details === 'object' &&
        'kind' in details &&
        details.kind === 'ask'
      ) {
        if (!('requestId' in details) || typeof details.requestId !== 'string' || !details.requestId.trim())
          return Promise.reject(new Error('Intercom question needs a request ID.'));
        const key = details.requestId;
        const admitted = Promise.resolve().then(async () => {
          if (!execution.session.admitMessage) throw new Error('The session cannot admit an intercom message.');
          if (!unregisterQuestions) throw new Error('Team question authority is unavailable.');
          const receipt = await execution.session.admitMessage(
            {
              type: message.customType,
              text,
              display: message.display,
              details,
              metadata: intercomMetadata(details),
            },
            deliveryMode,
            key,
            'team:' + key,
            entryOptions,
          );
          const evidence = receipt?.heldAtAdmission ? { heldAtAdmission: receipt.heldAtAdmission } : undefined;
          notifyIntercom(text);
          return evidence;
        });
        questions.add(admitted);
        return admitted.finally(() => questions.delete(admitted));
      }
      const delivery = deliveries.then(async () => {
        if (options?.triggerTurn === false) return notifyIntercom(text);
        const direct = details as IntercomMessageDetails | undefined;
        if (!execution.session.admitMessage) throw new Error('The session cannot admit an intercom message.');
        await execution.session.admitMessage(
          {
            type: message.customType,
            text,
            display: message.display,
            details: message.details,
            metadata: intercomMetadata(message.details),
          },
          deliveryMode,
          // A restored channel has lost its in-memory send receipts. Keep retries on the same admission.
          direct?.kind === 'send' ? 'team-send:' + direct.from.runId + ':' + direct.requestId : undefined,
          undefined,
          entryOptions,
        );
        notifyIntercom(text);
      });
      deliveries = delivery.catch(() => undefined);
      return delivery;
    },
  };
  const channel = runtime.teamChannel.createHeadlessRuntime(transport);
  const unregisterQuestions = execution.session.registerInputAuthority?.(
    'team',
    (id) => !disposing && channel.hasPendingQuestion?.(id) === true,
  );
  if (unregisterQuestions) yield* Effect.addFinalizer(() => Effect.sync(unregisterQuestions));
  yield* Effect.addFinalizer(() =>
    cleanup(
      () => channel.dispose(),
      () => execution.client.setStatus(TEAM_COST_STATUS, undefined),
    ),
  );
  // Peers are queried only on demand and never injected into an ordinary session's roster.
  // Narrow exception: a coordinator's job is to know the sessions it coordinates, so its roster lists the local
  // peers the host already lets it message (its workspace; the home coordinator also other coordinators), capped,
  // timestamp-free and quoted as data. Group-bridge peers stay out, as they do for every other session.
  let sessionGroupBridge: SessionGroupBridge | undefined;
  const listPeers = () => [
    ...(serverHost.context.sessionCommunication?.listPeers?.() ?? []),
    ...(sessionGroupBridge?.peersFor(execution.sessionId) ?? []),
  ];
  const sessionContext = serverHost.context.sessionContext;
  const isCoordinator = sessionContext?.provenance === COORDINATOR_SESSION_PROVENANCE;
  const coordinatorScope = `workspace "${(sessionContext?.workspaceRoot ?? execution.cwd).split(/[\\/]/u).filter(Boolean).pop() ?? ''}"`;
  const roster = createTeamRosterDelivery(
    () =>
      formatTeamRoster({
        groups: serverHost.context.sessionCommunication?.groups ?? [],
        members: readActiveTeamSnapshot(channel)?.members ?? [],
        ...(isCoordinator
          ? {
              coordinator: {
                scope: coordinatorScope,
                peers: serverHost.context.sessionCommunication?.listPeers?.() ?? [],
              },
            }
          : {}),
      }),
    (message) => serverHost.context.onNotice(message),
  );
  let publishedSummary: string | undefined;
  /** Publishes the last user request as this session's summary, only when it changed. */
  const publishSummary = async (): Promise<void> => {
    if (serverHost.context.publishSummary === undefined) return;
    // ponytail: a deterministic excerpt of the last user request; upgrade to an LLM summary if users find it too thin.
    const summary = await lastUserRequest(execution.session);
    if (summary === undefined || summary === publishedSummary) return;
    publishedSummary = summary;
    serverHost.context.publishSummary(summary);
  };
  // With code mode bound, po-session's network namespace owns session messaging and intercom keeps the team.
  let networkBound = false;
  const intercom = createHeadlessIntercomTool(channel, {
    viaNetwork: () => networkBound,
    sessionId: execution.sessionId,
    name: () => serverHost.context.sessionCommunication?.sessionName,
    peers: listPeers,
    canCommunicate: (id) =>
      id.startsWith('peer/')
        ? sessionGroupBridge?.metadataFor(execution.sessionId, id) !== undefined
        : serverHost.context.sessionService?.canCommunicate?.(execution.sessionId, id) === true,
    metadataFor: (id) => sessionGroupBridge?.metadataFor(execution.sessionId, id),
    delivery: () => pluginScope.resolve(PO_SESSION_DELIVERY_CONTRACT),
  });
  const subagent = createHeadlessSubagentTool(runtime, execution, sessionConfig, modelTiers);
  const publishCatalog = async (): Promise<void> => {
    if (!activityAttached) return;
    try {
      const discovered = (await runtime.discovery.discover(execution.cwd, 'both')).agents;
      const models = (await runtime.agentConfig.currentOrUndefined())?.models ?? [];
      if (!activityAttached) return;
      directEvents.publish(SUBAGENT_CATALOG_TYPE, execution.sessionId, {
        cwd: execution.cwd,
        agents: presentCatalog(discovered),
        models: catalogModels(discovered, [...models]),
      });
    } catch (error) {
      const warning = error instanceof Error ? error.message : String(error);
      if (!activityAttached) {
        // No activity to show it on; keep the failure in telemetry instead.
        observe('po_team.catalog_failed');
        return;
      }
      directEvents.publish(SUBAGENT_CATALOG_TYPE, execution.sessionId, {
        cwd: execution.cwd,
        agents: [],
        models: [],
        warning,
      });
    }
  };
  const activity: PoHeadlessActivity = {
    name: '@agimon-ai/po-team',
    async start(activityContext) {
      if (disposing) throw new Error('Team session is disposing.');
      activityAttached = true;
      publishCost(true);
      publishRunSnapshot();
      await publishCatalog();
      try {
        if (disposing) throw new Error('Team session is disposing.');
        channel.bindMainSession(activityContext.sessionId);
        return () => {
          if (!activityAttached) return;
          activityAttached = false;
          channel.dispose();
          execution.client.setStatus(TEAM_COST_STATUS, undefined);
        };
      } catch (error) {
        activityAttached = false;
        execution.client.setStatus(TEAM_COST_STATUS, undefined);
        throw error instanceof Error ? error : new Error('Failed to bind the main Team session', { cause: error });
      }
    },
  };

  /**
   * Re-attaches the runs this session stored before a restart. Called from `session_ready`, after parent
   * tool admission and before the Harness resumes: a running child gets its lane and intercom back first, and
   * a finished one reports its completion now.
   */
  const restoreRuns = async (): Promise<void> => {
    const report = (subject: string, error: unknown) =>
      execution.client.notify({
        body: `${subject}: ${error instanceof Error ? error.message : String(error)}`,
        level: 'warning',
      });
    let stored: Awaited<ReturnType<NonNullable<PoChildSessionService['stored']>>> = [];
    try {
      stored = (await pluginScope.resolve(PO_CHILD_SESSION_CONTRACT)?.stored?.()) ?? [];
    } catch (error) {
      await report('Stored subagent runs could not be read', error);
    }
    let restored = 0;
    for (const run of stored) {
      const identity = storedRunIdentity(run);
      const intercom =
        run.settled || identity?.awaited || run.request.meta?.purpose === 'background-review'
          ? undefined
          : runtime.teamChannel.createNativeChildIntercom({
              rootSessionId: run.request.scope.rootSessionId,
              agent: run.request.agent,
              ...(identity ? { identity: identity.identity, inline: identity.inline } : {}),
              runId: run.request.runId,
              task: { id: run.request.runId, subject: run.request.task },
            });
      try {
        const adopt = () => runtime.nativeRuns.restore(run.request.parentSessionId, run, intercom);
        const requestId = identity?.teamTask?.requestId;
        if (requestId && run.request.meta?.leg === undefined && run.request.parentSessionId === execution.sessionId) {
          await bridge.restore(
            pluginScope,
            { sessionId: execution.sessionId, sessionScope: scope },
            requestId,
            run.request.runId,
            adopt,
          );
        } else {
          await adopt();
        }
        restored += 1;
      } catch (error) {
        intercom?.dispose?.();
        await report(`Subagent run ${run.request.runId} could not resume`, error);
      }
    }
    // A session rebuilt from storage, such as after an idle release, lists its finished runs again.
    if (pluginScope.resolve(PO_CHILD_SESSION_CONTRACT)?.finished) {
      try {
        await runtime.nativeRuns.showFinished(execution.sessionId);
      } catch (error) {
        await report('Finished subagent runs could not be listed', error);
      }
    }
    void invocation.runExit(
      Effect.withSpan(Effect.void, 'po_team.runs_restored', {
        attributes: { 'team.restored_count': restored },
        captureStackTrace: false,
      }),
    );
  };

  yield* own(
    Effect.sync(() =>
      pluginScope.follow(PO_SESSION_GROUP_BRIDGE_CONTRACT, (bridgeService) => {
        sessionGroupBridge = bridgeService;
        return () => {
          if (sessionGroupBridge === bridgeService) sessionGroupBridge = undefined;
        };
      }),
    ),
  );
  // po-network normally owns PO_BACKGROUND_WORK_CONTRACT; follow it without claiming ownership so
  // late bind/unbind works and standalone sessions still fall back to a local coordinator.
  yield* own(
    Effect.sync(() => followDirectRunBackgroundWork(pluginScope, execution.sessionId, runtime.asyncJobTracker, bridge)),
  );
  yield* own(
    Effect.promise(() =>
      mountTeamCollaboration(pluginCollaborationScope(pluginScope), {
        session: {
          sessionId: execution.sessionId,
          sessionScope: scope,
          cwd: execution.cwd,
          environment,
          availableModels: () => availableModelInfos(execution),
          repoRoot: execution.repoRoot,
          get parentSelection() {
            return execution.selection;
          },
          get parentModel() {
            return execution.model;
          },
          reportWarning: (body) => execution.client.notify({ body, level: 'warning' }),
          captureForkSource: () => execution.session.forkSource?.(),
        },
        directRunTracker: runtime.asyncJobTracker,
        delegation: bridge,
        policies: runtime.capabilityPolicies,
        observeDelegation: ({ kind }) =>
          observe(kind === 'started' ? 'po_team.child_started' : `po_team.delegation_${kind}`),
        manageBackgroundWork: false,
      }),
    ),
  );
  let hasIsolate = false;
  let restriction: { dispose(): void } | undefined;
  const syncRestriction = () => {
    if (networkBound && hasIsolate) {
      restriction ??= host.registerToolRestriction({ excludedTools: ['subagent', 'intercom'] });
    } else {
      const previous = restriction;
      restriction = undefined;
      previous?.dispose();
    }
  };
  yield* own(
    Effect.sync(() =>
      pluginScope.follow(PO_ISOLATE_CONTRACT, (isolate) => {
        hasIsolate = !!isolate;
        syncRestriction();
        return () => {
          hasIsolate = false;
          syncRestriction();
        };
      }),
    ),
  );
  yield* own(
    Effect.sync(() =>
      pluginScope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = new AbortController();
        const config = createTeamConfig({
          hostConfig: () =>
            pluginScope.resolve(PO_SAVED_CONFIG_CONTRACT)?.host ?? pluginScope.resolve(PO_HOST_CONFIG_CONTRACT),
          workspaceConfig: () =>
            pluginScope.resolve(PO_SAVED_CONFIG_CONTRACT)?.workspace ??
            pluginScope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
          io: discoveryIo,
          discovery: runtime.discovery,
          cwd: execution.cwd,
          workspaceRoot: execution.repoRoot,
          configRoot: execution.configRoot,
          configEnvironment: execution.configEnvironment,
          configHomeDirectory: execution.configHomeDirectory,
          effective: () => runtime.agentConfig.currentOrUndefined(),
          availableModels: () => availableModelInfos(execution),
        });
        const teamConfigNamespace = createTeamConfigNamespace({
          sessionId: execution.sessionId,
          config,
          translate: (key, fallback, vars) =>
            pluginScope
              .resolve(PO_LANG_CONTRACT)
              ?.t(pluginScope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
            formatMessage(fallback, vars),
          assertAvailable: () => {
            binding.signal.throwIfAborted();
            host.assertActive('@agimon-ai/po-team');
            if (disposing) throw new Error('Team session is disposing.');
            if (!helpActive(execution.selection)) throw new Error('teamConfig needs Help mode.');
          },
        });
        const registration = codemode.register(
          '@agimon-ai/po-team',
          createTeamNamespace(
            {
              signal: binding.signal,
              sessionId: execution.sessionId,
              channel,
              jobs,
              run: (input, signal) => awaitedInline.run(input, signal),
              callTool: (name, params, operationId, signal) =>
                // Each tool validates its own params, as it does for a direct call.
                (name === 'subagent' ? subagent : (intercom as PoHeadlessTool)).execute(
                  operationId,
                  params as never,
                  signal,
                  undefined,
                  codemodeToolContext(execution),
                ),
              assertAvailable: () => {
                binding.signal.throwIfAborted();
                host.assertActive('@agimon-ai/po-team');
                if (disposing) throw new Error('Team session is disposing.');
              },
            },
            pluginScope.resolve(PO_ISOLATE_CONTRACT)?.liveObjects !== true,
          ),
        );
        let admin: { dispose(): void } | undefined;
        let stopLatent: (() => void) | undefined;
        const detach = () => {
          binding.abort(new Error('Team session is disposing.'));
          networkBound = false;
          try {
            syncRestriction();
          } finally {
            try {
              stopLatent?.();
            } finally {
              try {
                admin?.dispose();
              } finally {
                registration.dispose();
              }
            }
          }
        };
        try {
          admin = codemode.register('@agimon-ai/po-team', {
            ...teamConfigNamespace,
            when: PO_HELP_WHEN,
          });
          stopLatent = publishTeamLatentOffers(pluginScope, config, () => execution.selection);
          networkBound = true;
          syncRestriction();
          return detach;
        } catch (error) {
          detach();
          throw error;
        }
      }),
    ),
  );
  yield* own(
    Effect.sync(() =>
      pluginScope.follow(PO_CONFIG_CONTRACT, (config) => {
        const unbind = runtime.agentConfig.bind(() => config.getSnapshot());
        void publishCatalog();
        return unbind;
      }),
    ),
  );
  yield* own(
    Effect.sync(() =>
      followOptional({
        scope: pluginScope,
        packageName: '@agimon-ai/po-mcp',
        load: () => import('@agimon-ai/po-mcp/mcpToolResolver'),
        contract: (module) => module.PO_MCP_TOOL_RESOLVER_CONTRACT,
        attach: (resolver) => runtime.mcpToolResolver.bind(resolver),
      }),
    ),
  );
  yield* own(
    Effect.sync(() =>
      pluginScope.follow(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, (contributions) => {
        const registration = contributions.register({
          source: '@agimon-ai/po-team',
          id: 'runtime',
          label: 'Team',
          order: 200,
          snapshot: () => formatTeamContextSnapshot(readActiveTeamSnapshot(channel)),
        });
        return () => registration.dispose();
      }),
    ),
  );
  const activityRegistration = host.registerActivity(activity);
  yield* Effect.addFinalizer(() => cleanup(() => activityRegistration.dispose()));
  // The session owns scheduler startup and teardown.
  // Without this the delegation bridge's progress subscription never ticks
  // and `scheduler.wake()` is a no-op, so the pre-timeout nudge a long
  // delegation gets in the TUI never fires headless. The finalizer below
  // stops it again.
  runtime.pollScheduler.start();
  yield* Effect.addFinalizer(() => cleanup(() => roster.dispose()));

  // Cold starts must await restoration in session_ready, before Core resumes children.
  // Hot mounts instead observe admission on an already running parent.
  let restoration: Promise<void> | undefined;
  const restoreOnce = () => (restoration ??= restoreRuns());
  const background = invocation.background;
  const admissionReady = Latch.makeUnsafe();
  if (background) {
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* admissionReady.await;
        if (background.signal.aborted || disposing) return;
        const aborted = Effect.callback<void>((resume) => {
          const onAbort = () => resume(Effect.interrupt);
          background.signal.addEventListener('abort', onAbort, { once: true });
          return Effect.sync(() => background.signal.removeEventListener('abort', onAbort));
        });
        yield* Effect.raceFirst(background.ready, aborted);
        if (!background.signal.aborted && !disposing) {
          void restoreOnce();
        }
      }),
    );
  }
  const restoreWhenActive = () => {
    if (!background) {
      void restoreOnce();
      return;
    }
    admissionReady.openUnsafe();
  };
  const stopAdmission = host.context.session?.onAdmissionReady?.(restoreWhenActive);
  if (stopAdmission) yield* Effect.addFinalizer(() => cleanup(stopAdmission));
  roster.attach(execution.session);
  void roster.sync();
  yield* Effect.withSpan(Effect.void, 'po_team.session_started', {
    attributes: {
      'team.root_session': resolveRootSessionId(execution.sessionId, environment) === execution.sessionId,
    },
    captureStackTrace: false,
  }).pipe(Effect.ignoreCause);

  return {
    runtime,
    childLabels: { labelFor: (runId: string) => nativeRuns.get(runId)?.identity },
    mcpTools: createMcpToolCatalog([intercom, subagent]),
    sessionConfig,
    execution,
    scope,
    jobs,
    bridge,
    channel,
    intercom,
    directEvents,
    environment,
    restoreRuns: restoreOnce,
    readRuns: () => currentRuns,
    readPreview: sessionContext
      ? async () =>
          catalog.previewChildRuns(
            await readSavedChildRuns(storage, {
              sessionId: execution.sessionId,
              workspaceId: sessionContext.workspaceId,
              workspaceRoot: sessionContext.checkoutRoot,
              groupingRoot: sessionContext.workspaceRoot,
            }),
          )
      : undefined,
    modelTiers,
    roster,
    publishSummary,
  };
});

const ROOT_ID = '@agimon-ai/po-team/session';
const team = Effect.suspend(
  (): Effect.Effect<Effect.Success<typeof buildTeamSession>, never, PoRootIdentity<typeof ROOT_ID>> => root.tag,
);
const root = defineRoot(buildTeamSession, {
  id: ROOT_ID,
  // The session registry accepts only one live owner of the input authority.
  exclusive: true,
  inject: [
    PoHeadlessHost,
    PO_SERVER_HOST_CONTRACT,
    PO_SERVER_SCOPE_CONTRACT,
    PO_FS_CONTRACT,
    PO_SESSION_STORAGE_CONTRACT,
    TeamCatalog,
  ],
  services: [
    defineService(
      PO_TEAM_AGENT_CONFIG_CONTRACT,
      Effect.map(team, (session) => session.runtime.agentConfig),
    ),
    defineService(
      PO_CHILD_SESSION_LABELS_CONTRACT,
      Effect.map(team, (session) => session.childLabels),
    ),
    defineService(
      TEAM_MCP_TOOLS_CONTRACT,
      Effect.map(team, (session) => session.mcpTools),
    ),
  ],
});

/** What the Team session root shares with the routed surfaces beneath it. */
export default root;
