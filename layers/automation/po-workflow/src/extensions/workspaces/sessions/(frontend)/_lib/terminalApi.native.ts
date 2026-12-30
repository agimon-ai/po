import { encodeBase64 } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { nativeApiTransport } from '@agimon-ai/po-core/native';

import { api } from '../../../../../../generated/client.native';
import {
  ARTIFACT_DOWNLOAD_PARAM,
  ARTIFACT_NAME_PARAM,
  ARTIFACT_RAW_PARAM,
  STEP_TARGET_PARAM,
} from '../../../../../types/apiRoutes';
import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import {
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

/**
 * The transport's own signal type. pi-durable's types bring @types/node into native typechecks, and
 * which global AbortSignal wins then depends on file order; the runtime object is the same either way.
 * ponytail: a type-only cast; drop it once po-core's native types stop reaching @types/node.
 */
const transportSignal = (signal: AbortSignal) =>
  signal as unknown as NonNullable<Parameters<typeof nativeApiTransport>[1]>['signal'];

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

/** One finite screen read over the session-bound sealed transport. */
export async function readScreen(
  workspace: string,
  runKey: string,
  sessionId: string | null,
  step: string | undefined,
  signal: AbortSignal,
): Promise<WorkflowScreenEvent> {
  const response = await nativeApiTransport(
    scoped(sessionId).snapshot.url({
      params: runParams(workspace, runKey),
      query: { [STEP_TARGET_PARAM]: step },
    }),
    { signal: transportSignal(signal) },
  );
  const body: unknown = await response.json();
  if (!response.ok)
    throw new Error(isRecord(body) && typeof body.error === 'string' ? body.error : 'The screen could not be read.');
  if (
    !isRecord(body) ||
    !Array.isArray(body.lines) ||
    body.lines.length > 48 ||
    !body.lines.every((line) => typeof line === 'string' && line.length <= 4096) ||
    !isRecord(body.capabilities) ||
    typeof body.capabilities.readable !== 'boolean' ||
    typeof body.capabilities.writable !== 'boolean' ||
    typeof body.capabilities.resizable !== 'boolean'
  ) {
    throw new Error('The workflow hub returned an invalid screen.');
  }
  return body as unknown as WorkflowScreenEvent;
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
): Promise<ArtifactsResult> {
  const result = await scoped(sessionId).artifacts({ params: runParams(workspace, runKey), query: { directory } });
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
    const response = await nativeApiTransport(artifactUrl(scoped(sessionId), workspace, runKey, path));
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
    const response = await nativeApiTransport(artifactVersionsUrl(scoped(sessionId), workspace, runKey, path));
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

const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;

/** Drain each UTF-8 snapshot before asking the server for another screen. */
export function finiteScreenReader(load: (signal: AbortSignal) => Promise<WorkflowScreenEvent>) {
  let bytes: Uint8Array = new Uint8Array(0);
  let cursor = 0;
  let generation = 0;
  let frame: WorkflowScreenEvent | undefined;
  return async (from: number, previous: string | undefined, signal: AbortSignal) => {
    if (signal.aborted) throw new Error('Preview cancelled.');
    let reset = previous !== String(generation) || from !== cursor;
    if (!frame || cursor >= bytes.length || reset) {
      const next = await load(signal);
      if (signal.aborted) throw new Error('Preview cancelled.');
      frame = next;
      bytes = utf8(next.lines.join('\r\n'));
      cursor = 0;
      generation += 1;
      reset = true;
    }
    const chunk = bytes.subarray(cursor, cursor + MAX_FRAME_BYTES);
    cursor += chunk.length;
    return {
      chunk: encodeBase64(chunk),
      offset: cursor,
      reset,
      generation: String(generation),
      exists: frame.capabilities.readable,
      hasMore: cursor < bytes.length,
      ended: frame.ended === true,
    };
  };
}

/** Raw media uses the same scoped sealed route as artifact metadata. */
export async function fetchArtifactMedia(
  workspace: string,
  runKey: string,
  path: string,
  sessionId: string | null,
  signal: AbortSignal,
): Promise<{ data: string; mimeType: string }> {
  if (signal.aborted) throw new Error('Preview cancelled.');
  const response = await nativeApiTransport(artifactContentUrl(workspace, runKey, path, false, sessionId), {
    signal: transportSignal(signal),
  });
  if (signal.aborted) throw new Error('Preview cancelled.');
  if (!response.ok) throw new Error('That artifact could not be read.');
  const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (
    !/^(application\/pdf|image\/(png|jpeg|gif|webp|bmp)|audio\/(mpeg|mp4|wav|x-wav|ogg|webm|aac|flac)|video\/(mp4|webm|quicktime|ogg))$/.test(
      mimeType,
    )
  )
    throw new Error('This artifact type cannot be previewed.');
  if (Number(response.headers.get('content-length')) > MAX_MEDIA_BYTES)
    throw new Error('This artifact exceeds the 5 MiB preview limit.');
  const bytes = await response.arrayBuffer();
  if (signal.aborted) throw new Error('Preview cancelled.');
  if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error('This artifact exceeds the 5 MiB preview limit.');
  return { data: encodeBase64(new Uint8Array(bytes)), mimeType };
}

function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const character of text) {
    let code = character.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return Uint8Array.from(bytes);
}

/** Binds a save to this package's guarded sealed route and one file version. */
export async function prepareArtifactSave(
  workspace: string,
  runKey: string,
  path: string,
  sessionId: string | null,
  signal: AbortSignal,
): Promise<Parameters<NonNullable<WebPluginSlotProps['nativeSaveFile']>>[0]> {
  const load = async (headers: Record<string, string>, signal: AbortSignal): Promise<Response> => {
    if (signal.aborted) throw new Error('Download cancelled.');
    return nativeApiTransport(artifactContentUrl(workspace, runKey, path, true, sessionId), {
      headers,
      signal: transportSignal(signal),
    });
  };
  const probe = await load({ Range: 'bytes=0-0' }, signal);
  if (signal.aborted) throw new Error('Download cancelled.');
  const range = /^bytes 0-0\/(\d+)$/u.exec(probe.headers.get('content-range') ?? '');
  const empty =
    (probe.status === 416 && probe.headers.get('content-range') === 'bytes */0') ||
    (probe.status === 200 && probe.headers.get('content-length') === '0');
  if (!empty && (probe.status !== 206 || !range)) throw new Error('The file does not support bounded downloads.');
  const size = empty ? 0 : Number(range![1]);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size.');
  const probeBytes = await probe.arrayBuffer();
  if (probeBytes.byteLength !== (empty ? 0 : 1)) throw new Error('Invalid file response.');
  const version = probe.headers.get('etag');
  if (!version) throw new Error('The file has no version validator.');
  return {
    name: path.split(/[\\/]/u).at(-1) ?? '',
    mimeType: probe.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
    size,
    signal,
    read: async (offset, count, signal) => {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(count) ||
        offset < 0 ||
        count < 1 ||
        count > 1024 * 1024 ||
        offset + count > size
      )
        throw new Error('Invalid download range.');
      const end = offset + count - 1;
      const response = await load({ Range: `bytes=${offset}-${end}`, 'If-Match': version }, signal);
      if (signal.aborted) throw new Error('Download cancelled.');
      if (
        response.status !== 206 ||
        response.headers.get('etag') !== version ||
        response.headers.get('content-range') !== `bytes ${offset}-${end}/${size}`
      )
        throw new Error('The file changed or its range response is invalid.');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (signal.aborted) throw new Error('Download cancelled.');
      if (bytes.byteLength !== count) throw new Error('The file response is incomplete.');
      return bytes;
    },
  };
}
