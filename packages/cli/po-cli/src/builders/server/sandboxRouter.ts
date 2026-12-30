import type { HeadlessHub, HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { OpenSessionRecord, WorkspaceRecord } from '@agimon-ai/po-core/history';
import type {
  PoHubChannel,
  PoHubChannelHost,
  PoHubSessionApiRequest,
  PoHubSessionCreateRequest,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { PoSessionAssistant } from '@agimon-ai/po-core/hubChannel';
import {
  hostModelGatewayUpstreamLimit,
  MODEL_GATEWAY_FRAME_TYPE,
  runModelGateway,
  type ModelGatewayRunner,
} from '@agimon-ai/po-core/modelGateway';
import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import {
  createProtocolClient,
  createTextLink,
  PoChannelsContract,
  PoHubAssistantSettingsContract,
  PoHubContract,
  PoProtocolError,
  PoSessionContract,
  PoSessionHistoryContract,
  PoSessionTranscriptContract,
  SESSION_ASSISTANT_CHANGED_FRAME,
  SESSION_GROUPS_CHANGED_FRAME,
  transcriptPageQuery,
  type ChannelsRef,
  type ActivityRunPage,
  type GroupedTranscriptPage,
  type TranscriptItemsPage,
  type HubAssistantSettingsRef,
  type HubNotice,
  type HubRef,
  type HubSessionView,
  type JsonValue,
  type PoCallOptions,
  type ProtocolClient,
  type SessionRef,
  type SessionHistoryRef,
  type SessionTranscriptRef,
  type TranscriptPage,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import type { PoWorkspaceSandboxEndpoint, PoWorkspaceSandboxes } from '@agimon-ai/po-core/workspaceSandboxes';
import { Data, Deferred, Effect, Exit, Result } from 'effect';
import { Type } from 'typebox';
import type WebSocket from 'ws';

import { cliHost } from '../../bin/hostBootstrap';
import {
  containedAdoptSessionMethod,
  containedCloseSessionMethod,
  containedCreateInput,
  containedCreateSessionMethod,
} from './containedSessions';
import type { HostModelGateway } from './hostModelGateway';

class SandboxRouterFailure extends Data.TaggedError('SandboxRouterFailure')<{ readonly cause: unknown }> {}

type Link = ReturnType<typeof createTextLink>['link'];

/** Why a contained workspace cannot open, or reach, a session right now. */
export const SANDBOX_UNREACHABLE = "This workspace's sandbox is not running, so its sessions are unavailable.";
const RECONNECT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 15_000;
/** How long opening a session waits for a container that runs but does not listen yet. */
const START_WAIT_MS = 60_000;
const MIRROR_WAIT_MS = 60_000;
/** How long closing an unseen session this router just created may take before it is left for reconciliation. */
const MIRROR_COMPENSATION_MS = 10_000;
const TOKEN_HEADER = 'x-po-token';
/** The largest protocol message the host accepts from a container, as a contained server accepts from its host. */
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const Json = Type.Unsafe<JsonValue>({});

/**
 * Session plugin methods the host forwards to the container, and nothing else: never `mcp.apps`, `voice.control`,
 * anything of the machine API or login, and never a global `/api/plugins/*` route.
 */
export const FORWARDED_SESSION_METHODS: readonly { readonly service: string; readonly method: string }[] = [
  { service: 'browse', method: 'frame' },
  { service: 'browse', method: 'snapshot' },
  { service: 'browse', method: 'close' },
];

export interface SandboxRouterOptions {
  readonly hub: HeadlessHub;
  readonly sandboxes: Pick<PoWorkspaceSandboxes, 'get'>;
  /** The host's workspace records; a record with `sandbox` is contained. */
  readonly workspaces: () => readonly WorkspaceRecord[];
  /** Registers a contained workspace on the hub, available only while its container link is up. */
  announceWorkspace(workspaceId: string, available: boolean): void;
  /** A mirror's web and native compositions, published from the host's global composition. */
  sessionCompositions(sessionId: string): Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>;
  /** Drops what `sessionCompositions` published for a closed mirror. */
  forgetCompositions(sessionId: string): void;
  /** The host's models for container gateways; undefined runs no gateway. */
  modelGateway?(): Promise<HostModelGateway | undefined>;
  /** Opens a protocol link to a container. Defaults to a WebSocket with the token in a header. */
  openLink?(endpoint: PoWorkspaceSandboxEndpoint): Promise<Link>;
  readonly fetch?: typeof fetch;
  readonly reconnectMs?: number;
  readonly startWaitMs?: number;
  /** A workspace's container link came up: host sessions waiting to be adopted can be retried. */
  onLinked?(workspaceId: string): void;
  /** Both directory snapshots are readable, including the optional assistant markers. Does not delay the base link. */
  onAssistantDirectoryReady?(workspaceId: string): void;
  /** First directory snapshot on a link, not subsequent explicit stops. */
  onDormantDiscovery?(sessionId: string): void;
  onNotice(message: string): void;
}

/** Routes sessions of contained workspaces into their containers, through mirrors on the host hub. */
export interface SandboxRouter {
  /** Links every contained workspace in the background; links come back by themselves after a drop. */
  start(): void;
  /** Whether the workspace is contained (its record names a sandbox). */
  contains(workspaceId: string | undefined): boolean;
  /** Whether the workspace's container link is up. */
  connected(workspaceId: string): boolean;
  /** The mirror host of a live container session. */
  mirror(sessionId: string): HeadlessSessionHost | undefined;
  mirrors(): readonly HeadlessSessionHost[];
  /** Whether the session is a container session: a live mirror or a dormant container record. */
  owns(sessionId: string): boolean;
  /** Container sessions that are recorded but not running. */
  dormant(): readonly OpenSessionRecord[];
  /** Whether the container's session list has been read since its link last came up. */
  directoryReady(workspaceId: string): boolean;
  openSession(workspaceId: string, request: PoHubSessionCreateRequest, sessionId?: string): Promise<PoHubSessionScope>;
  /** The hub closed the mirror: closes the container session unless the container ended it or the host shuts down. */
  closeSession(
    sessionId: string,
    options?: { readonly keepDormant?: boolean; readonly disposeOnly?: boolean },
  ): Promise<void>;
  /**
   * Removes a container session for good, with its files, in the container. `workspaceId` names the container of a
   * session the host just handed over, before the container lists it.
   */
  removeSession(sessionId: string, workspaceId?: string): Promise<void>;
  /** Registers a host session the host just closed and moved into the container as a dormant container session. */
  adoptSession(workspaceId: string, record: OpenSessionRecord): Promise<void>;
  /** Ends the workspace's mirrors and drops its link without closing container sessions, for switching it off. */
  release(workspaceId: string): Promise<void>;
  setDormantGroups(sessionId: string, groups: readonly string[]): Promise<void>;
  /** Saves a dormant container session's assistant marker, comparing `revision - 1` in the container. Never falls back to the host. */
  setDormantAssistant(sessionId: string, bot: PoSessionAssistant | null, revision: number): Promise<void>;
  /** Answers `'paused'` when the container paused automatic revival (409), so callers keep pending work queued. */
  revive(sessionId: string, options?: { automatic: true }): Promise<void | 'paused'>;
  restart(sessionId: string): Promise<void>;
  resume(sessionId: string, targetSessionId: string): Promise<string>;
  resumeWorkspace(workspaceId: string, targetSessionId: string): Promise<string>;
  history(workspaceId: string, query?: string): Promise<unknown[]>;
  /** A live container session's saved history, read in its container. */
  sessionHistory(sessionId: string, query?: string): Promise<unknown[]>;
  /** A container session's saved transcript, read in its container. */
  readTranscript(
    sessionId: string,
    request: TranscriptPageRequest & { format?: 'grouped-v1' | 'items-v1' | 'activity-run-v1'; items?: number },
    workspaceId: string,
  ): Promise<TranscriptPage | GroupedTranscriptPage | TranscriptItemsPage | ActivityRunPage>;
  requestSessionApi(scope: PoHubSessionScope, request: PoHubSessionApiRequest): Promise<Response>;
  /** Drops every mirror and link without closing container sessions: the containers keep them. */
  dispose(): Promise<void>;
}

type ContainerSessionView = HubSessionView & HubAssistantSettingsRef['settings']['value'][string];

interface Mirror {
  readonly sessionId: string;
  readonly link: ContainerLink;
  readonly host: HeadlessSessionHost;
  readonly channels: ChannelsRef;
  view: ContainerSessionView;
  /** The container ended it: closing the mirror must not close the container session again. */
  ended: boolean;
  end(): void;
  emit(frame: Record<string, unknown>): void;
  dispose(): void;
}

interface ContainerLink {
  readonly workspaceId: string;
  readonly client: ProtocolClient;
  endpoint: PoWorkspaceSandboxEndpoint | undefined;
  hub: HubRef | undefined;
  assistantSettings?: HubAssistantSettingsRef;
  /** Settles once the first connection and the `po.hub` reference are up, or failed. */
  ready: Promise<boolean>;
  dormant: OpenSessionRecord[];
  /** Set once the container's session list was read on this connection. */
  synced: boolean;
  gateway: { runner: ModelGatewayRunner; abort: AbortController; channelsOf: string | undefined } | undefined;
  readonly creating: Set<string>;
  /** Container sessions the host just closed, ignored until the container list drops them. */
  readonly closing: Set<string>;
  readonly seenNotices: Set<string>;
  reconnect: ReturnType<typeof setTimeout> | undefined;
  lastError: string | undefined;
  disposed: boolean;
  stops: (() => void)[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A held reference's value, or `fallback` while it is still loading. */
function readyValue<T>(readable: { readonly value: T }, fallback: T): T {
  try {
    return readable.value;
  } catch {
    // Not live yet: the subscription delivers the value once it is.
    return fallback;
  }
}

const UTF8_DECODER = new TextDecoder('utf-8');

function rawDataToBytes(data: WebSocket.RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  let total = 0;
  for (const part of data) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of data) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** A text protocol link over a WebSocket to a container's loopback listener; the token travels as a header. */
async function openWebSocketLink(endpoint: PoWorkspaceSandboxEndpoint): Promise<Link> {
  const socket = new cliHost.drivers.WebSocket(`${endpoint.origin.replace(/^http/u, 'ws')}/api/ws`, {
    headers: { [TOKEN_HEADER]: endpoint.token },
    maxPayload: MAX_PAYLOAD_BYTES,
  });
  const port = createTextLink({
    send: (text) => {
      if (socket.readyState === cliHost.drivers.WebSocket.OPEN) socket.send(text);
    },
    close: () => socket.close(),
  });
  socket.on('message', (data: WebSocket.RawData) => port.deliver(UTF8_DECODER.decode(rawDataToBytes(data))));
  socket.on('close', () => port.ended('socket closed'));
  const openOutcome = await cliHost.run(
    Effect.callback<void, SandboxRouterFailure>((resume) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(Effect.void);
      };
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(Effect.fail(new SandboxRouterFailure({ cause: error })));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.terminate();
        resume(Effect.fail(new SandboxRouterFailure({ cause: new Error('The sandbox did not answer in time.') })));
      }, CONNECT_TIMEOUT_MS);
      socket.once('open', onOpen);
      socket.once('error', onError);
      return Effect.sync(() => {
        settled = true;
        cleanup();
      });
    }).pipe(Effect.result),
  );
  if (Result.isFailure(openOutcome)) throw openOutcome.failure.cause;
  socket.on('error', () => port.ended('socket failed'));
  return port.link;
}

function dormantRecord(view: ContainerSessionView, workspaceId: string): OpenSessionRecord {
  return {
    sessionId: view.id,
    workspaceId,
    cwd: view.cwd,
    name: view.name,
    createdAt: view.createdAt,
    ...(view.parentSessionId === undefined ? {} : { parentSessionId: view.parentSessionId }),
    ...(view.sessionProvenance === undefined ? {} : { sessionProvenance: view.sessionProvenance }),
    ...(view.workflowStep === undefined ? {} : { workflowStep: view.workflowStep }),
    ...(view.interaction === undefined ? {} : { interaction: view.interaction }),
    ...(view.groups === undefined ? {} : { groups: [...view.groups] }),
    ...(view.bot === undefined ? {} : { bot: { ...view.bot }, botRevision: view.botRevision ?? 0 }),
  };
}

const sameList = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
  JSON.stringify(left ?? []) === JSON.stringify(right ?? []);

/** The empty channel view a gateway watches until a container session gives it a real one. */
const NO_CHANNELS = { latest: { value: {}, subscribe: () => () => undefined } } as unknown as Pick<
  ChannelsRef,
  'latest'
>;

export function createSandboxRouter(options: SandboxRouterOptions): SandboxRouter {
  const { hub } = options;
  const notice = (text: string): void => options.onNotice(text);
  const doFetch = options.fetch ?? fetch;
  const reconnectMs = options.reconnectMs ?? RECONNECT_MS;
  const startWaitMs = options.startWaitMs ?? START_WAIT_MS;
  // Every container's gateway, and any lender in this process, draws on the same upstream permits.
  const upstreamLimit = hostModelGatewayUpstreamLimit();
  const openLink = (endpoint: PoWorkspaceSandboxEndpoint): Promise<Link> =>
    options.openLink === undefined ? openWebSocketLink(endpoint) : options.openLink(endpoint);
  const links = new Map<string, ContainerLink>();
  const mirrors = new Map<string, Mirror>();
  const mirrorWaiters = new Set<() => void>();
  let disposed = false;

  const record = (workspaceId: string | undefined): WorkspaceRecord | undefined =>
    workspaceId === undefined ? undefined : options.workspaces().find((entry) => entry.id === workspaceId);
  const contains = (workspaceId: string | undefined): boolean => record(workspaceId)?.sandbox !== undefined;

  const linkOfSession = (sessionId: string): ContainerLink | undefined =>
    mirrors.get(sessionId)?.link ??
    [...links.values()].find((link) => link.dormant.some((entry) => entry.sessionId === sessionId));

  /** Runs `fn` against the container's hub with the caller's signal, failing at once while the link is down. */
  const remote = <T>(
    link: ContainerLink,
    fn: (hubRef: HubRef, ctx: PoCallOptions) => Promise<T>,
    signal?: AbortSignal,
  ) => {
    const hubRef = link.hub;
    if (disposed || hubRef === undefined || !link.client.connected || hubRef.status !== 'live')
      return Promise.reject(new Error(SANDBOX_UNREACHABLE));
    return fn(hubRef, signal === undefined ? {} : { signal });
  };

  /** A request to the container's own HTTP API, with its token. */
  const containerFetch = async (link: ContainerLink, pathname: string, init: RequestInit = {}): Promise<Response> => {
    const endpoint = link.endpoint;
    if (endpoint === undefined || !link.client.connected) throw new Error(SANDBOX_UNREACHABLE);
    const headers = new Headers(init.headers);
    headers.set(TOKEN_HEADER, endpoint.token);
    return doFetch(new URL(pathname, endpoint.origin), { ...init, headers });
  };
  const containerJson = async (link: ContainerLink, pathname: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await containerFetch(link, pathname, {
      ...init,
      ...(init.body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    if (!response.ok)
      throw new Error(typeof body.error === 'string' ? body.error : `The sandbox answered ${String(response.status)}.`);
    return body;
  };
  const sessionPath = (link: ContainerLink, sessionId: string, suffix = '') =>
    `/api/workspaces/${encodeURIComponent(link.workspaceId)}/sessions/${encodeURIComponent(sessionId)}${suffix}`;

  /** Saves a container session's assistant period through the container's own route. A stale revision answers `ok: false`. */
  const putAssistant = async (
    link: ContainerLink,
    sessionId: string,
    bot: PoSessionAssistant | null,
    expectedRevision: number,
  ): Promise<{ ok: true; revision: number } | { ok: false; revision: number }> => {
    const hasRange = bot?.wakeMinPeriodMs !== undefined || bot?.wakeMaxPeriodMs !== undefined;
    const payload = hasRange
      ? {
          ...(bot.wakePeriodMs !== undefined ? { wakePeriodMs: bot.wakePeriodMs } : {}),
          ...(bot.wakeMinPeriodMs !== undefined ? { wakeMinPeriodMs: bot.wakeMinPeriodMs } : {}),
          ...(bot.wakeMaxPeriodMs !== undefined ? { wakeMaxPeriodMs: bot.wakeMaxPeriodMs } : {}),
          revision: expectedRevision,
        }
      : { wakePeriodMs: bot?.wakePeriodMs ?? null, revision: expectedRevision };
    // po-assistant-terminology: ignore - legacy /bot route, Option A keeps it
    const response = await containerFetch(link, sessionPath(link, sessionId, '/bot'), {
      method: 'PUT',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json' },
    });
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; revision?: unknown };
    if (response.status === 409 && typeof body.revision === 'number') return { ok: false, revision: body.revision };
    if (!response.ok || typeof body.revision !== 'number')
      throw new Error(typeof body.error === 'string' ? body.error : `The sandbox answered ${String(response.status)}.`);
    return { ok: true, revision: body.revision };
  };

  const waitForMirror = async (
    sessionId: string,
    previous?: HeadlessSessionHost,
    signal?: AbortSignal,
  ): Promise<void> => {
    const mirrorReady = () => {
      const current = mirrors.get(sessionId);
      return current !== undefined && current.host !== previous && hub.session(sessionId)?.host === current.host;
    };
    if (mirrorReady()) return;
    if (signal?.aborted) throw signal.reason;
    const outcome = await cliHost.run(
      Effect.callback<void, SandboxRouterFailure>((resume) => {
        let settled = false;
        const settle = (): void => {
          clearTimeout(timer);
          mirrorWaiters.delete(waiter);
          signal?.removeEventListener('abort', abort);
        };
        const check = (): boolean => {
          if (settled || !mirrorReady()) return false;
          settled = true;
          settle();
          resume(Effect.void);
          return true;
        };
        const waiter = (): void => {
          check();
        };
        const abort = (): void => {
          if (settled) return;
          settled = true;
          settle();
          resume(Effect.fail(new SandboxRouterFailure({ cause: signal?.reason })));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          settle();
          resume(
            Effect.fail(
              new SandboxRouterFailure({
                cause: new Error(`The sandbox session ${sessionId} did not appear on the host in time.`),
              }),
            ),
          );
        }, MIRROR_WAIT_MS);
        if (check()) return;
        if (signal?.aborted) {
          abort();
          return;
        }
        mirrorWaiters.add(waiter);
        signal?.addEventListener('abort', abort, { once: true });
        return Effect.sync(() => {
          settled = true;
          settle();
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
  };

  const gatewayFollow = (link: ContainerLink): void => {
    const gateway = link.gateway;
    if (gateway === undefined) return;
    if (gateway.channelsOf !== undefined && mirrors.get(gateway.channelsOf)?.link === link) return;
    const next = [...mirrors.values()].find((mirror) => mirror.link === link);
    gateway.channelsOf = next?.sessionId;
    gateway.runner.useChannels(next?.channels ?? NO_CHANNELS);
  };

  /** Merges the container session's channels into the host session, one session-mounted channel per frame type. */
  const mergeChannels = (link: ContainerLink, sessionId: string, channels: ChannelsRef): (() => void) => {
    const mounted = new Map<string, () => void>();
    const publishers = new Map<string, PoHubChannelHost>();
    /** The host connection that sent the last receive of a type: the next change of that type answers it only. */
    const requesters = new Map<string, string | null>();
    const broadcasts = new Map<string, unknown>();
    const last = new Map<string, string>();
    const mount = (frameType: string): void => {
      if (frameType === MODEL_GATEWAY_FRAME_TYPE || mounted.has(frameType)) return;
      const channel: PoHubChannel = {
        frameType,
        start(channelHost) {
          publishers.set(frameType, channelHost);
          return {
            payloadFor: () => broadcasts.get(frameType),
            close: () => publishers.delete(frameType),
          };
        },
        receive(_scope, payload, connection) {
          requesters.set(frameType, connection.connectionId);
          void remote(link, (_hubRef, ctx) =>
            channels.receive(
              {
                type: frameType,
                payload: {
                  poProtocolForward: {
                    payload: payload as JsonValue,
                    ...(connection.client === undefined ? {} : { client: { ...connection.client } }),
                  },
                },
              },
              ctx,
            ),
          ).catch((error: unknown) => notice(`Sandbox channel ${frameType} for ${sessionId}: ${message(error)}`));
        },
        disconnected(connection) {
          for (const [type, connectionId] of requesters)
            if (connectionId === connection.connectionId) requesters.set(type, null);
        },
      };
      mounted.set(frameType, hub.registerChannel(channel, { scope: 'session', sessionId }));
    };
    // ponytail: a container publishes a targeted reply to its only connection, the host, so the host cannot tell it
    // from a broadcast. The next change after a receive goes to the requester alone.
    const apply = (latest: unknown): void => {
      const frames = (latest ?? {}) as Record<string, unknown>;
      for (const type of last.keys()) {
        if (Object.hasOwn(frames, type)) continue;
        last.delete(type);
        broadcasts.delete(type);
      }
      for (const [frameType, payload] of Object.entries(frames)) {
        if (frameType === MODEL_GATEWAY_FRAME_TYPE) continue;
        mount(frameType);
        const text = JSON.stringify(payload);
        if (last.get(frameType) === text) continue;
        last.set(frameType, text);
        const channelHost = publishers.get(frameType);
        const requester = requesters.get(frameType);
        if (requester !== undefined) {
          requesters.delete(frameType);
          // A disconnected or unsubscribed viewer's reply must not become a broadcast or a snapshot.
          if (requester !== null) channelHost?.publishToConnection?.(requester, sessionId, payload);
          continue;
        }
        broadcasts.set(frameType, payload);
        channelHost?.publish(sessionId, payload);
      }
    };
    apply(readyValue(channels.latest, {}));
    const stop = channels.latest.subscribe(apply);
    return () => {
      stop();
      for (const unmount of mounted.values()) unmount();
      mounted.clear();
    };
  };

  /** Registers the allowlisted invoke forwards for one mirror session; the host's auth runs before each. */
  const forwardMethods = (link: ContainerLink, sessionId: string): (() => void) => {
    const unregister = FORWARDED_SESSION_METHODS.map(({ service, method }) =>
      hub.pluginRegistry.register(
        { scope: 'session', sessionId },
        definePoPluginMethod({
          service,
          method,
          scope: 'session',
          direction: 'client-to-server',
          input: Json,
          output: Json,
        }),
        (input, caller) =>
          remote(
            link,
            // The mount comes from this registration, never from the payload.
            (hubRef, ctx) =>
              hubRef.invoke(
                {
                  mount: { scope: 'session', sessionId },
                  service: 'po.protocol-forward',
                  method: 'invoke',
                  input: {
                    service,
                    method,
                    input,
                    ...(caller.client === undefined ? {} : { client: { ...caller.client } }),
                  },
                },
                ctx,
              ) as Promise<JsonValue>,
            caller.signal,
          ),
      ),
    );
    return () => {
      for (const stop of unregister) stop();
    };
  };

  const withAssistantSettings = (link: ContainerLink, view: HubSessionView): ContainerSessionView => {
    const settings = link.assistantSettings && readyValue(link.assistantSettings.settings, undefined)?.[view.id];
    return { ...view, bot: settings?.bot, botRevision: settings?.botRevision };
  };

  const createMirror = async (link: ContainerLink, row: HubSessionView): Promise<void> => {
    const sessionId = row.id;
    link.creating.add(sessionId);
    let session: SessionRef | undefined;
    let channels: ChannelsRef | undefined;
    try {
      session = await link.client.get(PoSessionContract, { sessionId });
      channels = await link.client.get(PoChannelsContract, { sessionId });
      const view = withAssistantSettings(link, row);
      if (disposed || link.disposed || hub.session(sessionId) !== undefined) {
        session.release();
        channels.release();
        return;
      }
      const heldSession = session;
      const heldChannels = channels;
      const exitDeferred = Deferred.makeUnsafe<number>();
      const exited = cliHost.run(Deferred.await(exitDeferred));
      const resolveExit = (code: number) => {
        Deferred.doneUnsafe(exitDeferred, Exit.succeed(code));
      };
      const presentation = new Set<(frame: Record<string, unknown>) => void>();
      const call = (name: string, args: readonly unknown[]): Promise<unknown> =>
        remote(link, (_hubRef, ctx) =>
          (heldSession as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[name]!.call(
            heldSession,
            ...args,
            ctx,
          ),
        );
      const readState = async () => {
        const state = readyValue(heldSession.state, null);
        return { ...state?.snapshot, sessionId, isStreaming: (mirror.view.phase ?? 'idle') !== 'idle' };
      };
      // A stand-in for the hub: the protocol forwards `po.session`, so only what the hub itself calls is here.
      const runtime = {
        sessionId,
        laneName: 'main',
        exited,
        session: { snapshot: async () => ({}) },
        // The sandbox persists metadata. A mirror must never write to the host registry.
        bindMetadataWriter: () => undefined,
        readState,
        readEntries: async () => ({ entries: [], leafId: null }),
        submitPrompt: async (text: string) => ({
          settled: call('prompt', [{ text, waitFor: 'settled' }]).then(() => undefined),
        }),
        abort: () => call('abort', []),
        steer: (text: string) => call('steer', [text]),
        setGroups: (groups: readonly string[]) => call('setGroups', [[...groups]]),
        // The container owns the marker: its route re-checks the person's access and compares the revision.
        setAssistant: (change: { bot: PoSessionAssistant | null; expectedRevision: number }) =>
          putAssistant(link, sessionId, change.bot, change.expectedRevision),
      } as unknown as HeadlessSessionHost['runtime'];
      let transcriptRef: SessionTranscriptRef | undefined;
      let historyRef: SessionHistoryRef | undefined;
      const liveLink = () => {
        if (!link.client.connected || link.hub?.status !== 'live') {
          throw new PoProtocolError({ code: 'unavailable', message: SANDBOX_UNREACHABLE });
        }
      };
      const history = async () => {
        liveLink();
        if (historyRef === undefined || historyRef.status === 'gone') {
          historyRef = await link.client.get(PoSessionHistoryContract, { sessionId });
        }
        return historyRef;
      };
      const host: HeadlessSessionHost = {
        runtime,
        agentSession: {
          session: heldSession,
          readGroupedTranscriptPage: async (args, callOptions) => {
            if (!link.client.connected || link.hub?.status !== 'live') {
              throw new PoProtocolError({ code: 'unavailable', message: SANDBOX_UNREACHABLE });
            }
            if (transcriptRef === undefined || transcriptRef.status === 'gone') {
              transcriptRef = await link.client.get(PoSessionTranscriptContract, { sessionId });
            }
            return transcriptRef.readGroupedTranscriptPage(args, callOptions);
          },
          readTranscriptItems: async (args, callOptions) => (await history()).readTranscriptItems(args, callOptions),
          readActivityRun: async (args, callOptions) => (await history()).readActivityRun(args, callOptions),
          connected: () => link.client.connected && link.hub?.status === 'live',
        },
        host: undefined,
        toolSurface: {} as HeadlessSessionHost['toolSurface'],
        mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
        preparePackages: async () => undefined,
        activatePackages: async () => undefined,
        canDispatch: () => false,
        onPresentationFrame: (listener) => {
          presentation.add(listener);
          return () => presentation.delete(listener);
        },
        // Dialog answers travel as `extensionUiResponse` on the forwarded session, so nothing answers here.
        respondToExtensionUi: () => false,
        dispose: async () => undefined,
      };
      const stops: (() => void)[] = [];
      const mirror: Mirror = {
        sessionId,
        link,
        host,
        channels: heldChannels,
        view,
        ended: false,
        end() {
          if (mirror.ended) return;
          mirror.ended = true;
          resolveExit(0);
        },
        emit(frame) {
          for (const listener of presentation) listener(frame);
        },
        dispose() {
          for (const stop of stops.splice(0)) stop();
          presentation.clear();
          heldSession.release();
          transcriptRef?.release();
          transcriptRef = undefined;
          heldChannels.release();
          resolveExit(0);
        },
      };
      // The container ended this runtime (a close or a restart): the mirror ends with it.
      stops.push(
        heldSession.alive.subscribe((alive) => {
          if (!alive) mirror.end();
        }),
      );
      mirrors.set(sessionId, mirror);
      try {
        hub.register(
          {
            id: sessionId,
            workspaceId: link.workspaceId,
            name: view.name,
            cwd: view.cwd,
            createdAt: view.createdAt,
            ...(view.parentSessionId === undefined ? {} : { parentSessionId: view.parentSessionId }),
            ...(view.sessionProvenance === undefined ? {} : { sessionProvenance: view.sessionProvenance }),
            ...(view.workflowStep === undefined ? {} : { workflowStep: view.workflowStep }),
            ...(view.interaction === undefined ? {} : { interaction: view.interaction }),
            groups: [...(view.groups ?? [])],
            ...(view.bot === undefined ? {} : { bot: { ...view.bot }, botRevision: view.botRevision ?? 0 }),
            everPrompted: view.everPrompted,
            ...(view.lastSettledAt === undefined ? {} : { lastSettledAt: view.lastSettledAt }),
            ...(view.phase === 'idle' ? {} : { phase: view.phase }),
            awaitingInput: view.awaitingInput,
            ...options.sessionCompositions(sessionId),
            host,
          },
          // A mirror has no preset selection, so a new build republishes it through the same publisher.
          () => options.sessionCompositions(sessionId),
        );
      } catch (error) {
        mirrors.delete(sessionId);
        mirror.dispose();
        throw error instanceof Error ? error : new Error(message(error), { cause: error });
      }
      stops.push(forwardMethods(link, sessionId), mergeChannels(link, sessionId, heldChannels));
      gatewayFollow(link);
      replayNotices(link);
      for (const waiter of mirrorWaiters) waiter();
    } catch (error) {
      session?.release();
      channels?.release();
      if (!disposed) notice(`Sandbox session ${sessionId} could not be mirrored: ${message(error)}`);
    } finally {
      link.creating.delete(sessionId);
    }
  };

  /** Replays the container's changes of a live session as the frames the host hub reads. */
  const updateMirror = (mirror: Mirror, row: HubSessionView): void => {
    const view = withAssistantSettings(mirror.link, row);
    const previous = mirror.view;
    mirror.view = view;
    const wasIdle = (previous.phase ?? 'idle') === 'idle';
    const isIdle = (view.phase ?? 'idle') === 'idle';
    if (wasIdle && !isIdle) mirror.emit({ type: 'agent_start' });
    if (previous.name !== view.name) mirror.emit({ type: 'session_info_changed', name: view.name });
    if (!sameList(previous.groups, view.groups))
      mirror.emit({ type: SESSION_GROUPS_CHANGED_FRAME, groups: [...(view.groups ?? [])] });
    if (
      previous.botRevision !== view.botRevision ||
      JSON.stringify(previous.bot ?? null) !== JSON.stringify(view.bot ?? null)
    )
      mirror.emit({ type: SESSION_ASSISTANT_CHANGED_FRAME, bot: view.bot ?? null, revision: view.botRevision ?? 0 });
    if (previous.awaitingInput && !view.awaitingInput) mirror.emit({ type: 'extension_ui_answered' });
    if (!wasIdle && isIdle) mirror.emit({ type: 'agent_settled' });
  };

  /** Notification and dialog notices of mirrored sessions reach the host hub, then are acknowledged. */
  const replayNotices = (link: ContainerLink): void => {
    const hubRef = link.hub;
    if (hubRef === undefined) return;
    const pending = readyValue(hubRef.pending, [] as HubNotice[]);
    for (const entry of pending) {
      const mirror = mirrors.get(entry.sessionId);
      // A notice of a session not mirrored yet stays pending on the container until its mirror exists.
      if (mirror === undefined || mirror.link !== link || link.seenNotices.has(entry.id)) continue;
      link.seenNotices.add(entry.id);
      mirror.emit(entry.frame);
      void remote(link, (ref, ctx) => ref.ackNotice({ id: entry.id }, ctx)).catch((error: unknown) =>
        notice(`Sandbox notice acknowledgement failed: ${message(error)}`),
      );
    }
    const live = new Set(pending.map((entry) => entry.id));
    for (const id of link.seenNotices) if (!live.has(id)) link.seenNotices.delete(id);
  };

  const syncSessions = (link: ContainerLink): void => {
    const hubRef = link.hub;
    if (hubRef === undefined || link.disposed) return;
    const views = readyValue(hubRef.sessions, undefined);
    if (views === undefined) return;
    const live = new Map<string, HubSessionView>();
    const dormant: OpenSessionRecord[] = [];
    for (const view of Object.values(views)) {
      if (view.workspaceId !== undefined && view.workspaceId !== link.workspaceId) continue;
      if (view.dormant === true) dormant.push(dormantRecord(withAssistantSettings(link, view), link.workspaceId));
      else live.set(view.id, view);
    }
    for (const id of link.closing) if (!live.has(id)) link.closing.delete(id);
    for (const [id, mirror] of mirrors) {
      if (mirror.link !== link) continue;
      const view = live.get(id);
      // A new creation time is a new runtime under the same id (a restart): that mirror ends and a new one starts.
      if (view === undefined || view.createdAt !== mirror.view.createdAt) mirror.end();
      else updateMirror(mirror, view);
    }
    for (const [id, view] of live)
      if (!mirrors.has(id) && !link.creating.has(id) && !link.closing.has(id) && hub.session(id) === undefined)
        void createMirror(link, view);
    const before = new Map(link.dormant.map((entry) => [entry.sessionId, JSON.stringify(entry)]));
    link.dormant = dormant;
    const discovered = !link.synced;
    link.synced = true;
    if (discovered) for (const entry of dormant) options.onDormantDiscovery?.(entry.sessionId);
    for (const entry of dormant)
      if (before.get(entry.sessionId) !== JSON.stringify(entry)) hub.notifyDormantChanged(entry.sessionId);
    for (const id of before.keys())
      if (!dormant.some((entry) => entry.sessionId === id) && !live.has(id)) hub.notifySessionRemoved(id);
    if (
      link.client.connected &&
      link.assistantSettings &&
      readyValue(link.assistantSettings.settings, undefined) !== undefined
    )
      options.onAssistantDirectoryReady?.(link.workspaceId);
  };

  const startGateway = async (link: ContainerLink, hubRef: HubRef): Promise<void> => {
    const host = await options.modelGateway?.();
    if (host === undefined || link.disposed || link.gateway !== undefined) return;
    const abort = new AbortController();
    const runner = runModelGateway({
      hub: hubRef,
      channels: NO_CHANNELS,
      modelRuntime: host.modelRuntime,
      defaultModel: () => host.defaultModel(),
      upstreamLimit,
      signal: abort.signal,
      onNotice: (text) => notice(`Workspace ${link.workspaceId} ${text}`),
    });
    link.gateway = { runner, abort, channelsOf: undefined };
    gatewayFollow(link);
  };

  const scheduleReconnect = (link: ContainerLink): void => {
    if (disposed || link.disposed || link.reconnect !== undefined) return;
    link.reconnect = setTimeout(() => {
      link.reconnect = undefined;
      void connect(link);
    }, reconnectMs);
    link.reconnect.unref?.();
  };

  const connect = async (link: ContainerLink): Promise<boolean> => {
    try {
      await link.client.connect();
      if (link.hub === undefined) {
        const hubRef = await link.client.get(PoHubContract, {});
        if (link.disposed) {
          hubRef.release();
          return false;
        }
        link.hub = hubRef;
        link.stops.push(
          hubRef.sessions.subscribe(() => syncSessions(link)),
          hubRef.pending.subscribe(() => replayNotices(link)),
        );
        // Older containers do not serve this optional feed. Their base session link still works as before.
        const assistantSettings = link.client.hold(PoHubAssistantSettingsContract, {});
        link.assistantSettings = assistantSettings;
        const stopAssistantSettings = assistantSettings.settings.subscribe(() => syncSessions(link));
        link.stops.push(() => {
          stopAssistantSettings();
          assistantSettings.release();
        });
        void assistantSettings.ready.then(
          () => syncSessions(link),
          () => {
            // A failed optional hold owns no state; session sync continues without assistant metadata.
            if (link.assistantSettings === assistantSettings) link.assistantSettings = undefined;
            stopAssistantSettings();
            assistantSettings.release();
          },
        );
        void startGateway(link, hubRef).catch((error: unknown) =>
          notice(`Workspace ${link.workspaceId} model gateway did not start: ${message(error)}`),
        );
      }
      link.lastError = undefined;
      syncSessions(link);
      options.onLinked?.(link.workspaceId);
      return true;
    } catch (error) {
      if (!disposed && !link.disposed) {
        // Retried every few seconds: each new reason is reported once.
        if (link.lastError !== message(error)) notice(`Workspace ${link.workspaceId} sandbox link: ${message(error)}`);
        link.lastError = message(error);
        scheduleReconnect(link);
      }
      return false;
    }
  };

  /** The workspace's link, made on first use. Settles false when the sandbox cannot be reached now. */
  const ensureLink = (workspaceId: string): ContainerLink | undefined => {
    if (disposed) return undefined;
    const existing = links.get(workspaceId);
    if (existing !== undefined) return existing;
    const provider = options.sandboxes.get(record(workspaceId)?.sandbox ?? '');
    const endpointOf = provider?.endpoint;
    if (endpointOf === undefined) return undefined;
    const link: ContainerLink = {
      workspaceId,
      client: createProtocolClient({
        name: `po-host-${workspaceId}`,
        // Read again for every dial: a restarted container listens elsewhere with a new token.
        openLink: async () => {
          const endpoint = await endpointOf(workspaceId);
          if (endpoint === undefined) throw new Error(SANDBOX_UNREACHABLE);
          link.endpoint = endpoint;
          return openLink(endpoint);
        },
      }),
      endpoint: undefined,
      hub: undefined,
      ready: Promise.resolve(false),
      dormant: [],
      synced: false,
      gateway: undefined,
      creating: new Set(),
      closing: new Set(),
      seenNotices: new Set(),
      reconnect: undefined,
      lastError: undefined,
      disposed: false,
      stops: [],
    };
    link.stops.push(
      link.client.onConnectionStateChange(({ state }) => {
        if (link.disposed) return;
        options.announceWorkspace(workspaceId, state === 'connected');
        if (state !== 'connected') link.synced = false;
        if (state === 'disconnected') scheduleReconnect(link);
      }),
    );
    links.set(workspaceId, link);
    link.ready = connect(link);
    return link;
  };

  const liveLink = async (workspaceId: string): Promise<ContainerLink> => {
    const link = ensureLink(workspaceId);
    if (link === undefined) throw new Error(SANDBOX_UNREACHABLE);
    await link.ready;
    // A container that runs but does not listen yet (it is still starting) gets a bounded wait; one with no
    // running container fails at once.
    const until = Date.now() + startWaitMs;
    while (!link.client.connected || link.hub === undefined) {
      if (await connect(link)) break;
      if (link.endpoint === undefined || Date.now() >= until || disposed) throw new Error(SANDBOX_UNREACHABLE);
      await cliHost.sleep(reconnectMs);
    }
    return link;
  };

  const disposeMirror = (mirror: Mirror): void => {
    if (mirrors.get(mirror.sessionId) === mirror) mirrors.delete(mirror.sessionId);
    mirror.dispose();
    options.forgetCompositions(mirror.sessionId);
    gatewayFollow(mirror.link);
    // A container session that restarted under the same id is mirrored again once the hub has let this one go.
    setTimeout(() => syncSessions(mirror.link), 0);
  };

  const ownedLink = (sessionId: string): ContainerLink => {
    const link = linkOfSession(sessionId);
    if (link === undefined) throw new Error('Session not found.');
    return link;
  };

  return {
    start() {
      for (const entry of options.workspaces()) if (entry.sandbox !== undefined) ensureLink(entry.id);
    },
    contains,
    connected: (workspaceId) => {
      const link = links.get(workspaceId);
      return link !== undefined && link.client.connected && link.hub !== undefined;
    },
    mirror: (sessionId) => mirrors.get(sessionId)?.host,
    mirrors: () => [...mirrors.values()].map((mirror) => mirror.host),
    owns: (sessionId) => linkOfSession(sessionId) !== undefined,
    directoryReady: (workspaceId) => {
      const link = links.get(workspaceId);
      return link !== undefined && link.client.connected && link.hub !== undefined && link.synced;
    },
    dormant: () =>
      [...links.values()].flatMap((link) => link.dormant.filter((entry) => hub.session(entry.sessionId) === undefined)),
    async openSession(workspaceId, request, sessionId) {
      request.signal?.throwIfAborted();
      const parent =
        request.parentSessionId === undefined
          ? undefined
          : (hub.session(request.parentSessionId) ??
            [...links.values()]
              .flatMap((link) => link.dormant)
              .find((record) => record.sessionId === request.parentSessionId));
      if (parent?.interaction === 'unattended') request = { ...request, interaction: 'unattended' };
      if (request.workflowContext !== undefined || request.reservationId !== undefined)
        throw new Error('Workflow steps and reserved sessions cannot run in a sandboxed workspace yet.');
      const link = await liveLink(workspaceId);
      const opened = await remote(
        link,
        (hubRef, ctx) =>
          hubRef.invoke(
            {
              mount: { scope: 'host' },
              service: containedCreateSessionMethod.service,
              method: containedCreateSessionMethod.method,
              input: containedCreateInput(request, sessionId) as unknown as JsonValue,
            },
            ctx,
          ) as Promise<{ sessionId: string; cwd: string; workspaceId?: string }>,
        request.signal,
      );
      if (opened.workspaceId !== undefined && opened.workspaceId !== workspaceId)
        notice(`The sandbox of ${workspaceId} opened session ${opened.sessionId} in workspace ${opened.workspaceId}.`);
      try {
        await waitForMirror(opened.sessionId, undefined, request.signal);
      } catch (error) {
        // This call created the session and it never appeared: close it dormant (never remove it) so nothing runs
        // unseen, then report its stable id for reconciliation. A late mirror is the router's own and stays.
        if (!mirrors.has(opened.sessionId))
          await remote(
            link,
            (hubRef, ctx) =>
              hubRef.invoke(
                {
                  mount: { scope: 'host' },
                  service: containedCloseSessionMethod.service,
                  method: containedCloseSessionMethod.method,
                  input: { sessionId: opened.sessionId, keepDormant: true },
                },
                ctx,
              ),
            AbortSignal.timeout(MIRROR_COMPENSATION_MS),
          ).catch((closeError: unknown) =>
            notice(`Could not close unseen sandbox session ${opened.sessionId}: ${message(closeError)}`),
          );
        throw Object.assign(error instanceof Error ? error : new Error(message(error), { cause: error }), {
          sessionId: opened.sessionId,
        });
      }
      return { sessionId: opened.sessionId, cwd: opened.cwd, workspaceId };
    },
    async closeSession(sessionId, closeOptions = {}) {
      const mirror = mirrors.get(sessionId);
      if (mirror === undefined) return;
      try {
        if (!mirror.ended && closeOptions.disposeOnly !== true) {
          mirror.link.closing.add(sessionId);
          await remote(mirror.link, (hubRef, ctx) =>
            hubRef.invoke(
              {
                mount: { scope: 'host' },
                service: containedCloseSessionMethod.service,
                method: containedCloseSessionMethod.method,
                input: { sessionId, ...(closeOptions.keepDormant === true ? { keepDormant: true } : {}) },
              },
              ctx,
            ),
          ).catch((error: unknown) => {
            mirror.link.closing.delete(sessionId);
            throw error instanceof Error ? error : new Error(message(error), { cause: error });
          });
        }
      } finally {
        disposeMirror(mirror);
      }
    },
    async removeSession(sessionId, workspaceId) {
      const link =
        linkOfSession(sessionId) ??
        (workspaceId === undefined ? undefined : ensureLink(workspaceId)) ??
        ownedLink(sessionId);
      await containerJson(link, sessionPath(link, sessionId), { method: 'DELETE' });
    },
    async adoptSession(workspaceId, record) {
      const link = ensureLink(workspaceId);
      if (link === undefined) throw new Error(SANDBOX_UNREACHABLE);
      await remote(link, (hubRef, ctx) =>
        hubRef.invoke(
          {
            mount: { scope: 'host' },
            service: containedAdoptSessionMethod.service,
            method: containedAdoptSessionMethod.method,
            input: { sessionId: record.sessionId, record: record as unknown as JsonValue },
          },
          ctx,
        ),
      );
    },
    async release(workspaceId) {
      const link = links.get(workspaceId);
      if (link === undefined) return;
      links.delete(workspaceId);
      link.disposed = true;
      if (link.reconnect !== undefined) clearTimeout(link.reconnect);
      link.gateway?.abort.abort(new Error('The sandbox was switched off.'));
      for (const stop of link.stops.splice(0)) stop();
      // The hub closes each ended mirror, which only lets it go: the container is already stopped.
      for (const mirror of mirrors.values()) if (mirror.link === link) mirror.end();
      for (const entry of link.dormant) hub.notifySessionRemoved(entry.sessionId);
      link.dormant = [];
      link.hub?.release();
      link.client.dispose();
    },
    async setDormantGroups(sessionId, groups) {
      const link = ownedLink(sessionId);
      await containerJson(link, sessionPath(link, sessionId, '/groups'), {
        method: 'PUT',
        body: JSON.stringify({ groups }),
      });
    },
    async setDormantAssistant(sessionId, bot, revision) {
      const link = ownedLink(sessionId);
      const result = await putAssistant(link, sessionId, bot, revision - 1);
      if (!result.ok) throw new Error('The assistant settings changed. Reload and try again.');
    },
    async revive(sessionId, reviveOptions) {
      if (mirrors.has(sessionId)) return undefined;
      const link = ownedLink(sessionId);
      const path = sessionPath(link, sessionId, '/revive');
      if (reviveOptions?.automatic) {
        const response = await containerFetch(link, path, {
          method: 'POST',
          body: JSON.stringify({ automatic: true }),
          headers: { 'content-type': 'application/json' },
        });
        const body = (await response.json().catch(() => ({}))) as { error?: unknown };
        if (response.status === 409) return 'paused';
        if (!response.ok)
          throw new Error(
            typeof body.error === 'string' ? body.error : `The sandbox answered ${String(response.status)}.`,
          );
      } else {
        await containerJson(link, path, { method: 'POST' });
      }
      await waitForMirror(sessionId);
      return undefined;
    },
    async restart(sessionId) {
      const mirror = mirrors.get(sessionId);
      if (mirror === undefined) throw new Error('Session not found.');
      await containerJson(mirror.link, sessionPath(mirror.link, sessionId, '/restart'), { method: 'POST' });
      await waitForMirror(sessionId, mirror.host);
    },
    async resume(sessionId, targetSessionId) {
      const mirror = mirrors.get(sessionId);
      if (mirror === undefined) throw new Error('Session not found.');
      const body = (await containerJson(mirror.link, sessionPath(mirror.link, sessionId, '/resume'), {
        method: 'POST',
        body: JSON.stringify({ targetSessionId }),
      })) as { sessionId: string };
      await waitForMirror(body.sessionId);
      return body.sessionId;
    },
    async resumeWorkspace(workspaceId, targetSessionId) {
      const link = await liveLink(workspaceId);
      const body = (await containerJson(link, `/api/workspaces/${encodeURIComponent(workspaceId)}/resume`, {
        method: 'POST',
        body: JSON.stringify({ targetSessionId }),
      })) as { sessionId: string };
      await waitForMirror(body.sessionId);
      return body.sessionId;
    },
    async history(workspaceId, query = '') {
      const link = await liveLink(workspaceId);
      const body = (await containerJson(
        link,
        `/api/workspaces/${encodeURIComponent(workspaceId)}/history${query}`,
      )) as {
        sessions?: unknown[];
      };
      return body.sessions ?? [];
    },
    async sessionHistory(sessionId, query = '') {
      const link = ownedLink(sessionId);
      const body = (await containerJson(link, sessionPath(link, sessionId, '/history') + query)) as {
        sessions?: unknown[];
      };
      return body.sessions ?? [];
    },
    async readTranscript(sessionId, request, workspaceId) {
      const link = ownedLink(sessionId);
      if (link.workspaceId !== workspaceId) throw new Error('Session not found.');
      // A stale cursor comes back as the container's own 'STALE_TRANSCRIPT_CURSOR' error, which the host answers 409.
      let query: string;
      if (request.format === 'activity-run-v1') {
        const params = new URLSearchParams({ format: 'activity-run-v1', cursor: request.cursor ?? '' });
        if (request.direction !== undefined) params.set('direction', request.direction);
        if (request.limit !== undefined) params.set('limit', String(request.limit));
        query = `?${params.toString()}`;
      } else query = transcriptPageQuery({ ...request, format: request.format });
      const result = (await containerJson(link, sessionPath(link, sessionId, `/transcript${query}`))) as
        | TranscriptPage
        | GroupedTranscriptPage
        | TranscriptItemsPage
        | ActivityRunPage;
      if (linkOfSession(sessionId) !== link) throw new Error('Session not found.');
      return result;
    },
    async requestSessionApi(scope, request) {
      const mirror = mirrors.get(scope.sessionId);
      if (mirror === undefined) return Response.json({ error: 'Session not found.' }, { status: 404 });
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(request.basePath))
        return Response.json({ error: 'Invalid session API base path.' }, { status: 400 });
      if (!request.path.startsWith('/') || request.path.startsWith('//') || request.path.includes('#'))
        return Response.json({ error: 'Invalid session API path.' }, { status: 400 });
      const headers = new Headers(request.headers);
      for (const name of ['host', 'authorization', TOKEN_HEADER, 'content-length']) headers.delete(name);
      try {
        return await containerFetch(
          mirror.link,
          sessionPath(mirror.link, scope.sessionId, `/plugins/${request.basePath}${request.path}`),
          {
            method: request.method,
            headers,
            ...(request.body === undefined || request.body === null
              ? {}
              : { body: request.body as unknown as RequestInit['body'] }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          },
        );
      } catch (error) {
        return Response.json({ error: message(error) }, { status: 503 });
      }
    },
    async dispose() {
      disposed = true;
      for (const mirror of mirrors.values()) {
        mirrors.delete(mirror.sessionId);
        mirror.dispose();
      }
      for (const link of links.values()) {
        link.disposed = true;
        if (link.reconnect !== undefined) clearTimeout(link.reconnect);
        link.gateway?.abort.abort(new Error('The host is shutting down.'));
        for (const stop of link.stops.splice(0)) stop();
        link.hub?.release();
        link.client.dispose();
      }
      links.clear();
      mirrorWaiters.clear();
    },
  };
}
