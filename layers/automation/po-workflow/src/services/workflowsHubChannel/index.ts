import { HOME_ENTITY_LIMIT, type HomeProjection, type HomeEntity } from '@agimon-ai/po-core/hubChannel';
import type {
  PoHubChannel,
  PoHubChannelConnection,
  PoHubChannelSource,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { STOPPED_WHILE_WAITING } from '../../constants/workflow';
import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import {
  presentWorkflowRuns,
  projectStepScopedRun,
  ranStepOf,
  runBelongsToSession,
  runLaunchedBySession,
  type ParsedWorkflowRun,
} from '../../services/workflowRuns';
import { readWorkflowRuns, type ReadWorkflowRunsOptions } from '../../services/workflowWatcher';
import {
  STEP_SESSION_REF_KIND,
  WORKFLOW_RUNS_TYPE,
  type WorkflowRunView,
  type WorkflowRunsPayload,
} from '../../types/webWorkflows';
import { stopParkedRuns } from '../runResume';
import type { StepApprovals } from '../stepExecutor/type';
import { workflowRunLocations } from '../workflowArtifacts';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowsChannelOptions {
  runtime?: WorkflowRuntimeContext;
  /** The host's approval queue, so a removed workflow session's parked steps take back their requests. */
  approvals?: () => Pick<StepApprovals, 'abandon'> | undefined;
  /** Injectable live-session check for computing ownerLive on published runs. */
  isLiveSession?: (sessionId: string) => boolean;
  /** Injectable durable initial snapshot reader for tests. */
  read?: (options: ReadWorkflowRunsOptions) => ParsedWorkflowRun[] | Promise<ParsedWorkflowRun[]>;
}

function isWorkflowRunsPayload(value: unknown): value is WorkflowRunsPayload {
  return typeof value === 'object' && value !== null && Array.isArray((value as { runs?: unknown }).runs);
}

function stepSessionIds(runs: readonly WorkflowRunView[]): Set<string> {
  const ids = new Set<string>();
  for (const run of runs)
    for (const job of run.jobs)
      for (const step of job.steps) if (step.ref?.kind === STEP_SESSION_REF_KIND) ids.add(step.ref.id);
  return ids;
}

/**
 * The workflow runs data channel. Durable registry state seeds each session
 * once; subsequent updates arrive through the host-owned direct event bus.
 *
 * A session sees the runs it owns and, beside them, the runs it handed to its
 * own workflow sessions, so its Activity rows can open each one. Those come
 * from the owners' updates, routed here by the launcher stamp on each run, and
 * from the registry for workflow sessions that are no longer live.
 *
 * A session a run's step ran as also gets that run, apart as `parentRuns`, so
 * the step can show where it belongs without listing the run as its own.
 */
export function createWorkflowsChannel(options: WorkflowsChannelOptions = {}): PoHubChannel {
  if (options.read === undefined && options.runtime === undefined)
    throw new WorkflowConfigurationError({ message: 'Workflow runs require an injected runtime.' });
  const read = options.read ?? ((input: ReadWorkflowRunsOptions) => readWorkflowRuns(options.runtime!, input));
  return {
    frameType: WORKFLOW_RUNS_TYPE,
    perConnection: true,
    start(host) {
      const scopes = new Map<string, PoHubSessionScope>();
      const latest = new Map<string, WorkflowRunsPayload>();
      const subscriptions = new Map<string, () => void>();
      /** Each session's own runs, as it last reported them. */
      const own = new Map<string, readonly WorkflowRunView[]>();
      /** Launcher, then owning workflow session, then the runs one handed the other. */
      const delegated = new Map<string, Map<string, readonly WorkflowRunView[]>>();
      /** Step session, then owning session, then the owner's runs a step of it ran in. */
      const stepOf = new Map<string, Map<string, readonly WorkflowRunView[]>>();

      const isOwnerLive = (ownerSessionId: string): boolean =>
        options.isLiveSession ? options.isLiveSession(ownerSessionId) : scopes.has(ownerSessionId);

      const withOwnerLive = (list: WorkflowRunView[]): WorkflowRunView[] =>
        list.map((run) =>
          run.ownerSessionId === undefined ? run : { ...run, ownerLive: isOwnerLive(run.ownerSessionId) },
        );

      const projectRunForConnection = (
        run: WorkflowRunView,
        viewerSessionId: string,
        connection?: PoHubChannelConnection,
      ): WorkflowRunView => {
        const owner = run.ownerSessionId;
        const isOwnerView = owner !== undefined && owner === viewerSessionId;
        const canInteractOwner =
          connection === undefined
            ? true
            : connection.isHostOwner === true || (owner !== undefined && connection.canInteract?.(owner) === true);
        const canControl = isOwnerView && canInteractOwner;
        if (canControl) return { ...run, canControl: true };
        const { prompt: _prompt, wakeBlockedReason: _wakeBlockedReason, ...redacted } = run;
        return { ...redacted, canControl: false };
      };

      const projectPayload = (
        sessionId: string,
        payload: WorkflowRunsPayload,
        connection?: PoHubChannelConnection,
      ): WorkflowRunsPayload => ({
        runs: payload.runs.map((run) => projectRunForConnection(run, sessionId, connection)),
        ...(payload.parentRuns === undefined || payload.parentRuns.length === 0
          ? {}
          : { parentRuns: payload.parentRuns.map((run) => projectStepScopedRun(run, sessionId)) }),
      });

      const publish = (sessionId: string): void => {
        if (!scopes.has(sessionId)) return;
        const handed = [...(delegated.get(sessionId)?.values() ?? [])].flat();
        // A launcher also lists what it launched; the owner's copy is the live one, so it wins.
        const byRun = new Map<string, WorkflowRunView>();
        const key = (run: WorkflowRunView): string => run.runId ?? `${run.workspace}/${run.routeKey ?? run.runKey}`;
        for (const run of [...(own.get(sessionId) ?? []), ...handed]) byRun.set(key(run), run);
        const parents = [...(stepOf.get(sessionId)?.values() ?? [])].flat().filter((run) => !byRun.has(key(run)));
        const now = Date.now();
        const payload: WorkflowRunsPayload = {
          runs: withOwnerLive(presentWorkflowRuns([...byRun.values()], now)),
          ...(parents.length === 0 ? {} : { parentRuns: withOwnerLive(presentWorkflowRuns(parents, now)) }),
        };
        latest.set(sessionId, payload);
        host.publish(sessionId, projectPayload(sessionId, payload, undefined));
      };

      const republishLaunchersOf = (owner: string): void => {
        for (const [launcher, byOwner] of delegated) {
          if (byOwner.has(owner) && scopes.has(launcher)) publish(launcher);
        }
      };

      /** Hands an owner's update to every session one of its runs' steps ran as, or did until now. */
      const routeToSteps = (owner: string, runs: readonly WorkflowRunView[]): void => {
        const steps = stepSessionIds(runs);
        for (const [step, byOwner] of stepOf) if (byOwner.has(owner)) steps.add(step);
        steps.delete(owner);
        for (const step of steps) {
          if (!scopes.has(step)) continue;
          const mine = runs.filter((run) => ranStepOf(run, step));
          const byOwner = stepOf.get(step) ?? new Map<string, readonly WorkflowRunView[]>();
          stepOf.set(step, byOwner);
          if (mine.length === 0) byOwner.delete(owner);
          else byOwner.set(owner, mine);
          publish(step);
        }
      };

      /** Hands an owner's update to every session that launched one of its runs, or did until now. */
      const routeToLaunchers = (owner: string, runs: readonly WorkflowRunView[]): void => {
        const launchers = new Set<string>();
        for (const run of runs) {
          if (run.launcherSessionId !== undefined && run.launcherSessionId !== owner)
            launchers.add(run.launcherSessionId);
        }
        for (const [launcher, byOwner] of delegated) if (byOwner.has(owner)) launchers.add(launcher);
        for (const launcher of launchers) {
          if (!scopes.has(launcher)) continue;
          const mine = runs.filter((run) => run.launcherSessionId === launcher);
          const byOwner = delegated.get(launcher) ?? new Map<string, readonly WorkflowRunView[]>();
          delegated.set(launcher, byOwner);
          if (mine.length === 0) byOwner.delete(owner);
          else byOwner.set(owner, mine);
          publish(launcher);
        }
      };

      const source: PoHubChannelSource = {
        homeFor(scope): HomeProjection {
          if (!scopes.has(scope.sessionId) || !own.has(scope.sessionId))
            return { coverage: 'unavailable', entities: [] };
          // Bound input traversal, including empty delegated slices and nested definition entries.
          const runs: WorkflowRunView[] = [];
          const slices = delegated.get(scope.sessionId);
          if ((slices?.size ?? 0) > HOME_ENTITY_LIMIT) return { coverage: 'partial', entities: [] };
          for (const slice of [own.get(scope.sessionId) ?? [], ...(slices?.values() ?? [])]) {
            if (runs.length + slice.length > HOME_ENTITY_LIMIT) return { coverage: 'partial', entities: [] };
            for (const run of slice) runs.push(run);
          }
          const entities = new Map<string, HomeEntity>();
          let partial = false;
          let remaining = HOME_ENTITY_LIMIT;
          for (const run of runs) {
            const owner = run.ownerSessionId ?? scope.sessionId;
            const waitingStepRefs = new Set<string>();
            if (run.jobs.length > remaining) {
              partial = true;
              break;
            }
            remaining -= run.jobs.length;
            let complete = true;
            for (const job of run.jobs) {
              if (job.steps.length > remaining) {
                complete = false;
                break;
              }
              remaining -= job.steps.length;
              if (run.waiting === true) {
                for (const step of job.steps) {
                  if (step.ref?.kind === STEP_SESSION_REF_KIND && step.ref.id !== owner && isOwnerLive(step.ref.id)) {
                    waitingStepRefs.add(step.ref.id);
                    if (waitingStepRefs.size > 64) {
                      complete = false;
                      break;
                    }
                  }
                }
              }
              if (!complete) break;
            }
            if (!complete) {
              partial = true;
              break;
            }
            const id = sha256(JSON.stringify([run.workspace, run.runId ?? run.routeKey ?? run.runKey, run.startedAt]));
            if (entities.has(id)) continue;
            if (entities.size >= HOME_ENTITY_LIMIT) {
              partial = true;
              continue;
            }
            const kind: HomeEntity['kind'] =
              run.stage === 'running'
                ? run.stale === true
                  ? 'blocked'
                  : run.stopping === true
                    ? 'running'
                    : run.executionState === 'pause_requested' || run.executionState === 'paused'
                      ? 'paused'
                      : 'running'
                : run.wakeBlocked === true
                  ? 'failure'
                  : run.waiting === true
                    ? 'paused'
                    : run.stoppedByUser === true
                      ? 'completed'
                      : run.outcome === 'interrupted'
                        ? 'paused'
                        : run.stage === 'error' || run.outcome === 'failed'
                          ? 'failure'
                          : 'completed';
            const rawDetail =
              run.stale === true
                ? run.staleReason?.trim() || 'Recorded workflow is stale.'
                : run.wakeBlocked === true
                  ? 'could not resume after approval'
                  : run.waiting === true
                    ? 'approval needed'
                    : run.stage === 'error' && !run.stoppedByUser
                      ? run.errorMessage?.trim()
                      : undefined;
            entities.set(id, {
              id,
              kind,
              title: (run.displayName.trim() || run.runKey).slice(0, 160),
              ...(rawDetail ? { detail: rawDetail.slice(0, 320) } : {}),
              updatedAt: run.finishedAt ?? run.startedAt,
              sessionId: owner,
              relatedSessionIds: [...waitingStepRefs],
            });
          }
          return { coverage: partial ? 'partial' : 'ready', entities: [...entities.values()] };
        },
        payloadFor(scope, connection) {
          const raw = latest.get(scope.sessionId);
          return scopes.has(scope.sessionId) && raw !== undefined
            ? projectPayload(scope.sessionId, raw, connection)
            : undefined;
        },
        sessionAdded(scope) {
          const sessionId = scope.sessionId;
          scopes.set(sessionId, scope);
          republishLaunchersOf(sessionId);
          // A step session opened after its owner reported takes the owner's live runs now.
          const steppedIn = new Map<string, readonly WorkflowRunView[]>();
          for (const [owner, runs] of own) {
            const mine = owner === sessionId ? [] : runs.filter((run) => ranStepOf(run, sessionId));
            if (mine.length > 0) steppedIn.set(owner, mine);
          }
          stepOf.set(sessionId, steppedIn);
          const seed = (parsed: ParsedWorkflowRun[]): void => {
            own.set(
              sessionId,
              parsed.filter((run) => runBelongsToSession(run, sessionId)).map((run) => run.view),
            );
            // Released workflow owners still list their durable runs in the launcher.
            const byOwner = new Map<string, WorkflowRunView[]>();
            for (const run of parsed) {
              if (!runLaunchedBySession(run, sessionId) || run.piSessionId === undefined) continue;
              byOwner.set(run.piSessionId, [...(byOwner.get(run.piSessionId) ?? []), run.view]);
            }
            delegated.set(sessionId, byOwner);
          };
          /** A released owner's durable runs stand in for the step until that owner reports live. */
          const seedSteppedIn = (parsed: ParsedWorkflowRun[]): boolean => {
            const stepped = stepOf.get(sessionId) ?? new Map<string, readonly WorkflowRunView[]>();
            stepOf.set(sessionId, stepped);
            let added = false;
            for (const run of parsed) {
              const owner = run.piSessionId;
              if (owner === undefined || owner === sessionId || own.has(owner) || !ranStepOf(run.view, sessionId))
                continue;
              stepped.set(owner, [...(stepped.get(owner) ?? []), run.view]);
              added = true;
            }
            return added;
          };
          let receivedLive = false;
          subscriptions.get(sessionId)?.();
          const unsubscribe = host.directEvents.subscribe(
            WORKFLOW_RUNS_TYPE,
            sessionId,
            (value) => {
              if (!isWorkflowRunsPayload(value)) return;
              receivedLive = true;
              own.set(sessionId, value.runs);
              publish(sessionId);
              routeToLaunchers(sessionId, value.runs);
              routeToSteps(sessionId, value.runs);
            },
            { replayLatest: true },
          );
          subscriptions.set(sessionId, unsubscribe);
          const acceptInitial = (parsed: ParsedWorkflowRun[]): void => {
            if (scopes.get(sessionId) !== scope) return;
            const steppedIn = seedSteppedIn(parsed);
            // A current owner event wins over an older disk snapshot, including a replay.
            if (receivedLive) {
              if (steppedIn) publish(sessionId);
              return;
            }
            seed(parsed);
            publish(sessionId);
            routeToLaunchers(sessionId, own.get(sessionId) ?? []);
            routeToSteps(sessionId, own.get(sessionId) ?? []);
          };
          const reportFailure = (error: unknown): void =>
            host.onNotice(`Workflow history could not be read: ${String(error)}`);
          try {
            // Registry homes come from the workflow store, never from scanning session folders.
            const initial = read({});
            if (Array.isArray(initial)) acceptInitial(initial);
            else void initial.then(acceptInitial).catch(reportFailure);
          } catch (error) {
            reportFailure(error);
          }
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          scopes.delete(sessionId);
          latest.delete(sessionId);
          own.delete(sessionId);
          // Its slices in its launchers stay: a released workflow session's rows persist there.
          delegated.delete(sessionId);
          stepOf.delete(sessionId);
          republishLaunchersOf(sessionId);
        },
        sessionDeleted(sessionId) {
          const { runtime } = options;
          if (runtime === undefined) return;
          void (async () => {
            const locations = await workflowRunLocations(runtime);
            for (const { homeDir, ownerSessionId } of locations)
              if (ownerSessionId === undefined || ownerSessionId === sessionId)
                await stopParkedRuns(
                  new WorkflowRegistryService(runtime, homeDir),
                  sessionId,
                  options.approvals?.(),
                  STOPPED_WHILE_WAITING,
                );
          })().catch((error: unknown) =>
            host.onNotice(
              `Parked workflow runs of removed session ${sessionId} could not be stopped: ${String(error)}`,
            ),
          );
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          scopes.clear();
          latest.clear();
          own.clear();
          delegated.clear();
          stepOf.clear();
        },
      };
      return source;
    },
  };
}
