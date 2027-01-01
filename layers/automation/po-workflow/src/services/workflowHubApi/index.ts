import {
  poApiCallerFrom,
  type PoApi,
  type PoApiContext,
  type PoApiHandler,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

import { STOPPED_WHILE_WAITING } from '../../constants/workflow';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import { WorkflowRegistryError } from '../../dataTypes/WorkflowRegistryError';
import { type WorkflowRunRecord, type WorkflowStage } from '../../schemas/workflowEngine';
import {
  createStepPaneTerminal,
  createStepPaneTerminalDependencies,
  removeStepPaneLogs,
  resolveRunningAgentStep,
} from '../../services/stepPaneTerminal';
import type { RunTerminalTarget } from '../../services/stepPaneTerminal/type';
import { createWorkflowTerminalService } from '../../services/workflowTerminal';
import { routes, ARTIFACT_DOWNLOAD_PARAM, ARTIFACT_RAW_PARAM, STEP_TARGET_PARAM } from '../../types/apiRoutes';
import type { WorkflowStepRunsResponse } from '../../types/webWorkflows';
import {
  WORKFLOW_API_BASE_PATH,
  WORKFLOW_SCREEN_EVENT,
  type WorkflowArtifactContentResponse,
  type WorkflowArtifactsResponse,
  type WorkflowArtifactVersionsResponse,
  type WorkflowControlResponse,
  type WorkflowDeleteResponse,
  type WorkflowLaunchResponse,
  type WorkflowPauseResponse,
  type WorkflowResumeResponse,
  type WorkflowScreenEvent,
  type WorkflowSteerResponse,
  type WorkflowStopResponse,
} from '../../types/webWorkflowTerminal';
import { isLaunchedRun, isSessionRun, workflowRunOwner } from '../piToolBridge';
import { releaseWait } from '../runResume';
import type { StepApprovals } from '../stepExecutor/type';
import { createWorkflowCatalogReader, presentWorkflowCatalog } from '../webWorkflowCatalog';
import {
  formatArtifactVersion,
  parseWorkflowRouteKey,
  readRunArtifacts,
  resolveInsideRunDir,
  sessionWorkflowHome,
  workflowOutputVisible,
  workflowRunLocations,
} from '../workflowArtifacts';
import type { WorkflowRunLocation } from '../workflowArtifacts/type';
import { defaultCatalogDeps } from '../workflowCatalogDeps';
import { WorkflowContentService } from '../workflowContent';
import { path } from '../workflowHost/path';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import { presentWorkflowRuns, projectStepScopedRun, ranStepOf } from '../workflowRuns';
import { workflowShellOutput } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { createWorkflowTelemetry } from '../workflowTelemetry';
import { WorkflowTerminalService as WorkflowTerminalFacade } from '../WorkflowTerminalService';
import { readWorkflowRuns } from '../workflowWatcher';

/** Stages a run can be recorded under, newest first: a live run is the common case. */
const STAGES: readonly WorkflowStage[] = ['running', 'error', 'completed'];
/** Lines of screen the stream sends, which is a terminal's visible height plus room. */
const SCREEN_LINES = 48;
/** Bound finite snapshots, including a maliciously wide terminal row. */
const MAX_SCREEN_LINE_CHARS = 4096;
/** How often the stream re-reads; the service coalesces, so this is an upper bound. */
const STREAM_TICK_MS = 500;
/** How often a settled run is re-checked before the stream closes itself. */
const SETTLED_POLL_TICKS = 4;
/** Bytes of one textual artifact returned as JSON; binary previews use a stream. */
const MAX_ARTIFACT_BYTES = 512 * 1024;
/** Recorded with a stop the web panel asks for, so the run log says where it came from. */
const WEB_STOP_REASON = 'Stopped from the web workflow panel.';
/** Recorded with a pause the web panel asks for when no explicit reason is provided. */
const WEB_PAUSE_REASON = 'Paused from the web workflow panel.';
/** Path segments a client supplies are names, never paths. */
const SAFE_SEGMENT = /^[\w.@-]+$/;
const ARTIFACT_MIME_TYPES: Readonly<Record<string, string>> = {
  '.aac': 'audio/aac',
  '.bmp': 'image/bmp',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.gif': 'image/gif',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.jsx': 'text/jsx',
  // A run's engine log, which a reader opens to see why a step failed.
  '.log': 'text/plain',
  '.m4a': 'audio/mp4',
  '.markdown': 'text/markdown',
  '.md': 'text/markdown',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.sh': 'text/x-shellscript',
  '.svg': 'image/svg+xml',
  '.toml': 'text/toml',
  '.ts': 'text/typescript',
  '.tsv': 'text/tab-separated-values',
  '.tsx': 'text/tsx',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};

const INVALID_JSON_BODY = { error: 'Request body must be a valid JSON object.' };

/**
 * One request's JSON body as a plain record.
 *
 * An absent or blank body reads as empty so routes with optional bodies or
 * query parameters still work. Malformed or non-object JSON returns undefined
 * so every route rejects it with 400 instead of silently using defaults.
 */
async function jsonBody(context: Context): Promise<Record<string, unknown> | undefined> {
  const raw = await context.req.text().catch(() => undefined);
  if (raw === undefined) return undefined;
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/** The step-runs route, matched apart because it reads every owner's registry. */
const STEP_RUNS_PATH = /^\/step-runs\/([^/]+)$/u;

/** Rejects anything that could climb out of the registry before a path is built. */
function isSafeSegment(value: string): boolean {
  return value !== '' && value !== '.' && value !== '..' && SAFE_SEGMENT.test(value);
}

/**
 * One terminal's identity for caches and leases, stable across stage moves: a
 * run's, or one step's pane in it, which keeps its own screen and keyboard.
 */
function runIdentityOf(workspace: string, runKey: string, step?: string): string {
  return step === undefined ? `${workspace}/${runKey}` : `${workspace}/${runKey}#${step}`;
}

/** The step a terminal request names, from its query or body; absent follows the current step. */
function stepOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface WorkflowHubApiOptions {
  runtime: WorkflowRuntimeContext;
  registry?: WorkflowRegistryService;
  terminal?: WorkflowTerminalFacade;
  now?: () => number;
  recordFilter?: (record: WorkflowRunRecord) => boolean;
  /** Session mounting this API, when session-scoped; pause/resume require owning the run. */
  sessionId?: string;
  /**
   * Guides a live session that the mounting session started. Present only on a
   * session mount, whose session service refuses sessions it did not start.
   */
  steer?: (sessionId: string, message: string) => Promise<void>;
  /**
   * Runs a workflow in the mounting session, which then owns it. Present only on
   * the mount of a session with a workflow runtime.
   */
  launch?: (parameters: Record<string, unknown>, enablingMember?: PoSessionStarter) => Promise<WorkflowLaunchResponse>;
  /** Releases pending approval cards when a waiting run is stopped or deleted. */
  approvals?: () => Pick<StepApprovals, 'abandon' | 'abandonIds'> | undefined;
  /** Checks owner availability for other settled outcomes. */
  isLiveSession?: (sessionId: string) => boolean;
}

/** How long a delete waits for the engine to settle a run it had to stop first. */
const DELETE_STOP_TIMEOUT_MS = 30_000;
const DELETE_STOP_POLL_MS = 250;

/** The current generation of a run key, whichever stage it now sits in. */
async function findRun(
  registry: WorkflowRegistryService,
  workspace: string,
  runKey: string,
): Promise<WorkflowRunRecord | undefined> {
  if (!isSafeSegment(workspace) || !isSafeSegment(runKey)) return undefined;
  for (const stage of STAGES) {
    try {
      return await registry.readRunByKey(workspace, stage, runKey);
    } catch (error) {
      // Not in this stage. A run moves between them as it settles, so a miss
      // here is ordinary; only a miss in every stage means no such run.
      if (error instanceof WorkflowReferenceError) continue;
      throw error;
    }
  }
  return undefined;
}

/**
 * This package's HTTP surface: one workflow run's terminal, and the files its
 * run directory holds.
 *
 * Mounted in the hub rather than in a session's server, because a run's
 * terminal belongs to its multiplexer rather than to the session that launched
 * it: any process can read a tmux pane, and the session's own server cannot
 * reach anything more. The routes therefore name a run, never a session.
 */
export function createWorkflowHubApi(options: WorkflowHubApiOptions) {
  const runtime = options.runtime;
  const registry = options.registry ?? new WorkflowRegistryService(runtime);
  const facade = options.terminal ?? new WorkflowTerminalFacade(runtime);
  const stepPanes = createStepPaneTerminalDependencies(runtime, registry);
  const terminal = createWorkflowTerminalService<RunTerminalTarget>({
    // A run executing in the server has a pane per command step instead of one for the whole run.
    terminal: createStepPaneTerminal(facade, stepPanes),
    now: options.now ?? (() => Date.now()),
  });
  const app = new Hono<{ Bindings: { enablingMember?: PoSessionStarter } }>();

  /** The record behind a request, when this mount may see it. */
  const runOf = async (workspace: string, runKey: string): Promise<WorkflowRunRecord | undefined> => {
    const record = await findRun(registry, workspace, runKey);
    return record === undefined || options.recordFilter === undefined || options.recordFilter(record)
      ? record
      : undefined;
  };

  /** Ends a running run so it can be deleted: a dead one is settled here, a live one by its own engine. */
  const settleForDelete = async (
    record: WorkflowRunRecord & { runId: string },
    signal: AbortSignal,
  ): Promise<WorkflowRunRecord | undefined> => {
    const reconciled = await registry.reconcileStaleRun(record, workflowRunOwner(record));
    if (reconciled.stage !== 'running') return reconciled;
    await registry.requestStop(record.workspace, record.runKey, WEB_STOP_REASON, record.runId);
    for (let waited = 0; waited < DELETE_STOP_TIMEOUT_MS; waited += DELETE_STOP_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, DELETE_STOP_POLL_MS));
      signal.throwIfAborted();
      const current = await findRun(registry, record.workspace, record.runKey);
      if (current === undefined || current.runId !== record.runId)
        throw new WorkflowRegistryError({ message: 'Workflow run identity has changed.' });
      if (current.stage !== 'running') return current;
    }
    return undefined;
  };

  const missing = (workspace: string, runKey: string): { error: string } => ({
    error: `No workflow run '${runKey}' in workspace '${workspace}'.`,
  });

  app.get(routes.snapshot.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const step = stepOf(context.req.query(STEP_TARGET_PARAM));
    const target: RunTerminalTarget = { record, ...(step === undefined ? {} : { step }) };
    const capabilities = await terminal.capabilities(target);
    const captured = capabilities.readable
      ? await terminal.screen(runIdentityOf(workspace, runKey, step), target, SCREEN_LINES)
      : [];
    const lines = captured.slice(-SCREEN_LINES).map((line) => line.slice(0, MAX_SCREEN_LINE_CHARS));
    const truncated = captured.length > SCREEN_LINES || captured.some((line) => line.length > MAX_SCREEN_LINE_CHARS);
    const snapshot: WorkflowScreenEvent = {
      lines,
      capabilities,
      ...(record.stage === 'running' ? {} : { ended: true }),
      ...(truncated ? { truncated: true } : {}),
    };
    return context.json(snapshot);
  });

  app.get(routes.screen.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const step = stepOf(context.req.query(STEP_TARGET_PARAM));
    const identity = runIdentityOf(workspace, runKey, step);

    return streamSSE(context, async (stream) => {
      let settledTicks = 0;
      let running = true;
      let latest = record;
      stream.onAbort(() => {
        running = false;
      });
      while (running) {
        const current = (await runOf(workspace, runKey)) ?? record;
        latest = current;
        const target: RunTerminalTarget = { record: current, ...(step === undefined ? {} : { step }) };
        const capabilities = await terminal.capabilities(target);
        const lines = capabilities.readable ? await terminal.screen(identity, target, SCREEN_LINES) : [];
        // A settled run is read a few more times before the stream closes: the
        // last thing a failing step printed is what the reader came for, and it
        // lands after the record has already moved to its final stage.
        const settled = current.stage !== 'running';
        if (settled) settledTicks += 1;
        const ended = settled && settledTicks >= SETTLED_POLL_TICKS;
        const event: WorkflowScreenEvent = { lines, capabilities, ...(ended ? { ended: true } : {}) };
        await stream.writeSSE({ event: WORKFLOW_SCREEN_EVENT, data: JSON.stringify(event) });
        if (ended) break;
        await stream.sleep(STREAM_TICK_MS);
      }
      // Only a settled run is forgotten, and only this one. A reader closing its
      // stream, which happens whenever a panel unmounts, must not drop the
      // keyboard lease someone just took on another panel, or on another run.
      if (latest.stage !== 'running') terminal.forgetRun(identity);
    });
  });

  app.post(routes.control.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const step = stepOf(body.step);
    const identity = runIdentityOf(workspace, runKey, step);
    const capabilities = await terminal.capabilities({ record, ...(step === undefined ? {} : { step }) });

    if (body.release === true) {
      if (typeof body.token === 'string') terminal.releaseControl(identity, body.token);
      const released: WorkflowControlResponse = { held: false };
      return context.json(released);
    }
    if (!capabilities.writable) {
      const refused: WorkflowControlResponse = { held: false, reason: capabilities.reason };
      return context.json(refused, 409);
    }
    const token = typeof body.token === 'string' && body.token !== '' ? body.token : crypto.randomUUID();
    if (!terminal.takeControl(identity, token)) {
      const taken: WorkflowControlResponse = { held: false, reason: 'Another reader holds the keyboard.' };
      return context.json(taken, 409);
    }
    const held: WorkflowControlResponse = { held: true, token };
    return context.json(held);
  });

  app.post(routes.keys.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    if (typeof body.token !== 'string' || typeof body.data !== 'string') {
      return context.json({ error: 'A keystroke needs a control token and its data.' }, 400);
    }
    const step = stepOf(body.step);
    try {
      await terminal.write(
        runIdentityOf(workspace, runKey, step),
        { record, ...(step === undefined ? {} : { step }) },
        body.token,
        body.data,
      );
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    return context.body(null, 204);
  });

  app.post(routes.resize.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const { token, columns, rows } = body;
    if (typeof token !== 'string' || typeof columns !== 'number' || typeof rows !== 'number') {
      return context.json({ error: 'A resize needs a control token, columns and rows.' }, 400);
    }
    const step = stepOf(body.step);
    try {
      const resized = await terminal.resize(
        runIdentityOf(workspace, runKey, step),
        { record, ...(step === undefined ? {} : { step }) },
        token,
        columns,
        rows,
      );
      return context.json({ resized });
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  const requireExpectedRunId = (body: Record<string, unknown>, queryValue?: string): string | undefined => {
    const raw = typeof body.expectedRunId === 'string' ? body.expectedRunId : queryValue;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed === '' ? undefined : trimmed;
  };

  app.post(routes.stop.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    if (options.sessionId === undefined || !isSessionRun(record, options.sessionId)) {
      return context.json({ error: 'Only the session that owns this workflow can stop it.' }, 403);
    }
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const expectedRunId = requireExpectedRunId(body);
    if (expectedRunId === undefined) {
      return context.json({ error: 'expectedRunId is required.' }, 400);
    }
    if (record.runId === undefined || expectedRunId !== record.runId) {
      return context.json({ error: 'Workflow run identity has changed.' }, 409);
    }
    if (record.stage === 'error' && record.wait !== undefined) {
      let approvalWithdrawal: 'confirmed' | 'unconfirmed';
      try {
        const released = await releaseWait(registry, record, options.approvals?.(), STOPPED_WHILE_WAITING, {
          stoppedByUser: true,
        });
        approvalWithdrawal = released.approvalWithdrawal;
      } catch (error) {
        return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
      }
      const response: WorkflowStopResponse = { requested: true, approvalWithdrawal };
      return context.json(response);
    }
    if (record.stage !== 'running') {
      return context.json({ error: 'Only a running or waiting workflow can be stopped.' }, 409);
    }
    try {
      // The same request the workflow tool's stop writes; the engine that owns the
      // run reads it wherever that engine lives, in this server or in a terminal.
      await registry.requestStop(workspace, runKey, WEB_STOP_REASON, expectedRunId);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    const response: WorkflowStopResponse = { requested: true };
    return context.json(response);
  });

  app.post(routes.pause.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    if (options.sessionId === undefined || !isSessionRun(record, options.sessionId)) {
      return context.json({ error: 'Only the session that owns this workflow can pause it.' }, 403);
    }
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const expectedRunId = requireExpectedRunId(body);
    if (expectedRunId === undefined) {
      return context.json({ error: 'expectedRunId is required.' }, 400);
    }
    if (record.runId === undefined || expectedRunId !== record.runId) {
      return context.json({ error: 'Workflow run identity has changed.' }, 409);
    }
    if (record.stage !== 'running') {
      return context.json({ error: 'Only a running workflow can be paused.' }, 409);
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : WEB_PAUSE_REASON;
    try {
      await registry.requestPause(workspace, runKey, reason, expectedRunId);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    const response: WorkflowPauseResponse = { requested: true };
    return context.json(response);
  });

  app.post(routes.resume.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    if (options.sessionId === undefined || !isSessionRun(record, options.sessionId)) {
      return context.json({ error: 'Only the session that owns this workflow can resume it.' }, 403);
    }
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const expectedRunId = requireExpectedRunId(body);
    if (expectedRunId === undefined) {
      return context.json({ error: 'expectedRunId is required.' }, 400);
    }
    if (record.runId === undefined || expectedRunId !== record.runId) {
      return context.json({ error: 'Workflow run identity has changed.' }, 409);
    }
    if (record.stage !== 'running') {
      return context.json({ error: 'Only a paused workflow can be resumed.' }, 409);
    }
    try {
      await registry.requestResume(workspace, runKey, expectedRunId);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    const response: WorkflowResumeResponse = { requested: true };
    return context.json(response);
  });

  app.post(routes.steer.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    if (options.sessionId === undefined || !isSessionRun(record, options.sessionId)) {
      return context.json(
        { code: 'not_owner_session', error: 'Only the session that owns this workflow can steer it.' },
        403,
      );
    }
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message === '') return context.json({ error: 'Guidance needs a message.' }, 400);
    const expectedRunId = requireExpectedRunId(body);
    if (expectedRunId === undefined) {
      return context.json({ error: 'expectedRunId is required.' }, 400);
    }
    if (record.runId === undefined || expectedRunId !== record.runId) {
      return context.json({ code: 'generation_changed', error: 'Workflow run identity has changed.' }, 409);
    }
    if (record.stage !== 'running')
      return context.json({ code: 'generation_changed', error: 'Only a running workflow can be steered.' }, 409);
    // Only a step running now, and only an agent session. A browser names the
    // run, and inside a parallel group the step's own session; any other
    // session is out of reach.
    const refs = await stepPanes.stepRefs(record);
    const step = typeof body.step === 'string' ? body.step : undefined;
    const current = resolveRunningAgentStep(refs, step);
    if (current === undefined) {
      return context.json({ code: 'not_agent_step', error: 'The running step is not an agent session.' }, 409);
    }
    if (options.steer === undefined) {
      return context.json(
        { code: 'not_owner_session', error: 'Steering is available from the session that launched this run.' },
        409,
      );
    }
    // Send-time fence (R3-G7): re-verify generation, running stage, and target step immediately before delivery.
    const latest = await runOf(workspace, runKey);
    if (latest === undefined || latest.stage !== 'running' || latest.runId !== expectedRunId) {
      return context.json(
        { code: 'generation_changed', error: 'Workflow generation changed before guidance could be delivered.' },
        409,
      );
    }
    if (!isSessionRun(latest, options.sessionId))
      return context.json({ code: 'not_owner_session', error: 'Workflow owner changed.' }, 409);
    const latestRefs = await stepPanes.stepRefs(latest);
    const latestCurrent = resolveRunningAgentStep(latestRefs, current.id);
    if (latestCurrent === undefined || latestCurrent.id !== current.id) {
      return context.json(
        { code: 'step_changed', error: 'The running step changed before guidance could be delivered.' },
        409,
      );
    }
    try {
      await options.steer(current.id, message);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    const response: WorkflowSteerResponse = { delivered: true };
    return context.json(response);
  });

  app.post(routes.launch.path, async (context) => {
    if (options.launch === undefined) {
      return context.json({ error: 'Launching needs the mount of a session with a workflow runtime.' }, 409);
    }
    const parameters = await jsonBody(context);
    if (parameters === undefined) return context.json(INVALID_JSON_BODY, 400);
    const member = context.env?.enablingMember;
    const response = await (member === undefined ? options.launch(parameters) : options.launch(parameters, member));
    return context.json(response);
  });

  app.delete(routes.remove.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const sessionId = options.sessionId;
    if (sessionId === undefined || !(isSessionRun(record, sessionId) || isLaunchedRun(record, sessionId))) {
      return context.json({ error: 'Only the session that owns or launched this workflow can delete it.' }, 403);
    }
    const body = await jsonBody(context);
    if (body === undefined) return context.json(INVALID_JSON_BODY, 400);
    const expectedRunId = requireExpectedRunId(body, context.req.query('expectedRunId'));
    if (expectedRunId === undefined) {
      return context.json({ error: 'expectedRunId is required.' }, 400);
    }
    if (record.runId === undefined || expectedRunId !== record.runId) {
      return context.json({ error: 'Workflow run identity has changed.' }, 409);
    }
    let settled: WorkflowRunRecord | undefined = record;
    if (record.stage === 'running') {
      try {
        settled = await settleForDelete({ ...record, runId: record.runId }, context.req.raw.signal);
      } catch (error) {
        return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
      }
      if (settled === undefined)
        return context.json({ error: 'The workflow is still stopping. Try deleting it again in a moment.' }, 503);
    }
    // Read before the run directory goes: its progress log is what names the panes.
    const refs = await stepPanes.stepRefs(settled);
    let approvalWithdrawal: 'confirmed' | 'unconfirmed' | undefined;
    try {
      if (settled.stage === 'error' && settled.wait !== undefined) {
        const released = await releaseWait(registry, settled, options.approvals?.(), STOPPED_WHILE_WAITING);
        approvalWithdrawal = released.approvalWithdrawal;
      }
      await registry.deleteRun(settled, { expectedRunId });
      await removeStepPaneLogs(runtime, refs);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
    const response: WorkflowDeleteResponse = {
      deleted: true,
      ...(approvalWithdrawal === undefined ? {} : { approvalWithdrawal }),
    };
    return context.json(response);
  });

  app.post(routes.openRunDirectory.path, async (context) => {
    if (poApiCallerFrom(context.req.raw.headers)?.locality !== 'local') {
      return context.json({ error: 'Opening Finder is only available on the host.' }, 403);
    }
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    if (runtime.workflowHost.platform !== 'darwin') {
      return context.json({ error: 'Finder is only available on macOS.' }, 409);
    }
    try {
      const runDir = path.resolve(await registry.runDirectoryFor(record));
      if (getOrThrow(await runtime.fs.fileInfo(runDir, runtime.ioContext)).kind !== 'directory') {
        return context.json({ error: 'The run directory is not a folder.' }, 409);
      }
      await workflowShellOutput(runtime, ['/usr/bin/open', '-a', 'Finder', runDir], { timeoutMs: 5_000 });
      return context.json({ opened: true });
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.get(routes.artifacts.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const runDir = await registry.runDirectoryFor(record);
    const directory = context.req.query('directory') ?? '';
    const resolved = await resolveInsideRunDir(runtime, runDir, directory);
    if (resolved === undefined) return context.json({ error: 'That folder is not inside this run.' }, 400);
    if (!workflowOutputVisible(directory, 'directory'))
      return context.json({ error: 'That folder is private workflow state.' }, 403);
    try {
      const body: WorkflowArtifactsResponse = {
        runDir,
        description: record.runDirectory?.description ?? '',
        artifacts: await readRunArtifacts(runtime, runDir, record, directory),
      };
      return context.json(body);
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.get(routes.artifact.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const runDir = await registry.runDirectoryFor(record);
    const requested = context.req.param('name');
    const resolved = await resolveInsideRunDir(runtime, runDir, requested);
    if (resolved === undefined) return context.json({ error: `'${requested}' is not inside this run.` }, 400);
    if (!workflowOutputVisible(requested, 'file'))
      return context.json({ error: 'That file is private workflow state.' }, 403);
    if (context.req.query(ARTIFACT_RAW_PARAM) === '1') {
      const response = await streamArtifact(
        runtime,
        resolved,
        requested,
        context.req.header('range'),
        context.req.query(ARTIFACT_DOWNLOAD_PARAM) === '1',
        context.req.header('if-match'),
      );
      return response ?? context.json({ error: `'${requested}' has not been written.` }, 404);
    }
    const body = await readArtifact(runtime, resolved, requested);
    if (body === undefined) return context.json({ error: `'${requested}' has not been written.` }, 404);
    return context.json(body);
  });

  app.get(routes.artifactVersions.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const requested = context.req.param('name');
    if (!workflowOutputVisible(requested, 'file'))
      return context.json({ error: 'That file is private workflow state.' }, 403);
    const versions = await new WorkflowContentService(runtime).history(record.runId!, requested);
    const body: WorkflowArtifactVersionsResponse = {
      path: requested,
      versions: versions.map(formatArtifactVersion),
    };
    return context.json(body);
  });

  app.get(routes.artifactVersion.path, async (context) => {
    const workspace = context.req.param('workspace');
    const runKey = context.req.param('runKey');
    const record = await runOf(workspace, runKey);
    if (record === undefined) return context.json(missing(workspace, runKey), 404);
    const versionId = context.req.param('versionId');
    const content = new WorkflowContentService(runtime);
    // Only a version of this run's lineage, found through the run rather than by its ID alone.
    const version = (await content.history(record.runId!)).find((candidate) => candidate.versionId === versionId);
    if (version === undefined || !workflowOutputVisible(version.path, 'file'))
      return context.json({ error: 'That version is not part of this run.' }, 404);
    if (version.swept) return context.json({ error: 'That version was swept.' }, 410);
    const bytes = await content.read(await registry.runDirectoryFor(record), version);
    if (bytes === undefined) return context.json({ error: `'${version.path}' was removed in that version.` }, 404);
    const mimeType = artifactMimeType(version.path);
    const body: WorkflowArtifactContentResponse = {
      path: version.path,
      size: version.size,
      modifiedAt: new Date(version.createdAt).toISOString(),
      mimeType,
      ...(isTextArtifact(mimeType) ? { text: new TextDecoder().decode(bytes.subarray(0, MAX_ARTIFACT_BYTES)) } : {}),
      truncated: isTextArtifact(mimeType) && bytes.byteLength > MAX_ARTIFACT_BYTES,
    };
    return context.json(body);
  });

  return app;
}

/** Browser content type inferred from a filename without trusting client input. */
function artifactMimeType(requested: string): string {
  return ARTIFACT_MIME_TYPES[path.extname(requested).toLowerCase()] ?? 'application/octet-stream';
}

function isTextArtifact(mimeType: string): boolean {
  return mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType === 'application/xml';
}

/** One artifact's metadata and bounded text, or undefined when it is not readable. */
async function readArtifact(
  runtime: WorkflowRuntimeContext,
  resolved: string,
  requested: string,
): Promise<WorkflowArtifactContentResponse | undefined> {
  const file = await runtime.workflowHost.openArtifact(resolved);
  if (file === undefined) return undefined;
  try {
    const mimeType = artifactMimeType(requested);
    let text: string | undefined;
    if (isTextArtifact(mimeType)) {
      const bytes =
        file.size === 0 ? new Uint8Array() : await file.readRange(0, Math.min(file.size, MAX_ARTIFACT_BYTES) - 1);
      if (bytes === undefined) return undefined;
      text = new TextDecoder().decode(bytes);
    }
    return {
      path: requested,
      size: file.size,
      modifiedAt: file.modifiedAt,
      mimeType,
      ...(text === undefined ? {} : { text }),
      truncated: text !== undefined && file.size > MAX_ARTIFACT_BYTES,
    };
  } finally {
    await file.close();
  }
}

/** Streams media with byte-range support so browser audio, video, and PDF controls can seek. */
async function streamArtifact(
  runtime: WorkflowRuntimeContext,
  resolved: string,
  requested: string,
  rangeHeader: string | undefined,
  download: boolean,
  expectedVersion?: string,
): Promise<Response | undefined> {
  const file = await runtime.workflowHost.openArtifact(resolved);
  if (file === undefined) return undefined;
  let streaming = false;
  try {
    const stats = file;
    const version = file.version;
    if (expectedVersion !== undefined && expectedVersion !== version)
      return new Response(null, { status: 412, headers: { etag: version } });
    const mimeType = artifactMimeType(requested);
    let start = 0;
    let end = Math.max(0, stats.size - 1);
    let partial = false;
    const match = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/);
    if (
      rangeHeader !== undefined &&
      (!match ||
        (!match[1] && !match[2]) ||
        [match[1], match[2]].some((value) => value !== '' && !Number.isSafeInteger(Number(value))) ||
        stats.size === 0)
    )
      return new Response(null, { status: 416, headers: { etag: version, 'content-range': `bytes */${stats.size}` } });
    if (match !== null && match !== undefined && stats.size > 0) {
      const requestedStart = match[1] === '' ? undefined : Number(match[1]);
      const requestedEnd = match[2] === '' ? undefined : Number(match[2]);
      if (requestedStart === undefined && requestedEnd !== undefined) {
        start = Math.max(0, stats.size - requestedEnd);
      } else if (requestedStart !== undefined) {
        start = requestedStart;
        end = requestedEnd === undefined ? end : Math.min(requestedEnd, end);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= stats.size || start > end) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${String(stats.size)}` } });
      }
      partial = true;
    }
    const filename = path.basename(requested).replace(/["\\\r\n]/g, '_');
    const forceDownload = download || mimeType === 'text/html';
    const headers = new Headers({
      etag: version,
      'accept-ranges': 'bytes',
      'content-disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${filename}"`,
      'content-length': String(stats.size === 0 ? 0 : end - start + 1),
      'content-type': mimeType,
      'x-content-type-options': 'nosniff',
    });
    if (partial) headers.set('content-range', `bytes ${String(start)}-${String(end)}/${String(stats.size)}`);
    if (stats.size === 0) return new Response(null, { status: 200, headers });
    // Conditional native export ranges are bounded and checked against the opened file
    // both before and after reading. Browser media keeps the existing streaming path.
    if (expectedVersion !== undefined) {
      if (!partial || end - start + 1 > 1024 * 1024)
        return new Response(null, {
          status: 416,
          headers: { etag: version, 'content-range': `bytes */${stats.size}` },
        });
      const bytes = await file.readRange(start, end);
      if (bytes === undefined) return new Response(null, { status: 412, headers: { etag: version } });
      return new Response(new Uint8Array(bytes), { status: 206, headers });
    }
    const response = new Response(file.stream(start, end), { status: partial ? 206 : 200, headers });
    streaming = true;
    return response;
  } finally {
    if (!streaming) await file.close();
  }
}

/**
 * This package's API, mounted by a session with its runtime's `launch` and by
 * the hub without one.
 */
export function createWorkflowApi(
  runtime: WorkflowRuntimeContext,
  launch?: WorkflowHubApiOptions['launch'],
  /** The effective artifact-root workflow home of a session, when artifact storage is bound. */
  resolveHome?: (sessionId: string) => Promise<string | undefined>,
  approvals?: WorkflowHubApiOptions['approvals'],
  now: () => number = () => Date.now(),
): PoApi {
  return {
    basePath: WORKFLOW_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      const telemetry = createWorkflowTelemetry(runtime);
      const catalog = createWorkflowCatalogReader(defaultCatalogDeps(runtime));
      const apps = new Map<string, ReturnType<typeof createWorkflowHubApi>>();
      const appFor = (homeDir: string) => {
        let app = apps.get(homeDir);
        if (app !== undefined) return app;
        const sessionService = context.sessionService;
        const steer = sessionService?.steer?.bind(sessionService);
        app = createWorkflowHubApi({
          runtime,
          now,
          registry: new WorkflowRegistryService(runtime, homeDir),
          recordFilter: (record) =>
            context.sessionId === undefined ||
            isSessionRun(record, context.sessionId) ||
            isLaunchedRun(record, context.sessionId),
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(steer === undefined ? {} : { steer: (sessionId, message) => steer(sessionId, message) }),
          ...(launch === undefined ? {} : { launch }),
          ...(approvals === undefined ? {} : { approvals }),
          ...(context.sessionService === undefined
            ? {}
            : { isLiveSession: (sessionId: string) => context.sessionService!.isLive(sessionId) === true }),
        });
        apps.set(homeDir, app);
        return app;
      };
      /**
       * A session can own several registry homes, such as before and after its artifact folder moved, and a route
       * key names only the session. The home that holds the run answers; the first one answers for an unknown run.
       */
      const locationOfRun = async (
        homes: readonly WorkflowRunLocation[],
        workspace: string | undefined,
        runKey: string,
        request: Request,
      ): Promise<WorkflowRunLocation | undefined> => {
        if (homes.length < 2 || workspace === undefined) return homes[0];
        const name = decodeURIComponent(workspace);
        const found: { location: WorkflowRunLocation; runId: string | undefined }[] = [];
        for (const location of homes) {
          const record = await findRun(new WorkflowRegistryService(runtime, location.homeDir), name, runKey);
          if (record !== undefined) found.push({ location, runId: record.runId });
        }
        if (found.length < 2 || request.method === 'GET') return found[0]?.location ?? homes[0];
        // The same key in two homes: a change names the generation it means.
        const body: unknown = await request
          .clone()
          .json()
          .catch(() => undefined);
        const expected = (body as { expectedRunId?: unknown } | null | undefined)?.expectedRunId;
        return (found.find(({ runId }) => runId !== undefined && runId === expected) ?? found[0])!.location;
      };
      return {
        async fetch(request, admittedMember) {
          const pathname = new URL(request.url).pathname;
          const operation =
            Object.entries(routes).find(
              ([, route]) =>
                route.method === request.method &&
                new RegExp(`^${route.path.replace(':name{.+}', '.+').replace(/:[a-zA-Z]+/gu, '[^/]+')}$`, 'u').test(
                  pathname,
                ),
            )?.[0] ?? 'other';
          return telemetry.runInSpan('po_workflow.request', { operation }, async () => {
            if (request.method === routes.catalog.method && pathname === routes.catalog.path) {
              const cwd = context.cwd ?? runtime.cwd;
              try {
                return Response.json({ cwd, workflows: presentWorkflowCatalog(await catalog.read(cwd)) });
              } catch (error) {
                void telemetry.recordWarning('po_workflow.catalog_read_failed', error);
                return Response.json({ error: 'The workflow catalog could not be read.' }, { status: 503 });
              }
            }
            // Registry homes come from the workflow store. The caller's own home leads, so an unqualified
            // run key resolves there even before its first run is admitted: a session's artifact home, or
            // the host registry home a sessionless caller admits into.
            const homeDirectory = context.homeDirectory ?? context.environment?.HOME;
            const own =
              context.sessionId === undefined || homeDirectory === undefined
                ? new WorkflowRegistryService(runtime).authorityId
                : ((await resolveHome?.(context.sessionId)) ??
                  sessionWorkflowHome(context.environment ?? {}, homeDirectory, context.sessionId));
            const locations = await workflowRunLocations(runtime, [own]);
            const url = new URL(request.url);
            // Every owner's registry, because a step session does not know which owner ran it.
            const stepRuns = request.method === routes.stepRuns.method ? STEP_RUNS_PATH.exec(url.pathname) : null;
            if (stepRuns !== null) {
              let sessionId: string;
              try {
                sessionId = decodeURIComponent(stepRuns[1] as string);
              } catch {
                return Response.json({ error: 'Invalid session identity encoding.' }, { status: 400 });
              }
              if (!isSafeSegment(sessionId)) return Response.json({ error: 'Invalid session id.' }, { status: 400 });
              if (context.sessionId !== undefined && context.sessionId !== sessionId)
                return Response.json({ error: 'A session reads only the runs it was a step of.' }, { status: 403 });
              const parsed = await readWorkflowRuns(runtime, { locations });
              const views = parsed
                .map((run) => run.view)
                .filter((view) => ranStepOf(view, sessionId))
                .map((view) => projectStepScopedRun(view, sessionId));
              const response: WorkflowStepRunsResponse = { runs: presentWorkflowRuns(views, now()) };
              return Response.json(response);
            }
            const segments = url.pathname.split('/');
            let requestedKey: string | undefined;
            try {
              requestedKey = segments[3] === undefined ? undefined : decodeURIComponent(segments[3]);
            } catch {
              return Response.json({ error: 'Invalid workflow identity encoding.' }, { status: 400 });
            }
            const qualified = requestedKey === undefined ? undefined : parseWorkflowRouteKey(requestedKey);
            const location =
              qualified === undefined
                ? locations[0]
                : await locationOfRun(
                    locations.filter((candidate) => candidate.ownerSessionId === qualified.owner),
                    segments[2],
                    qualified.runKey,
                    request,
                  );
            if (location === undefined || (requestedKey?.includes('~') && qualified === undefined))
              return Response.json({ error: 'Workflow registry is unavailable.' }, { status: 404 });
            if (qualified !== undefined) {
              segments[3] = encodeURIComponent(qualified.runKey);
              url.pathname = segments.join('/');
            }
            request.signal.throwIfAborted();
            return appFor(location.homeDir).fetch(new Request(url, request), { enablingMember: admittedMember });
          });
        },
        // Nothing outlives a request: a stream's loop ends when its own socket
        // aborts, and the caches it touched are per run rather than per client.
        close: () => telemetry.shutdown(),
      };
    },
  };
}
