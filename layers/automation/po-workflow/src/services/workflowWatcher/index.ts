import { Schema as S } from 'effect';
import { Effect } from 'effect';

import { workflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowSchema } from '../../schemas/workflowEngine';
import { workflowHomeOwner, workflowRouteKey, workflowRunLocationsEffect } from '../workflowArtifacts';
import type { WorkflowRunLocation } from '../workflowArtifacts/type';
import { runWorkflowBoundary } from '../workflowInvocation';
import { WorkflowParserService } from '../WorkflowParserService';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import {
  completeWorkflowRunView,
  foldWorkflowProgress,
  type ParsedWorkflowRun,
  parseWorkflowRunRecord,
  planWorkflowJobs,
  runBelongsToSession,
  runLaunchedBySession,
} from '../workflowRuns';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface ReadWorkflowRunsOptions {
  /** Read exactly this registry home. */
  homeDir?: string;
  ownerSessionId?: string;
  /** Registry homes already read from the store. */
  locations?: readonly WorkflowRunLocation[];
  /**
   * Skip runs this session does not own (or, with `launched`, did not launch) before reading their
   * progress or plan. Only a pre-filter: callers still apply their own ownership checks.
   */
  scope?: { sessionId: string; launched: boolean };
}

/**
 * Read the durable workflow registry once.
 *
 * The registry is an initial snapshot only. Live delivery belongs to the
 * session lifecycle and is routed through the host-owned direct event bus.
 * Registry homes come from the workflow store, never from scanning folders.
 */
export function readWorkflowRuns(
  runtime: WorkflowRuntimeContext,
  options: ReadWorkflowRunsOptions = {},
): Promise<ParsedWorkflowRun[]> {
  return runWorkflowBoundary(
    runtime.invocation ?? createUnmountedWorkflowInvocation(),
    'read_runs',
    Effect.gen(function* () {
      if (options.homeDir !== undefined)
        return yield* readHome(
          runtime,
          { homeDir: options.homeDir, ownerSessionId: options.ownerSessionId },
          options.scope,
        );
      const locations = options.locations ?? (yield* workflowRunLocationsEffect(runtime));
      const homes = yield* Effect.forEach(locations, (location) => readHome(runtime, location, options.scope), {
        concurrency: 4,
      });
      return homes.flat();
    }),
  );
}

function readHome(
  runtime: WorkflowRuntimeContext,
  location: WorkflowRunLocation,
  scope: ReadWorkflowRunsOptions['scope'],
) {
  return Effect.gen(function* () {
    const parser = new WorkflowParserService(runtime);
    const homeDir = location.homeDir;
    const ownerSessionId = location.ownerSessionId ?? workflowHomeOwner(homeDir);
    const registry = new WorkflowRegistryService(runtime, homeDir);

    const plans = new Map<string, ReturnType<typeof planWorkflowJobs>>();
    const planFor = (parsed: ParsedWorkflowRun) =>
      Effect.gen(function* () {
        const targetJob = parsed.targetJob ?? null;
        if (parsed.configurationWorkflow !== undefined) {
          const checked = S.decodeUnknownResult(WorkflowSchema)(parsed.configurationWorkflow);
          if (checked._tag === 'Success') {
            const snapshotPlan = yield* Effect.try({
              try: () => planWorkflowJobs(checked.success, parser.resolveJobOrder(checked.success.jobs, targetJob)),
              catch: workflowBoundaryFailure,
            }).pipe(Effect.orElseSucceed(() => undefined));
            if (snapshotPlan !== undefined) return snapshotPlan;
            // Fall through to disk fallback if target job is missing from snapshot.
          }
        }
        const cacheKey = `${parsed.view.workflowPath}\0${targetJob ?? ''}`;
        const cached = plans.get(cacheKey);
        if (cached !== undefined) return cached;
        const workflow = yield* workflowPromise(() => parser.parseWorkflowFile(parsed.view.workflowPath)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        // ponytail: old runs have no definition snapshot. Keep recorded progress when the source is gone.
        const plan = workflow
          ? yield* Effect.try({
              try: () => planWorkflowJobs(workflow, parser.resolveJobOrder(workflow.jobs, targetJob)),
              catch: workflowBoundaryFailure,
            }).pipe(Effect.orElseSucceed((): ReturnType<typeof planWorkflowJobs> => []))
          : [];
        plans.set(cacheKey, plan);
        return plan;
      });

    const runs: ParsedWorkflowRun[] = [];
    const records = yield* workflowPromise(() => registry.listRuns(undefined, scope?.sessionId));
    for (const record of records) {
      const parsed = parseWorkflowRunRecord(JSON.stringify(record));
      if (parsed === undefined) continue;
      if (
        scope &&
        !runBelongsToSession(parsed, scope.sessionId) &&
        !(scope.launched && runLaunchedBySession(parsed, scope.sessionId))
      )
        continue;
      const events = yield* workflowPromise(() => registry.readProgress(record.runId));
      const plan = yield* planFor(parsed);
      const jobs = foldWorkflowProgress(events, plan);
      const plannedRealJobNames = plan.filter((job) => job.phase === 'job').map((job) => job.name);
      // The run row names its owner; the home path is only a fallback for a record without one.
      const owner = registry.runRef(record)?.ownerSessionId ?? ownerSessionId;
      runs.push({
        ...parsed,
        registryHome: homeDir,
        view: {
          ...completeWorkflowRunView(parsed.view, jobs, {
            ...(plannedRealJobNames.length > 0 ? { plannedRealJobNames } : {}),
            ...(parsed.waitJob === undefined ? {} : { waitJob: parsed.waitJob }),
            ...(parsed.waitEntries?.[0]?.stepName === undefined
              ? {}
              : { firstWaitingStep: parsed.waitEntries[0].stepName }),
          }),
          ...(owner === undefined
            ? {}
            : {
                routeKey: workflowRouteKey(owner, parsed.view.runKey),
              }),
        },
      });
    }
    return runs;
  });
}
