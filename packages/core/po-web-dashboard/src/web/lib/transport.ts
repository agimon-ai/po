import type { HomeRequest } from '@agimon-ai/po-core/sessionProtocol';

import { localHostId, splitHostId } from './hostIdentity';
import { requestSessionProtocolFrame, sendSessionProtocolFrame } from './sessionProtocolCommands';

type Frame = Record<string, unknown>;

/** Owns one host binding and its connection listeners. */
export function createDashboardTransport(hostId?: string) {
  let send: ((frame: object) => void) | undefined;
  let invokePlugin:
    | ((
        call: {
          mount:
            | { scope: 'host' }
            | { scope: 'workspace'; workspaceId: string }
            | { scope: 'session'; sessionId: string };
          service: string;
          method: string;
          input: unknown;
        },
        signal?: AbortSignal,
      ) => Promise<unknown>)
    | undefined;
  let watchThread: ((sessionId: string, threadId: string) => (() => void) | undefined) | undefined;
  let homeReader: ((request: HomeRequest, signal?: AbortSignal) => Promise<unknown>) | undefined;
  type HubListener = (reason?: 'connection' | 'composition') => void;
  const hubConnectedListeners = new Set<HubListener>();

  /**
   * Holds the live socket sender.
   *
   * The socket is owned by the composition root but commands are issued from
   * feature code, and this keeps that one indirection explicit instead of
   * threading a sender through every component.
   */
  function bindTransport(
    sender: (frame: object) => void,
    pluginInvoker?: typeof invokePlugin,
    threadWatcher?: typeof watchThread,
    readHome?: typeof homeReader,
  ): void {
    send = sender;
    invokePlugin = pluginInvoker;
    watchThread = threadWatcher;
    homeReader = readHome;
  }

  function releaseTransport(): void {
    send = undefined;
    invokePlugin = undefined;
    watchThread = undefined;
    homeReader = undefined;
  }

  /** Routes extension channel frames to the hub and agent commands to the session protocol. */
  function sendFrame(sessionId: string, frame: Frame): void {
    if ('payload' in frame) {
      sendHubFrame({ ...frame, sessionId });
      return;
    }
    sendSessionProtocolFrame(sessionId, frame);
  }

  /** Sends one extension channel frame `{ type, sessionId, payload }` to its session. */
  function sendHubFrame(frame: object): void {
    const sessionId = (frame as Frame).sessionId;
    send?.(
      hostId !== undefined && typeof sessionId === 'string'
        ? { ...frame, sessionId: localHostId(hostId, sessionId) }
        : frame,
    );
  }

  /** Follows one child thread over the bound socket; undefined until a socket is bound. */
  function watchHubThread(sessionId: string, threadId: string): (() => void) | undefined {
    return watchThread?.(hostId === undefined ? sessionId : localHostId(hostId, sessionId), threadId);
  }

  /** Calls an exact-scope typed server method through the authenticated Chord binding. */
  function invokeServerMethod(
    call: Parameters<NonNullable<typeof invokePlugin>>[0],
    ...options: [signal?: AbortSignal]
  ): Promise<unknown> {
    if (!invokePlugin) return Promise.reject(new Error('The plugin protocol is not connected.'));
    if (hostId === undefined || call.mount.scope === 'host') return invokePlugin(call, ...options);
    const mount =
      call.mount.scope === 'workspace'
        ? { ...call.mount, workspaceId: localHostId(hostId, call.mount.workspaceId) }
        : { ...call.mount, sessionId: localHostId(hostId, call.mount.sessionId) };
    return invokePlugin({ ...call, mount }, ...options);
  }

  /** Reads the host's Home summary, unparsed; rejects until a socket that can read it is bound. */
  function readHome(request: HomeRequest, signal?: AbortSignal): Promise<unknown> {
    return homeReader?.(request, signal) ?? Promise.reject(new Error('The hub protocol is not connected.'));
  }
  /** Subscribes to fresh page socket connections. */
  function onHubConnected(listener: HubListener): () => void {
    hubConnectedListeners.add(listener);
    return () => hubConnectedListeners.delete(listener);
  }

  /** Notifies page socket consumers after the hub establishes a fresh connection. */
  function notifyHubConnected(reason: 'connection' | 'composition' = 'connection'): void {
    for (const listener of hubConnectedListeners) listener(reason);
  }

  return {
    bindTransport,
    releaseTransport,
    sendFrame,
    sendFrameWithAck,
    sendHubFrame,
    watchHubThread,
    invokeServerMethod,
    readHome,
    onHubConnected,
    notifyHubConnected,
  };
}

type DashboardTransport = ReturnType<typeof createDashboardTransport>;
const defaultTransport = createDashboardTransport();
const hostTransports = new Map<string, DashboardTransport>();
const hostBindings = new Map<string, object>();

/** A host-bound handle also resolves global plugin calls without ambient focus. */
export function transportForHost(hostId: string): DashboardTransport {
  let transport = hostTransports.get(hostId);
  if (!transport) {
    transport = createDashboardTransport(hostId);
    hostTransports.set(hostId, transport);
  }
  return transport;
}

/** Releasing an old connection cannot release a replacement connection. */
export function bindHostTransport(
  hostId: string,
  ...binding: Parameters<DashboardTransport['bindTransport']>
): () => void {
  const transport = transportForHost(hostId);
  const bindingId = {};
  transport.bindTransport(...binding);
  hostBindings.set(hostId, bindingId);
  return () => {
    if (hostBindings.get(hostId) !== bindingId) return;
    transport.releaseTransport();
    hostBindings.delete(hostId);
  };
}

function forKey(key: string): DashboardTransport | undefined {
  const host = splitHostId(key);
  return host === undefined ? defaultTransport : hostTransports.get(host.hostId);
}

export const { bindTransport, releaseTransport, onHubConnected, notifyHubConnected } = defaultTransport;
/** The page's own host reads through the default binding; another host through its own. */
export function readHostHome(hostId: string | undefined, request: HomeRequest, signal?: AbortSignal): Promise<unknown> {
  return (hostId === undefined || hostId === 'local' ? defaultTransport : transportForHost(hostId)).readHome(
    request,
    signal,
  );
}
export function onHostConnected(hostId: string | undefined, listener: () => void): () => void {
  return (hostId === undefined || hostId === 'local' ? defaultTransport : transportForHost(hostId)).onHubConnected(
    listener,
  );
}
export function sendFrame(sessionId: string, frame: Frame): void {
  if ('payload' in frame) sendHubFrame({ ...frame, sessionId });
  else sendSessionProtocolFrame(sessionId, frame);
}
export function sendFrameWithAck(
  sessionId: string,
  frame: Frame,
  onAccepted?: (receiptId?: string) => void,
): ReturnType<typeof requestSessionProtocolFrame> {
  return onAccepted
    ? requestSessionProtocolFrame(sessionId, frame, onAccepted)
    : requestSessionProtocolFrame(sessionId, frame);
}
export function sendHubFrame(frame: object): void {
  const sessionId = (frame as Frame).sessionId;
  (typeof sessionId === 'string' ? forKey(sessionId) : defaultTransport)?.sendHubFrame(frame);
}
export function watchHubThread(sessionId: string, threadId: string): (() => void) | undefined {
  return forKey(sessionId)?.watchHubThread(sessionId, threadId);
}
export function invokeServerMethod(
  call: Parameters<DashboardTransport['invokeServerMethod']>[0],
  ...options: [signal?: AbortSignal]
): Promise<unknown> {
  const key =
    call.mount.scope === 'session'
      ? call.mount.sessionId
      : call.mount.scope === 'workspace'
        ? call.mount.workspaceId
        : undefined;
  const transport = key === undefined ? defaultTransport : forKey(key);
  return (
    transport?.invokeServerMethod(call, ...options) ??
    Promise.reject(new Error('The plugin protocol is not connected.'))
  );
}
