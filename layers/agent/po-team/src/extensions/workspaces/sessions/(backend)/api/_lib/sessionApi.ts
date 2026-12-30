import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';

import { PoTeamExpectedError } from '../../../../../../dataTypes/teamErrors';
import { TERMINAL_ASYNC_JOB_STATES } from '../../../../../../services/asyncJobTracker';
import type { ExtensionConfig } from '../../../../../../services/config';
import type { ControlActionResult, SteerActionResult } from '../../../../../../services/managementActions';
import { availableModelInfos, teamTierModels } from '../../../../../../services/modelInfo';
import { HUMAN_SENDER } from '../../../../../../services/nativeRunCoordinator';
import { runPage } from '../../../../../../services/runHistory';
import { createSessionScope } from '../../../../../../services/sessionPaths';
import { previewChildRuns } from '../../../../../../services/sessionSummary/preview';
import type { TeamExtensionRuntime } from '../../../../../../services/teamRuntime';
import { catalogModels, presentCatalog, type CatalogAgentInput } from '../../../../../../services/webSubagentCatalog';
import { TEAM_API_BASE_PATH } from '../../../../../../types/teamSettings';
import type { ChildRunSummary, SubagentRun } from '../../../../../../types/webSubagents';

export const TEAM_CATALOG_ROUTE = '/catalog';
export const TEAM_RUN_ROUTE = '/run';
export const TEAM_STEER_ROUTE = '/steer';
export const TEAM_STOP_ROUTE = '/stop';

export interface TeamRunRequest {
  agent: string;
  task: string;
  fork: boolean;
  model?: string;
}

export interface TeamSteerRequest {
  liveOnly?: true;
  expectedRunId?: string;
  runId: string;
  message: string;
}

export interface TeamStopRequest {
  runId: string;
}

export interface TeamCatalogSnapshot {
  agents: CatalogAgentInput[];
  models: string[];
}

export interface TeamApiOptions {
  readPreview?: () => Promise<readonly ChildRunSummary[]>;
  readRuns?: () => readonly SubagentRun[];
  cwd: string;
  read: (cwd: string) => TeamCatalogSnapshot | Promise<TeamCatalogSnapshot>;
  invalidate?: () => void;
  launch?: (request: TeamRunRequest) => Promise<{ runId: string }>;
  checkLive?: (id: string, action: 'steer' | 'stop') => 'run_not_active' | 'run_busy' | undefined;
  steer?: (request: TeamSteerRequest, signal: AbortSignal) => Promise<SteerActionResult>;
  stop?: (request: TeamStopRequest) => Promise<ControlActionResult>;
}

function isRunRequest(value: unknown): value is TeamRunRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return (
    typeof request.agent === 'string' &&
    request.agent.trim() !== '' &&
    typeof request.task === 'string' &&
    typeof request.fork === 'boolean' &&
    (request.model === undefined || (typeof request.model === 'string' && request.model.trim() !== '')) &&
    Object.keys(request).every((key) => ['agent', 'task', 'fork', 'model'].includes(key))
  );
}

function isSteerRequest(value: unknown): value is TeamSteerRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return (
    typeof request.runId === 'string' &&
    request.runId.trim() !== '' &&
    typeof request.message === 'string' &&
    request.message.trim() !== '' &&
    ((request.liveOnly === true && request.expectedRunId === request.runId && request.runId === request.runId.trim()) ||
      (request.liveOnly === undefined && request.expectedRunId === undefined)) &&
    Object.keys(request).every((key) => ['runId', 'message', 'liveOnly', 'expectedRunId'].includes(key))
  );
}

function isStopRequest(value: unknown): value is TeamStopRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return (
    typeof request.runId === 'string' &&
    request.runId.trim() !== '' &&
    Object.keys(request).every((key) => key === 'runId')
  );
}

/** The typed error's text carries a recovery hint written for the model, so a missing run gets a sentence for people. */
function controlFailure(error: unknown): Response {
  if (error instanceof PoTeamExpectedError && error.code === 'run_not_found')
    return Response.json({ error: 'This run is not active.' }, { status: 404 });
  return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
}

/** Serves catalog discovery, run launch, and run steer and stop from the selected session process, never through a parent prompt. */
export function createTeamApiHandler(options: TeamApiOptions): PoApiHandler {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname === TEAM_RUN_ROUTE && options.launch) {
        let input: unknown;
        try {
          input = await request.json();
        } catch {
          return Response.json({ error: 'Invalid run request.' }, { status: 400 });
        }
        if (!isRunRequest(input)) return Response.json({ error: 'Invalid run request.' }, { status: 400 });
        try {
          return Response.json(await options.launch(input), { status: 201 });
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
        }
      }
      if (request.method === 'POST' && url.pathname === TEAM_STEER_ROUTE && options.steer) {
        let input: unknown;
        try {
          input = await request.json();
        } catch {
          return Response.json({ error: 'Invalid steer request.' }, { status: 400 });
        }
        if (!isSteerRequest(input)) return Response.json({ error: 'Invalid steer request.' }, { status: 400 });
        const code = input.liveOnly && options.checkLive?.(input.runId, 'steer');
        if (code) return Response.json({ code, error: 'Cannot steer this run.' }, { status: 409 });
        try {
          return Response.json(
            await options.steer({ ...input, runId: input.runId.trim(), message: input.message.trim() }, request.signal),
          );
        } catch (error) {
          return controlFailure(error);
        }
      }
      if (request.method === 'POST' && url.pathname === TEAM_STOP_ROUTE && options.stop) {
        let input: unknown;
        try {
          input = await request.json();
        } catch {
          return Response.json({ error: 'Invalid stop request.' }, { status: 400 });
        }
        if (!isStopRequest(input)) return Response.json({ error: 'Invalid stop request.' }, { status: 400 });
        const code = options.checkLive?.(input.runId.trim(), 'stop');
        if (code) return Response.json({ code, error: 'Cannot stop this run.' }, { status: 409 });
        try {
          return Response.json(await options.stop({ runId: input.runId.trim() }));
        } catch (error) {
          return controlFailure(error);
        }
      }
      if (request.method === 'GET' && url.pathname === '/runs' && options.readRuns) {
        const runId = url.searchParams.get('runId');
        const headers = { 'cache-control': 'private, no-store' };
        if (url.searchParams.has('preview')) {
          if (url.search !== '?preview=1') return new Response(null, { status: 400, headers });
          if (options.readPreview)
            return Response.json({ childRunSummaries: await options.readPreview() }, { headers });
          const childRunSummaries = previewChildRuns(
            [...options.readRuns()]
              .sort((a, b) => b.startedAt - a.startedAt)
              .slice(0, 10)
              .map(({ runId, agent, state }) => ({
                runId,
                agent,
                state: state === 'done' ? 'completed' : state === 'failed' || state === 'stopped' ? state : undefined,
              })),
          );
          return Response.json({ childRunSummaries }, { headers });
        }
        const runs = options.readRuns();
        if (runId !== null) {
          const run = runs.find((row) => row.runId === runId);
          if (!run) return Response.json({ error: 'Run not found.' }, { status: 404, headers });
          return Response.json({ runs: [run.promptWithheld ? { ...run, task: '' } : run] }, { headers });
        }
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0)
          return Response.json({ error: 'Invalid offset.' }, { status: 400 });
        return Response.json(runPage(runs, offset), { headers });
      }
      if (request.method !== 'GET' || url.pathname !== TEAM_CATALOG_ROUTE) {
        return Response.json({ error: 'Not found.' }, { status: 404 });
      }
      try {
        options.invalidate?.();
        const snapshot = await options.read(options.cwd);
        return Response.json({
          cwd: options.cwd,
          agents: presentCatalog(snapshot.agents),
          models: catalogModels(snapshot.agents, snapshot.models),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return Response.json({ error: message }, { status: 500 });
      }
    },
    close: () => undefined,
  };
}

/** One mounted session API, backed by the Team runtime that owns the subagent tool. */
export function createTeamSessionApi(
  runtime: TeamExtensionRuntime,
  execution: PoHeadlessExecutionContext,
  config: ExtensionConfig,
  readRuns?: TeamApiOptions['readRuns'],
  modelTiers?: () => Pick<import('@agimon-ai/po-core/modelTiers').ModelTierService, 'resolve'> | undefined,
  readPreview?: TeamApiOptions['readPreview'],
): PoApi {
  const scope = createSessionScope(execution.sessionId);
  const jobs = runtime.asyncJobTracker.forSession(execution.sessionId, scope);

  const launch = async (request: TeamRunRequest): Promise<{ runId: string }> => {
    const parentForkSource = request.fork ? await execution.session.forkSource?.() : undefined;
    if (request.fork && !parentForkSource) throw new Error('This session cannot capture a fork source.');
    const plan = await runtime.spawnPlanner.spawn(
      {
        single: {
          agent: request.agent.trim(),
          task: request.task.trim(),
          context: request.fork ? 'fork' : 'fresh',
          ...(request.model ? { model: request.model } : {}),
        },
        cwd: execution.cwd,
        agentScope: 'both',
        sessionScope: scope,
        environment: execution.environment,
        parentSessionId: execution.sessionId,
        parentSelection: execution.selection,
        ...(parentForkSource ? { parentForkSource } : {}),
        availableModels: await availableModelInfos(execution),
        ...(await teamTierModels(modelTiers?.()).then((tierModels) => (tierModels ? { tierModels } : {}))),
        ...(execution.model ? { parentModel: execution.model } : {}),
        // This API is the browser's: whoever launches through it is the person, not an agent.
        sender: HUMAN_SENDER,
      },
      config,
    );
    const outcome = plan.outcomes[0];
    if (!outcome?.runId) throw new Error(outcome?.error ?? 'The agent did not start.');
    jobs.track(
      outcome.runId,
      outcome.identity ? { identity: outcome.identity, inline: outcome.inline ?? false } : undefined,
    );
    return { runId: outcome.runId };
  };

  return {
    basePath: TEAM_API_BASE_PATH,
    start: () =>
      createTeamApiHandler({
        cwd: execution.cwd,
        readRuns,
        readPreview,
        read: async (cwd) => ({
          agents: (await runtime.discovery.discover(cwd, 'both')).agents,
          models: [...((await runtime.agentConfig.currentOrUndefined())?.models ?? [])],
        }),
        invalidate: () => runtime.discovery.invalidate(),
        launch,
        // Management also accepts prefixes. Require an exact job before entering it.
        checkLive(id, action) {
          const job = jobs.list().find((row) => row.runId === id);
          if (!job || (job.status !== undefined && TERMINAL_ASYNC_JOB_STATES.has(job.status))) return 'run_not_active';
          if (action === 'steer' && readRuns?.().find((row) => row.runId === id)?.canSteer === false) return 'run_busy';
          return undefined;
        },
        steer: (request, signal) =>
          request.liveOnly
            ? runtime.management.steer(
                request.runId,
                { text: request.message, sender: HUMAN_SENDER },
                undefined,
                signal,
              )
            : runtime.management.steerOrResume(request.runId, { text: request.message, sender: HUMAN_SENDER }, signal),
        stop: (request) => runtime.management.stop(request.runId),
      }),
  };
}
