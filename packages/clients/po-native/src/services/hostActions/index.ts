import { encodeBase64, t, type SessionGroupBulkResult } from '@agimon-ai/po-core/native';
import { PROFILE_ICON_MAX_DATA_URL_LENGTH, PROFILE_ICON_MIME_TYPES } from '@agimon-ai/po-core/profileIdentity';
import {
  type ApiResult,
  type ApiTransport,
  type WebTemplateRailWorkspaceDiscovery,
  apiResponse,
  createApiClient,
  defineApiRoutes,
  nativeApiTransport,
  sessionApiAddress,
  sessionApiPath,
} from '@agimon-ai/po-core/web';
import { parseProfileCatalog, rangedFileBlob } from '@agimon-ai/po-web-components/text';
import {
  assertMutationCurrent,
  captureMutationTarget,
  mutationAddress,
  sessionsStore,
  validateMutationPath,
  type MutationTarget,
  type TrustedMutationEpoch,
  applySessionsSnapshot,
  applyWorkspacesSnapshot,
  cacheParticipantAvatar,
  parseSessionGroupBulkResponse,
  parseStrictHostSessions,
  parseStrictHostWorkspaces,
  qualifyHostId,
  splitHostId,
  type StarterPo,
} from '@agimon-ai/po-web-dashboard/core';
import {
  DIRECTORIES_API_ROUTE,
  DIRECTORY_CHILDREN_API_ROUTE,
  type DirectoryListing,
  MAX_RANGED_SESSION_FILE_BYTES,
  MAX_SESSION_FILE_BYTES,
  type PiSessionHistoryItem,
  type SessionSummary,
  sessionAssetError,
  sessionAttachmentUrl,
  sessionFileUrl,
  WORKSPACES_API_ROUTE,
  type WorkspaceSummary,
} from '@agimon-ai/po-web-dashboard/types';

// Binds nativeApiTransport to the sealed, step-up aware shell transport.
import { apiTransportForHost, mutationTransport, nativeMutationScope } from '../apiTransport';
import '../byteCodec';

/**
 * The cockpit rail's session and workspace requests, over the phone's sealed channel. The same
 * routes and replies as po-web-dashboard's hubApi, which reaches them through the browser session.
 */

type Result<T> = T | { error: string };

/**
 * The host's own workspace and session routes, as data. Host-owned, so each hangs off its scope root
 * and the base path is never read; the client supplies the scope and the encoding.
 */
const HOST_ROUTES = defineApiRoutes({
  remove: { method: 'DELETE', path: '/', host: true, query: ['removeSessions'] },
  createSession: { method: 'POST', path: '/sessions', host: true, response: apiResponse<unknown>() },
  sessionDetail: { method: 'GET', path: '/sessions/:sessionId', host: true, response: apiResponse<unknown>() },
  restart: { method: 'POST', path: '/restart', host: true },
  move: { method: 'POST', path: '/move', host: true },
  role: { method: 'POST', path: '/role', host: true },
  history: { method: 'GET', path: '/history', host: true, response: apiResponse<unknown>() },
  resume: { method: 'POST', path: '/resume', host: true, response: apiResponse<unknown>() },
});

function hostClient(transport: ApiTransport) {
  return createApiClient(HOST_ROUTES, {
    scopes: ['workspace', 'session'],
    basePath: 'host',
    transport,
    sessionAddress: sessionApiAddress,
  });
}
const host = hostClient(nativeApiTransport);

function captureWrite(path: string, explicitHost?: string) {
  const { hostId, workspaceId, sessionId } = mutationAddress(path);
  const scope = nativeMutationScope(explicitHost ?? hostId);
  const epoch = () => sessionsStore.state.hostAuthOwnerEpochs?.[scope.hostId] ?? 0;
  const target = captureMutationTarget({ scope, workspaceId, sessionId, hostAuthOwnerEpoch: epoch() });
  const trustedEpoch = () => {
    if (!explicitHost && !hostId && nativeMutationScope().hostId !== scope.hostId) return undefined;
    const state = sessionsStore.state;
    if (
      state.updateRequiredHosts?.[scope.hostId] ||
      (sessionId && (state.byId[sessionId]?.canInteract === false || state.interactions?.[sessionId] === false))
    )
      return undefined;
    return epoch();
  };
  return { target, trustedEpoch };
}

/** Keep the displayed review tied to its original sealed session until the token changes. */
export function bindCoordinationReview(hostId: string, workspaceId: string) {
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}`;
  try {
    const { target, trustedEpoch } = captureWrite(path, hostId);
    if (target.scope.kind !== 'paired-host') return undefined;
    const pinned = bindMutation(target, path, trustedEpoch);
    return async (change: RequestInit) => {
      pinned.check();
      const response = await pinned.send(path, change);
      pinned.check();
      return response;
    };
  } catch {
    return undefined;
  }
}

/** Bind a generated client for one write and its optional detail read. */
async function hostWrite<T>(action: (client: typeof host) => Promise<T>): Promise<Result<T>> {
  let pinned: ReturnType<typeof mutationTransport> | undefined;
  const client = hostClient(async (path, init = {}) => {
    if (!pinned) {
      const { target, trustedEpoch } = captureWrite(path);
      pinned = bindMutation(target, path, trustedEpoch);
    }
    pinned.check();
    const response = await pinned.send(path, init);
    pinned.check();
    return response;
  });
  const result = await action(client);
  try {
    pinned?.check();
  } catch {
    return { error: unanswered() };
  }
  return result;
}

/** Read when it is shown, so it follows the language. */
const unanswered = () => t('native.settingsApi.unanswered', 'The request did not reach Po on your computer.');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorOf(body: unknown, status: number): { error: string } {
  // Status 0 is the one call the transport never answered: no channel, a declined step-up, or a refused target.
  if (status === 0) return { error: unanswered() };
  return {
    error:
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : t('native.hostActions.answered', 'Po answered {status}.', { status: String(status) }),
  };
}

function failureOf(result: ApiResult<unknown>): { error: string } | undefined {
  return result.ok ? undefined : errorOf(result.data, result.status);
}

function matchesWorkspaceSession(value: unknown, workspaceId: string, sessionId: string): value is SessionSummary {
  return (
    isRecord(value) &&
    value.id === sessionId &&
    value.workspaceId === (splitHostId(workspaceId)?.localId ?? workspaceId)
  );
}
async function sessionDetail(
  client: typeof host,
  workspaceId: string,
  sessionId: string,
): Promise<SessionSummary | undefined> {
  // The hub socket delivers the summary too; this read only closes a missed-event race.
  const result = await client.workspace(workspaceId).sessionDetail({ params: { sessionId } });
  return result.ok && matchesWorkspaceSession(result.data, workspaceId, sessionId) ? result.data : undefined;
}

/** A named profile pins the session to it; leaving it out lets the workspace default apply. */
export async function createWorkspaceSession(
  workspaceId: string,
  name?: string,
  profile?: string,
  bot?: true,
): Promise<Result<{ sessionId: string; session?: SessionSummary }>> {
  return hostWrite(async (client) => {
    const result = await client.workspace(workspaceId).createSession({
      body: {
        name,
        ...(profile === undefined ? {} : { selection: { profile } }),
        ...(bot === undefined ? {} : { bot }),
      },
    });
    const body = result.data;
    if (!result.ok || !isRecord(body) || typeof body.sessionId !== 'string' || !body.sessionId)
      return errorOf(body, result.status);
    const session = matchesWorkspaceSession(body.session, workspaceId, body.sessionId)
      ? body.session
      : await sessionDetail(client, workspaceId, body.sessionId);
    return { sessionId: body.sessionId, ...(session ? { session } : {}) };
  });
}

export async function stopSession(sessionId: string): Promise<{ error: string } | undefined> {
  return hostWrite(async (client) => {
    return failureOf(await client.session(sessionId).remove());
  });
}

export async function restartSession(sessionId: string): Promise<{ error: string } | undefined> {
  return hostWrite(async (client) => {
    return failureOf(await client.session(sessionId).restart());
  });
}

/** Re-read destination metadata after restart, closing a missed hub-upsert race. */
export async function moveSession(
  sessionId: string,
  workspaceId: string,
): Promise<Result<{ session?: SessionSummary }>> {
  return hostWrite(async (client) => {
    const owner = splitHostId(sessionId);
    if (owner?.hostId !== splitHostId(workspaceId)?.hostId)
      return { error: t('native.hostActions.sameComputer', 'Choose a workspace on the same computer.') };
    const result = await client
      .session(sessionId)
      .move({ body: { workspaceId: splitHostId(workspaceId)?.localId ?? workspaceId } });
    const failure = failureOf(result);
    if (failure) return failure;
    const session = await sessionDetail(client, workspaceId, owner?.localId ?? sessionId);
    return session ? { session } : {};
  });
}

export async function removeWorkspace(workspaceId: string): Promise<{ error: string } | undefined> {
  return hostWrite(async (client) => {
    return failureOf(await client.workspace(workspaceId).remove({ query: { removeSessions: true } }));
  });
}

/** Fetch-shaped read of a root `/api` route: a failed send and a non-2xx answer both become `{ error }`. */
async function rootRequest(
  input: string,
  init?: RequestInit,
  hostId?: string,
): Promise<{ ok: boolean; body: unknown; status: number }> {
  try {
    if (init?.method && !['GET', 'HEAD'].includes(init.method) && !input.startsWith('/api/plugins/')) {
      const { target, trustedEpoch } = captureWrite(input, hostId);
      return await runNativeMutation(target, input, init, {
        trustedEpoch,
        decode: async (response) => ({
          ok: response.ok,
          body: (await response.json().catch(() => undefined)) as unknown,
          status: response.status,
        }),
      });
    }
    const response = await (hostId === undefined ? nativeApiTransport : apiTransportForHost(hostId))(input, init);
    return { ok: response.ok, body: await response.json().catch(() => undefined), status: response.status };
  } catch {
    return { ok: false, body: undefined, status: 0 };
  }
}

/** Starts a session in a new host-owned folder, on the explicitly chosen computer. */
export async function createGeneralSession(
  hostId: string,
  name?: string,
  profile?: string,
  bot?: true,
): Promise<Result<{ sessionId: string; session?: SessionSummary; workspace?: WorkspaceSummary }>> {
  const { ok, body, status } = await rootRequest(
    '/api/sessions',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        ...(profile === undefined ? {} : { selection: { profile } }),
        ...(bot === undefined ? {} : { bot }),
      }),
    },
    hostId,
  );
  if (!ok || !isRecord(body) || typeof body.sessionId !== 'string' || body.sessionId === '')
    return errorOf(body, status);
  const workspace =
    isRecord(body.workspace) &&
    typeof body.workspace.id === 'string' &&
    typeof body.workspace.root === 'string' &&
    body.workspace.kind === 'session'
      ? {
          id: body.workspace.id,
          root: body.workspace.root,
          kind: 'session' as const,
          available: body.workspace.available !== false,
        }
      : undefined;
  const session =
    isRecord(body.session) &&
    body.session.id === body.sessionId &&
    typeof body.session.cwd === 'string' &&
    typeof body.session.workspaceId === 'string'
      ? (body.session as unknown as SessionSummary)
      : undefined;
  return { sessionId: body.sessionId, ...(workspace ? { workspace } : {}), ...(session ? { session } : {}) };
}

/** An image reply as a data URI, the native stand-in for the web's blob URL; a data URI holds no handle to release. */
async function imageDataUri(response: Response, what: string, avatar = false): Promise<string> {
  if (!response.ok) throw new Error(`The ${what} could not be loaded (${String(response.status)}).`);
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!type.startsWith('image/')) throw new Error(`The ${what} is not an image.`);
  if (avatar && !PROFILE_ICON_MIME_TYPES.some((mime) => mime === type))
    throw new Error(`The ${what} must be PNG, JPEG, GIF or WebP, not SVG or another image format.`);
  const prefix = `data:${type};base64,`;
  const tooLarge = (bytes: number) => prefix.length + Math.ceil(bytes / 3) * 4 > PROFILE_ICON_MAX_DATA_URL_LENGTH;
  if (avatar && tooLarge(Number(response.headers.get('content-length')))) throw new Error(`The ${what} is too large.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (avatar && tooLarge(bytes.byteLength)) throw new Error(`The ${what} is too large.`);
  return `${prefix}${encodeBase64(bytes)}`;
}

/**
 * One image a reply names by file or artifact reference, read from its guarded session route.
 * The owning route enforces its filesystem boundary.
 */
export async function loadSessionImage(sessionId: string, path: string): Promise<{ url: string; dispose(): void }> {
  const asset = await loadSessionAsset(sessionId, path);
  if (!asset.contentType.startsWith('image/')) throw new Error('The session file is not an image.');
  return asset;
}

/** A session asset as a data URI; a data URI holds no handle, so `dispose` does nothing. */
export interface NativeSessionAsset {
  url: string;
  contentType: string;
  dispose(): void;
}

/**
 * A session file, explicit artifact or Space reference read from its owning host. A file refused whole (413) is read
 * in ranges; failures are a `SessionAssetError` whose `kind` and `retryable` follow the HTTP status.
 */
export function loadSessionAsset(sessionId: string, path: string): Promise<NativeSessionAsset> {
  return loadSealedAsset(sessionFileUrl(sessionId, path), 'session file');
}

/** An uploaded composer attachment; a 404 means it expired (attachments are kept for 7 days) and is not retried. */
export function loadSessionAttachment(sessionId: string, storedPath: string): Promise<NativeSessionAsset> {
  return loadSealedAsset(sessionAttachmentUrl(sessionId, storedPath), 'attachment');
}

async function sealedAssetFetch(url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    return await nativeApiTransport(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw Object.assign(sessionAssetError(url, undefined, what), { cause: error });
  }
}

async function loadSealedAsset(url: string, what: string): Promise<NativeSessionAsset> {
  const init: RequestInit = { cache: 'no-store' };
  const response = await sealedAssetFetch(url, init, what);
  let bytes: Uint8Array;
  let type = response.headers.get('content-type') ?? '';
  if (response.ok) bytes = new Uint8Array(await response.arrayBuffer());
  else if (response.status === 413) {
    const blob = await rangedFileBlob(
      async (headers) => {
        const part = await sealedAssetFetch(url, { ...init, headers }, what);
        if (!part.ok) throw sessionAssetError(url, part.status, what);
        return part;
      },
      MAX_SESSION_FILE_BYTES,
      MAX_RANGED_SESSION_FILE_BYTES,
      new AbortController().signal,
    );
    bytes = new Uint8Array(await blob.arrayBuffer());
    type ||= blob.type;
  } else throw sessionAssetError(url, response.status, what);
  const contentType = type.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';
  return { url: `data:${contentType};base64,${encodeBase64(bytes)}`, contentType, dispose: () => {} };
}

/** A session's profile avatar. SVG is refused, since React Native's Image cannot draw it; the card keeps its initials. */
export async function loadSessionAvatar(
  sessionId: string,
  iconVersion: string,
  options?: { signal?: AbortSignal },
): Promise<string> {
  return imageDataUri(
    await nativeApiTransport(
      `${sessionApiPath(sessionId)}/avatar?v=${encodeURIComponent(iconVersion)}`,
      options?.signal ? { signal: options.signal } : undefined,
    ),
    'session avatar',
    true,
  );
}

/**
 * A recorded participant's avatar on the session's owning host; missing pictures keep the initials. Rows share one
 * load per host-qualified session and person.
 */
export function loadParticipantAvatar(sessionId: string, profileId: string): Promise<string | undefined> {
  return cacheParticipantAvatar(sessionId, profileId, async () => {
    const response = await nativeApiTransport(
      `${sessionApiPath(sessionId)}/plugins/profile/person/${encodeURIComponent(profileId)}/avatar`,
    );
    if (response.status === 404) return undefined;
    return imageDataUri(response, 'participant avatar', true);
  });
}

/**
 * A participant's current name on the session's owning host, for a journalled input recorded without one. Shares the
 * avatar cache under its own key, so rows showing one person ask once.
 */
export function loadParticipantName(sessionId: string, profileId: string): Promise<string | undefined> {
  return cacheParticipantAvatar(sessionId, `${profileId}#name`, async () => {
    const response = await nativeApiTransport(
      `${sessionApiPath(sessionId)}/plugins/profile/person/${encodeURIComponent(profileId)}`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`The participant name could not be loaded (${String(response.status)}).`);
    const { name } = (await response.json()) as { name?: unknown };
    return typeof name === 'string' && name.trim() ? name.trim() : undefined;
  });
}

/** Stores one picked file on the host, as the web composer does, so a tool can be handed its path. */
export async function uploadSessionAttachment(
  sessionId: string,
  file: { name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> },
): Promise<{ path: string; mimeType: string; size: number }> {
  const { ok, body, status } = await rootRequest(
    `${sessionApiPath(sessionId)}/attachments?name=${encodeURIComponent(file.name)}`,
    { method: 'POST', headers: { 'content-type': file.mimeType }, body: file.bytes },
  );
  if (!ok) throw new Error(errorOf(body, status).error);
  if (
    !isRecord(body) ||
    typeof body.path !== 'string' ||
    typeof body.mimeType !== 'string' ||
    typeof body.size !== 'number'
  )
    throw new Error('Po returned an invalid attachment.');
  return { path: body.path, mimeType: body.mimeType, size: body.size };
}

async function rootFailure(input: string, init: RequestInit, hostId?: string): Promise<{ error: string } | undefined> {
  const { ok, body, status } = await rootRequest(input, init, hostId);
  return ok ? undefined : errorOf(body, status);
}

const JSON_BODY = { 'content-type': 'application/json' };

/** Adds a coordinator on the workspace's owner, or explicitly on the chosen home host. */
export async function addCoordinator(
  workspaceId?: string,
  hostId?: string,
  profile?: string,
  bot?: true,
): Promise<{ sessionId: string; created: boolean } | { error: string; profileRequired?: true }> {
  const owner = workspaceId === undefined ? undefined : splitHostId(workspaceId);
  if (owner && hostId !== undefined && owner.hostId !== hostId)
    return { error: t('native.hostActions.otherComputer', 'The workspace belongs to another computer.') };
  const { ok, body, status } = await rootRequest(
    '/api/coordinators',
    {
      method: 'POST',
      headers: JSON_BODY,
      body: JSON.stringify({
        ...(workspaceId === undefined ? {} : { workspaceId: owner?.localId ?? workspaceId }),
        ...(profile === undefined ? {} : { profile }),
        ...(bot === undefined ? {} : { bot }),
      }),
    },
    owner?.hostId ?? hostId,
  );
  if (!ok && status === 422 && isRecord(body) && body.profileRequired === true && typeof body.error === 'string')
    return { error: body.error, profileRequired: true };
  if (
    !ok ||
    !isRecord(body) ||
    typeof body.sessionId !== 'string' ||
    !body.sessionId ||
    typeof body.created !== 'boolean'
  )
    return errorOf(body, status);
  return { sessionId: body.sessionId, created: body.created };
}

/**
 * First run on the chosen computer: the home coordinator as the chosen Po, or the one it already has.
 * As the web's finishOnboarding, without its layout: the phone has its own. Answers the qualified
 * session id.
 */
export async function openFirstSession(
  hostId: string,
  po: Pick<StarterPo, 'alias' | 'name'>,
): Promise<{ sessionId: string } | { error: string }> {
  const { ok, body, status } = await rootRequest(
    '/api/coordinators/home',
    { method: 'POST', headers: JSON_BODY, body: JSON.stringify({ profile: po.alias, name: po.name }) },
    hostId,
  );
  if (!ok || !isRecord(body) || typeof body.sessionId !== 'string' || !body.sessionId) return errorOf(body, status);
  return { sessionId: qualifyHostId(hostId, body.sessionId) };
}

/** Reads only launch-safe profile metadata on the captured computer. */
export async function coordinatorProfiles(hostId: string, workspaceId: string | undefined, signal: AbortSignal) {
  const prefix = workspaceId === undefined ? '/api' : `/api/workspaces/${encodeURIComponent(workspaceId)}`;
  const { ok, body, status } = await rootRequest(
    `${prefix}/plugins/profile/launch-profiles`,
    { cache: 'no-store', signal },
    hostId,
  );
  if (signal.aborted) return undefined;
  if (!ok) return errorOf(body, status);
  return parseProfileCatalog(body) ?? { error: 'Po returned an invalid profile list.' };
}

export interface CreateProfileInput {
  alias: string;
  displayName: string;
  preset: 'focused' | 'friendly' | 'creative' | 'persuasive';
}

/** Saves a personal profile on the coordinator's captured computer, without changing its default. */
export async function createProfile(
  input: CreateProfileInput,
  hostId: string,
): Promise<{ name: string } | { error: string }> {
  const { ok, body, status } = await rootRequest(
    '/api/plugins/profile/profiles',
    { method: 'POST', headers: JSON_BODY, body: JSON.stringify(input) },
    hostId,
  );
  if (!ok || !isRecord(body) || body.name !== input.alias) return errorOf(body, status);
  return { name: input.alias };
}

/** Changes the role on the session's owning computer. Busy sessions are refused by the host. */
export async function setSessionRole(
  sessionId: string,
  coordinator: boolean,
  expectedCoordinatorSessionIds?: readonly string[],
  assistant?: boolean,
): Promise<{ error: string } | undefined> {
  return hostWrite(async (client) => {
    return failureOf(
      await client.session(sessionId).role({ body: { coordinator, expectedCoordinatorSessionIds, assistant } }),
    );
  });
}

/** Replaces one session's groups, live or dormant; the hub's upsert redraws the card. */
export function setSessionGroups(sessionId: string, groups: readonly string[]): Promise<{ error: string } | undefined> {
  return rootFailure(`${sessionApiPath(sessionId)}/groups`, {
    method: 'PUT',
    headers: JSON_BODY,
    body: JSON.stringify({ groups }),
  });
}

/** Renames a group on every writable session on one computer: `hostId` names it when several are paired. */
export async function renameSessionGroup(from: string, to: string, hostId?: string): Promise<SessionGroupBulkResult> {
  const { ok, body, status } = await rootRequest(
    `/api/session-groups/${encodeURIComponent(from)}`,
    { method: 'PATCH', headers: JSON_BODY, body: JSON.stringify({ name: to }) },
    hostId,
  );
  return parseSessionGroupBulkResponse({
    ok,
    status,
    body,
    unreachableMessage: unanswered(),
    fallbackError: t('native.hostActions.answered', 'Po answered {status}.', { status: String(status) }),
  });
}

/** Takes a group off every writable session on one computer: `hostId` names it when several are paired. */
export async function deleteSessionGroup(name: string, hostId?: string): Promise<SessionGroupBulkResult> {
  const { ok, body, status } = await rootRequest(
    `/api/session-groups/${encodeURIComponent(name)}`,
    { method: 'DELETE' },
    hostId,
  );
  return parseSessionGroupBulkResponse({
    ok,
    status,
    body,
    unreachableMessage: unanswered(),
    fallbackError: t('native.hostActions.answered', 'Po answered {status}.', { status: String(status) }),
  });
}

/**
 * Fetches and strictly validates every workspace and session summary for one host,
 * reconciling `workspacesStore` and `sessionsStore` only when every fetch and record passes.
 */
export async function refreshHostSessions(hostId?: string): Promise<{ ok: true } | { error: string }> {
  const wsRes = await rootRequest(WORKSPACES_API_ROUTE, undefined, hostId);
  if (!wsRes.ok) return errorOf(wsRes.body, wsRes.status);
  const workspaces = parseStrictHostWorkspaces(wsRes.body);
  if (workspaces === undefined) {
    return { error: t('native.hostActions.invalidWorkspaces', 'Po returned an invalid workspace snapshot.') };
  }
  const sessionLists = await Promise.all(
    workspaces.map(async (workspace) => {
      const res = await rootRequest(
        `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspace.id)}/sessions`,
        undefined,
        hostId,
      );
      if (!res.ok) return errorOf(res.body, res.status);
      const parsed = parseStrictHostSessions(res.body);
      if (parsed === undefined) {
        return { error: t('native.hostActions.invalidSessions', 'Po returned an invalid session snapshot.') };
      }
      return { sessions: parsed };
    }),
  );
  const failed = sessionLists.find((entry): entry is { error: string } => 'error' in entry);
  if (failed !== undefined) return failed;
  const sessions = sessionLists.flatMap((entry) => ('sessions' in entry ? entry.sessions : []));
  applyWorkspacesSnapshot({ workspaces }, hostId);
  applySessionsSnapshot({ sessions }, hostId);
  return { ok: true };
}

/** Admits a folder, or with a name alone creates `~/.po/workspace/<name>` on the computer. */
export async function admitWorkspace(
  input: { root?: string; name?: string; instructions?: string; declaration?: string },
  hostId?: string,
): Promise<Result<WorkspaceSummary>> {
  const { ok, body, status } = await rootRequest(
    WORKSPACES_API_ROUTE,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    hostId,
  );
  const workspace = isRecord(body) && isRecord(body.workspace) ? body.workspace : undefined;
  return ok && typeof workspace?.id === 'string' && typeof workspace.root === 'string'
    ? (workspace as unknown as WorkspaceSummary)
    : errorOf(body, status);
}

/** Reads declarations over the chosen computer's sealed transport. Only 404 is unsupported. */
export async function discoverWorkspaces(path: string, hostId?: string): Promise<WebTemplateRailWorkspaceDiscovery> {
  const { ok, body, status } = await rootRequest(
    `/api/directories/workspaces?path=${encodeURIComponent(path)}`,
    undefined,
    hostId,
  );
  if (status === 404) return { unsupported: true };
  if (!ok) return errorOf(body, status);
  if (
    !isRecord(body) ||
    typeof body.root !== 'string' ||
    !Array.isArray(body.declarations) ||
    !body.declarations.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        (entry.instructions === undefined || typeof entry.instructions === 'string') &&
        (entry.workspaceId === undefined || typeof entry.workspaceId === 'string'),
    )
  )
    return { error: 'Po returned invalid workspace declarations.' };
  return body as unknown as WebTemplateRailWorkspaceDiscovery;
}

/** Sequential single admissions, preserving successful records when a sibling fails. */
export async function admitDeclaredWorkspaces(
  input: { path: string; names: readonly string[] },
  hostId?: string,
): Promise<{ results: { name: string; workspace?: WorkspaceSummary; error?: string }[] }> {
  const results: { name: string; workspace?: WorkspaceSummary; error?: string }[] = [];
  let batch: ReturnType<typeof mutationTransport>;
  try {
    const { target, trustedEpoch } = captureWrite(WORKSPACES_API_ROUTE, hostId);
    batch = bindMutation(target, WORKSPACES_API_ROUTE, trustedEpoch);
  } catch {
    return { results: input.names.map((name) => ({ name, error: unanswered() })) };
  }
  for (const name of input.names) {
    try {
      batch.check();
    } catch {
      results.push({ name, error: unanswered() });
      continue;
    }
    const result = await admitWorkspace({ root: input.path, declaration: name }, hostId);
    results.push('id' in result ? { name, workspace: result } : { name, error: result.error });
  }
  return { results };
}

/** One folder's visible child directories on the computer; home when no path is given. */
export async function listDirectory(path?: string, hostId?: string): Promise<Result<DirectoryListing>> {
  const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
  const { ok, body, status } = await rootRequest(`${DIRECTORY_CHILDREN_API_ROUTE}${query}`, undefined, hostId);
  if (!ok || !isRecord(body) || typeof body.path !== 'string' || !Array.isArray(body.directories))
    return errorOf(body, status);
  return {
    path: body.path,
    ...(typeof body.parent === 'string' ? { parent: body.parent } : {}),
    directories: body.directories.filter((entry): entry is string => typeof entry === 'string'),
  };
}

/** Folders a typed path could complete to. A convenience: a failed lookup is an empty list. */
export async function searchDirectories(query: string, hostId?: string): Promise<string[]> {
  const { ok, body } = await rootRequest(`${DIRECTORIES_API_ROUTE}?q=${encodeURIComponent(query)}`, undefined, hostId);
  return ok && isRecord(body) && Array.isArray(body.directories)
    ? body.directories.filter((entry): entry is string => typeof entry === 'string')
    : [];
}
export type ResumeSource = { sessionId: string } | { workspaceId: string };

/** The saved Pi threads a session's workspace, or a workspace, can resume. */
export async function listHistory(source: ResumeSource): Promise<Result<{ sessions: PiSessionHistoryItem[] }>> {
  const result = await (
    'sessionId' in source ? host.session(source.sessionId) : host.workspace(source.workspaceId)
  ).history();
  const body = result.data;
  if (!result.ok || !isRecord(body) || !Array.isArray(body.sessions)) return errorOf(body, result.status);
  return {
    sessions: body.sessions.filter(
      (item): item is PiSessionHistoryItem =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.firstMessage === 'string' &&
        typeof item.updatedAt === 'string',
    ),
  };
}

/** Resumes a saved thread: into the session (replacing its card) or as a new one in the workspace. */
export async function resumeThread(
  source: ResumeSource,
  targetSessionId: string,
): Promise<Result<{ sessionId: string }>> {
  return hostWrite(async (client) => {
    const result = await (
      'sessionId' in source ? client.session(source.sessionId) : client.workspace(source.workspaceId)
    ).resume({ body: { targetSessionId } });
    const body = result.data;
    if (!result.ok || !isRecord(body) || typeof body.sessionId !== 'string') return errorOf(body, result.status);
    return { sessionId: body.sessionId };
  });
}

/**
 * The new-session request a po-git style fill sends: fetch-shaped, sealed, step-up aware, and held to
 * `/api` like every composition request. Headers, byte bodies and cancellation all carry.
 */
export async function requestWithStepUp(input: string, init: RequestInit = {}): Promise<Response> {
  if (
    init.method &&
    !['GET', 'HEAD'].includes(init.method.toUpperCase()) &&
    (input.startsWith('/api/workspaces/') || input === '/api/workspaces' || input === '/api/sessions')
  ) {
    const resource = input.split('/plugins/')[0];
    const { target, trustedEpoch } = captureWrite(resource);
    const { check, send } = bindMutation(target, resource, trustedEpoch);
    const response = await send(input, init);
    check();
    return response;
  }
  return nativeApiTransport(input, init);
}

export async function runNativeMutation<T>(
  input: MutationTarget,
  path: string,
  init: RequestInit,
  options: {
    trustedEpoch: TrustedMutationEpoch;
    decode: (response: Response) => Promise<T>;
    apply?: (value: T) => void;
  },
): Promise<T> {
  const { check, send } = bindMutation(input, path, options.trustedEpoch);
  const response = await send(path, init);
  check();
  const value = await options.decode(response);
  check();
  options.apply?.(value);
  return value;
}

function bindMutation(input: MutationTarget, path: string, trustedEpoch: TrustedMutationEpoch) {
  const target = captureMutationTarget(input);
  validateMutationPath(target, path);
  const { scope } = target;
  const validate = () => assertMutationCurrent(target, trustedEpoch);
  if (scope.kind === 'local-hub') throw new Error('Native requires an explicit host.');
  return mutationTransport(scope.hostId, scope.kind === 'cloud-host', validate);
}
