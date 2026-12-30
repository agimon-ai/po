import type { ProtocolClient } from '@agimon-ai/po-core/protocolTransport';
import {
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applyThreadFrame,
  applyThreadTranscriptFrame,
  bindHostTransport,
  bindCloudMutationRequest,
  connectRefusal,
  createProtocolHubSocket,
  createProtocolLink,
  dispatchChannelFrame,
  dispatchHeldSessionChannel,
  localHostId,
  resubscribeThreads,
  setWorkspaceHostLabel,
  threadStoreKey,
} from '@agimon-ai/po-web-dashboard';
import { bindBrowserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';

import { CLOUD_HOST_ID, CLOUD_PROXY_PREFIX } from '../../types/cloud';
import { currentClientMetadata, refreshClientDeviceName } from '../lib/clientIdentity';
import { clientLogger } from '../lib/clientLogger';
import {
  bindCloudChannels,
  cloudAuthClose,
  cloudRequest,
  createProxiedCloudHub,
  currentCloudListEpoch,
  currentCloudOrg,
  publishToCockpit,
} from '../lib/cloudPageStore';
import { computeRetryDelayMs, type HostProtocolRuntime, type RetryBackoffBudget } from './protocolRuntime';

/**
 * Po Cloud frames travel in the clear over the loopback proxy, which forwards them on TLS to the cloud.
 * The cockpit's sealed channel belongs to the local host and has no meaning there.
 */
export const passThroughTransport = {
  sealText: (text: string): Promise<string> => Promise.resolve(text),
  openText: (text: string): Promise<string | undefined> => Promise.resolve(text),
};

/** Whether a qualified session or workspace id belongs to Po Cloud. */
export function isCloudId(id: string): boolean {
  return id.startsWith(`${CLOUD_HOST_ID}/`);
}

export function cloudSessionKey(workspaceId: string, sessionId: string): string {
  return JSON.stringify([CLOUD_HOST_ID, currentCloudOrg(), workspaceId, sessionId]);
}

function cloudApiPath(): string {
  const org = currentCloudOrg();
  return org ? '/api/orgs/' + encodeURIComponent(org) : '/api';
}

const HOST_EVENT_PING_MS = 30_000;
const HOST_EVENT_PONG_TIMEOUT_MS = 10_000;
const HOST_EVENT_RETRY_MS = 5_000;
const HOST_EVENT_RETRY_MAX_MS = 60_000;
const HOST_EVENT_INITIAL_CONNECT_RETRIES = 3;

/** Injectable heartbeat and retry budgets for the cloud host-event socket. */
export interface CloudHostEventsOptions {
  readonly pingMs?: number;
  readonly pongTimeoutMs?: number;
  /** Maximum retries after a failed initial upgrade before yielding to caller polling. */
  readonly initialConnectRetries?: number;
  readonly retry?: RetryBackoffBudget;
}

/**
 * Listens on the member's host-wide event socket and calls `onEvent` when the host says its list changed, and
 * once after every reconnect, since events sent while away are not replayed. Initial upgrade failures are retried
 * within the configured budget, then stop so the caller's own polling carries on. Returns the stop.
 */
export function watchCloudHostEvents(
  location: Pick<Location, 'protocol' | 'host'>,
  onEvent: () => void,
  options: CloudHostEventsOptions = {},
): () => void {
  const url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${CLOUD_PROXY_PREFIX}${cloudApiPath()}/ws`;
  const pingMs = options.pingMs ?? HOST_EVENT_PING_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? HOST_EVENT_PONG_TIMEOUT_MS;
  const maxInitialRetries = Math.max(0, options.initialConnectRetries ?? HOST_EVENT_INITIAL_CONNECT_RETRIES);
  const retryBudget: RetryBackoffBudget = {
    baseMs: HOST_EVENT_RETRY_MS,
    maxMs: HOST_EVENT_RETRY_MAX_MS,
    ...options.retry,
  };
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let initialRetries = 0;
  let opened = false;
  let stopped = false;

  const clearHeartbeat = (): void => {
    clearInterval(ping);
    ping = undefined;
    clearTimeout(pongTimer);
    pongTimer = undefined;
  };

  const scheduleReconnect = (): void => {
    if (stopped || timer !== undefined) return;
    const delay = computeRetryDelayMs(retryAttempt++, retryBudget);
    timer = setTimeout(() => {
      timer = undefined;
      connect();
    }, delay);
  };

  const disconnectAndRetry = (target: WebSocket): void => {
    if (stopped || socket !== target) return;
    socket = undefined;
    clearHeartbeat();
    if (!opened) {
      if (initialRetries >= maxInitialRetries) return;
      initialRetries += 1;
    }
    scheduleReconnect();
  };

  const connect = (): void => {
    const current = new WebSocket(url);
    socket = current;
    current.addEventListener('open', () => {
      if (stopped || socket !== current) return;
      retryAttempt = 0;
      initialRetries = 0;
      if (opened) onEvent();
      if (stopped || socket !== current) return;
      opened = true;
      ping = setInterval(() => {
        if (stopped || socket !== current || pongTimer !== undefined) return;
        current.send('ping');
        pongTimer = setTimeout(() => {
          pongTimer = undefined;
          if (stopped || socket !== current) return;
          disconnectAndRetry(current);
          try {
            current.close(4000, 'pong timeout');
          } catch {
            clientLogger.debug('Cloud socket rejected the timeout close code. Retrying without a code.');
            current.close();
          }
        }, pongTimeoutMs);
      }, pingMs);
    });
    current.addEventListener('message', (event) => {
      if (stopped || socket !== current) return;
      if (event.data === 'pong') {
        clearTimeout(pongTimer);
        pongTimer = undefined;
        return;
      }
      onEvent();
    });
    current.addEventListener('close', () => {
      disconnectAndRetry(current);
    });
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    clearHeartbeat();
    socket?.close(1000);
  };
}

/** The proxied socket of one cloud session, addressed by its local workspace and session ids. */
export function cloudSessionSocketUrl(
  location: Pick<Location, 'protocol' | 'host'>,
  workspaceId: string,
  sessionId: string,
): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${CLOUD_PROXY_PREFIX}${cloudSessionPath(workspaceId, sessionId)}/ws`;
}

function cloudSessionPath(workspaceId: string, sessionId: string): string {
  const workspace = encodeURIComponent(localHostId(CLOUD_HOST_ID, workspaceId));
  const session = encodeURIComponent(localHostId(CLOUD_HOST_ID, sessionId));
  return `${cloudApiPath()}/workspaces/${workspace}/sessions/${session}`;
}

/** The composition Po Cloud's Worker publishes beside its plugin files; its slots are `<pluginId>.<hash>`. */
const CLOUD_PLUGINS_ROUTE = `${CLOUD_PROXY_PREFIX}/plugins/compositions.json`;
const PLUGIN_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
/** The hub's `/api/compositions/remote` limit. */
const MAX_CLOUD_PLUGINS = 200;

/** The plugin ids Po Cloud's sessions run. Only ids are read: the cockpit loads its own signed copies of them. */
export async function readCloudPluginIds(request: typeof fetch = cloudRequest): Promise<string[]> {
  const response = await request(CLOUD_PLUGINS_ROUTE);
  if (!response.ok) throw new Error(`Po Cloud answered ${response.status} for its plugin list.`);
  const body = (await response.json()) as { session?: { plugins?: unknown } } | null;
  const slots = body?.session?.plugins;
  if (!Array.isArray(slots)) throw new Error('Po Cloud sent an invalid plugin list.');
  const ids = slots.flatMap((slot) => (typeof slot === 'string' ? [slot.replace(/\.[0-9a-f]+$/u, '')] : []));
  return [...new Set(ids.filter((id) => PLUGIN_ID.test(id)))].slice(0, MAX_CLOUD_PLUGINS);
}
/** Cloud HTTP belongs to the proxy, never the local computer's sealed transport. */
export function bindCloudBrowserTransport(
  location: Pick<Location, 'origin'>,
  request: typeof fetch = cloudRequest,
): () => void {
  const hub = createProxiedCloudHub(location, request);
  const releaseMutation = bindCloudMutationRequest(cloudMutationRequest);
  setWorkspaceHostLabel(CLOUD_HOST_ID, 'Po Cloud');
  const unbind = bindBrowserTransport(
    {
      active: () => false,
      async fetch(input, init) {
        const { [mutationCheck]: check, ...requestInit } = (init ?? {}) as RequestInit & {
          [mutationCheck]?: () => void;
        };
        const epoch = currentCloudListEpoch();
        const response = await request(`${CLOUD_PROXY_PREFIX}${input}`, check ? requestInit : init);
        if (response.ok && init?.method && !['GET', 'HEAD'].includes(init.method.toUpperCase())) {
          check?.();
          if (epoch !== currentCloudListEpoch()) return response;
          try {
            const snapshot = await hub.list();
            check?.();
            publishToCockpit(snapshot, epoch);
          } catch (error) {
            // The mutation succeeded. Keep the last snapshot until the Cloud page lists again.
            clientLogger.warn('Po Cloud list refresh failed after a change.', error);
          }
        }
        return response;
      },
    },
    CLOUD_HOST_ID,
  );
  return () => {
    unbind();
    releaseMutation();
    setWorkspaceHostLabel(CLOUD_HOST_ID, undefined);
  };
}

/**
 * Host capabilities for one focused cloud session. The socket URL names the session, so each focus gets
 * its own runtime. Admission is the proxy's cookie, so there is nothing to restore and no sign-in event.
 */
export function cloudHostRuntime(
  location: Pick<Location, 'protocol' | 'host'>,
  workspaceId: string,
  sessionId: string,
): HostProtocolRuntime {
  const path = cloudSessionPath(workspaceId, sessionId);
  return {
    hostId: CLOUD_HOST_ID,
    sessionKey: cloudSessionKey(workspaceId, sessionId),
    onAuthClose: cloudAuthClose(workspaceId, sessionId),
    openLink: createProtocolLink(cloudSessionSocketUrl(location, workspaceId, sessionId), passThroughTransport, {
      current: currentClientMetadata,
    }),
    async accessDenied() {
      const response = await browserTransportForHost(CLOUD_HOST_ID).fetch(path, {
        method: 'GET',
        cache: 'no-store',
      });
      return connectRefusal('cloud/session', response.status) === 'denied';
    },
    async modelMissing() {
      // Any session route starts the session, so it is refused for the same reason as the socket.
      const response = await browserTransportForHost(CLOUD_HOST_ID).fetch(path + '/mcp/activity', {
        method: 'GET',
        cache: 'no-store',
      });
      if (response.status !== 422) return false;
      const body: unknown = await response.json();
      return typeof body === 'object' && body !== null && 'code' in body && body.code === 'model_unavailable';
    },
    async restore() {
      // Display-name refresh is optional on legacy/cloud hosts without a registry, and never delays the link.
      void refreshClientDeviceName(() => cloudRequest(`${CLOUD_PROXY_PREFIX}/api/client-devices`)).catch(() =>
        clientLogger.debug('Cloud device name refresh unavailable. Keeping the current name.'),
      );
      return true;
    },
    onSignInRequired: () => () => undefined,
  };
}

/**
 * A focused cloud session's extension channels (agent runs, runners) and child threads, over its own connection: no
 * local hub knows the session. While it is focused, the page's cloud transport is this socket, so a cloud panel can
 * open a run's thread, send a channel frame or call a session method. Its list and workspaces come from the cloud
 * host over HTTP, so those are not read here.
 */
export function watchCloudSessionChannels(
  client: ProtocolClient,
  sessionId: string,
  onNotice: (sessionId: string, frame: Record<string, unknown>) => void = () => undefined,
  onDisconnect: () => void = () => undefined,
): () => void {
  let stopped = false;
  const socket = createProtocolHubSocket(
    client,
    {
      onAccess: (rights) =>
        applySessionInteractions(
          rights[sessionId] === undefined ? {} : { [sessionId]: rights[sessionId] },
          CLOUD_HOST_ID,
        ),
      onLifecycle: (snapshots) =>
        applySessionLifecycleSnapshot(
          snapshots[sessionId] === undefined ? {} : { [sessionId]: snapshots[sessionId] },
          CLOUD_HOST_ID,
        ),
      onSessions: () => undefined,
      onWorkspaces: () => undefined,
      onNotice,
      onChannel(frame) {
        dispatchChannelFrame(frame);
        dispatchHeldSessionChannel(frame);
      },
      // A thread folds like a session of its own, under a key of its own.
      onThreadFrame(threadSessionId, threadId, frame) {
        if (stopped || threadSessionId !== sessionId) return;
        if (applyThreadTranscriptFrame(threadSessionId, threadId, frame)) return;
        applyThreadFrame(threadStoreKey(threadSessionId, threadId), frame);
      },
      onOpen: () => undefined,
      onClose: onDisconnect,
    },
    CLOUD_HOST_ID,
  );
  socket.watchSessions([sessionId]);
  const unbind = bindHostTransport(
    CLOUD_HOST_ID,
    (frame) => socket.send(frame),
    (...args) => socket.invokePlugin(...args),
    (threadSessionId, threadId) =>
      threadSessionId === localHostId(CLOUD_HOST_ID, sessionId)
        ? socket.watchThread(threadSessionId, threadId)
        : undefined,
    (request, signal) => socket.readHome(request, signal),
  );
  const stop = () => {
    if (stopped) return;
    stopped = true;
    release();
    unbind();
    socket.close();
    onDisconnect();
  };
  const release = bindCloudChannels(sessionId, stop);
  resubscribeThreads();
  return stop;
}

const mutationCheck = Symbol('mutationCheck');

export async function cloudMutationRequest(
  hostId: string,
  path: string,
  init: RequestInit | undefined,
  check: () => void,
): Promise<Response> {
  if (hostId !== CLOUD_HOST_ID) throw new Error('Unknown Cloud host.');
  const guarded = { ...init, [mutationCheck]: check };
  return browserTransportForHost(hostId).fetch(path, guarded);
}
