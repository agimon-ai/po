import { createProtocolClient, type ProtocolClient, type ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import {
  applySessionAssistantSettings,
  bindTransport,
  bindHostTransport,
  transportForHost,
  createProtocolHubSocket,
  notifyHubConnected,
  releaseTransport,
  type SessionSocket,
  type SessionSocketHandlers,
} from '@agimon-ai/po-web-dashboard/core';
import type { SealedTransport } from '@agimon-ai/po-web-security/browser';

import type { createSealedHttp, RemoteHttp } from '../../adapters/remoteHttp';
import { createNativeProtocolLink, type NativeSocketConstructor } from '../../adapters/remoteSocket';
import { nativeLogger } from '../nativeLogger';

/** The cockpit's telemetry route; the server records `web.browser.*` events from any client. */
const TELEMETRY_ROUTE = '/api/telemetry/browser';

/** One sealed channel per transport, established by pairing or device authentication. */
export type ConnectionChannels = Record<'session' | 'protocol' | 'http', SealedTransport>;

/** A paired computer's sealed channels, or a link a Po Cloud sign-in already opened to a linked computer. */
type ProtocolSource =
  | { http: RemoteHttp; channels: ConnectionChannels; Socket: NativeSocketConstructor; openLink?: undefined }
  | { openLink: () => Promise<ProtocolLink>; http?: undefined; channels?: undefined; Socket?: undefined };

export type ConnectionOptions = Omit<SessionSocketHandlers, 'onOpen' | 'onClose'> &
  ProtocolSource & {
    hostId?: string;
    /** The trusted session owns the single exchange queue for its HTTP channel. */
    sealed: ReturnType<typeof createSealedHttp>;
    /**
     * Called when an open hub connection drops, so the shell can re-authenticate and rebuild channels.
     * Not called once the server needs a newer app: reconnecting cannot help, `onUpdateRequired` is heard instead.
     */
    onReconnectNeeded(): void;
  };

export interface Connection {
  readonly client: ProtocolClient;
  readonly hub: SessionSocket;
  /** Sealed HTTP for general host requests. */
  readonly request: ReturnType<typeof createSealedHttp>;
  close(): void;
}

/** Wires the protocol client, hub socket and dashboard transport over already-established channels. */
export function createConnection(options: ConnectionOptions): Connection {
  const { sealed: request } = options;
  const lifetime = new AbortController();
  const client = createProtocolClient({
    name: 'native',
    openLink:
      options.openLink !== undefined
        ? options.openLink
        : createNativeProtocolLink(
            options.http,
            options.channels.protocol,
            options.Socket,
            undefined,
            request,
            lifetime.signal,
          ),
  });
  let closed = false;
  const hub = createProtocolHubSocket(
    client,
    {
      onSessions: (sessions) => options.onSessions(sessions),
      onAssistantSettings: (settings) => applySessionAssistantSettings(settings, options.hostId),
      onWorkspaces: (workspaces) => options.onWorkspaces(workspaces),
      onAccess: (rights) => options.onAccess?.(rights),
      onLifecycle: (snapshots) => options.onLifecycle?.(snapshots),
      onNotice: (sessionId, frame) => options.onNotice(sessionId, frame),
      onChannel: (frame) => options.onChannel(frame),
      onThreadFrame: (sessionId, threadId, frame) => options.onThreadFrame(sessionId, threadId, frame),
      onCompositions: () => options.onCompositions?.(),
      onOpen() {
        if (options.hostId === undefined) notifyHubConnected();
        else transportForHost(options.hostId).notifyHubConnected();
      },
      onClose() {
        if (closed) return;
        if (!client.updateRequired) options.onReconnectNeeded();
      },
      onUpdateRequired() {
        if (closed) return;
        // Telemetry is best effort; the notice does not wait for it.
        void request({
          method: 'POST',
          target: TELEMETRY_ROUTE,
          headers: [['content-type', 'application/json']],
          body: JSON.stringify({ v: 1, events: [{ name: 'web.browser.update_required' }] }),
        }).catch((error: unknown) => {
          nativeLogger.warn(
            'Update-required telemetry failed:',
            error instanceof Error ? error.message : String(error),
          );
        });
        options.onUpdateRequired?.();
      },
    },
    options.hostId,
  );
  const binding = [
    (frame: object) => hub.send(frame),
    (...args: Parameters<typeof hub.invokePlugin>) => hub.invokePlugin(...args),
    (sessionId: string, threadId: string) => hub.watchThread(sessionId, threadId),
  ] as const;
  const release =
    options.hostId === undefined
      ? (bindTransport(...binding), releaseTransport)
      : bindHostTransport(options.hostId, ...binding);
  return {
    client,
    hub,
    request,
    close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      hub.close();
      release();
    },
  };
}
