import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { api } from '../../../../../../generated/client';
import {
  ARTIFACT_DOWNLOAD_PARAM,
  ARTIFACT_NAME_PARAM,
  ARTIFACT_RAW_PARAM,
  STEP_TARGET_PARAM,
} from '../../../../../types/apiRoutes';
import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import {
  WORKFLOW_SCREEN_EVENT,
  type WorkflowArtifactContentResponse,
  type WorkflowArtifactVersionsResponse,
  type WorkflowArtifactsResponse,
  type WorkflowControlResponse,
  type WorkflowDeleteResponse,
  type WorkflowPauseResponse,
  type WorkflowResumeResponse,
  type WorkflowScreenEvent,
  type WorkflowSteerResponse,
  type WorkflowStopResponse,
} from '../../../../../types/webWorkflowTerminal';
import { refusalCode } from './childWorkflow';
import { localSessionId, qualifyRunForHost } from './workflowActivity';

/**
 * The page's half of this package's hub API: one run's terminal and the files
 * its run directory holds.
 *
 * These are adapters now, not a transport. The generated client owns the URL
 * and the sealed transport with it, so nothing here spells a mount. What stays
 * is this package's own vocabulary: which refusals the reader is shown, and the
 * shapes the terminal expects back.
 *
 * A run belongs to its multiplexer rather than to a session, so the same API
 * answers at the hub and inside a session's own server. Passing a session id
 * addresses that session's copy and passing none addresses the hub. The deleted
 * builder made that branch the other way round: it always built the hub's
 * absolute URL, then rewrote the plugin prefix into the session's with
 * String.replace, so a session's URL was a hub URL with its head swapped.
 */

const UNREACHABLE = 'The cockpit hub is unreachable.';

/** One of the scopes this API mounts at; every route is the same on all of them. */
type WorkflowScope = typeof api.host;

/** The hub, or one session's own copy of it; a null session id is the hub. */
function scoped(sessionId?: string | null): WorkflowScope {
  return sessionId == null ? api.host : api.session(sessionId);
}

/** The run every route addresses, as the route table's two path parameters. */
function runParams(workspace: string, runKey: string): { workspace: string; runKey: string } {
  return { workspace, runKey };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The message a reader is shown: the route's own words, or why there were none.
 *
 * `error` is optional because an answered call that simply carried the wrong
 * shape reaches here too, and that result has no error field at all.
 */
function messageOf(result: { status: number; error?: string }, fallback: string): string {
  if (result.status === 0) return UNREACHABLE;
  return result.error === undefined || result.error === '' ? fallback : result.error;
}

/**
 * One artifact's URL, with its path filled in.
 *
 * An artifact is named by its path inside the run directory, which Hono matches
 * as the one multi-segment parameter `:name{.+}`. The client's own `params`
 * substitution fills a single segment and percent-encodes the separating slash
 * with it, which would move every nested artifact's URL, so that one segment is
 * substituted here instead: each segment encoded, the slashes between them
 * kept. Everything left of it still comes from the client.
 */
function artifactUrl(
  scope: WorkflowScope,
  workspace: string,
  runKey: string,
  artifactPath: string,
  query?: Record<string, number>,
): string {
  return scope.artifact
    .url({ params: runParams(workspace, runKey), ...(query === undefined ? {} : { query }) })
    .replace(ARTIFACT_NAME_PARAM, artifactPath.split('/').map(encodeURIComponent).join('/'));
}

function artifactVersionsUrl(scope: WorkflowScope, workspace: string, runKey: string, artifactPath: string): string {
  return scope.artifactVersions
    .url({ params: runParams(workspace, runKey) })
    .replace(ARTIFACT_NAME_PARAM, artifactPath.split('/').map(encodeURIComponent).join('/'));
}

/** The pane a terminal call names, when it reads one step's rather than the run's current one. */
function stepBody(step: string | undefined): { step?: string } {
  return step === undefined ? {} : { step };
}

/**
 * Follows one run's screen until the run settles or the caller stops.
 *
 * Returns the stop function. The stream is server-sent events, so a hub that
 * restarts reconnects on its own and the page keeps painting. The route is
 * declared `stream: true`, which is why the client hands out its address and no
 * call: an `EventSource` opens it directly, and a relayed call would buffer a
 * response that never ends. A stream the server refuses outright does not
 * reconnect, so `onClosed` tells the reader instead of leaving it waiting.
 */
export function followScreen(
  workspace: string,
  runKey: string,
  onEvent: (event: WorkflowScreenEvent) => void,
  sessionId?: string | null,
  step?: string,
  onClosed?: (message: string) => void,
): () => void {
  const source = new EventSource(
    scoped(sessionId).screen.url({
      params: runParams(workspace, runKey),
      ...(step === undefined ? {} : { query: { [STEP_TARGET_PARAM]: step } }),
    }),
  );
  const stop = (): void => {
    source.removeEventListener(WORKFLOW_SCREEN_EVENT, handler as EventListener);
    source.removeEventListener('error', failed);
    source.close();
  };
  let received = false;
  const handler = (message: MessageEvent<string>): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.data);
    } catch {
      return; // A torn frame; the next one repaints the whole screen anyway.
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.lines)) return;
    received = true;
    const event = parsed as unknown as WorkflowScreenEvent;
    onEvent(event);
    // The server ends the stream once the run settles. Left open, EventSource would reconnect
    // and replay a finished run for as long as the tab stays open.
    if (event.ended === true) stop();
  };
  // A dropped stream is still CONNECTING while EventSource retries; CLOSED means it gave up.
  const failed = (): void => {
    if (source.readyState !== EventSource.CLOSED) return;
    stop();
    onClosed?.(received ? "The run's screen stream disconnected." : "The run's screen stream could not be opened.");
  };
  source.addEventListener(WORKFLOW_SCREEN_EVENT, handler as EventListener);
  source.addEventListener('error', failed);
  return stop;
}

/** Takes the keyboard for one run, renewing when this page already holds it. */
export async function takeControl(
  workspace: string,
  runKey: string,
  token?: string,
  sessionId?: string | null,
  step?: string,
): Promise<WorkflowControlResponse> {
  const result = await scoped(sessionId).control({
    params: runParams(workspace, runKey),
    body: { token, ...stepBody(step) },
  });
  if (result.status === 0) return { held: false, reason: UNREACHABLE };
  // A refusal carries the same shape as a grant, so the body is read before the
  // status: a 409 says who holds the keyboard and why, which is the answer.
  if (isRecord(result.data) && typeof result.data.held === 'boolean') {
    return result.data as unknown as WorkflowControlResponse;
  }
  return { held: false, reason: messageOf(result, 'The run refused the keyboard.') };
}

export async function releaseControl(
  workspace: string,
  runKey: string,
  token: string,
  sessionId?: string | null,
  step?: string,
): Promise<void> {
  await scoped(sessionId).control({
    params: runParams(workspace, runKey),
    body: { token, release: true, ...stepBody(step) },
  });
}

/** Sends literal keystrokes; the reason comes back when the lease has moved on. */
export async function sendKeys(
  workspace: string,
  runKey: string,
  token: string,
  data: string,
  sessionId?: string | null,
  step?: string,
): Promise<{ error?: string }> {
  const result = await scoped(sessionId).keys({
    params: runParams(workspace, runKey),
    body: { token, data, ...stepBody(step) },
  });
  if (result.ok) return {};
  return { error: messageOf(result, 'The run would not take those keys.') };
}

/** Matches the run's terminal to the viewport of whoever holds the keyboard. */
export async function resizeRun(
  workspace: string,
  runKey: string,
  token: string,
  columns: number,
  rows: number,
  sessionId?: string | null,
  step?: string,
): Promise<void> {
  await scoped(sessionId).resize({
    params: runParams(workspace, runKey),
    body: { token, columns, rows, ...stepBody(step) },
  });
}

export type DeleteWorkflowResult = { result: WorkflowDeleteResponse } | { error: string; status?: number };

/** Permanently removes one settled run and its run directory. */
export async function deleteWorkflowRun(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
  options?: { expectedRunId?: string },
): Promise<DeleteWorkflowResult> {
  const result = await scoped(sessionId).remove({
    params: runParams(workspace, runKey),
    body: options?.expectedRunId === undefined ? {} : { expectedRunId: options.expectedRunId },
  });
  if (!result.ok) return { error: messageOf(result, 'The workflow could not be deleted.'), status: result.status };
  if (result.data.deleted === true) return { result: result.data };
  return { error: 'The workflow hub returned an invalid deletion response.' };
}

export type StopWorkflowResult = { result: WorkflowStopResponse } | { error: string; status?: number };

/** Asks the engine running a workflow to stop it; the run settles on its own shortly after. */
export async function stopWorkflowRun(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
  options?: { expectedRunId?: string },
): Promise<StopWorkflowResult> {
  const result = await scoped(sessionId).stop({
    params: runParams(workspace, runKey),
    body: options?.expectedRunId === undefined ? {} : { expectedRunId: options.expectedRunId },
  });
  if (!result.ok) return { error: messageOf(result, 'The workflow could not be stopped.'), status: result.status };
  if (result.data.requested === true) return { result: result.data };
  return { error: 'The workflow hub returned an invalid stop response.' };
}

export type PauseWorkflowResult = { result: WorkflowPauseResponse } | { error: string; status?: number };

/** Asks the owning session's engine to pause the workflow at its next safe point. */
export async function pauseWorkflowRun(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
  options?: { reason?: string; expectedRunId?: string },
): Promise<PauseWorkflowResult> {
  const result = await scoped(sessionId).pause({
    params: runParams(workspace, runKey),
    body: {
      ...(options?.reason === undefined ? {} : { reason: options.reason }),
      ...(options?.expectedRunId === undefined ? {} : { expectedRunId: options.expectedRunId }),
    },
  });
  if (!result.ok) return { error: messageOf(result, 'The workflow could not be paused.'), status: result.status };
  if (result.data.requested === true) return { result: { requested: true } };
  return { error: 'The workflow hub returned an invalid pause response.' };
}

export type ResumeWorkflowResult = { result: WorkflowResumeResponse } | { error: string; status?: number };

/** Asks the owning session's engine to resume a paused workflow. */
export async function resumeWorkflowRun(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
  options?: { expectedRunId?: string },
): Promise<ResumeWorkflowResult> {
  const result = await scoped(sessionId).resume({
    params: runParams(workspace, runKey),
    body: options?.expectedRunId === undefined ? {} : { expectedRunId: options.expectedRunId },
  });
  if (!result.ok) return { error: messageOf(result, 'The workflow could not be resumed.'), status: result.status };
  if (result.data.requested === true) return { result: { requested: true } };
  return { error: 'The workflow hub returned an invalid resume response.' };
}

export type SteerStepResult =
  | { result: WorkflowSteerResponse }
  | { code?: ReturnType<typeof refusalCode>; error: string; status?: number };

/**
 * Sends guidance to the agent session a running step is in: the run's current
 * step, or `step`, the session of one step of a parallel group.
 */
export async function steerStep(
  workspace: string,
  runKey: string,
  message: string,
  sessionId?: string | null,
  step?: string,
  options?: { expectedRunId?: string },
): Promise<SteerStepResult> {
  const localStep = step === undefined ? undefined : localSessionId(step);
  const result = await scoped(sessionId).steer({
    params: runParams(workspace, runKey),
    body: {
      message,
      ...(localStep === undefined ? {} : { step: localStep }),
      ...(options?.expectedRunId === undefined ? {} : { expectedRunId: options.expectedRunId }),
    },
  });
  if (!result.ok)
    return {
      error: messageOf(result, 'The step would not take that guidance.'),
      code: refusalCode(result.status, result.data),
      status: result.status,
    };
  if (result.data?.delivered === true) return { result: { delivered: true } };
  return { error: 'The workflow hub returned an invalid steer response.' };
}

/** Opens the current registry folder, never a browser-supplied path. */
export async function openRunDirectory(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
): Promise<{ error?: string }> {
  const result = await scoped(sessionId).openRunDirectory({ params: runParams(workspace, runKey) });
  if (!result.ok) return { error: messageOf(result, 'The run folder could not be opened in Finder.') };
  return result.data.opened === true ? {} : { error: 'The workflow hub returned an invalid folder response.' };
}

/**
 * The runs a step session was a step of, read from the host's registry. A stopped step session gets no
 * channel, so this is how its strip and Workflow tab learn their run; undefined when the host refuses.
 */
export async function fetchStepRuns(sessionId: string): Promise<WorkflowRunView[] | undefined> {
  const result = await api.host.stepRuns({ params: { sessionId: localSessionId(sessionId) } });
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return undefined;
    if (result.status === 404) return [];
    throw new Error('Workflow lookup failed');
  }
  return result.data.runs.map((run) => qualifyRunForHost(run, sessionId));
}

export type ArtifactsResult = { artifacts: WorkflowArtifactsResponse } | { error: string };

export async function fetchArtifacts(
  workspace: string,
  runKey: string,
  sessionId?: string | null,
  directory?: string,
  signal?: AbortSignal,
): Promise<ArtifactsResult> {
  const result = await scoped(sessionId).artifacts({
    params: runParams(workspace, runKey),
    query: { directory },
    signal,
  });
  if (!result.ok) return { error: messageOf(result, 'This run has no directory to read.') };
  return { artifacts: result.data };
}

export type ArtifactResult = { artifact: WorkflowArtifactContentResponse } | { error: string };

/** Trusted same-origin URL for browser-native media previews and downloads. */
export function artifactContentUrl(
  workspace: string,
  runKey: string,
  path: string,
  download = false,
  sessionId?: string | null,
): string {
  return artifactUrl(scoped(sessionId), workspace, runKey, path, {
    [ARTIFACT_RAW_PARAM]: 1,
    ...(download ? { [ARTIFACT_DOWNLOAD_PARAM]: 1 } : {}),
  });
}

/**
 * One artifact's metadata and text.
 *
 * The only route here that addresses itself rather than being called: its path
 * parameter spans segments, so the URL comes from `artifactUrl` and the request
 * goes over the same sealed transport the client is built on.
 */
export async function fetchArtifact(
  workspace: string,
  runKey: string,
  path: string,
  sessionId?: string | null,
): Promise<ArtifactResult> {
  try {
    const response = await browserTransport.fetch(artifactUrl(scoped(sessionId), workspace, runKey, path));
    const body = (await response.json()) as unknown;
    if (!response.ok) {
      const error = isRecord(body) && typeof body.error === 'string' && body.error !== '' ? body.error : '';
      return { error: error === '' ? 'That file has not been written.' : error };
    }
    return { artifact: body as WorkflowArtifactContentResponse };
  } catch {
    return { error: UNREACHABLE };
  }
}

export type ArtifactVersionsResult = { versions: WorkflowArtifactVersionsResponse } | { error: string };

/** Sealed, immutable versions of one artifact path, oldest first. */
export async function fetchArtifactVersions(
  workspace: string,
  runKey: string,
  path: string,
  sessionId?: string | null,
): Promise<ArtifactVersionsResult> {
  try {
    const response = await browserTransport.fetch(artifactVersionsUrl(scoped(sessionId), workspace, runKey, path));
    const body = (await response.json()) as unknown;
    if (!response.ok) {
      const error = isRecord(body) && typeof body.error === 'string' && body.error !== '' ? body.error : '';
      return { error: error === '' ? 'Artifact version history could not be loaded.' : error };
    }
    return { versions: body as WorkflowArtifactVersionsResponse };
  } catch {
    return { error: UNREACHABLE };
  }
}

/** One sealed artifact version's content, read from its immutable snapshot. */
export async function fetchArtifactVersion(
  workspace: string,
  runKey: string,
  versionId: string,
  sessionId?: string | null,
): Promise<ArtifactResult> {
  const result = await scoped(sessionId).artifactVersion({
    params: { ...runParams(workspace, runKey), versionId },
  });
  if (!result.ok) return { error: messageOf(result, 'That artifact version is no longer available.') };
  return { artifact: result.data };
}
