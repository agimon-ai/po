import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { t } from '@agimon-ai/po-core/native';
import {
  createProtocolClient,
  webSocketLink,
  type ProtocolLink as Link,
  type WebSocketLike,
} from '@agimon-ai/po-core/protocolTransport';
import {
  applySessionsSnapshot,
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  watchHubAccess,
  watchHubLifecycle,
  applyWorkspacesSnapshot,
  connectRefusal,
  createCloudHub,
  type CloudProfileChoice,
  type CloudSessionPreview,
  localHostId,
  pauseRevokedOutbox,
  qualifyHostId,
  sessionsStore,
  setActiveSession,
  splitHostId,
} from '@agimon-ai/po-web-dashboard/core';
import { Data, Effect } from 'effect';

import { nativeLogger } from '../services/nativeLogger';

class CloudSocketFailure extends Data.TaggedError('CloudSocketFailure')<{
  readonly error: Error;
}> {}
import { fetch as nativeFetch } from 'expo/fetch';
import { AppState } from 'react-native';

import { CloudSignedOutError } from '../dataTypes/cloudSignedOutError';
import { cloudCookie, hostedTeam } from '../services/accountClient';
import { currentClientMetadata, refreshClientDeviceName } from '../services/clientIdentity';
import { syncCloudComputers, type CloudHostRecord } from '../services/cloudHosts';
import { recordNativeLog } from '../services/logExport';
import type { PushEnrollment } from '../services/nativePush';
import { type SessionRuntime, startSessionRuntime } from '../services/sessionRuntime';
import { type AppLifecycle, createAppLifecycle } from './controllers/appLifecycle';
import { createHomeReader } from './homeState';
import type { LiveRuntime } from './liveRuntime';

/** The cloud ends a signed-in socket with this code so the next one re-runs cookie admission. */
export const CLOUD_REAUTHENTICATE_CLOSE = 4401;
const SOCKET_OPEN_TIMEOUT_MS = 15_000;
const HOSTED_WRITE_HEADERS = { origin: 'po://', 'x-po-csrf': '1' };

const HOST_EVENT_PING_MS = 30_000;
const HOST_EVENT_RETRY_MS = 5_000;
const HOST_EVENT_RETRY_MAX_MS = 60_000;

interface CloseEvent {
  code?: number;
  message?: string;
  data?: unknown;
}
/** React Native's WebSocket: explicit upgrade headers, DOM-style listeners. */
export interface CloudSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event?: CloseEvent) => void): void;
}
export type CloudSocketConstructor = new (
  url: string,
  protocols: string[] | null,
  options: { headers: Record<string, string> },
) => CloudSocket;

interface PendingSessionReturn {
  hostId: string;
  workspaceId: string;
  sessionId: string;
  principal: { issuer: string; subject: string; org: string };
  authGeneration: number;
}

export interface CloudRuntimeOptions {
  /** The identity session cookie for this host's person, read fresh for every request and socket. */
  cookie?: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  Socket?: CloudSocketConstructor;
  pollMs?: number;
  /** The app's shared foreground source; without one this runtime listens for itself. */
  lifecycle?: AppLifecycle;
  onSummariesLoaded?: () => void;
  /** Called with the latest list failure, or undefined once a list succeeds again. */
  onError?: (message: string | undefined, sessionExpired?: true) => void;
}

/** Where this cloud host's API lives: the origin, under hosted Po Cloud's prefix. */
export function cloudBase(host: Pick<CloudHostRecord, 'origin' | 'hosted' | 'computer'>): string {
  return host.computer
    ? `${host.origin}/hosts/${host.computer.hostId}`
    : `${host.origin}${host.hosted?.apiPrefix ?? ''}`;
}

/** Cookie admission, scoped to the org and, for computers, the listed link generation. */
export function cloudHeaders(host: CloudHostRecord, cookie: string): Record<string, string> {
  const computer = host.computer;
  if (
    computer &&
    (computer.protocolVersion !== 1 || !computer.grantEpoch || computer.terminal || computer.state !== 'online')
  )
    throw new Error(
      t(
        'native.cloud.scopedUnavailable',
        'Scoped remote access is unavailable. Check access and update Po on the computer.',
      ),
    );
  return {
    Cookie: cookie,
    'x-po-org': host.networkId,
    ...(host.computer
      ? {
          'x-po-relay-version': '1',
          'x-po-relay-epoch': host.computer.grantEpoch!,
          'x-po-relay-generation': `${host.computer.generation}`,
          'x-po-relay-subject': encodeURIComponent(host.person.subject),
        }
      : {}),
  };
}

/** A fetch that carries this cloud host's cookie admission, refusing to send without a cookie. */
export function cloudFetch(host: CloudHostRecord, options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {}) {
  const readCookie = options.cookie ?? (() => cloudCookie(host));
  const fetcher = options.fetch ?? nativeFetch;
  return async (
    url: string,
    init: {
      cache?: RequestCache;
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
      signal?: AbortSignal;
    } = {},
    check?: () => void,
  ): Promise<Response> => {
    const target = new URL(url);
    // Cloud API calls, plus hosted Po Cloud's own `/api/owner` routes such as push enrollment.
    if (
      target.origin !== new URL(host.origin).origin ||
      !(
        target.href.startsWith(`${cloudBase(host)}/api/`) ||
        (!host.computer && target.pathname.startsWith('/api/owner/'))
      )
    )
      throw new Error('Expected a configured Po Cloud API target.');
    const signal = init.signal;
    signal?.throwIfAborted();
    let cookie: string | null | undefined;
    if (!signal) {
      cookie = await readCookie();
    } else {
      cookie = await Effect.runPromise(
        Effect.callback<string | null | undefined, unknown>((resume) => {
          const abortReason = () =>
            signal.reason instanceof Error
              ? signal.reason
              : new Error(String(signal.reason ?? 'The request was aborted.'));
          if (signal.aborted) {
            resume(Effect.fail(abortReason()));
            return;
          }
          const onAbort = () => resume(Effect.fail(abortReason()));
          signal.addEventListener('abort', onAbort, { once: true });
          readCookie().then(
            (value) => {
              signal.removeEventListener('abort', onAbort);
              resume(Effect.succeed(value));
            },
            (error: unknown) => {
              signal.removeEventListener('abort', onAbort);
              resume(Effect.fail(error));
            },
          );
          return Effect.sync(() => {
            signal.removeEventListener('abort', onAbort);
          });
        }),
      );
      signal.throwIfAborted();
    }
    if (!cookie) throw new CloudSignedOutError();
    // Hosted Po Cloud admits a cookie write only from the app scheme with its CSRF header.
    const write = host.hosted !== undefined && init.method !== undefined && !['GET', 'HEAD'].includes(init.method);
    const { body, ...rest } = init;
    check?.();
    return fetcher(url, {
      ...rest,
      // Bytes, such as an attachment upload, go as their own copy of the buffer.
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : body.slice().buffer }),
      headers: {
        ...(write ? HOSTED_WRITE_HEADERS : {}),
        ...init.headers,
        ...cloudHeaders(host, cookie),
        'x-po-client-metadata': encodePoClientMetadata(currentClientMetadata()),
      },
      redirect: 'error',
    });
  };
}

function readRelayListing(
  cloud: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'>,
  signal?: AbortSignal,
) {
  return cloudFetch(cloud, options)(`${cloud.origin}/api/owner/relay-computers`, {
    headers: { 'x-po-relay-subject': encodeURIComponent(cloud.person.subject) },
    ...(signal ? { signal } : {}),
  });
}

/** Only the owner directory can distinguish an operation denial from loss of the grant. */
export async function probeCloudComputer(
  host: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
) {
  const computer = host.computer;
  if (!computer || !host.hosted) return false;
  const response = await readRelayListing({ ...host, computer: undefined }, options);
  if ([401, 403, 404, 410, 426].includes(response.status)) return false;
  if (!response.ok) return undefined;
  const listing: unknown = await response.json();
  if (!listing || typeof listing !== 'object' || !('computers' in listing) || !Array.isArray(listing.computers))
    return undefined;
  const matches = listing.computers.filter((item) => item?.hostId === computer.hostId);
  const next = matches[0];
  return (
    matches.length === 1 &&
    next.protocolVersion === 1 &&
    !next.terminal &&
    next.generation === computer.generation &&
    next.grantEpoch === computer.grantEpoch &&
    next.publicKey === computer.publicKey &&
    (next.state === 'online' || next.state === 'offline')
  );
}

/** Discover only after the hosted account has been admitted. A failed read never forgets saved computers. */
export async function refreshCloudComputers(
  cloud: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
  signal?: AbortSignal,
): Promise<CloudHostRecord[] | undefined> {
  if (!cloud.hosted || cloud.computer) return undefined;
  const response = await readRelayListing(cloud, options, signal);
  if (response.status === 404) return undefined; // Older or relay-disabled Cloud deployment.
  if (!response.ok)
    throw new Error(
      t('native.cloud.listFailed', 'Could not list linked computers ({status}).', { status: response.status }),
    );
  const listing: unknown = await response.json();
  if (signal?.aborted) return undefined;
  return syncCloudComputers(cloud, listing);
}

/**
 * One Po API call to this cloud host, in the shape the paired-computer transport sends. Po Cloud answers
 * the same `/api` routes under its prefix, so Settings reads it the way it reads a computer.
 */
export function cloudApiSend(
  host: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> & { onAdmissionLost?: () => void } = {},
) {
  const send = cloudFetch(host, options);
  return async (
    request: {
      method: string;
      target: string;
      headers?: readonly (readonly [string, string])[];
      body?: string | Uint8Array;
      signal?: AbortSignal;
    },
    signal = request.signal,
    check?: () => void,
  ): Promise<Response> =>
    send(
      `${cloudBase(host)}${request.target}`,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers ?? []),
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(signal === undefined ? {} : { signal }),
      },
      check,
    ).then((response) => {
      if (host.computer && options.onAdmissionLost) {
        if ([410, 426].includes(response.status)) options.onAdmissionLost();
        else if ([401, 403, 409].includes(response.status)) {
          // Never replay the operation. A failed directory read is not a confirmed stop.
          void probeCloudComputer(host, options)
            .then((valid) => {
              if (valid === false) options.onAdmissionLost?.();
            })
            .catch(() => undefined);
        }
      }
      return response;
    });
}

/** Opens one cookie-admitted socket at `path` under this host's API and resolves once it is open. */
async function openCloudSocket(
  host: CloudHostRecord,
  path: string,
  cookie: string,
  Socket: CloudSocketConstructor,
  signal?: AbortSignal,
  onClose?: (socket: CloudSocket, code?: number) => void,
): Promise<CloudSocket> {
  signal?.throwIfAborted();
  const url = new URL(`${cloudBase(host).replace(/^https:/u, 'wss:')}${path}`);
  url.searchParams.set('poClient', encodePoClientMetadata(currentClientMetadata()));
  const socket = new Socket(url.toString(), null, {
    headers: { ...cloudHeaders(host, cookie), ...(host.computer ? { origin: HOSTED_WRITE_HEADERS.origin } : {}) },
  });
  socket.binaryType = 'arraybuffer';
  if (onClose) socket.addEventListener('close', (event) => onClose(socket, event?.code));
  // Chord's link must start on an open socket; anything before that is a failed attempt.
  await Effect.runPromise(
    Effect.callback<void, CloudSocketFailure>((resume) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      };
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          socket.close();
          resume(Effect.fail(new CloudSocketFailure({ error })));
        } else {
          resume(Effect.void);
        }
      };
      const cancel = () => settle(new Error('The session connection was replaced.'));
      const onOpen = () => settle();
      const onError = (event: { message?: string } | undefined) =>
        settle(new Error(event?.message ?? 'Po Cloud socket failed.'));
      const onSocketClose = () => settle(new Error('Po Cloud closed the socket before it opened.'));
      signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(
        () => settle(new Error(t('native.cloud.timeout', 'Po Cloud did not answer in time.'))),
        SOCKET_OPEN_TIMEOUT_MS,
      );
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onSocketClose);
      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.close();
      });
    }),
  ).catch((error: unknown) => {
    throw error instanceof CloudSocketFailure ? error.error : error;
  });
  return socket;
}

/** A linked computer's host protocol through Po Cloud: the socket a paired device opens, with the person's sign-in. */
export function cloudComputerLink(
  host: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'Socket'> & {
    signal?: AbortSignal;
    onUnexpectedClose?: () => void;
  } = {},
): () => Promise<Link> {
  const readCookie = options.cookie ?? (() => cloudCookie(host));
  const Socket = options.Socket ?? (WebSocket as unknown as CloudSocketConstructor);
  return async () => {
    const cookie = await readCookie();
    if (!cookie) throw new CloudSignedOutError();
    return webSocketLink(
      (await openCloudSocket(host, '/api/ws', cookie, Socket, options.signal, () => {
        if (!options.signal?.aborted) options.onUnexpectedClose?.();
      })) as unknown as WebSocketLike,
    );
  };
}

/** Saves or removes the org's model provider key. Only owners and admins are admitted by the cloud. */
export async function setCloudProviderKey(
  host: CloudHostRecord,
  apiKey: string | null,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<void> {
  const url = `${cloudBase(host)}/api/orgs/${encodeURIComponent(host.networkId)}/provider-key`;
  const response = await cloudFetch(host, options)(
    url,
    apiKey === null
      ? { method: 'DELETE' }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey }) },
  );
  if (response.ok) return;
  const text = await response.text().catch(() => '');
  throw new Error(
    text.trim() || t('native.cloud.answered', 'Po Cloud answered {status}.', { status: response.status }),
  );
}

/**
 * This phone's push enrollment with the person's Po Cloud account, keyed by the installation's device id.
 * The identity home admits a cookie write only with the app scheme as Origin and the CSRF header.
 */
export function cloudPushEnrollment(
  host: CloudHostRecord,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): PushEnrollment {
  const send = cloudFetch(host, options);
  const headers = HOSTED_WRITE_HEADERS;
  // Read per call: a not-yet-ready identity then fails this attempt, not the connect that started it.
  const url = async () =>
    `${new URL(host.person.issuer).origin}/api/owner/push/installations/${encodeURIComponent(currentClientMetadata().deviceId)}`;
  return {
    register: async ({ platform, token, environment }) =>
      send(await url(), {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          platform,
          token,
          apnsEnvironment: platform === 'ios' ? (environment === 'development' ? 'sandbox' : 'production') : null,
        }),
      }),
    unregister: async () => send(await url(), { method: 'DELETE', headers }),
  };
}
async function refusal(response: Response): Promise<string> {
  const text = (await response.text().catch(() => '')).trim();
  if (!text) return t('native.cloud.answered', 'Po Cloud answered {status}.', { status: response.status });
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string')
      return body.error;
  } catch {
    // Cloud refusals are usually plain text; the text itself is the message.
    return text;
  }
  return text;
}

const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

export async function previewCloudSession(
  host: CloudHostRecord,
  workspaceId?: string,
  choice?: CloudProfileChoice,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<CloudSessionPreview> {
  const hub = createCloudHub({ hostId: host.id, origin: cloudBase(host), fetch: cloudFetch(host, options) });
  const selected = workspaceId === undefined ? host.workspaceId : localHostId(host.id, workspaceId);
  const id = selected ?? (await hub.list()).workspaces[0]?.id;
  if (!id) throw new Error(t('native.cloud.noWorkspaceNew', 'Po Cloud has no workspace for a new session yet.'));
  const preview = await hub.previewSession(id, choice);
  if (host.hosted && preview.expectedAudience === 'org') {
    const account = await hostedTeam().catch(() => undefined);
    if (account?.issuer === host.person.issuer) {
      const team = await account.client.read().catch(() => undefined);
      if (team?.id === host.networkId)
        return { ...preview, team: { name: team.name, memberCount: team.people.length } };
    }
  }
  return preview;
}

/**
 * Starts a Po Cloud session in the named workspace, else the personal one, else the first listed, and
 * returns its qualified id. It reads the list again so the session opens without waiting for a poll.
 */
export async function createCloudSession(
  host: CloudHostRecord,
  input: { workspaceId?: string; name?: string; preview?: CloudSessionPreview },
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<{ sessionId: string } | { error: string }> {
  const hub = createCloudHub({ hostId: host.id, origin: cloudBase(host), fetch: cloudFetch(host, options) });
  try {
    let workspaceId = input.workspaceId === undefined ? host.workspaceId : localHostId(host.id, input.workspaceId);
    workspaceId ??= input.preview?.workspaceId ?? (await hub.list()).workspaces[0]?.id;
    if (workspaceId === undefined)
      return { error: t('native.cloud.noWorkspaceNew', 'Po Cloud has no workspace for a new session yet.') };
    const sessionId = await hub.createSession(workspaceId, input.name, input.preview);
    try {
      const { workspaces, sessions } = await hub.list();
      applySessionsSnapshot({ sessions }, host.id);
      applyWorkspacesSnapshot({ workspaces }, host.id);
    } catch {
      // The session exists; the next poll lists it.
      return { sessionId };
    }
    return { sessionId };
  } catch (error) {
    return { error: messageOf(error, t('native.cloud.startFailed', 'Po Cloud could not start the session.')) };
  }
}

/** Adds a home or workspace coordinator through this Cloud host's cookie-admitted route. */
export async function addCloudCoordinator(
  host: CloudHostRecord,
  workspaceId?: string,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<{ sessionId: string } | { error: string }> {
  try {
    const response = await cloudFetch(host, options)(`${cloudBase(host)}/api/coordinators`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(workspaceId === undefined ? {} : { workspaceId: localHostId(host.id, workspaceId) }),
    });
    if (!response.ok) return { error: await refusal(response) };
    const body: unknown = await response.json();
    if (
      !body ||
      typeof body !== 'object' ||
      !('sessionId' in body) ||
      typeof body.sessionId !== 'string' ||
      !body.sessionId
    )
      return { error: t('native.cloud.invalidCoordinator', 'Po Cloud returned an invalid coordinator.') };
    const hub = createCloudHub({ hostId: host.id, origin: cloudBase(host), fetch: cloudFetch(host, options) });
    const { workspaces, sessions } = await hub.list();
    applyWorkspacesSnapshot({ workspaces }, host.id);
    applySessionsSnapshot({ sessions }, host.id);
    return { sessionId: qualifyHostId(host.id, body.sessionId) };
  } catch (error) {
    return {
      error: messageOf(error, t('native.cloud.addCoordinatorFailed', 'Po Cloud could not add the coordinator.')),
    };
  }
}

/** Changes a Cloud session's role and refreshes its scope labels without waiting for a poll. */
export async function setCloudSessionRole(
  host: CloudHostRecord,
  sessionId: string,
  coordinator: boolean,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<{ error: string } | undefined> {
  const workspaceId = sessionsStore.state.byId[sessionId]?.summary.workspaceId;
  if (!workspaceId) return { error: t('native.cloud.noWorkspace', 'This Po Cloud session has no workspace yet.') };
  try {
    const path = `/api/workspaces/${encodeURIComponent(localHostId(host.id, workspaceId))}/sessions/${encodeURIComponent(localHostId(host.id, sessionId))}/role`;
    const response = await cloudFetch(host, options)(`${cloudBase(host)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ coordinator }),
    });
    if (!response.ok) return { error: await refusal(response) };
    const hub = createCloudHub({ hostId: host.id, origin: cloudBase(host), fetch: cloudFetch(host, options) });
    const { workspaces, sessions } = await hub.list();
    applyWorkspacesSnapshot({ workspaces }, host.id);
    applySessionsSnapshot({ sessions }, host.id);
    return undefined;
  } catch (error) {
    return { error: messageOf(error, t('native.cloud.roleFailed', 'Po Cloud could not change the session role.')) };
  }
}

/** Deletes one Po Cloud session in its workspace. The caller drops it from the list. */
export async function deleteCloudSession(
  host: CloudHostRecord,
  sessionId: string,
  options: Pick<CloudRuntimeOptions, 'cookie' | 'fetch'> = {},
): Promise<{ error: string } | undefined> {
  const workspaceId = sessionsStore.state.byId[sessionId]?.summary.workspaceId;
  if (!workspaceId) return { error: t('native.cloud.noWorkspace', 'This Po Cloud session has no workspace yet.') };
  try {
    const path = `/api/workspaces/${encodeURIComponent(localHostId(host.id, workspaceId))}/sessions/${encodeURIComponent(localHostId(host.id, sessionId))}`;
    const response = await cloudFetch(host, options)(`${cloudBase(host)}${path}`, { method: 'DELETE' });
    return response.ok ? undefined : { error: await refusal(response) };
  } catch (error) {
    return { error: messageOf(error, t('native.cloud.deleteFailed', 'Po Cloud could not delete the session.')) };
  }
}

/**
 * Po Cloud for one org: lists come from polling the cloud hub; the focused session gets its own protocol
 * client over a cookie-admitted socket. No pairing keys, push, plugins or host links.
 */
export function startCloudRuntime(host: CloudHostRecord, options: CloudRuntimeOptions = {}): LiveRuntime {
  const readCookie = options.cookie ?? (() => cloudCookie(host));
  const Socket = options.Socket ?? (WebSocket as unknown as CloudSocketConstructor);
  const request = cloudFetch(host, { cookie: readCookie, fetch: options.fetch });
  const lifecycle = options.lifecycle ?? createAppLifecycle(AppState);
  const hub = createCloudHub({
    hostId: host.id,
    origin: cloudBase(host),
    fetch: request,
  });
  const home = createHomeReader(() => Promise.reject(new Error('Po Cloud has no home summaries yet.')));
  home.setSupported(false);
  const socketApi = host.hosted && !host.computer ? '/api/orgs/' + encodeURIComponent(host.networkId) : '/api';
  const sessionKey = (sessionId: string) =>
    JSON.stringify([host.id, host.networkId, sessionsStore.state.byId[sessionId]?.summary.workspaceId, sessionId]);
  const owned = (id: string) => splitHostId(id)?.hostId === host.id;
  let focused: string | null = null;
  let binding:
    | {
        sessionId: string;
        key: string;
        runtime: SessionRuntime;
        sockets: Set<CloudSocket>;
        controller: AbortController;
        stopAccess(): void;
        stopLifecycle(): void;
      }
    | undefined;
  let closed = false;
  // A retained host summary is not evidence that this runtime's directory still owns the session.
  let online = false;

  let pendingReturn: PendingSessionReturn | undefined;
  let authGeneration = 0;
  const sessionPath = (workspaceId: string, sessionId: string) =>
    `${socketApi}/workspaces/${encodeURIComponent(localHostId(host.id, workspaceId))}/sessions/${encodeURIComponent(localHostId(host.id, sessionId))}`;
  const revoked = new Set<string>();
  const lifetime = new AbortController();
  const checking = new Map<string, Promise<void>>();
  const revoke = (sessionId: string, key: string) => {
    if (pendingReturn?.sessionId === sessionId) pendingReturn = undefined;
    revoked.add(key);
    if (sessionKey(sessionId) !== key) return;
    void pauseRevokedOutbox(host.id, sessionId).catch((error: unknown) =>
      nativeLogger.warn('Failed to persist revoked outbox.', error),
    );
    // Stopping the session also releases delivery and cancels foreground retries.
    if (binding?.key === key) stopBinding();
  };

  const openLink = async (sessionId: string, sockets: Set<CloudSocket>, reauthenticate: () => void): Promise<Link> => {
    const workspaceId = sessionsStore.state.byId[sessionId]?.summary.workspaceId;
    if (!workspaceId) throw new Error(t('native.cloud.noWorkspace', 'This Po Cloud session has no workspace yet.'));
    const key = sessionKey(sessionId);
    const check = checking.get(key);
    if (check) await check;
    const cookie = await readCookie();
    if (closed || !online || binding?.sockets !== sockets || binding.key !== key || sessionKey(sessionId) !== key)
      throw new Error('The session connection was replaced.');
    if (!cookie) throw new CloudSignedOutError();
    const path = sessionPath(workspaceId, sessionId);
    const socket = await openCloudSocket(
      host,
      path + '/ws',
      cookie,
      Socket,
      binding.controller.signal,
      (closedSocket, code) => {
        sockets.delete(closedSocket);
        if (binding?.sockets !== sockets) return;
        if (code === CLOUD_REAUTHENTICATE_CLOSE) reauthenticate();
        else if (code === 4403) revoke(sessionId, key);
        else if (code === 1006 && !checking.has(key)) {
          // A rejected upgrade can hide the close code. Gate retries on the same authenticated session GET.
          const probe = new AbortController();
          const timeout = setTimeout(() => probe.abort(), SOCKET_OPEN_TIMEOUT_MS);
          const cancel = () => {
            clearTimeout(timeout);
            probe.abort();
          };
          lifetime.signal.addEventListener('abort', cancel, { once: true });
          const pending = request(cloudBase(host) + path, {
            cache: 'no-store',
            signal: probe.signal,
          })
            .then(
              ({ status }) => {
                if (closed || probe.signal.aborted) return;
                const refusal = connectRefusal('cloud/session', status);
                if (refusal === 'denied') revoke(sessionId, key);
                else if (refusal === 'reauthenticate') reauthenticate();
              },
              () => undefined,
            )
            .finally(() => {
              clearTimeout(timeout);
              lifetime.signal.removeEventListener('abort', cancel);
              checking.delete(key);
            });
          checking.set(key, pending);
        }
      },
    );
    if (closed || binding?.sockets !== sockets || sessionKey(sessionId) !== key) {
      socket.close();
      throw new Error('The session connection was replaced.');
    }
    sockets.add(socket);

    return webSocketLink(socket as unknown as WebSocketLike);
  };

  const stopBinding = () => {
    const previous = binding;
    binding = undefined;
    if (!previous) return;
    previous.controller.abort();
    previous.stopAccess();
    previous.stopLifecycle();
    previous.runtime.stop();
    for (const socket of previous.sockets) socket.close();
  };

  /** Never let polling or waking bypass a pending reauthentication. */
  const bind = (sessionId: string) => {
    stopBinding();
    const key = sessionKey(sessionId);
    const workspaceId = sessionsStore.state.byId[sessionId]?.summary.workspaceId;
    if (!workspaceId || revoked.has(key) || pendingReturn) return;
    const sockets = new Set<CloudSocket>();
    const reauthenticate = () => {
      if (closed || binding?.sockets !== sockets || sessionKey(sessionId) !== key) return;
      pendingReturn = {
        hostId: host.id,
        workspaceId,
        sessionId,
        principal: { ...host.person, org: host.networkId },
        authGeneration: ++authGeneration,
      };
      stopBinding();
      options.onError?.(new CloudSignedOutError().message, true);
    };
    const client = createProtocolClient({
      name: 'native-cloud',
      openLink: () => openLink(sessionId, sockets, reauthenticate),
    });
    binding = {
      sessionId,
      key,
      sockets,
      controller: new AbortController(),
      runtime: startSessionRuntime(
        client,
        undefined,
        host.id,
        undefined,
        lifecycle.active,
        undefined,
        undefined,
        lifecycle.onChange,
      ),
      stopAccess: watchHubAccess(client, (rights) => applySessionInteractions(rights, host.id), host.id),
      stopLifecycle: watchHubLifecycle(
        client,
        (snapshots) => applySessionLifecycleSnapshot(snapshots, host.id),
        host.id,
      ),
    };
    binding.runtime.focus(sessionId);
  };

  const watchDirectoryEvents = (onRefresh: () => void): (() => void) => {
    let socket: CloudSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let retryMs = HOST_EVENT_RETRY_MS;
    let opened = false;
    let stopped = false;

    const clearTimers = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      if (pingTimer !== undefined) clearInterval(pingTimer);
      pingTimer = undefined;
    };

    const connectSocket = async (): Promise<void> => {
      if (stopped || closed || host.computer) return;
      const cookie = await readCookie().catch(() => undefined);
      if (stopped || closed || !cookie) return;
      const wsBase = cloudBase(host).replace(/^http/u, 'ws');
      const current = new Socket(`${wsBase}${socketApi}/ws`, null, {
        headers: {
          ...cloudHeaders(host, cookie),
          'x-po-client-metadata': encodePoClientMetadata(currentClientMetadata()),
        },
      });
      socket = current;
      current.addEventListener('open', () => {
        if (stopped || socket !== current) return;
        retryMs = HOST_EVENT_RETRY_MS;
        if (opened) onRefresh();
        if (stopped || socket !== current) return;
        opened = true;
        if (pingTimer !== undefined) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (current.readyState === 1) current.send('ping');
        }, HOST_EVENT_PING_MS);
      });
      current.addEventListener('message', (event) => {
        if (stopped || socket !== current) return;
        if (event?.data !== 'pong') onRefresh();
      });
      current.addEventListener('close', () => {
        if (stopped || closed || socket !== current) return;
        socket = undefined;
        if (pingTimer !== undefined) clearInterval(pingTimer);
        pingTimer = undefined;
        if (!opened) return;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void connectSocket();
        }, retryMs);
        retryMs = Math.min(retryMs * 2, HOST_EVENT_RETRY_MAX_MS);
      });
    };

    if (!host.computer) void connectSocket();
    const stopForeground = lifecycle.onChange((active) => {
      if (!stopped && !closed && active) onRefresh();
    });

    return () => {
      stopped = true;
      clearTimers();
      stopForeground();
      socket?.close(1000);
      socket = undefined;
    };
  };

  const stopPolling = hub.poll({
    intervalMs: options.pollMs,
    subscribe: watchDirectoryEvents,
    onSnapshot({ workspaces, sessions }) {
      if (closed) return;
      // Registry absence must not discard a valid cloud snapshot.
      if (!host.computer)
        void refreshClientDeviceName(() =>
          cloudFetch(host, { cookie: readCookie, fetch: options.fetch })(`${cloudBase(host)}/api/client-devices`),
        ).catch(() => {
          if (!closed) recordNativeLog('warn', 'cloud.deviceName.refresh.failed');
        });
      online = true;
      applySessionsSnapshot({ sessions }, host.id);
      applyWorkspacesSnapshot({ workspaces }, host.id);
      if (
        pendingReturn &&
        sessionsStore.state.byId[pendingReturn.sessionId]?.summary.workspaceId !== pendingReturn.workspaceId
      ) {
        runtime.discardCloudReturn?.();
      }
      if (!pendingReturn) options.onError?.(undefined);
      options.onSummariesLoaded?.();
      if (focused !== null && sessionsStore.state.byId[focused] === undefined) runtime.open(null);
      else if (focused !== null && binding?.key !== sessionKey(focused)) bind(focused);
    },
    onError(error) {
      if (closed) return;
      if (host.computer) {
        online = false;
        stopBinding();
      }
      if (pendingReturn || error instanceof CloudSignedOutError)
        options.onError?.(new CloudSignedOutError().message, true);
      else options.onError?.(error.message);
    },
  });

  const runtime: LiveRuntime = {
    home,
    get hasVoiceSession() {
      return false;
    },
    discardCloudReturn() {
      authGeneration++;
      if (!pendingReturn) return;
      pendingReturn = undefined;
      runtime.open(null);
    },
    async resumeCloudSession(account) {
      const target = pendingReturn;
      if (!target || closed) return;
      const { principal, sessionId, workspaceId } = target;
      const key = sessionKey(sessionId);
      if (
        account.id !== target.hostId ||
        account.person.issuer !== principal.issuer ||
        account.person.subject !== principal.subject ||
        account.networkId !== principal.org ||
        sessionsStore.state.byId[sessionId]?.summary.workspaceId !== workspaceId
      ) {
        runtime.discardCloudReturn?.();
        return;
      }
      const response = await request(cloudBase(host) + sessionPath(workspaceId, sessionId), {
        cache: 'no-store',
        signal: lifetime.signal,
      });
      if (
        closed ||
        pendingReturn !== target ||
        target.authGeneration !== authGeneration ||
        sessionKey(sessionId) !== key
      )
        return;
      if (connectRefusal('cloud/session', response.status) === 'denied') {
        revoke(sessionId, key);
        runtime.open(null);
        return;
      }
      // A login redirect ending in HTTP 200 is not session authorization.
      if (response.status !== 200 || response.redirected || revoked.has(key)) return;
      pendingReturn = undefined;
      options.onError?.(undefined);
      if (focused === sessionId) bind(sessionId);
      return sessionId;
    },
    open(sessionId) {
      if (closed) return;
      const next = sessionId !== null && owned(sessionId) ? sessionId : null;
      if (next === focused) return;
      // Opening Account blurs the session. A different explicit focus supersedes the return.
      if (next !== null && next !== pendingReturn?.sessionId) pendingReturn = undefined;
      const previous = focused;
      focused = next;
      if (next === null) {
        stopBinding();
        if (previous !== null && sessionsStore.state.activeId === previous) setActiveSession(null);
        return;
      }
      setActiveSession(next);
      // Before the first list the session's workspace is unknown; the snapshot binds it.
      if (online && sessionsStore.state.byId[next]?.summary.workspaceId) bind(next);
      else stopBinding();
    },
    /** A cloud session boots when its socket opens, so waking reconnects the focused one. */
    async wake(sessionId) {
      if (!closed && online && sessionId === focused && !checking.has(sessionKey(sessionId))) bind(sessionId);
    },
    async searchFiles() {
      return [];
    },
    retryActivity() {},
    close() {
      if (closed) return;
      closed = true;
      pendingReturn = undefined;
      lifetime.abort();
      stopPolling();
      stopBinding();
      home.close();
      if (focused !== null && sessionsStore.state.activeId === focused) setActiveSession(null);
    },
  };
  return runtime;
}
